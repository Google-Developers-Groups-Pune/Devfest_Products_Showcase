import { createServer, type Server as HttpServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Writable } from 'node:stream';
import { Timestamp } from 'firebase-admin/firestore';
import request from 'supertest';
import { io as connect, type Socket } from 'socket.io-client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createFakeAgents } from '../../src/agents/fakes/index.js';
import { AgentHealthService } from '../../src/agents/health.js';
import { createApp } from '../../src/app.js';
import { hashPassword } from '../../src/auth/passwords.js';
import { TokenService } from '../../src/auth/tokens.js';
import { FakeClock } from '../../src/core/clock.js';
import { createLogger } from '../../src/core/logger.js';
import { firestoreJoinStore } from '../../src/data/join-store.js';
import { firestoreNameReviewStore } from '../../src/data/name-review-store.js';
import { firestorePlayerConnectionStore } from '../../src/data/player-connection-store.js';
import { createRepositories, type Repositories } from '../../src/data/repositories/index.js';
import { firestoreSessionStore } from '../../src/data/session-store.js';
import { firestoreRoundStore } from '../../src/data/start-round-store.js';
import { firestoreStateStore } from '../../src/data/state-store.js';
import { firestoreWinnersStore } from '../../src/data/winners-store.js';
import { requireJoinToken, requirePlayer } from '../../src/http/middleware/auth.js';
import { createRealtimeGateway, type RealtimeGateway } from '../../src/realtime/gateway.js';
import { firestoreControllerAuthStore, firestorePlayerAuthStore } from '../../src/services/auth-stores.js';
import { ControllerAuthService } from '../../src/services/controller-auth.js';
import { JoinService } from '../../src/services/join.js';
import { NameReviewService } from '../../src/services/name-review.js';
import { PlayerAuthService } from '../../src/services/player-auth.js';
import { SessionService } from '../../src/services/sessions.js';
import { StartRoundService } from '../../src/services/start-round.js';
import { StateService } from '../../src/services/state.js';
import { WinnersExportService } from '../../src/services/winners-export.js';
import { TEST_JWT_SECRET } from '../fixtures/auth.js';
import { describeWithEmulator, isolatedFirestore } from '../fixtures/firestore.js';

/**
 * End-to-end tests for BE-39 (API 30): the Controller opens a session over HTTP, phones join
 * over HTTP, names are reviewed over HTTP, and what phones and the audience screen receive is
 * read from real sockets and the hydrate calls. Real Firestore (emulator).
 */

const PASSWORD = 'correct horse battery staple';
const EVENT_ID = 'evt_names';
const NAMES = ['Rudeword Rao', 'Meera Iyer', 'Dev Shah', 'Isha Patil', 'Neha Joshi'];

interface Received {
  event: string;
  payload: unknown;
}

interface World {
  close: () => Promise<void>;
  repos: Repositories;
  clock: FakeClock;
  app: ReturnType<typeof createApp>;
  controller: string;
  logs: string[];
  httpServer: HttpServer;
  gateway: RealtimeGateway;
  url: string;
  sockets: Socket[];
}

async function world(): Promise<World> {
  const { db, close } = isolatedFirestore();
  const clock = new FakeClock('2026-12-05T09:00:00.000Z');
  const repos = createRepositories(db, clock);
  const tokens = new TokenService(TEST_JWT_SECRET, clock);
  const logs: string[] = [];
  const logger = createLogger(
    'debug',
    new Writable({
      write(chunk: Buffer, _encoding, done) {
        logs.push(chunk.toString());
        done();
      },
    }),
  );
  const playerAuth = new PlayerAuthService(firestorePlayerAuthStore(repos), tokens);
  const controllerAuth = new ControllerAuthService(firestoreControllerAuthStore(repos), tokens, {
    signedInElsewhere: () => undefined,
    loggedOut: () => undefined,
  });
  await repos.controllers.create('ctl_1', { username: 'controller', passwordHash: await hashPassword(PASSWORD), activeTokenId: null });
  // The event day already exists, so the stores that take an event ID can be built up front.
  await repos.events.create(EVENT_ID, {
    status: 'OPEN',
    createdAt: Timestamp.fromDate(clock.now()),
    closedAt: null,
    controllerId: 'ctl_1',
    csvUpToDate: false,
  });

  // As in server.ts: the services emit through the gateway, which is created after the app.
  const emit = {
    toController: (event: never, payload: never) => gateway.emit.toController(event, payload),
    toDisplay: (event: never, payload: never) => gateway.emit.toDisplay(event, payload),
    toPlayers: (sessionId: string, event: never, payload: never) => gateway.emit.toPlayers(sessionId, event, payload),
    toAll: (sessionId: string, event: never, payload: never) => gateway.emit.toAll(sessionId, event, payload),
    disconnectSession: (sessionId: string) => gateway.emit.disconnectSession(sessionId),
  };
  const app = createApp({
    clock,
    logger,
    corsOrigins: [],
    controllerAuth,
    agentHealth: new AgentHealthService(createFakeAgents(), clock),
    sessions: new SessionService({ store: firestoreSessionStore(repos), clock, logger, emit: emit as never }),
    join: new JoinService({ store: firestoreJoinStore(repos), tokens, logger, emit: emit as never }),
    requireJoinToken: requireJoinToken(playerAuth),
    requirePlayer: requirePlayer(playerAuth),
    state: new StateService({ store: firestoreStateStore(repos), clock, logger, joinUrl: 'heist.example' }),
    nameReview: new NameReviewService({ store: firestoreNameReviewStore(repos), clock, logger, emit: emit as never }),
    rounds: new StartRoundService({
      store: firestoreRoundStore(repos, EVENT_ID),
      images: { signedUrl: () => Promise.resolve('https://images.example/cnd_1.jpg') },
      agentHealth: new AgentHealthService(createFakeAgents(), clock),
      isPlayerConnected: () => true,
      emit: emit as never,
      timerSync: { start: () => undefined, stop: () => undefined },
      clock,
      logger,
    }),
  });
  const httpServer = createServer(app);
  const gateway: RealtimeGateway = createRealtimeGateway(httpServer, {
    corsOrigins: [],
    authenticator: {
      authenticateController: (token) => controllerAuth.authenticate(token),
      authenticatePlayer: (token) => playerAuth.authenticate(token),
    },
    connectionStore: firestorePlayerConnectionStore(repos),
    clock,
    logger,
  });
  await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
  const login = await request(app).post('/api/controller/auth/login').send({ username: 'controller', password: PASSWORD });
  return {
    close,
    repos,
    clock,
    app,
    controller: `Bearer ${login.body.token as string}`,
    logs,
    httpServer,
    gateway,
    url: `http://127.0.0.1:${(httpServer.address() as AddressInfo).port}`,
    sockets: [],
  };
}

let w: World;

async function listen(namespace: string, token?: string): Promise<Received[]> {
  const socket = connect(`${w.url}${namespace}`, {
    transports: ['websocket'],
    reconnection: false,
    forceNew: true,
    ...(token === undefined ? {} : { auth: { token } }),
  });
  w.sockets.push(socket);
  const received: Received[] = [];
  socket.onAny((event: string, payload: unknown) => received.push({ event, payload }));
  await new Promise<void>((resolve, reject) => {
    socket.once('connect', resolve);
    socket.once('connect_error', reject);
  });
  return received;
}

const asController = (method: 'get' | 'post', path: string) => request(w.app)[method](path).set('Authorization', w.controller);
const review = (id: string, body: object) => asController('post', `/api/controller/players/${id}/name-review`).send(body);
const approve = (id: string) => review(id, { decision: 'APPROVED' });
const rename = (id: string, fullName: string) => review(id, { decision: 'RENAMED', fullName });
const display = () => request(w.app).get('/api/display/state');
const me = (token: string) => request(w.app).get('/api/player/me').set('Authorization', `Bearer ${token}`);
const dashboard = async () => (await asController('get', '/api/controller/sessions/active')).body;

/** Opens a session over HTTP and joins one player per name, in slot order. */
async function game(names: string[] = NAMES) {
  const opened = await asController('post', '/api/controller/sessions').send({ capacity: 5, roundDurationSeconds: 90 });
  expect(opened.status).toBe(201);
  const sessionId = opened.body.session.id as string;
  const codes = (opened.body.slots as Array<{ code: string }>).map((s) => s.code);
  const screen = await listen('/display');
  const players: Array<{ id: string; token: string }> = [];
  for (const [i, fullName] of names.entries()) players.push(await join(codes[i]!, fullName, `ENTRY-${i}`));
  return { sessionId, codes, screen, players, ref: { eventId: EVENT_ID, sessionId } };
}

async function join(code: string, fullName: string, entranceId: string) {
  const check = await request(w.app).post('/api/player/join/code').send({ code });
  const joined = await request(w.app)
    .post('/api/player/join')
    .set('Authorization', `Bearer ${check.body.joinToken as string}`)
    .send({ fullName, entranceId });
  expect(joined.status).toBe(201);
  return { id: joined.body.player.id as string, token: joined.body.playerToken as string };
}

const reveals = (received: Received[]) =>
  received.filter((r) => r.event === 'players:revealed').map((r) => (r.payload as { players: Array<{ label: string }> }).players);

const waitForReveals = (received: Received[], count: number) =>
  vi.waitFor(() => expect(reveals(received)).toHaveLength(count), { timeout: 5000 });

/** Lets anything already sent arrive, so "was not sent" means something. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 200));

async function makeReady(ref: { eventId: string; sessionId: string }) {
  await w.repos.candidates(ref).create('cnd_1', {
    visible: { title: 'The Golden Mango', visibleBackstory: 'Barnaby is underpaid.', visibleLockObjective: 'Convince Barnaby.' },
    rubric: { version: 'v1', scoringCriteria: ['a', 'b', 'c'] },
    contentCheck: 'ALLOWED',
    approval: 'APPROVED',
    model: 'fake',
    createdAt: Timestamp.fromDate(w.clock.now()),
  });
  await w.repos.rounds(ref).create('rnd_1', {
    sessionId: ref.sessionId,
    candidateId: 'cnd_1',
    roundDurationSeconds: 90,
    roundStartedAt: null,
    roundEndAt: null,
    replacesRoundId: null,
    promptCounter: 0,
  });
  await w.repos.sessions(ref.eventId).update(ref.sessionId, { phase: 'READY' });
}

describeWithEmulator('BE-39 name review (API 30), end to end (emulator)', { timeout: 60_000 }, () => {
  beforeEach(async () => {
    w = await world();
  });

  afterEach(async () => {
    for (const socket of w.sockets) socket.disconnect();
    await w.gateway.close();
    await w.close();
  });

  it('new players are PENDING, and no screen or phone gets a name until the last approval, then all at once', async () => {
    const g = await game();
    expect((await dashboard()).slots.map((s: { player: { nameReview: string } }) => s.player.nameReview)).toEqual(Array(5).fill('PENDING'));
    const phone = await listen('/player', g.players[1]!.token);

    for (const [i, player] of g.players.slice(0, 4).entries()) {
      const res = await approve(player.id);
      expect(res.body).toEqual({
        player: { id: player.id, label: NAMES[i]!.split(' ')[0], nameReview: 'APPROVED' },
        allApproved: false,
      });
    }
    await settle();
    expect(reveals(g.screen)).toEqual([]);
    expect(reveals(phone)).toEqual([]);
    expect((await display()).body.players).toEqual([]);
    expect((await me(g.players[1]!.token)).body.players).toEqual([]);
    for (const name of ['Rudeword', 'Dev', 'Isha', 'Neha']) {
      expect(JSON.stringify([g.screen, phone, (await display()).body, (await me(g.players[1]!.token)).body])).not.toContain(name);
    }

    const last = await approve(g.players[4]!.id);
    expect(last.body.allApproved).toBe(true);
    await waitForReveals(g.screen, 1);
    await waitForReveals(phone, 1);
    const labels = ['Rudeword', 'Meera', 'Dev', 'Isha', 'Neha'];
    for (const received of [g.screen, phone]) {
      const list = reveals(received)[0]!;
      expect(list.map((p) => p.label)).toEqual(labels);
      expect(Object.keys(list[0]!).sort()).toEqual(['connection', 'label', 'shape', 'slotNumber', 'state']);
    }
    expect((await display()).body.players.map((p: { label: string }) => p.label)).toEqual(labels);
    expect((await me(g.players[1]!.token)).body.players.map((p: { label: string }) => p.label)).toEqual(labels);

    // A repeated click changes nothing, writes no second audit entry and does not send again.
    expect((await approve(g.players[4]!.id)).body.allApproved).toBe(true);
    await settle();
    expect(reveals(g.screen)).toHaveLength(1);
    const audit = await w.repos.auditEvents(EVENT_ID).list();
    expect(audit.filter((e) => e.data.action === 'NAME_APPROVED')).toHaveLength(5);
  });

  it('a replacement changes the full name, the label and the CSV, and the old name is gone', async () => {
    const g = await game();
    const target = g.players[0]!;
    const res = await rename(target.id, '  Aman Sharma ');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ player: { id: target.id, label: 'Aman', nameReview: 'APPROVED' }, allApproved: false });
    expect((await dashboard()).slots[0].player).toMatchObject({ fullName: 'Aman Sharma', label: 'Aman', nameReview: 'APPROVED' });
    expect((await me(target.token)).body.player.label).toBe('Aman');

    for (const player of g.players.slice(1)) await approve(player.id);
    await waitForReveals(g.screen, 1);
    expect(reveals(g.screen)[0]![0]!.label).toBe('Aman');

    // The renamed player wins: the CSV and the dashboard's winners carry the new name only.
    await makeReady(g.ref);
    await w.repos.sessions(EVENT_ID).update(g.sessionId, { phase: 'RESULTS' });
    const now = Timestamp.fromDate(w.clock.now());
    await w.repos.result({ ...g.ref, roundId: 'rnd_1' }).set({
      roundId: 'rnd_1',
      ranking: [],
      winnerPlayerId: target.id,
      bestScore: 100,
      decidingPromptId: null,
      tieBreak: null,
      confirmation: 'CONFIRMED',
      roundNumber: 1,
      confirmedAt: now,
    });
    const { csv } = await new WinnersExportService(firestoreWinnersStore(w.repos, EVENT_ID), w.clock).export();
    expect(csv).toContain('Aman Sharma,ENTRY-0,1,');
    expect(csv).not.toContain('Rudeword');
    expect((await dashboard()).eventDay.winners).toEqual([{ roundNumber: 1, fullName: 'Aman Sharma', score: 100 }]);

    // The rejected name is not kept in a player document, the audit log or the logs.
    const stored = await w.repos.players(g.ref).list();
    const audit = await w.repos.auditEvents(EVENT_ID).list();
    expect(JSON.stringify(stored)).not.toContain('Rudeword');
    expect(JSON.stringify(audit)).not.toContain('Rudeword');
    expect(audit.find((e) => e.data.action === 'NAME_RENAMED')?.data).toMatchObject({
      actor: 'CONTROLLER',
      controllerId: 'ctl_1',
      summary: 'Name replaced - Player 1',
    });
    expect(w.logs.join('\n')).not.toMatch(/Rudeword|Aman|Sharma|Meera|ENTRY-/);
  });

  it('applies the join collision rule to a replacement, for both players, and removes it again', async () => {
    const g = await game();
    expect((await rename(g.players[2]!.id, 'meera Kapoor')).body.player.label).toBe('meera (Player 3)');
    let slots = (await dashboard()).slots as Array<{ player: { label: string } }>;
    expect(slots[1]!.player.label).toBe('Meera (Player 2)');

    expect((await rename(g.players[2]!.id, 'Kabir')).body.player.label).toBe('Kabir');
    slots = (await dashboard()).slots as Array<{ player: { label: string } }>;
    expect(slots[1]!.player.label).toBe('Meera');
  });

  it('sends the list again when a name is replaced after the reveal, so no screen keeps the old one', async () => {
    const g = await game();
    for (const player of g.players) await approve(player.id);
    await waitForReveals(g.screen, 1);

    expect((await rename(g.players[0]!.id, 'Aman Sharma')).body.allApproved).toBe(true);
    await waitForReveals(g.screen, 2);
    expect(reveals(g.screen)[1]![0]!.label).toBe('Aman');
  });

  it('keeps Start refused with 409 NAMES_NOT_REVIEWED until every name is approved', async () => {
    const g = await game();
    await makeReady(g.ref);
    const start = () => asController('post', `/api/controller/sessions/${g.sessionId}/start`);
    for (const player of g.players.slice(0, 4)) await approve(player.id);

    const refused = await start();
    expect(refused.status).toBe(409);
    expect(refused.body.error.code).toBe('NAMES_NOT_REVIEWED');

    expect((await approve(g.players[4]!.id)).body.allApproved).toBe(true);
    expect((await start()).status).toBe(200);

    // From PLAYING on names are locked.
    const locked = await rename(g.players[0]!.id, 'Too Late');
    expect(locked.status).toBe(409);
    expect(locked.body.error.code).toBe('INVALID_PHASE');
    expect((await w.repos.players(g.ref).get(g.players[0]!.id))?.fullName).toBe(NAMES[0]);
  });

  it.each(['RESULT_PENDING', 'RESULTS', 'DISCARDED', 'CLOSED'] as const)('returns 409 INVALID_PHASE in %s', async (phase) => {
    const g = await game(NAMES.slice(0, 1));
    await w.repos.sessions(EVENT_ID).update(g.sessionId, { phase });
    const res = await approve(g.players[0]!.id);
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('INVALID_PHASE');
  });

  it('can review while the treasure is being reviewed or ready, before everyone has joined', async () => {
    const g = await game(NAMES.slice(0, 2));
    for (const [i, phase] of (['TREASURE_REVIEW', 'READY'] as const).entries()) {
      await w.repos.sessions(EVENT_ID).update(g.sessionId, { phase });
      expect((await approve(g.players[i]!.id)).body.allApproved).toBe(false);
    }
    await settle();
    expect(reveals(g.screen)).toEqual([]);

    // The late joiner starts as PENDING, so the reveal waits for them too.
    await join(g.codes[2]!, 'Late Comer', 'ENTRY-LATE');
    expect((await dashboard()).slots[2].player.nameReview).toBe('PENDING');
  });

  it('five approvals at once all succeed and reveal exactly once', async () => {
    const g = await game();
    const results = await Promise.all(g.players.map((p) => approve(p.id)));
    expect(results.map((r) => r.status)).toEqual(Array(5).fill(200));
    expect(results.filter((r) => r.body.allApproved)).toHaveLength(1);
    await waitForReveals(g.screen, 1);
    await settle();
    expect(reveals(g.screen)).toHaveLength(1);
  });

  it('refuses unknown players, bad bodies, missing tokens and a failed event close, changing nothing', async () => {
    const g = await game(NAMES.slice(0, 1));
    const id = g.players[0]!.id;

    for (const unknown of ['ply_nobody', '__x__', 'a%2Fb']) {
      const res = await approve(unknown);
      expect(res.status, unknown).toBe(404);
      expect(res.body.error.code).toBe('NOT_FOUND');
    }
    const blank = await rename(id, '   ');
    expect([blank.status, blank.body.error.code]).toEqual([422, 'NAME_REQUIRED']);
    expect((await rename(id, 'x'.repeat(81))).status).toBe(400);
    expect((await review(id, { decision: 'MAYBE' })).status).toBe(400);

    const path = `/api/controller/players/${id}/name-review`;
    expect((await request(w.app).post(path).send({ decision: 'APPROVED' })).status).toBe(401);
    const asPlayer = await request(w.app).post(path).set('Authorization', `Bearer ${g.players[0]!.token}`).send({ decision: 'APPROVED' });
    expect(asPlayer.status).toBe(401);

    await w.repos.eventStatus.set({ status: 'CLOSING_FAILED', closedAt: null, failure: { stage: 'STORAGE', code: 'DELETE_FAILED', remaining: 1 } });
    const blocked = await approve(id);
    expect([blocked.status, blocked.body.error.code]).toEqual([409, 'EVENT_CLOSING_FAILED']);

    expect(await w.repos.players(g.ref).get(id)).toMatchObject({ fullName: NAMES[0], nameReview: 'PENDING' });
    expect((await w.repos.auditEvents(EVENT_ID).list()).filter((e) => e.data.action.startsWith('NAME_'))).toEqual([]);
  });
});
