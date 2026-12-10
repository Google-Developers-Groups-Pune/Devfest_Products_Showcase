import { pino } from 'pino';
import request from 'supertest';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { createFakeAgents } from '../../src/agents/fakes/index.js';
import { AgentHealthService } from '../../src/agents/health.js';
import { createApp } from '../../src/app.js';
import { hashPassword } from '../../src/auth/passwords.js';
import { JOIN_TOKEN_TTL_SECONDS, TokenService } from '../../src/auth/tokens.js';
import { FakeClock } from '../../src/core/clock.js';
import { firestoreJoinStore } from '../../src/data/join-store.js';
import { createRepositories, type Repositories } from '../../src/data/repositories/index.js';
import { firestoreSessionStore } from '../../src/data/session-store.js';
import { firestoreControllerAuthStore } from '../../src/services/auth-stores.js';
import { ControllerAuthService } from '../../src/services/controller-auth.js';
import { JoinService } from '../../src/services/join.js';
import { SessionService } from '../../src/services/sessions.js';
import { TEST_JWT_SECRET } from '../fixtures/auth.js';
import { describeWithEmulator, isolatedFirestore } from '../fixtures/firestore.js';

/**
 * End-to-end API tests for BE-10 (API 20): the Controller opens a session over HTTP with a
 * real login, then a phone checks a join code. Real Firestore (emulator), one empty database
 * per test.
 */

const PASSWORD = 'correct horse battery staple';

interface World {
  close: () => Promise<void>;
  repos: Repositories;
  clock: FakeClock;
  tokens: TokenService;
  app: ReturnType<typeof createApp>;
  controller: string;
}

async function world(): Promise<World> {
  const { db, close } = isolatedFirestore();
  const clock = new FakeClock('2026-12-05T09:00:00.000Z');
  const repos = createRepositories(db, clock);
  const tokens = new TokenService(TEST_JWT_SECRET, clock);
  const logger = pino({ level: 'silent' });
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
    join: new JoinService({ store: firestoreJoinStore(repos), tokens, logger }),
  });
  const login = await request(app).post('/api/controller/auth/login').send({ username: 'controller', password: PASSWORD });
  return { close, repos, clock, tokens, app, controller: `Bearer ${login.body.token as string}` };
}

let w: World;
const checkCode = (body?: unknown) => {
  const req = request(w.app).post('/api/player/join/code');
  return body === undefined ? req : req.send(body as object);
};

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

/** A two-digit code that no slot has. */
const unusedCode = (codes: string[]) => ['10', '11', '12', '13', '14', '15'].find((c) => !codes.includes(c))!;

describeWithEmulator('BE-10 join code check (API 20), end to end (emulator)', { timeout: 30_000 }, () => {
  beforeEach(async () => {
    w = await world();
  });

  afterEach(async () => {
    await w.close();
  });

  it('a valid unclaimed code returns a 5-minute join token for that slot', async () => {
    const { sessionId, eventId, codes } = await openSession(5);
    const res = await checkCode({ code: codes[2] });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      joinToken: expect.any(String),
      expiresAt: new Date(w.clock.now().getTime() + JOIN_TOKEN_TTL_SECONDS * 1000).toISOString(),
      slot: { slotNumber: 3, capacity: 5, shape: 'YELLOW_DIAMOND' },
    });
    expect(JOIN_TOKEN_TTL_SECONDS).toBe(300);
    await expect(w.tokens.verifyJoin(res.body.joinToken as string)).resolves.toMatchObject({ eventId, sessionId, slotNumber: 3 });
  });

  it('the join token stops working after 5 minutes', async () => {
    const { codes } = await openSession();
    const { body } = await checkCode({ code: codes[0] });
    w.clock.advance(JOIN_TOKEN_TTL_SECONDS * 1000 + 1000);
    await expect(w.tokens.verifyJoin(body.joinToken as string)).rejects.toThrow();
  });

  it('only validates: the slot is not claimed, so the same code works again', async () => {
    const { sessionId, eventId, codes } = await openSession();
    expect((await checkCode({ code: codes[0] })).status).toBe(200);
    expect((await checkCode({ code: codes[0] })).status).toBe(200);
    expect((await w.repos.slots({ eventId, sessionId }).get(1))?.claimed).toBe(false);
  });

  it('accepts spaces around the code', async () => {
    const { codes } = await openSession();
    expect((await checkCode({ code: ` ${codes[1]} ` })).body.slot.slotNumber).toBe(2);
  });

  it.each([
    ['a wrong code', (codes: string[]) => ({ code: unusedCode(codes) })],
    ['letters', () => ({ code: 'ab' })],
    ['three digits', () => ({ code: '123' })],
    ['a number, not text', () => ({ code: 12 })],
    ['no code', () => ({})],
  ])('404 CODE_INVALID for %s, and nothing changes', async (_label, body) => {
    const { sessionId, eventId, codes } = await openSession();
    const res = await checkCode(body(codes));
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('CODE_INVALID');
    expect((await w.repos.slots({ eventId, sessionId }).list()).every((s) => !s.data.claimed)).toBe(true);
  });

  it('unlimited retries: many wrong codes, then the right one still works', async () => {
    const { codes } = await openSession();
    for (let i = 0; i < 20; i++) expect((await checkCode({ code: unusedCode(codes) })).status).toBe(404);
    expect((await checkCode({ code: codes[0] })).status).toBe(200);
  });

  it('409 CODE_ALREADY_CLAIMED for a claimed slot', async () => {
    const { sessionId, eventId, codes } = await openSession();
    await w.repos.slots({ eventId, sessionId }).update(1, { claimed: true, playerId: 'ply_1' });
    const res = await checkCode({ code: codes[0] });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('CODE_ALREADY_CLAIMED');
    expect((await checkCode({ code: codes[1] })).status).toBe(200);
  });

  it('409 NO_ACTIVE_SESSION before any session is open', async () => {
    const res = await checkCode({ code: '42' });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('NO_ACTIVE_SESSION');
  });

  it.each(['JOINING', 'TREASURE_REVIEW', 'READY'] as const)('works while the session is %s', async (phase) => {
    const { sessionId, eventId, codes } = await openSession();
    await w.repos.sessions(eventId).update(sessionId, { phase });
    expect((await checkCode({ code: codes[0] })).status).toBe(200);
  });

  it.each(['PLAYING', 'RESULT_PENDING', 'RESULTS', 'DISCARDED', 'CLOSED'] as const)(
    '409 NO_ACTIVE_SESSION once the session is %s, even with its old code',
    async (phase) => {
      const { sessionId, eventId, codes } = await openSession();
      await w.repos.sessions(eventId).update(sessionId, { phase });
      const res = await checkCode({ code: codes[0] });
      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('NO_ACTIVE_SESSION');
    },
  );

  it('a code from a closed session does not work in the next one', async () => {
    const first = await openSession();
    await w.repos.sessions(first.eventId).update(first.sessionId, { phase: 'CLOSED' });
    const second = await openSession();
    const stale = first.codes.find((c) => !second.codes.includes(c));
    if (stale) expect((await checkCode({ code: stale })).body.error.code).toBe('CODE_INVALID');
    expect((await checkCode({ code: second.codes[0] })).body.slot.slotNumber).toBe(1);
  });

  it('needs no token, and answers with only the token and the slot', async () => {
    const { codes } = await openSession();
    const res = await checkCode({ code: codes[0] });
    expect(res.status).toBe(200);
    expect(Object.keys(res.body).sort()).toEqual(['expiresAt', 'joinToken', 'slot']);
  });
});
