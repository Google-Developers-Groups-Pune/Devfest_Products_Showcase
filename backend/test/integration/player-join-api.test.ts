import { pino } from 'pino';
import request from 'supertest';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { createFakeAgents } from '../../src/agents/fakes/index.js';
import { AgentHealthService } from '../../src/agents/health.js';
import { createApp } from '../../src/app.js';
import { hashPassword } from '../../src/auth/passwords.js';
import { JOIN_TOKEN_TTL_SECONDS, TokenService } from '../../src/auth/tokens.js';
import { FakeClock } from '../../src/core/clock.js';
import { entranceIdDocId } from '../../src/data/ids.js';
import { firestoreJoinStore } from '../../src/data/join-store.js';
import { createRepositories, type Repositories } from '../../src/data/repositories/index.js';
import { firestoreSessionStore } from '../../src/data/session-store.js';
import { requireJoinToken } from '../../src/http/middleware/auth.js';
import { firestoreControllerAuthStore, firestorePlayerAuthStore } from '../../src/services/auth-stores.js';
import { ControllerAuthService } from '../../src/services/controller-auth.js';
import { JoinService } from '../../src/services/join.js';
import { PlayerAuthService } from '../../src/services/player-auth.js';
import { SessionService } from '../../src/services/sessions.js';
import { TEST_JWT_SECRET } from '../fixtures/auth.js';
import { describeWithEmulator, isolatedFirestore } from '../fixtures/firestore.js';

/**
 * End-to-end API tests for BE-11 (API 21): the Controller opens a session over HTTP with a
 * real login, a phone checks its code (API 20), then joins with a name and entrance ID.
 * Real Firestore (emulator), one empty database per test.
 */

const PASSWORD = 'correct horse battery staple';

interface Sent {
  to: 'controller' | 'display' | 'players';
  event: string;
  payload: unknown;
  sessionId?: string;
}

interface World {
  close: () => Promise<void>;
  repos: Repositories;
  clock: FakeClock;
  tokens: TokenService;
  playerAuth: PlayerAuthService;
  app: ReturnType<typeof createApp>;
  controller: string;
  sent: Sent[];
}

async function world(): Promise<World> {
  const { db, close } = isolatedFirestore();
  const clock = new FakeClock('2026-12-05T09:00:00.000Z');
  const repos = createRepositories(db, clock);
  const tokens = new TokenService(TEST_JWT_SECRET, clock);
  const logger = pino({ level: 'silent' });
  const playerAuth = new PlayerAuthService(firestorePlayerAuthStore(repos), tokens);
  const sent: Sent[] = [];
  await repos.controllers.create('ctl_1', { username: 'controller', passwordHash: await hashPassword(PASSWORD), activeTokenId: null });
  const app = createApp({
    clock,
    logger,
    corsOrigins: [],
    controllerAuth: new ControllerAuthService(firestoreControllerAuthStore(repos), tokens, {
      signedInElsewhere: () => undefined,
      loggedOut: () => undefined,
    }),
    agentHealth: new AgentHealthService(createFakeAgents(), clock),
    sessions: new SessionService({ store: firestoreSessionStore(repos), clock, logger }),
    join: new JoinService({
      store: firestoreJoinStore(repos),
      tokens,
      logger,
      emit: {
        toController: (event, payload) => void sent.push({ to: 'controller', event, payload }),
        toDisplay: (event, payload) => void sent.push({ to: 'display', event, payload }),
        toPlayers: (sessionId, event, payload) => void sent.push({ to: 'players', event, payload, sessionId }),
      },
    }),
    requireJoinToken: requireJoinToken(playerAuth),
  });
  const login = await request(app).post('/api/controller/auth/login').send({ username: 'controller', password: PASSWORD });
  return { close, repos, clock, tokens, playerAuth, app, controller: `Bearer ${login.body.token as string}`, sent };
}

let w: World;

/** Opens a session over HTTP. Returns its ID, event ID and slot codes in slot order. */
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

/** API 20: a join token for this code. */
async function joinToken(code: string): Promise<string> {
  const res = await request(w.app).post('/api/player/join/code').send({ code });
  expect(res.status).toBe(200);
  return res.body.joinToken as string;
}

const join = (token: string | undefined, body: object) => {
  const req = request(w.app).post('/api/player/join');
  return (token === undefined ? req : req.set('Authorization', `Bearer ${token}`)).send(body);
};

/** Code check then join, for slot `slot` (1-based). */
async function joinSlot(codes: string[], slot: number, fullName: string, entranceId: string) {
  return join(await joinToken(codes[slot - 1]!), { fullName, entranceId });
}

describeWithEmulator('BE-11 player join (API 21), end to end (emulator)', { timeout: 30_000 }, () => {
  beforeEach(async () => {
    w = await world();
  });

  afterEach(async () => {
    await w.close();
  });

  it('201 with a working player token and the player in LOBBY', async () => {
    const { eventId, sessionId, codes } = await openSession(5);
    const res = await joinSlot(codes, 3, 'Aman Sharma', 'DF-2026-0007');
    expect(res.status).toBe(201);
    expect(res.body).toEqual({
      playerToken: expect.any(String),
      player: { id: expect.stringMatching(/^ply_/), slotNumber: 3, label: 'Aman', shape: 'YELLOW_DIAMOND', state: 'LOBBY' },
    });
    // The token passes the BE-05 player check, so the phone can open its socket.
    await expect(w.playerAuth.authenticate(res.body.playerToken as string)).resolves.toMatchObject({
      eventId,
      sessionId,
      playerId: res.body.player.id,
    });
  });

  it('slot claim, player and entrance ID are all written; name and ID stored as entered (D3)', async () => {
    const { eventId, sessionId, codes } = await openSession();
    const res = await joinSlot(codes, 2, '  Aman Sharma ', ' DF-2026-0007 ');
    const playerId = res.body.player.id as string;
    const ref = { eventId, sessionId };

    expect(await w.repos.slots(ref).get(2)).toMatchObject({ claimed: true, playerId });
    const player = await w.repos.players(ref).get(playerId);
    expect(player).toEqual({
      sessionId,
      fullName: 'Aman Sharma',
      firstName: 'Aman',
      entranceId: ' DF-2026-0007 ',
      slotNumber: 2,
      state: 'LOBBY',
      connection: 'DISCONNECTED',
      activeTokenId: expect.any(String),
      nameReview: 'PENDING',
    });
    expect(await w.repos.entranceIds(eventId).get('df-2026-0007')).toEqual({
      entranceId: ' DF-2026-0007 ',
      sessionId,
      playerId,
      status: 'RESERVED',
    });
  });

  it('the join shows up on the Controller dashboard', async () => {
    const { codes } = await openSession();
    await joinSlot(codes, 1, 'Aman Sharma', 'A-1');
    const active = await request(w.app).get('/api/controller/sessions/active').set('Authorization', w.controller);
    expect(active.body.session.joinedCount).toBe(1);
    expect(active.body.slots[0].player).toMatchObject({ label: 'Aman', fullName: 'Aman Sharma', entranceId: 'A-1', nameReview: 'PENDING' });
  });

  it('player:joined: the Controller gets the full list, display and phones get the count only', async () => {
    const { sessionId, codes } = await openSession(4);
    await joinSlot(codes, 1, 'Aman Sharma', 'A-1');
    w.sent.length = 0;
    await joinSlot(codes, 3, 'Isha Patil', 'B-2');

    expect(w.sent).toEqual([
      {
        to: 'controller',
        event: 'player:joined',
        payload: {
          joinedCount: 2,
          capacity: 4,
          players: [
            { slotNumber: 1, label: 'Aman', shape: 'BLUE_CIRCLE', connection: 'DISCONNECTED', state: 'LOBBY', fullName: 'Aman Sharma', entranceId: 'A-1' },
            { slotNumber: 3, label: 'Isha', shape: 'YELLOW_DIAMOND', connection: 'DISCONNECTED', state: 'LOBBY', fullName: 'Isha Patil', entranceId: 'B-2' },
          ],
        },
      },
      { to: 'display', event: 'player:joined', payload: { joinedCount: 2, capacity: 4 } },
      { to: 'players', event: 'player:joined', payload: { joinedCount: 2, capacity: 4 }, sessionId },
    ]);
  });

  it('QE: two Meeras are BOTH relabelled, in the database and in player:joined', async () => {
    const { eventId, sessionId, codes } = await openSession();
    const first = await joinSlot(codes, 2, 'Meera Rao', 'M-1');
    expect(first.body.player.label).toBe('Meera');
    w.sent.length = 0;
    const second = await joinSlot(codes, 5, 'Meera Joshi', 'M-2');
    expect(second.body.player.label).toBe('Meera (Player 5)');

    const ref = { eventId, sessionId };
    expect((await w.repos.players(ref).get(first.body.player.id as string))?.firstName).toBe('Meera (Player 2)');
    const controller = w.sent.find((s) => s.to === 'controller')?.payload as { players: Array<{ label: string }> };
    expect(controller.players.map((p) => p.label)).toEqual(['Meera (Player 2)', 'Meera (Player 5)']);
  });

  it('duplicate full names are allowed', async () => {
    const { codes } = await openSession();
    expect((await joinSlot(codes, 1, 'Isha Patil', 'I-1')).status).toBe(201);
    const res = await joinSlot(codes, 2, 'Isha Patil', 'I-2');
    expect(res.status).toBe(201);
    expect(res.body.player.label).toBe('Isha (Player 2)');
  });

  it.each([
    ['no name', { entranceId: 'A-1' }, 422, 'NAME_REQUIRED'],
    ['a blank name', { fullName: '   ', entranceId: 'A-1' }, 422, 'NAME_REQUIRED'],
    ['no entrance ID', { fullName: 'Aman Sharma' }, 422, 'ENTRANCE_ID_REQUIRED'],
    ['a blank entrance ID', { fullName: 'Aman Sharma', entranceId: '  ' }, 422, 'ENTRANCE_ID_REQUIRED'],
    ['a name over 80 characters', { fullName: 'A'.repeat(81), entranceId: 'A-1' }, 400, 'BAD_REQUEST'],
    ['an entrance ID over 128 characters', { fullName: 'Aman', entranceId: 'x'.repeat(129) }, 400, 'BAD_REQUEST'],
    ['a name that is not text', { fullName: 42, entranceId: 'A-1' }, 400, 'BAD_REQUEST'],
    ['an entrance ID that is not text', { fullName: 'Aman', entranceId: ['A-1'] }, 400, 'BAD_REQUEST'],
  ])('%s: %i %s, and nothing is written', async (_label, body, status, code) => {
    const { eventId, sessionId, codes } = await openSession();
    const res = await join(await joinToken(codes[0]!), body);
    expect(res.status).toBe(status);
    expect(res.body.error.code).toBe(code);
    expect(await w.repos.players({ eventId, sessionId }).list()).toEqual([]);
    expect((await w.repos.slots({ eventId, sessionId }).get(1))?.claimed).toBe(false);
  });

  it('exactly 80 and 128 characters are accepted; any characters are allowed in the ID (D12)', async () => {
    const { codes } = await openSession();
    const res = await joinSlot(codes, 1, 'A'.repeat(80), `${'é/#?'.repeat(31)}😀😀😀😀`);
    expect(res.status).toBe(201);
  });

  it('409 ENTRANCE_ID_IN_SESSION for an ID already in this session, ignoring case and spaces', async () => {
    const { eventId, sessionId, codes } = await openSession();
    await joinSlot(codes, 1, 'Aman Sharma', 'abc-123');
    const res = await joinSlot(codes, 2, 'Isha Patil', '  ABC-123 ');
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('ENTRANCE_ID_IN_SESSION');
    expect((await w.repos.slots({ eventId, sessionId }).get(2))?.claimed).toBe(false);
    expect(await w.repos.players({ eventId, sessionId }).list()).toHaveLength(1);
  });

  it('409 ENTRANCE_ID_USED for an ID marked USED earlier in the day', async () => {
    const { eventId, sessionId, codes } = await openSession();
    await w.repos.entranceIds(eventId).reserve({ entranceId: 'DF-9', sessionId: 'ses_old', playerId: 'ply_old' });
    await w.repos.entranceIds(eventId).markUsed('DF-9');
    const res = await joinSlot(codes, 1, 'Aman Sharma', 'df-9');
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('ENTRANCE_ID_USED');
    expect(await w.repos.players({ eventId, sessionId }).list()).toEqual([]);
  });

  it('an ID left RESERVED by an ended session is free again', async () => {
    const first = await openSession();
    await joinSlot(first.codes, 1, 'Aman Sharma', 'A-1');
    await w.repos.sessions(first.eventId).update(first.sessionId, { phase: 'DISCARDED' });
    const second = await openSession();
    const res = await joinSlot(second.codes, 1, 'Aman Sharma', 'A-1');
    expect(res.status).toBe(201);
    expect(await w.repos.entranceIds(second.eventId).get('a-1')).toMatchObject({ sessionId: second.sessionId, status: 'RESERVED' });
  });

  it('409 CODE_ALREADY_CLAIMED when the same join token is used twice', async () => {
    const { codes } = await openSession();
    const token = await joinToken(codes[0]!);
    expect((await join(token, { fullName: 'Aman Sharma', entranceId: 'A-1' })).status).toBe(201);
    const again = await join(token, { fullName: 'Isha Patil', entranceId: 'B-2' });
    expect(again.status).toBe(409);
    expect(again.body.error.code).toBe('CODE_ALREADY_CLAIMED');
  });

  it('409 CODE_ALREADY_CLAIMED when two phones checked the same code and both join', async () => {
    const { eventId, sessionId, codes } = await openSession();
    const [a, b] = [await joinToken(codes[0]!), await joinToken(codes[0]!)];
    const results = await Promise.all([
      join(a, { fullName: 'Aman Sharma', entranceId: 'A-1' }),
      join(b, { fullName: 'Isha Patil', entranceId: 'B-2' }),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
    expect(results.find((r) => r.status === 409)?.body.error.code).toBe('CODE_ALREADY_CLAIMED');
    expect(await w.repos.players({ eventId, sessionId }).list()).toHaveLength(1);
  });

  it('QE: two joins with the same ID at the same moment, exactly one succeeds', async () => {
    const { eventId, sessionId, codes } = await openSession();
    const [a, b] = [await joinToken(codes[0]!), await joinToken(codes[1]!)];
    const results = await Promise.all([
      join(a, { fullName: 'Aman Sharma', entranceId: 'SAME-1' }),
      join(b, { fullName: 'Isha Patil', entranceId: 'same-1' }),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
    expect(results.find((r) => r.status === 409)?.body.error.code).toBe('ENTRANCE_ID_IN_SESSION');
    expect(await w.repos.players({ eventId, sessionId }).list()).toHaveLength(1);
    const claimed = (await w.repos.slots({ eventId, sessionId }).list()).filter((s) => s.data.claimed);
    expect(claimed).toHaveLength(1);
  });

  it('two Meeras joining at the same moment are both relabelled', async () => {
    const { eventId, sessionId, codes } = await openSession();
    const [a, b] = [await joinToken(codes[1]!), await joinToken(codes[4]!)];
    const results = await Promise.all([
      join(a, { fullName: 'Meera Rao', entranceId: 'M-1' }),
      join(b, { fullName: 'Meera Joshi', entranceId: 'M-2' }),
    ]);
    expect(results.map((r) => r.status)).toEqual([201, 201]);
    const labels = (await w.repos.players({ eventId, sessionId }).list()).map((p) => p.data.firstName).sort();
    expect(labels).toEqual(['Meera (Player 2)', 'Meera (Player 5)']);
  });

  it('a full session: every slot joins and the count reaches capacity', async () => {
    const { eventId, sessionId, codes } = await openSession(5);
    for (let slot = 1; slot <= 5; slot++) {
      expect((await joinSlot(codes, slot, `Player${slot} Test`, `ID-${slot}`)).status).toBe(201);
    }
    expect(await w.repos.players({ eventId, sessionId }).list()).toHaveLength(5);
    const last = w.sent.filter((s) => s.to === 'display').at(-1)?.payload;
    expect(last).toEqual({ joinedCount: 5, capacity: 5 });
  });

  it('401 JOIN_TOKEN_EXPIRED with no token, a bad token, or after 5 minutes', async () => {
    const { codes } = await openSession();
    const token = await joinToken(codes[0]!);
    const body = { fullName: 'Aman Sharma', entranceId: 'A-1' };
    for (const res of [await join(undefined, body), await join('not-a-token', body)]) {
      expect(res.status).toBe(401);
      expect(res.body.error.code).toBe('JOIN_TOKEN_EXPIRED');
    }
    w.clock.advance(JOIN_TOKEN_TTL_SECONDS * 1000 + 1000);
    const late = await join(token, body);
    expect(late.status).toBe(401);
    expect(late.body.error.code).toBe('JOIN_TOKEN_EXPIRED');
  });

  it('a player token is not a join token', async () => {
    const { codes } = await openSession();
    const joined = await joinSlot(codes, 1, 'Aman Sharma', 'A-1');
    const res = await join(joined.body.playerToken as string, { fullName: 'Isha Patil', entranceId: 'B-2' });
    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('JOIN_TOKEN_EXPIRED');
  });

  it.each(['PLAYING', 'RESULT_PENDING', 'RESULTS', 'CLOSED', 'DISCARDED'] as const)(
    '409 NO_ACTIVE_SESSION once the session is %s, and nothing is written',
    async (phase) => {
      const { eventId, sessionId, codes } = await openSession();
      const token = await joinToken(codes[0]!);
      await w.repos.sessions(eventId).update(sessionId, { phase });
      const res = await join(token, { fullName: 'Aman Sharma', entranceId: 'A-1' });
      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('NO_ACTIVE_SESSION');
      expect(await w.repos.players({ eventId, sessionId }).list()).toEqual([]);
      expect(await w.repos.entranceIds(eventId).get('a-1')).toBeUndefined();
    },
  );

  it('players may still join while the treasure is reviewed (TREASURE_REVIEW, READY)', async () => {
    const { eventId, sessionId, codes } = await openSession();
    await w.repos.sessions(eventId).update(sessionId, { phase: 'TREASURE_REVIEW' });
    expect((await joinSlot(codes, 1, 'Aman Sharma', 'A-1')).status).toBe(201);
    await w.repos.sessions(eventId).update(sessionId, { phase: 'READY' });
    expect((await joinSlot(codes, 2, 'Isha Patil', 'B-2')).status).toBe(201);
  });

  it('409 NO_ACTIVE_SESSION once the event day is closing', async () => {
    const { eventId, codes } = await openSession();
    const token = await joinToken(codes[0]!);
    await w.repos.events.update(eventId, { status: 'CLOSING' });
    const res = await join(token, { fullName: 'Aman Sharma', entranceId: 'A-1' });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('NO_ACTIVE_SESSION');
  });

  it('the slot comes from the token: a slotNumber or playerId in the body is ignored', async () => {
    const { codes } = await openSession();
    const res = await join(await joinToken(codes[1]!), {
      fullName: 'Aman Sharma',
      entranceId: 'A-1',
      slotNumber: 5,
      playerId: 'ply_mine',
    });
    expect(res.status).toBe(201);
    expect(res.body.player.slotNumber).toBe(2);
    expect(res.body.player.id).not.toBe('ply_mine');
  });

  it('the entrance ID doc ID is the hash of the trimmed, lower-cased ID', async () => {
    const { eventId, codes } = await openSession();
    await joinSlot(codes, 1, 'Aman Sharma', ' AbC ');
    const doc = await w.repos.entranceIds(eventId).ref('abc').get();
    expect(doc.id).toBe(entranceIdDocId('abc'));
    expect(doc.exists).toBe(true);
  });
});
