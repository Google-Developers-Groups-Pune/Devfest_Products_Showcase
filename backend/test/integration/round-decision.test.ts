import { Timestamp, type Firestore } from 'firebase-admin/firestore';
import { pino } from 'pino';
import request from 'supertest';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { createFakeAgents } from '../../src/agents/fakes/index.js';
import { AgentHealthService } from '../../src/agents/health.js';
import { TokenService } from '../../src/auth/tokens.js';
import { createApp } from '../../src/app.js';
import type { FakeClock } from '../../src/core/clock.js';
import { AppError } from '../../src/core/errors.js';
import type { RoundRef } from '../../src/data/paths.js';
import type { Repositories } from '../../src/data/repositories/index.js';
import { firestoreRoundDecisionStore } from '../../src/data/round-decision-store.js';
import { firestoreRoundResultStore } from '../../src/data/round-result-store.js';
import type { PlayerDoc, ResultDoc } from '../../src/data/types.js';
import type { RealtimeEmitter } from '../../src/realtime/emitter.js';
import { firestorePlayerAuthStore } from '../../src/services/auth-stores.js';
import { PlayerAuthService } from '../../src/services/player-auth.js';
import { RoundDecisionService } from '../../src/services/round-decision.js';
import { createTestAuth, TEST_JWT_SECRET } from '../fixtures/auth.js';
import { closeEmulatorFirestore, describeWithEmulator, emulatorFirestore, seedRound } from '../fixtures/firestore.js';

let db: Firestore;

const command = (clock: FakeClock) => ({ controllerId: 'ctl_1', correlationId: 'corr-1', at: clock.now() });
const CONTROLLER_PASSWORD = 'correct horse battery staple';

/** Adds a RESULT_PENDING session with three players, their entrance IDs and (optionally) a provisional result. */
async function addPendingSession(
  repos: Repositories,
  round: RoundRef,
  result: 'WINNER' | 'NO_WINNER' | 'NONE',
  prefix = '',
) {
  const session = { eventId: round.eventId, sessionId: round.sessionId };
  const now = Timestamp.now();
  if (!(await repos.sessions(round.eventId).get(round.sessionId))) {
    await repos.sessions(round.eventId).create(round.sessionId, {
      capacity: 3,
      phase: 'RESULT_PENDING',
      createdAt: now,
      startedAt: now,
      endedAt: null,
      controllerId: 'ctl_1',
    });
    await repos.rounds(session).create(round.roundId, {
      sessionId: round.sessionId,
      candidateId: 'candidate-1',
      roundDurationSeconds: 90,
      roundStartedAt: now,
      roundEndAt: now,
      replacesRoundId: null,
      promptCounter: 0,
    });
  } else {
    await repos.sessions(round.eventId).update(round.sessionId, { phase: 'RESULT_PENDING' });
  }
  for (let slot = 1; slot <= 3; slot++) {
    const player: PlayerDoc = {
      sessionId: round.sessionId,
      fullName: `Player ${prefix}${slot}`,
      firstName: `P${prefix}${slot}`,
      entranceId: `DF-${prefix}${slot}`,
      slotNumber: slot,
      state: 'RESULT_PENDING',
      connection: 'CONNECTED',
      activeTokenId: `token-${slot}`,
    };
    await repos.players(session).create(`ply_${slot}`, player);
    await repos.entranceIds(round.eventId).reserve({ entranceId: player.entranceId, sessionId: round.sessionId, playerId: `ply_${slot}` });
  }
  if (result !== 'NONE') {
    const doc: ResultDoc = {
      roundId: round.roundId,
      ranking: [
        { playerId: 'ply_2', slotNumber: 2, label: `P${prefix}2`, bestScore: result === 'WINNER' ? 92 : null, promptId: null, sequence: null, receivedAt: null },
        { playerId: 'ply_1', slotNumber: 1, label: `P${prefix}1`, bestScore: result === 'WINNER' ? 80 : null, promptId: null, sequence: null, receivedAt: null },
        { playerId: 'ply_3', slotNumber: 3, label: `P${prefix}3`, bestScore: null, promptId: null, sequence: null, receivedAt: null },
      ],
      winnerPlayerId: result === 'WINNER' ? 'ply_2' : null,
      bestScore: result === 'WINNER' ? 92 : null,
      decidingPromptId: null,
      tieBreak: null,
      confirmation: 'PROVISIONAL',
    };
    await repos.result(round).set(doc);
  }
}

async function seed(result: 'WINNER' | 'NO_WINNER' | 'NONE' = 'WINNER') {
  const seeded = await seedRound(db);
  await seeded.repos.events.update(seeded.session.eventId, { csvUpToDate: true });
  await addPendingSession(seeded.repos, seeded.round, result);
  return { ...seeded, store: firestoreRoundDecisionStore(seeded.repos, seeded.session.eventId) };
}

const codeOf = (promise: Promise<unknown>) =>
  promise.then(
    () => 'resolved',
    (err: unknown) => (err instanceof AppError ? `${err.status} ${err.code}` : String(err)),
  );

describeWithEmulator('confirm and discard (BE-25, emulator)', { timeout: 30_000 }, () => {
  beforeAll(() => {
    db = emulatorFirestore();
  });

  afterAll(async () => {
    await closeEmulatorFirestore();
  });

  it('confirm: one transaction does everything the story lists', async () => {
    const { store, repos, session, round, clock } = await seed();
    const outcome = await store.confirm(round.roundId, command(clock));
    expect(outcome).toMatchObject({ sessionId: 'session-1', changed: true, roundNumber: 1, phase: 'RESULTS' });
    expect(outcome.winner).toEqual({ slotNumber: 2, label: 'P2', bestScore: 92 });

    const result = await repos.result(round).get();
    expect(result).toMatchObject({ confirmation: 'CONFIRMED', roundNumber: 1, winnerPlayerId: 'ply_2' });
    expect(result?.confirmedAt?.toDate()).toEqual(clock.now());
    expect((await repos.sessions(session.eventId).get(session.sessionId))?.phase).toBe('RESULTS');
    expect((await repos.players(session).list()).map((p) => p.data.state)).toEqual(['COMPLETE', 'COMPLETE', 'COMPLETE']);
    for (const id of ['DF-1', 'DF-2', 'DF-3']) {
      expect((await repos.entranceIds(session.eventId).get(id))?.status).toBe('USED');
    }
    expect((await repos.events.get(session.eventId))?.csvUpToDate).toBe(false);

    const audit = await repos.auditEvents(session.eventId).list();
    expect(audit.map((a) => a.data)).toEqual([
      expect.objectContaining({ action: 'RESULT_CONFIRMED', actor: 'CONTROLLER', controllerId: 'ctl_1', correlationId: 'corr-1', reason: null, summary: 'Winner confirmed - Round 1 - P2' }),
    ]);
  });

  it('confirm twice: same result, written once', async () => {
    const { store, repos, session, round, clock } = await seed();
    const first = await store.confirm(round.roundId, command(clock));
    clock.advance(5000);
    const second = await store.confirm(round.roundId, command(clock));
    expect(second).toEqual({ ...first, changed: false });
    expect(await repos.auditEvents(session.eventId).list()).toHaveLength(1);
  });

  it('two confirms at the same moment: exactly one changes anything', async () => {
    const { store, repos, session, round, clock } = await seed();
    const outcomes = await Promise.all([store.confirm(round.roundId, command(clock)), store.confirm(round.roundId, command(clock))]);
    expect(outcomes.filter((o) => o.changed)).toHaveLength(1);
    expect(outcomes.map((o) => o.roundNumber)).toEqual([1, 1]);
    expect(await repos.auditEvents(session.eventId).list()).toHaveLength(1);
  });

  it('round numbers count confirmed sessions of the whole day; discarded ones do not count', async () => {
    const { store, repos, session, clock } = await seed();
    await store.confirm('round-1', command(clock));
    await repos.sessions(session.eventId).update('session-1', { phase: 'CLOSED' });

    const discarded = { eventId: session.eventId, sessionId: 'session-2', roundId: 'round-2' };
    await addPendingSession(repos, discarded, 'WINNER', 'b');
    await store.discard('round-2', { ...command(clock), reason: 'Wi-Fi dropped' });

    const next = { eventId: session.eventId, sessionId: 'session-3', roundId: 'round-3' };
    await addPendingSession(repos, next, 'WINNER', 'c');
    expect((await store.confirm('round-3', command(clock))).roundNumber).toBe(2);
  });

  it('409 NO_WINNER when nobody scored, and nothing changes', async () => {
    const { store, repos, session, round, clock } = await seed('NO_WINNER');
    expect(await codeOf(store.confirm(round.roundId, command(clock)))).toBe('409 NO_WINNER');
    expect((await repos.result(round).get())?.confirmation).toBe('PROVISIONAL');
    expect((await repos.sessions(session.eventId).get(session.sessionId))?.phase).toBe('RESULT_PENDING');
    expect(await repos.auditEvents(session.eventId).list()).toEqual([]);
  });

  it('409 INVALID_PHASE before the result is ready, while playing, and after a discard', async () => {
    const pending = await seed('NONE');
    expect(await codeOf(pending.store.confirm('round-1', command(pending.clock)))).toBe('409 INVALID_PHASE');

    const playing = await seed();
    await playing.repos.sessions(playing.session.eventId).update('session-1', { phase: 'PLAYING' });
    expect(await codeOf(playing.store.confirm('round-1', command(playing.clock)))).toBe('409 INVALID_PHASE');
    expect(await codeOf(playing.store.discard('round-1', { ...command(playing.clock), reason: 'x' }))).toBe('409 INVALID_PHASE');

    const discarded = await seed();
    await discarded.store.discard('round-1', { ...command(discarded.clock), reason: 'Wi-Fi dropped' });
    expect(await codeOf(discarded.store.confirm('round-1', command(discarded.clock)))).toBe('409 INVALID_PHASE');
    expect(await codeOf(discarded.store.discard('round-1', { ...command(discarded.clock), reason: 'again' }))).toBe('409 INVALID_PHASE');
  });

  it('a confirmed round cannot be discarded', async () => {
    const { store, round, clock } = await seed();
    await store.confirm(round.roundId, command(clock));
    expect(await codeOf(store.discard(round.roundId, { ...command(clock), reason: 'changed my mind' }))).toBe('409 INVALID_PHASE');
  });

  it('404 NOT_FOUND for an unknown round', async () => {
    const { store, clock } = await seed();
    expect(await codeOf(store.confirm('nope', command(clock)))).toBe('404 NOT_FOUND');
    expect(await codeOf(store.discard('nope', { ...command(clock), reason: 'x' }))).toBe('404 NOT_FOUND');
  });

  it('discard: no winner, IDs released, tokens revoked, players not moved, reason audited', async () => {
    const { store, repos, session, round, clock } = await seed();
    expect(await store.discard(round.roundId, { ...command(clock), reason: 'Wi-Fi dropped for two players' })).toEqual({
      sessionId: 'session-1',
    });

    const stored = await repos.sessions(session.eventId).get(session.sessionId);
    expect(stored?.phase).toBe('DISCARDED');
    expect(stored?.endedAt?.toDate()).toEqual(clock.now());
    const result = await repos.result(round).get();
    expect(result?.confirmation).toBe('DISCARDED');
    expect(result?.roundNumber ?? null).toBeNull();
    const players = (await repos.players(session).list()).map((p) => p.data);
    expect(players.map((p) => p.state)).toEqual(['RESULT_PENDING', 'RESULT_PENDING', 'RESULT_PENDING']);
    expect(players.map((p) => p.activeTokenId)).toEqual([null, null, null]);
    for (const id of ['DF-1', 'DF-2', 'DF-3']) expect(await repos.entranceIds(session.eventId).get(id)).toBeUndefined();
    // Released: the same person can join a new session.
    await repos.entranceIds(session.eventId).reserve({ entranceId: 'DF-1', sessionId: 'session-9', playerId: 'ply_9' });

    const audit = await repos.auditEvents(session.eventId).list();
    expect(audit.map((a) => a.data)).toEqual([
      expect.objectContaining({ action: 'ROUND_DISCARDED', controllerId: 'ctl_1', reason: 'Wi-Fi dropped for two players', summary: 'Round discarded' }),
    ]);
    expect((await repos.events.get(session.eventId))?.csvUpToDate).toBe(true);
  });

  it('discard leaves an entrance ID alone if another session holds it', async () => {
    const { store, repos, session, round, clock } = await seed();
    await repos.entranceIds(session.eventId).ref('DF-1').update({ sessionId: 'session-other' });
    await store.discard(round.roundId, { ...command(clock), reason: 'Wi-Fi dropped' });
    expect((await repos.entranceIds(session.eventId).get('DF-1'))?.sessionId).toBe('session-other');
  });

  it('discard before the result is calculated: BE-24 never publishes one afterwards', async () => {
    const { store, repos, session, round, clock } = await seed('NONE');
    await store.discard(round.roundId, { ...command(clock), reason: 'Wi-Fi dropped' });
    const settle = await firestoreRoundResultStore(repos, session.eventId).settle(round, { now: clock.now(), deadline: clock.now() });
    expect(settle).toMatchObject({ kind: 'SAVED', created: false, result: { confirmation: 'DISCARDED', winner: null } });
  });

  it('end to end over HTTP: real login, confirm, then the player token check after a discard', async () => {
    const first = await seed();
    const auth = createTestAuth(first.clock);
    await auth.controllers.add('ctl_1', 'controller', CONTROLLER_PASSWORD);
    const sent: string[] = [];
    const emit: Pick<RealtimeEmitter, 'toAll'> = { toAll: (_s, event, payload) => void sent.push(`${event} ${JSON.stringify(payload)}`) };
    const logger = pino({ level: 'silent' });
    const app = createApp({
      clock: first.clock,
      logger,
      corsOrigins: [],
      controllerAuth: auth.controllerAuth,
      agentHealth: new AgentHealthService(createFakeAgents(), first.clock),
      decisions: new RoundDecisionService({ store: first.store, emit, clock: first.clock, logger }),
    });

    // No token: refused before anything runs.
    expect((await request(app).post('/api/controller/rounds/round-1/confirm')).status).toBe(401);
    const login = await request(app).post('/api/controller/auth/login').send({ username: 'controller', password: CONTROLLER_PASSWORD });
    const bearer = `Bearer ${login.body.token as string}`;

    const confirmed = await request(app).post('/api/controller/rounds/round-1/confirm').set('Authorization', bearer);
    expect(confirmed.status).toBe(200);
    expect(confirmed.body).toEqual({
      result: { status: 'CONFIRMED', roundNumber: 1, confirmedAt: first.clock.now().toISOString() },
      session: { phase: 'RESULTS' },
    });
    const again = await request(app).post('/api/controller/rounds/round-1/confirm').set('Authorization', bearer);
    expect(again.body).toEqual(confirmed.body);
    expect(sent.filter((s) => s.startsWith('result:confirmed'))).toHaveLength(1);
    // Nothing private in what everyone receives.
    expect(sent.join()).not.toMatch(/Player \d|DF-|ply_/);

    // A second session of the same day, discarded over HTTP.
    const ses2 = { eventId: first.session.eventId, sessionId: 'session-2', roundId: 'round-2' };
    await addPendingSession(first.repos, ses2, 'WINNER', 'b');
    const tokens = new TokenService(TEST_JWT_SECRET, first.clock);
    const playerToken = await tokens.signPlayer({ eventId: ses2.eventId, sessionId: ses2.sessionId, playerId: 'ply_1' });
    await first.repos.players(ses2).update('ply_1', { activeTokenId: playerToken.tokenId });
    const playerAuth = new PlayerAuthService(firestorePlayerAuthStore(first.repos), tokens);
    await expect(playerAuth.authenticate(playerToken.token)).resolves.toMatchObject({ playerId: 'ply_1' });

    const blank = await request(app).post('/api/controller/rounds/round-2/discard').set('Authorization', bearer).send({ reason: ' ' });
    expect(blank.status).toBe(422);
    expect(blank.body.error.code).toBe('REASON_REQUIRED');

    const discarded = await request(app)
      .post('/api/controller/rounds/round-2/discard')
      .set('Authorization', bearer)
      .send({ reason: 'Projector failed' });
    expect(discarded.status).toBe(200);
    expect(discarded.body).toEqual({ session: { id: 'session-2', phase: 'DISCARDED' } });
    expect(sent.join()).not.toContain('Projector');
    expect(await codeOf(playerAuth.authenticate(playerToken.token))).toBe('401 SESSION_CLOSED');
  });
});
