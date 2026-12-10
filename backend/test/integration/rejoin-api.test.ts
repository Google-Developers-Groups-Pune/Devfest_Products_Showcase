import { createServer, type Server as HttpServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { pino } from 'pino';
import { io as connect, type Socket } from 'socket.io-client';
import request from 'supertest';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { createFakeAgents } from '../../src/agents/fakes/index.js';
import { AgentHealthService } from '../../src/agents/health.js';
import { createApp } from '../../src/app.js';
import { hashPassword } from '../../src/auth/passwords.js';
import { TokenService } from '../../src/auth/tokens.js';
import { FakeClock } from '../../src/core/clock.js';
import { firestoreJoinStore } from '../../src/data/join-store.js';
import { firestorePlayerConnectionStore } from '../../src/data/player-connection-store.js';
import { firestoreRejoinStore } from '../../src/data/rejoin-store.js';
import { createRepositories, type Repositories } from '../../src/data/repositories/index.js';
import { firestoreSessionStore } from '../../src/data/session-store.js';
import { requireJoinToken } from '../../src/http/middleware/auth.js';
import { createRealtimeGateway, type RealtimeGateway } from '../../src/realtime/gateway.js';
import { firestoreControllerAuthStore, firestorePlayerAuthStore } from '../../src/services/auth-stores.js';
import { ControllerAuthService } from '../../src/services/controller-auth.js';
import { JoinService } from '../../src/services/join.js';
import { PlayerAuthService } from '../../src/services/player-auth.js';
import { REJOIN_ATTEMPTS_PER_MINUTE, RejoinService } from '../../src/services/rejoin.js';
import { SessionService } from '../../src/services/sessions.js';
import { TEST_JWT_SECRET } from '../fixtures/auth.js';
import { describeWithEmulator, isolatedFirestore } from '../fixtures/firestore.js';

/**
 * End-to-end tests for BE-12 (API 22 and connection state): a real HTTP server with the real
 * socket gateway, token checks and Firestore (emulator), one empty database per test.
 * Players join over HTTP (APIs 20 and 21), open sockets, and rejoin on another device.
 */

const PASSWORD = 'correct horse battery staple';

interface World {
  close: () => Promise<void>;
  repos: Repositories;
  clock: FakeClock;
  playerAuth: PlayerAuthService;
  gateway: RealtimeGateway;
  app: ReturnType<typeof createApp>;
  baseUrl: string;
  controller: string;
  controllerToken: string;
  sockets: Socket[];
}

async function world(): Promise<World> {
  const { db, close } = isolatedFirestore();
  const clock = new FakeClock('2026-12-05T09:00:00.000Z');
  const repos = createRepositories(db, clock);
  const tokens = new TokenService(TEST_JWT_SECRET, clock);
  const logger = pino({ level: 'silent' });
  const playerAuth = new PlayerAuthService(firestorePlayerAuthStore(repos), tokens);
  const controllerAuth = new ControllerAuthService(firestoreControllerAuthStore(repos), tokens, {
    signedInElsewhere: () => undefined,
    loggedOut: () => undefined,
  });
  await repos.controllers.create('ctl_1', { username: 'controller', passwordHash: await hashPassword(PASSWORD), activeTokenId: null });

  // `gateway` is set below; the emitters are only used on requests, as in server.ts.
  const late: { gateway?: RealtimeGateway } = {};
  const app = createApp({
    clock,
    logger,
    corsOrigins: [],
    controllerAuth,
    agentHealth: new AgentHealthService(createFakeAgents(), clock),
    sessions: new SessionService({ store: firestoreSessionStore(repos), clock, logger }),
    join: new JoinService({ store: firestoreJoinStore(repos), tokens, logger }),
    requireJoinToken: requireJoinToken(playerAuth),
    rejoin: new RejoinService({
      store: firestoreRejoinStore(repos),
      tokens,
      logger,
      emit: { kickPlayer: (tokenId, event, payload) => late.gateway!.emit.kickPlayer(tokenId, event, payload) },
    }),
  });
  const httpServer: HttpServer = createServer(app);
  const gateway = createRealtimeGateway(httpServer, {
    corsOrigins: [],
    authenticator: {
      authenticateController: async (token) => {
        const { controllerId, tokenId, expiresAt } = await controllerAuth.authenticate(token);
        return { controllerId, tokenId, expiresAt };
      },
      authenticatePlayer: async (token) => {
        const { playerId, sessionId, tokenId, eventId } = await playerAuth.authenticate(token);
        return { playerId, sessionId, tokenId, eventId };
      },
    },
    connectionStore: firestorePlayerConnectionStore(repos),
    clock,
    logger,
  });
  late.gateway = gateway;
  await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${(httpServer.address() as AddressInfo).port}`;
  const login = await request(app).post('/api/controller/auth/login').send({ username: 'controller', password: PASSWORD });
  const sockets: Socket[] = [];
  return {
    close: async () => {
      for (const socket of sockets) socket.disconnect();
      await gateway.close();
      await close();
    },
    repos,
    clock,
    playerAuth,
    gateway,
    app,
    baseUrl,
    controller: `Bearer ${login.body.token as string}`,
    controllerToken: login.body.token as string,
    sockets,
  };
}

let w: World;

async function openSession(capacity = 5) {
  const res = await request(w.app)
    .post('/api/controller/sessions')
    .set('Authorization', w.controller)
    .send({ capacity, roundDurationSeconds: 90 });
  expect(res.status).toBe(201);
  const active = await request(w.app).get('/api/controller/sessions/active').set('Authorization', w.controller);
  return {
    sessionId: res.body.session.id as string,
    eventId: active.body.eventDay.id as string,
    codes: (res.body.slots as Array<{ code: string }>).map((s) => s.code),
  };
}

/** APIs 20 and 21. Returns the player token and player. */
async function joinSlot(codes: string[], slot: number, fullName: string, entranceId: string) {
  const code = await request(w.app).post('/api/player/join/code').send({ code: codes[slot - 1] });
  const res = await request(w.app)
    .post('/api/player/join')
    .set('Authorization', `Bearer ${code.body.joinToken as string}`)
    .send({ fullName, entranceId });
  expect(res.status).toBe(201);
  return { token: res.body.playerToken as string, player: res.body.player as { id: string; slotNumber: number } };
}

const rejoin = (body?: unknown) => {
  const req = request(w.app).post('/api/player/rejoin');
  return body === undefined ? req : req.send(body as object);
};

function open(namespace: string, token: string): Socket {
  const socket = connect(`${w.baseUrl}${namespace}`, { transports: ['websocket'], reconnection: false, forceNew: true, auth: { token } });
  w.sockets.push(socket);
  return socket;
}

async function connected(namespace: string, token: string): Promise<Socket> {
  const socket = open(namespace, token);
  await new Promise<void>((resolve, reject) => {
    socket.once('connect', resolve);
    socket.once('connect_error', reject);
  });
  return socket;
}

function refusedWith(namespace: string, token: string): Promise<string | undefined> {
  const socket = open(namespace, token);
  return new Promise((resolve, reject) => {
    socket.once('connect', () => reject(new Error('expected the handshake to be refused')));
    socket.once('connect_error', (err: Error & { data?: { error: { code: string } } }) => resolve(err.data?.error.code));
  });
}

/** Waits until Firestore shows this connection for the player. */
async function storedConnection(ref: { eventId: string; sessionId: string }, playerId: string, connection: string) {
  for (let i = 0; i < 100; i++) {
    if ((await w.repos.players(ref).get(playerId))?.connection === connection) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`player ${playerId} never became ${connection}`);
}

describeWithEmulator('BE-12 rejoin and connection state, end to end (emulator + sockets)', { timeout: 30_000 }, () => {
  beforeEach(async () => {
    w = await world();
  });

  afterEach(async () => {
    await w.close();
  });

  it('200 with a new working token and the stored player', async () => {
    const { eventId, sessionId, codes } = await openSession();
    const joined = await joinSlot(codes, 2, 'Aman Sharma', 'DF-2026-0007');
    const res = await rejoin({ entranceId: 'DF-2026-0007' });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      playerToken: expect.any(String),
      player: { id: joined.player.id, slotNumber: 2, label: 'Aman', shape: 'RED_SQUARE', state: 'LOBBY' },
    });
    expect(res.body.playerToken).not.toBe(joined.token);
    await expect(w.playerAuth.authenticate(res.body.playerToken as string)).resolves.toMatchObject({
      eventId,
      sessionId,
      playerId: joined.player.id,
    });
  });

  it('finds the player ignoring case and outer spaces', async () => {
    const { codes } = await openSession();
    const joined = await joinSlot(codes, 1, 'Aman Sharma', 'abc-123');
    const res = await rejoin({ entranceId: '  ABC-123 ' });
    expect(res.status).toBe(200);
    expect(res.body.player.id).toBe(joined.player.id);
  });

  it('the old token is revoked: 401 TOKEN_SUPERSEDED on REST and on the socket', async () => {
    const { codes } = await openSession();
    const joined = await joinSlot(codes, 1, 'Aman Sharma', 'A-1');
    await rejoin({ entranceId: 'A-1' });
    await expect(w.playerAuth.authenticate(joined.token)).rejects.toMatchObject({ status: 401, code: 'TOKEN_SUPERSEDED' });
    expect(await refusedWith('/player', joined.token)).toBe('TOKEN_SUPERSEDED');
  });

  it('QE: rejoin on phone B, phone A gets player:kicked, is disconnected, and its token gets 401', async () => {
    const { codes } = await openSession();
    const joined = await joinSlot(codes, 1, 'Aman Sharma', 'A-1');
    const phoneA = await connected('/player', joined.token);
    const kicked = new Promise((resolve) => phoneA.once('player:kicked', resolve));
    const disconnected = new Promise((resolve) => phoneA.once('disconnect', resolve));

    const res = await rejoin({ entranceId: 'A-1' });
    expect(await kicked).toEqual({ reason: 'REJOINED_ON_ANOTHER_DEVICE' });
    await disconnected;
    expect(await refusedWith('/player', joined.token)).toBe('TOKEN_SUPERSEDED');

    const phoneB = await connected('/player', res.body.playerToken as string);
    expect(phoneB.connected).toBe(true);
  });

  it('QE: a LOCKED_100 player stays LOCKED_100 (never back to PLAYING)', async () => {
    const { eventId, sessionId, codes } = await openSession();
    const joined = await joinSlot(codes, 1, 'Aman Sharma', 'A-1');
    const ref = { eventId, sessionId };
    await w.repos.sessions(eventId).update(sessionId, { phase: 'PLAYING' });
    await w.repos.players(ref).update(joined.player.id, { state: 'LOCKED_100' });

    const res = await rejoin({ entranceId: 'A-1' });
    expect(res.status).toBe(200);
    expect(res.body.player.state).toBe('LOCKED_100');
    expect((await w.repos.players(ref).get(joined.player.id))?.state).toBe('LOCKED_100');
  });

  it.each([
    ['PLAYING', 'PLAYING'],
    ['RESULT_PENDING', 'RESULT_PENDING'],
    ['RESULTS', 'COMPLETE'],
  ] as const)('the stored state comes back as it is, in phase %s', async (phase, state) => {
    const { eventId, sessionId, codes } = await openSession();
    const joined = await joinSlot(codes, 1, 'Aman Sharma', 'A-1');
    await w.repos.sessions(eventId).update(sessionId, { phase });
    await w.repos.players({ eventId, sessionId }).update(joined.player.id, { state });
    const res = await rejoin({ entranceId: 'A-1' });
    expect(res.status).toBe(200);
    expect(res.body.player.state).toBe(state);
  });

  it('after the winner is confirmed (ID marked USED), the player can still rejoin to see results', async () => {
    const { eventId, sessionId, codes } = await openSession();
    const joined = await joinSlot(codes, 1, 'Aman Sharma', 'A-1');
    await w.repos.sessions(eventId).update(sessionId, { phase: 'RESULTS' });
    await w.repos.players({ eventId, sessionId }).update(joined.player.id, { state: 'COMPLETE' });
    await w.repos.entranceIds(eventId).markUsed('A-1');
    const res = await rejoin({ entranceId: 'A-1' });
    expect(res.status).toBe(200);
    expect(res.body.player.state).toBe('COMPLETE');
  });

  it('the round never pauses: a rejoin changes nothing but the token', async () => {
    const { eventId, sessionId, codes } = await openSession();
    const joined = await joinSlot(codes, 1, 'Aman Sharma', 'A-1');
    await w.repos.sessions(eventId).update(sessionId, { phase: 'PLAYING' });
    const ref = { eventId, sessionId };
    const sessionBefore = await w.repos.sessions(eventId).get(sessionId);
    const playerBefore = await w.repos.players(ref).get(joined.player.id);
    await rejoin({ entranceId: 'A-1' });
    expect(await w.repos.sessions(eventId).get(sessionId)).toEqual(sessionBefore);
    const playerAfter = await w.repos.players(ref).get(joined.player.id);
    expect({ ...playerAfter, activeTokenId: null }).toEqual({ ...playerBefore, activeTokenId: null });
    expect(playerAfter?.activeTokenId).not.toBe(playerBefore?.activeTokenId);
  });

  it.each([
    ['an unknown ID', { entranceId: 'NOPE-1' }],
    ['a blank ID', { entranceId: '   ' }],
    ['no ID', {}],
  ])('404 NO_ACTIVE_GAME for %s', async (_label, body) => {
    const { codes } = await openSession();
    await joinSlot(codes, 1, 'Aman Sharma', 'A-1');
    const res = await rejoin(body);
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('NO_ACTIVE_GAME');
  });

  it('404 NO_ACTIVE_GAME before any session is open', async () => {
    const res = await rejoin({ entranceId: 'A-1' });
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('NO_ACTIVE_GAME');
  });

  it.each(['CLOSED', 'DISCARDED'] as const)('404 NO_ACTIVE_GAME once the session is %s, and the token is not changed', async (phase) => {
    const { eventId, sessionId, codes } = await openSession();
    const joined = await joinSlot(codes, 1, 'Aman Sharma', 'A-1');
    const before = (await w.repos.players({ eventId, sessionId }).get(joined.player.id))?.activeTokenId;
    await w.repos.sessions(eventId).update(sessionId, { phase });
    const res = await rejoin({ entranceId: 'A-1' });
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('NO_ACTIVE_GAME');
    expect((await w.repos.players({ eventId, sessionId }).get(joined.player.id))?.activeTokenId).toBe(before);
  });

  it('404 NO_ACTIVE_GAME for a player of the previous group after Next group', async () => {
    const first = await openSession();
    await joinSlot(first.codes, 1, 'Aman Sharma', 'A-1');
    await w.repos.sessions(first.eventId).update(first.sessionId, { phase: 'CLOSED' });
    const second = await openSession();
    await joinSlot(second.codes, 1, 'Isha Patil', 'B-2');
    expect((await rejoin({ entranceId: 'A-1' })).status).toBe(404);
    expect((await rejoin({ entranceId: 'B-2' })).status).toBe(200);
  });

  it('404 NO_ACTIVE_GAME once the event day is closing', async () => {
    const { eventId, codes } = await openSession();
    await joinSlot(codes, 1, 'Aman Sharma', 'A-1');
    await w.repos.events.update(eventId, { status: 'CLOSING' });
    expect((await rejoin({ entranceId: 'A-1' })).body.error.code).toBe('NO_ACTIVE_GAME');
  });

  it('400 BAD_REQUEST when the ID is not text', async () => {
    const res = await rejoin({ entranceId: 42 });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('BAD_REQUEST');
  });

  it(`429 TOO_MANY_ATTEMPTS after ${REJOIN_ATTEMPTS_PER_MINUTE} tries a minute from one IP`, async () => {
    const { codes } = await openSession();
    await joinSlot(codes, 1, 'Aman Sharma', 'A-1');
    expect(REJOIN_ATTEMPTS_PER_MINUTE).toBe(10);
    for (let i = 0; i < REJOIN_ATTEMPTS_PER_MINUTE; i++) {
      expect((await rejoin({ entranceId: `GUESS-${i}` })).status).toBe(404);
    }
    const blocked = await rejoin({ entranceId: 'A-1' });
    expect(blocked.status).toBe(429);
    expect(blocked.body.error.code).toBe('TOO_MANY_ATTEMPTS');
  });

  it('needs no token, and the body is the only input: a token header is ignored', async () => {
    const { codes } = await openSession();
    const joined = await joinSlot(codes, 1, 'Aman Sharma', 'A-1');
    await joinSlot(codes, 2, 'Isha Patil', 'B-2');
    const res = await request(w.app).post('/api/player/rejoin').set('Authorization', `Bearer ${joined.token}`).send({ entranceId: 'B-2' });
    expect(res.status).toBe(200);
    expect(res.body.player.slotNumber).toBe(2);
  });

  it('connection state is stored: CONNECTED when the phone connects, DISCONNECTED when it goes', async () => {
    const { eventId, sessionId, codes } = await openSession();
    const joined = await joinSlot(codes, 1, 'Aman Sharma', 'A-1');
    const ref = { eventId, sessionId };
    expect((await w.repos.players(ref).get(joined.player.id))?.connection).toBe('DISCONNECTED');

    const phone = await connected('/player', joined.token);
    await storedConnection(ref, joined.player.id, 'CONNECTED');
    phone.disconnect();
    await storedConnection(ref, joined.player.id, 'DISCONNECTED');
  });

  it('player:connection in the lobby carries no name (D16); the Controller dashboard shows the state', async () => {
    const { eventId, sessionId, codes } = await openSession();
    const joined = await joinSlot(codes, 3, 'Aman Sharma', 'A-1');
    const controller = await connected('/controller', w.controllerToken);
    const event = new Promise((resolve) => controller.once('player:connection', resolve));
    await connected('/player', joined.token);
    expect(await event).toEqual({ slotNumber: 3, label: null, connection: 'CONNECTED' });
    await storedConnection({ eventId, sessionId }, joined.player.id, 'CONNECTED');
    const active = await request(w.app).get('/api/controller/sessions/active').set('Authorization', w.controller);
    expect(active.body.slots[2].player.connection).toBe('CONNECTED');
  });

  it('player:connection carries the label once the round has started', async () => {
    const { eventId, sessionId, codes } = await openSession();
    const joined = await joinSlot(codes, 1, 'Aman Sharma', 'A-1');
    await w.repos.sessions(eventId).update(sessionId, { phase: 'PLAYING' });
    const controller = await connected('/controller', w.controllerToken);
    const event = new Promise((resolve) => controller.once('player:connection', resolve));
    await connected('/player', joined.token);
    expect(await event).toEqual({ slotNumber: 1, label: 'Aman', connection: 'CONNECTED' });
  });

  it('a rejoin while the old phone is still connected sends no DISCONNECTED flicker for the new phone', async () => {
    const { eventId, sessionId, codes } = await openSession();
    const joined = await joinSlot(codes, 1, 'Aman Sharma', 'A-1');
    const ref = { eventId, sessionId };
    const phoneA = await connected('/player', joined.token);
    await storedConnection(ref, joined.player.id, 'CONNECTED');
    const gone = new Promise((resolve) => phoneA.once('disconnect', resolve));
    const res = await rejoin({ entranceId: 'A-1' });
    await gone;
    await storedConnection(ref, joined.player.id, 'DISCONNECTED');
    await connected('/player', res.body.playerToken as string);
    await storedConnection(ref, joined.player.id, 'CONNECTED');
  });
});
