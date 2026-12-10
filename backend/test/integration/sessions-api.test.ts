import { pino } from 'pino';
import request from 'supertest';
import { Timestamp, type Firestore } from 'firebase-admin/firestore';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createFakeAgents } from '../../src/agents/fakes/index.js';
import { AgentHealthService } from '../../src/agents/health.js';
import { createApp } from '../../src/app.js';
import { hashPassword } from '../../src/auth/passwords.js';
import { TokenService } from '../../src/auth/tokens.js';
import { FakeClock } from '../../src/core/clock.js';
import { createRepositories, type Repositories } from '../../src/data/repositories/index.js';
import { firestoreSessionStore } from '../../src/data/session-store.js';
import type { SessionDoc } from '../../src/data/types.js';
import { firestoreControllerAuthStore } from '../../src/services/auth-stores.js';
import { ControllerAuthService } from '../../src/services/controller-auth.js';
import { SessionService } from '../../src/services/sessions.js';
import { TEST_JWT_SECRET } from '../fixtures/auth.js';
import { describeWithEmulator, isolatedFirestore } from '../fixtures/firestore.js';

/**
 * End-to-end API tests for BE-08 (APIs 4 and 5): real HTTP routes, real Controller login
 * (BE-05) and real Firestore (emulator). Each test gets an empty database of its own.
 */

const PASSWORD = 'correct horse battery staple';

interface World {
  db: Firestore;
  close: () => Promise<void>;
  repos: Repositories;
  clock: FakeClock;
  app: ReturnType<typeof createApp>;
  emitted: Array<{ to: string; event: string; payload: unknown }>;
  token: string;
}

async function world(): Promise<World> {
  const { db, close } = isolatedFirestore();
  const clock = new FakeClock('2026-12-05T09:00:00.000Z');
  const repos = createRepositories(db, clock);
  await repos.controllers.create('ctl_1', {
    username: 'controller',
    passwordHash: await hashPassword(PASSWORD),
    activeTokenId: null,
  });
  const emitted: World['emitted'] = [];
  const controllerAuth = new ControllerAuthService(firestoreControllerAuthStore(repos), new TokenService(TEST_JWT_SECRET, clock), {
    signedInElsewhere: () => undefined,
    loggedOut: () => undefined,
  });
  const sessions = new SessionService({
    store: firestoreSessionStore(repos),
    clock,
    logger: pino({ level: 'silent' }),
    emit: {
      toController: (event, payload) => void emitted.push({ to: 'controller', event, payload }),
      toDisplay: (event, payload) => void emitted.push({ to: 'display', event, payload }),
      toAll: (sessionId, event, payload) => void emitted.push({ to: `all:${sessionId}`, event, payload }),
      disconnectSession: (sessionId) => void emitted.push({ to: `all:${sessionId}`, event: 'disconnect', payload: null }),
    },
  });
  const app = createApp({
    clock,
    logger: pino({ level: 'silent' }),
    corsOrigins: [],
    controllerAuth,
    agentHealth: new AgentHealthService(createFakeAgents(), clock),
    sessions,
  });
  const login = await request(app).post('/api/controller/auth/login').send({ username: 'controller', password: PASSWORD });
  expect(login.status).toBe(200);
  return { db, close, repos, clock, app, emitted, token: login.body.token as string };
}

let w: World;
const open = (body: object) =>
  request(w.app).post('/api/controller/sessions').set('Authorization', `Bearer ${w.token}`).send(body);
const active = () => request(w.app).get('/api/controller/sessions/active').set('Authorization', `Bearer ${w.token}`);

async function setPhase(sessionId: string, phase: 'CLOSED' | 'DISCARDED' | 'RESULTS'): Promise<void> {
  const eventId = (await active()).body.eventDay.id as string;
  await w.repos.sessions(eventId).update(sessionId, { phase });
}

describeWithEmulator('BE-08 sessions API, end to end (emulator)', { timeout: 30_000 }, () => {
  beforeEach(async () => {
    w = await world();
  });

  afterEach(async () => {
    await w.close();
  });

  it('before any session: session is null, eventDay is OPEN with no winners', async () => {
    const res = await active();
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      serverNow: '2026-12-05T09:00:00.000Z',
      eventDay: {
        id: null,
        status: 'OPEN',
        confirmedCount: 0,
        csvExportedAt: null,
        csvUpToDate: false,
        lastSettings: null,
        winners: [],
      },
      session: null,
      slots: [],
      treasure: null,
      round: null,
      audit: [],
    });
  });

  it('QE: opens a 5-player session with 5 unique 2-digit codes and fixed shapes', async () => {
    const res = await open({ capacity: 5, roundDurationSeconds: 90 });
    expect(res.status).toBe(201);
    expect(res.body.session).toEqual({
      id: expect.stringMatching(/^ses_/),
      phase: 'JOINING',
      capacity: 5,
      roundDurationSeconds: 90,
      joinedCount: 0,
      createdAt: '2026-12-05T09:00:00.000Z',
    });
    const slots = res.body.slots as Array<{ slotNumber: number; code: string; shape: string; slotState: string; player: null }>;
    expect(slots.map((s) => s.slotNumber)).toEqual([1, 2, 3, 4, 5]);
    expect(slots.map((s) => s.shape)).toEqual(['BLUE_CIRCLE', 'RED_SQUARE', 'YELLOW_DIAMOND', 'GREEN_PILL', 'GREEN_CIRCLE']);
    expect(new Set(slots.map((s) => s.code)).size).toBe(5);
    for (const slot of slots) {
      expect(slot.code).toMatch(/^[1-9][0-9]$/);
      expect(slot).toMatchObject({ slotState: 'UNJOINED', player: null });
    }
  });

  it('QE: opens a 4-player session, and the default round is 90 seconds', async () => {
    const res = await open({ capacity: 4 });
    expect(res.status).toBe(201);
    expect(res.body.session).toMatchObject({ capacity: 4, roundDurationSeconds: 90 });
    expect(res.body.slots).toHaveLength(4);
  });

  it('QE: a second session while one is open is 409 SESSION_ALREADY_ACTIVE', async () => {
    expect((await open({ capacity: 5 })).status).toBe(201);
    const second = await open({ capacity: 4 });
    expect(second.status).toBe(409);
    expect(second.body.error.code).toBe('SESSION_ALREADY_ACTIVE');
  });

  it('only one of two opens at the same moment succeeds', async () => {
    const results = await Promise.all([open({ capacity: 5 }), open({ capacity: 4 })]);
    expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
  });

  it('a new session can open once the current one is CLOSED or DISCARDED (D34), not while RESULTS', async () => {
    const first = await open({ capacity: 5 });
    await setPhase(first.body.session.id, 'RESULTS');
    expect((await open({ capacity: 5 })).status).toBe(409);

    await setPhase(first.body.session.id, 'DISCARDED');
    const second = await open({ capacity: 4 });
    expect(second.status).toBe(201);

    await setPhase(second.body.session.id, 'CLOSED');
    expect((await open({ capacity: 5 })).status).toBe(201);
  });

  it('every session of the day shares one event day', async () => {
    const first = await open({ capacity: 5 });
    const eventId = (await active()).body.eventDay.id;
    await setPhase(first.body.session.id, 'CLOSED');
    await open({ capacity: 4 });
    expect((await active()).body.eventDay.id).toBe(eventId);
    expect(await w.repos.events.list()).toHaveLength(1);
  });

  it.each([
    [{ capacity: 6 }],
    [{ capacity: 3 }],
    [{}],
    [{ capacity: '5' }],
    [{ capacity: 5, roundDurationSeconds: 0 }],
    [{ capacity: 5, roundDurationSeconds: -10 }],
    [{ capacity: 5, roundDurationSeconds: 1.5 }],
  ])('QE: %j is 422 VALIDATION_FAILED and opens nothing', async (body) => {
    const res = await open(body);
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe('VALIDATION_FAILED');
    expect((await active()).body.session).toBeNull();
  });

  it('a long round is fine: there is no maximum', async () => {
    expect((await open({ capacity: 5, roundDurationSeconds: 3600 })).status).toBe(201);
  });

  it('after the event day is closed: 409 EVENT_CLOSED', async () => {
    await w.repos.eventStatus.set({ status: 'CLOSED', closedAt: Timestamp.fromDate(w.clock.now()), failure: null });
    const res = await open({ capacity: 5 });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('EVENT_CLOSED');
    expect((await active()).body.eventDay).toMatchObject({ id: null, status: 'CLOSED' });
  });

  it('while closing has failed: 409 EVENT_CLOSING_FAILED', async () => {
    await w.repos.eventStatus.set({
      status: 'CLOSING_FAILED',
      closedAt: null,
      failure: { stage: 'STORAGE', code: 'DELETE_FAILED', remaining: 3 },
    });
    const res = await open({ capacity: 5 });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('EVENT_CLOSING_FAILED');
  });

  it('needs a Controller token', async () => {
    const noToken = await request(w.app).post('/api/controller/sessions').send({ capacity: 5 });
    expect(noToken.status).toBe(401);
    const noTokenRead = await request(w.app).get('/api/controller/sessions/active');
    expect(noTokenRead.status).toBe(401);
  });

  it('the dashboard shows the open session, its slots, last settings and the audit line', async () => {
    const opened = await open({ capacity: 5, roundDurationSeconds: 120 });
    const res = await active();
    expect(res.status).toBe(200);
    expect(res.body.eventDay).toMatchObject({
      id: expect.stringMatching(/^evt_/),
      status: 'OPEN',
      confirmedCount: 0,
      lastSettings: { capacity: 5, roundDurationSeconds: 120 },
      winners: [],
    });
    expect(res.body.session).toEqual({
      id: opened.body.session.id,
      phase: 'JOINING',
      capacity: 5,
      roundDurationSeconds: 120,
      joinedCount: 0,
    });
    expect(res.body.slots).toEqual(opened.body.slots);
    expect(res.body.treasure).toBeNull();
    expect(res.body.round).toBeNull();
    expect(res.body.audit).toEqual([{ at: '2026-12-05T09:00:00.000Z', summary: 'Session opened - 5 players - 120s round' }]);
  });

  it('a closed session is not shown, but winners stay listed', async () => {
    const opened = await open({ capacity: 5 });
    const eventId = (await active()).body.eventDay.id as string;
    const ref = { eventId, sessionId: opened.body.session.id as string };
    const now = Timestamp.fromDate(w.clock.now());
    await w.repos.players(ref).create('ply_1', {
      sessionId: ref.sessionId,
      fullName: 'Dev Khan',
      firstName: 'Dev',
      entranceId: 'DF-1',
      slotNumber: 1,
      state: 'COMPLETE',
      connection: 'CONNECTED',
      activeTokenId: null,
    });
    await w.repos.rounds(ref).create('rnd_1', {
      sessionId: ref.sessionId,
      candidateId: 'cnd_1',
      roundDurationSeconds: 90,
      roundStartedAt: now,
      roundEndAt: now,
      replacesRoundId: null,
      promptCounter: 0,
    });
    await w.repos.result({ ...ref, roundId: 'rnd_1' }).set({
      roundId: 'rnd_1',
      ranking: [],
      winnerPlayerId: 'ply_1',
      bestScore: 100,
      decidingPromptId: null,
      tieBreak: null,
      confirmation: 'CONFIRMED',
      roundNumber: 1,
      confirmedAt: now,
    });
    await setPhase(ref.sessionId, 'CLOSED');

    const res = await active();
    expect(res.body.session).toBeNull();
    expect(res.body.slots).toEqual([]);
    expect(res.body.eventDay).toMatchObject({ confirmedCount: 1, winners: [{ roundNumber: 1, fullName: 'Dev Khan', score: 100 }] });
  });

  it('shows a joined player with slot state, best score and name review', async () => {
    const opened = await open({ capacity: 4 });
    const eventId = (await active()).body.eventDay.id as string;
    const ref = { eventId, sessionId: opened.body.session.id as string };
    await w.repos.players(ref).create('ply_1', {
      sessionId: ref.sessionId,
      fullName: 'Neha Rao',
      firstName: 'Neha',
      entranceId: 'DF-2026-2802',
      slotNumber: 1,
      state: 'LOBBY',
      connection: 'DISCONNECTED',
      activeTokenId: null,
    });
    await w.repos.slots(ref).update(1, { claimed: true, playerId: 'ply_1' });

    const res = await active();
    expect(res.body.session.joinedCount).toBe(1);
    expect(res.body.slots[0]).toMatchObject({
      slotNumber: 1,
      slotState: 'DISCONNECTED',
      player: {
        id: 'ply_1',
        label: 'Neha',
        fullName: 'Neha Rao',
        entranceId: 'DF-2026-2802',
        connection: 'DISCONNECTED',
        bestScore: null,
        nameReview: 'PENDING',
      },
    });
  });

  it('sends session:opened to the Controller and the display', async () => {
    const opened = await open({ capacity: 5, roundDurationSeconds: 90 });
    const payload = { sessionId: opened.body.session.id, capacity: 5, roundDurationSeconds: 90 };
    expect(w.emitted).toEqual([
      { to: 'controller', event: 'session:opened', payload },
      { to: 'display', event: 'session:opened', payload },
    ]);
  });
});

describeWithEmulator('BE-09 change round duration (API 6), end to end (emulator)', { timeout: 30_000 }, () => {
  beforeEach(async () => {
    w = await world();
  });

  afterEach(async () => {
    await w.close();
  });

  const change = (sessionId: string, body: unknown) =>
    request(w.app).patch(`/api/controller/sessions/${sessionId}/duration`).set('Authorization', `Bearer ${w.token}`).send(body as object);

  async function openOne(): Promise<{ sessionId: string; eventId: string }> {
    const opened = await open({ capacity: 4, roundDurationSeconds: 90 });
    const eventId = (await active()).body.eventDay.id as string;
    return { sessionId: opened.body.session.id as string, eventId };
  }

  it('changes it to 120 and the dashboard reads it back', async () => {
    const { sessionId } = await openOne();
    const res = await change(sessionId, { roundDurationSeconds: 120 });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ session: { id: sessionId, roundDurationSeconds: 120 } });
    expect((await active()).body.session.roundDurationSeconds).toBe(120);
  });

  it('has no maximum', async () => {
    const { sessionId } = await openOne();
    expect((await change(sessionId, { roundDurationSeconds: 36_000 })).status).toBe(200);
  });

  it.each([[0], [-5], [1.5], ['120'], [null]])('422 VALIDATION_FAILED for %s, and nothing changes', async (value) => {
    const { sessionId } = await openOne();
    const res = await change(sessionId, { roundDurationSeconds: value });
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe('VALIDATION_FAILED');
    expect((await active()).body.session.roundDurationSeconds).toBe(90);
  });

  it('422 VALIDATION_FAILED with no body', async () => {
    const { sessionId } = await openOne();
    const res = await request(w.app).patch(`/api/controller/sessions/${sessionId}/duration`).set('Authorization', `Bearer ${w.token}`);
    expect(res.status).toBe(422);
  });

  it('allowed in JOINING, TREASURE_REVIEW and READY', async () => {
    const { sessionId, eventId } = await openOne();
    for (const [phase, seconds] of [['JOINING', 100], ['TREASURE_REVIEW', 110], ['READY', 120]] as const) {
      await w.repos.sessions(eventId).update(sessionId, { phase });
      const res = await change(sessionId, { roundDurationSeconds: seconds });
      expect(res.status, phase).toBe(200);
    }
    expect((await w.repos.sessions(eventId).get(sessionId))?.roundDurationSeconds).toBe(120);
  });

  it.each(['PLAYING', 'RESULT_PENDING', 'RESULTS', 'DISCARDED', 'CLOSED'] as const)('409 INVALID_PHASE in %s: locked at start', async (phase) => {
    const { sessionId, eventId } = await openOne();
    await w.repos.sessions(eventId).update(sessionId, { phase });
    const res = await change(sessionId, { roundDurationSeconds: 120 });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('INVALID_PHASE');
    expect((await w.repos.sessions(eventId).get(sessionId))?.roundDurationSeconds).toBe(90);
  });

  it('updates the round that has not started, so the start uses the new length; a started round is never changed', async () => {
    const { sessionId, eventId } = await openOne();
    const ref = { eventId, sessionId };
    const round = {
      sessionId,
      candidateId: 'cnd_1',
      roundDurationSeconds: 90,
      roundStartedAt: null,
      roundEndAt: null,
      replacesRoundId: null,
      promptCounter: 0,
    };
    await w.repos.rounds(ref).create('rnd_new', round);
    const started = Timestamp.fromDate(w.clock.now());
    await w.repos.rounds(ref).create('rnd_old', { ...round, roundStartedAt: started, roundEndAt: started });
    await w.repos.sessions(eventId).update(sessionId, { phase: 'READY' });

    expect((await change(sessionId, { roundDurationSeconds: 150 })).status).toBe(200);
    expect((await w.repos.rounds(ref).get('rnd_new'))?.roundDurationSeconds).toBe(150);
    expect((await w.repos.rounds(ref).get('rnd_old'))?.roundDurationSeconds).toBe(90);
  });

  it('writes an audit line', async () => {
    const { sessionId } = await openOne();
    w.clock.advance(60_000);
    await change(sessionId, { roundDurationSeconds: 120 });
    expect((await active()).body.audit[0]).toEqual({ at: '2026-12-05T09:01:00.000Z', summary: 'Round length changed - 120s' });
  });

  it('404 NOT_FOUND for an unknown session', async () => {
    await openOne();
    const res = await change('ses_nope', { roundDurationSeconds: 120 });
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('NOT_FOUND');
  });

  it('409 EVENT_CLOSING_FAILED while closing has failed, and EVENT_CLOSED after', async () => {
    const { sessionId } = await openOne();
    await w.repos.eventStatus.set({ status: 'CLOSING_FAILED', closedAt: null, failure: { stage: 'DELETE', code: 'X', remaining: 1 } });
    expect((await change(sessionId, { roundDurationSeconds: 120 })).body.error.code).toBe('EVENT_CLOSING_FAILED');
    await w.repos.eventStatus.set({ status: 'CLOSED', closedAt: null, failure: null });
    expect((await change(sessionId, { roundDurationSeconds: 120 })).body.error.code).toBe('EVENT_CLOSED');
  });

  it('needs a Controller token', async () => {
    const { sessionId } = await openOne();
    const res = await request(w.app).patch(`/api/controller/sessions/${sessionId}/duration`).send({ roundDurationSeconds: 120 });
    expect(res.status).toBe(401);
  });
});

describeWithEmulator('BE-36 close session and next group (APIs 28 and 29), end to end (emulator)', { timeout: 30_000 }, () => {
  beforeEach(async () => {
    w = await world();
  });

  afterEach(async () => {
    await w.close();
  });

  const auth = () => `Bearer ${w.token}`;
  const close = (sessionId: string, body?: object) => {
    const req = request(w.app).post(`/api/controller/sessions/${sessionId}/close`).set('Authorization', auth());
    return body === undefined ? req : req.send(body);
  };
  const nextGroup = (sessionId: string, key?: string) => {
    const req = request(w.app).post(`/api/controller/sessions/${sessionId}/next-group`).set('Authorization', auth());
    return key === undefined ? req : req.set('Idempotency-Key', key);
  };

  /** Opens a session with one joined player holding an entrance ID, then sets its phase. */
  async function sessionIn(phase: SessionDoc['phase'], entrance: 'RESERVED' | 'USED' = 'RESERVED') {
    const opened = await open({ capacity: 4, roundDurationSeconds: 120 });
    const sessionId = opened.body.session.id as string;
    const eventId = (await active()).body.eventDay.id as string;
    const ref = { eventId, sessionId };
    await w.repos.players(ref).create('ply_1', {
      sessionId,
      fullName: 'Neha Rao',
      firstName: 'Neha',
      entranceId: 'DF-2026-0001',
      slotNumber: 1,
      state: 'LOBBY',
      connection: 'CONNECTED',
      activeTokenId: 'tok_1',
    });
    await w.repos.entranceIds(eventId).reserve({ entranceId: 'DF-2026-0001', sessionId, playerId: 'ply_1' });
    if (entrance === 'USED') await w.repos.entranceIds(eventId).markUsed('DF-2026-0001');
    await w.repos.sessions(eventId).update(sessionId, { phase });
    w.emitted.length = 0;
    return { sessionId, eventId, ref };
  }

  describe('close (API 28)', () => {
    it.each([undefined, {}, { reason: '   ' }, { reason: 7 }])('abandon without a reason (%j): 422 REASON_REQUIRED, nothing changes', async (body) => {
      const { sessionId, eventId } = await sessionIn('JOINING');
      const res = await close(sessionId, body);
      expect(res.status).toBe(422);
      expect(res.body.error.code).toBe('REASON_REQUIRED');
      expect((await w.repos.sessions(eventId).get(sessionId))?.phase).toBe('JOINING');
      expect(w.emitted).toEqual([]);
    });

    it.each(['JOINING', 'TREASURE_REVIEW', 'READY'] as const)('abandons from %s: CLOSED, IDs released, tokens revoked, audited', async (phase) => {
      const { sessionId, eventId, ref } = await sessionIn(phase);
      w.clock.advance(60_000);
      const res = await close(sessionId, { reason: ' Only 3 players turned up ' });
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ session: { id: sessionId, phase: 'CLOSED' } });

      const stored = await w.repos.sessions(eventId).get(sessionId);
      expect(stored?.phase).toBe('CLOSED');
      expect(stored?.endedAt?.toDate()).toEqual(w.clock.now());
      expect(await w.repos.entranceIds(eventId).get('DF-2026-0001')).toBeUndefined();
      expect((await w.repos.players(ref).get('ply_1'))?.activeTokenId).toBeNull();
      const audit = (await w.repos.auditEvents(eventId).list()).find((a) => a.data.action === 'SESSION_CLOSED');
      expect(audit?.data).toMatchObject({ summary: 'Session closed', reason: 'Only 3 players turned up', controllerId: 'ctl_1' });
      expect((await active()).body.audit[0]).toEqual({ at: '2026-12-05T09:01:00.000Z', summary: 'Session closed' });
    });

    it('sends session:closed, then disconnects the phones; the reason is never sent', async () => {
      const { sessionId } = await sessionIn('JOINING');
      await close(sessionId, { reason: 'Only 3 players turned up' });
      expect(w.emitted).toEqual([
        { to: `all:${sessionId}`, event: 'session:closed', payload: { sessionId, nextSessionOpened: false } },
        { to: `all:${sessionId}`, event: 'disconnect', payload: null },
      ]);
    });

    it('after an abandon, a new session can open and the same person can join it', async () => {
      const { sessionId, eventId } = await sessionIn('JOINING');
      await close(sessionId, { reason: 'Only 3 players turned up' });
      expect((await open({ capacity: 4, roundDurationSeconds: 90 })).status).toBe(201);
      await w.repos.entranceIds(eventId).reserve({ entranceId: 'DF-2026-0001', sessionId: 'ses_later', playerId: 'ply_9' });
    });

    it('ends a session from RESULTS with no reason; USED entrance IDs stay used', async () => {
      const { sessionId, eventId } = await sessionIn('RESULTS', 'USED');
      const res = await close(sessionId);
      expect(res.status).toBe(200);
      expect((await w.repos.sessions(eventId).get(sessionId))?.phase).toBe('CLOSED');
      expect((await w.repos.entranceIds(eventId).get('DF-2026-0001'))?.status).toBe('USED');
      const audit = (await w.repos.auditEvents(eventId).list()).find((a) => a.data.action === 'SESSION_CLOSED');
      expect(audit?.data.reason).toBeNull();
    });

    it('keeps a reason given from RESULTS', async () => {
      const { sessionId, eventId } = await sessionIn('RESULTS', 'USED');
      await close(sessionId, { reason: 'Last group of the day' });
      const audit = (await w.repos.auditEvents(eventId).list()).find((a) => a.data.action === 'SESSION_CLOSED');
      expect(audit?.data.reason).toBe('Last group of the day');
    });

    it.each(['PLAYING', 'RESULT_PENDING', 'DISCARDED', 'CLOSED'] as const)('409 INVALID_PHASE from %s', async (phase) => {
      const { sessionId, eventId } = await sessionIn(phase);
      const res = await close(sessionId, { reason: 'x' });
      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('INVALID_PHASE');
      expect((await w.repos.sessions(eventId).get(sessionId))?.phase).toBe(phase);
    });

    it('404 NOT_FOUND for an unknown session', async () => {
      await sessionIn('JOINING');
      expect((await close('ses_nope', { reason: 'x' })).status).toBe(404);
    });
  });

  describe('next group (API 29)', () => {
    it('400 IDEMPOTENCY_KEY_REQUIRED without the header', async () => {
      const { sessionId } = await sessionIn('RESULTS', 'USED');
      const res = await nextGroup(sessionId);
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('IDEMPOTENCY_KEY_REQUIRED');
    });

    it('closes the session and opens the next with the same capacity and length, in one go', async () => {
      const { sessionId, eventId, ref } = await sessionIn('RESULTS', 'USED');
      const res = await nextGroup(sessionId, 'key-1');
      expect(res.status).toBe(201);
      expect(res.body).toMatchObject({
        closedSessionId: sessionId,
        session: { phase: 'JOINING', capacity: 4, roundDurationSeconds: 120, joinedCount: 0 },
      });
      const newId = res.body.session.id as string;
      expect(newId).not.toBe(sessionId);
      expect(res.body.slots).toHaveLength(4);
      expect(new Set(res.body.slots.map((s: { code: string }) => s.code)).size).toBe(4);
      expect(res.body.slots[0]).toMatchObject({ slotNumber: 1, shape: 'BLUE_CIRCLE', slotState: 'UNJOINED', player: null });

      expect((await w.repos.sessions(eventId).get(sessionId))?.phase).toBe('CLOSED');
      expect((await w.repos.players(ref).get('ply_1'))?.activeTokenId).toBeNull();
      expect((await w.repos.sessions(eventId).get(newId))?.phase).toBe('JOINING');
      expect((await w.repos.slots({ eventId, sessionId: newId }).list()).map((s) => s.data.code).sort()).toEqual(
        res.body.slots.map((s: { code: string }) => s.code).sort(),
      );
      expect((await active()).body.session).toMatchObject({ id: newId, phase: 'JOINING' });
    });

    it('sends session:closed, disconnects the old phones, then session:opened to the Controller and display', async () => {
      const { sessionId } = await sessionIn('RESULTS', 'USED');
      const res = await nextGroup(sessionId, 'key-1');
      const opened = { sessionId: res.body.session.id, capacity: 4, roundDurationSeconds: 120 };
      expect(w.emitted).toEqual([
        { to: `all:${sessionId}`, event: 'session:closed', payload: { sessionId, nextSessionOpened: true } },
        { to: `all:${sessionId}`, event: 'disconnect', payload: null },
        { to: 'controller', event: 'session:opened', payload: opened },
        { to: 'display', event: 'session:opened', payload: opened },
      ]);
    });

    it('a double click with the same key returns the same new session and opens only one', async () => {
      const { sessionId, eventId } = await sessionIn('RESULTS', 'USED');
      const first = await nextGroup(sessionId, 'key-1');
      const second = await nextGroup(sessionId, 'key-1');
      expect(second.status).toBe(201);
      expect(second.body).toEqual(first.body);
      expect(w.emitted.filter((e) => e.event === 'session:opened')).toHaveLength(2);
      expect((await w.repos.sessions(eventId).list()).filter((s) => s.data.phase === 'JOINING')).toHaveLength(1);
    });

    it('two clicks at the same moment open one session', async () => {
      const { sessionId, eventId } = await sessionIn('RESULTS', 'USED');
      const [a, b] = await Promise.all([nextGroup(sessionId, 'key-1'), nextGroup(sessionId, 'key-1')]);
      expect([a.status, b.status]).toEqual([201, 201]);
      expect(a.body.session.id).toBe(b.body.session.id);
      expect((await w.repos.sessions(eventId).list()).filter((s) => s.data.phase === 'JOINING')).toHaveLength(1);
    });

    it('a different key after it: 409 INVALID_PHASE', async () => {
      const { sessionId } = await sessionIn('RESULTS', 'USED');
      await nextGroup(sessionId, 'key-1');
      const res = await nextGroup(sessionId, 'key-2');
      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('INVALID_PHASE');
    });

    it.each(['JOINING', 'READY', 'PLAYING', 'RESULT_PENDING', 'DISCARDED'] as const)('409 INVALID_PHASE from %s', async (phase) => {
      const { sessionId } = await sessionIn(phase);
      const res = await nextGroup(sessionId, 'key-1');
      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('INVALID_PHASE');
    });

    it('nothing happens on a timer: RESULTS stays RESULTS until the Controller acts', async () => {
      const { sessionId } = await sessionIn('RESULTS', 'USED');
      w.clock.advance(5 * 60_000);
      expect((await active()).body.session).toMatchObject({ id: sessionId, phase: 'RESULTS' });
    });
  });

  it('409 EVENT_CLOSING_FAILED for both while closing has failed', async () => {
    const { sessionId } = await sessionIn('RESULTS', 'USED');
    await w.repos.eventStatus.set({ status: 'CLOSING_FAILED', closedAt: null, failure: { stage: 'DELETE', code: 'X', remaining: 1 } });
    expect((await close(sessionId)).body.error.code).toBe('EVENT_CLOSING_FAILED');
    expect((await nextGroup(sessionId, 'key-1')).body.error.code).toBe('EVENT_CLOSING_FAILED');
  });

  it('both need a Controller token', async () => {
    const { sessionId } = await sessionIn('RESULTS', 'USED');
    expect((await request(w.app).post(`/api/controller/sessions/${sessionId}/close`)).status).toBe(401);
    expect((await request(w.app).post(`/api/controller/sessions/${sessionId}/next-group`).set('Idempotency-Key', 'k')).status).toBe(401);
  });
});
