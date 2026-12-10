import { Timestamp } from 'firebase-admin/firestore';
import { pino } from 'pino';
import request from 'supertest';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { createFakeAgents } from '../../src/agents/fakes/index.js';
import { AgentHealthService } from '../../src/agents/health.js';
import { createApp } from '../../src/app.js';
import { hashPassword } from '../../src/auth/passwords.js';
import { TokenService } from '../../src/auth/tokens.js';
import { FakeClock } from '../../src/core/clock.js';
import { firestoreJoinStore } from '../../src/data/join-store.js';
import { createRepositories, type Repositories } from '../../src/data/repositories/index.js';
import { firestoreSessionStore } from '../../src/data/session-store.js';
import { firestoreStateStore } from '../../src/data/state-store.js';
import type { ResultDoc, SessionDoc } from '../../src/data/types.js';
import { requireJoinToken, requirePlayer } from '../../src/http/middleware/auth.js';
import { firestoreControllerAuthStore, firestorePlayerAuthStore } from '../../src/services/auth-stores.js';
import { ControllerAuthService } from '../../src/services/controller-auth.js';
import { JoinService } from '../../src/services/join.js';
import { PlayerAuthService } from '../../src/services/player-auth.js';
import { BLOCKED_MESSAGE, FAILED_MESSAGE } from '../../src/services/scoring-pipeline.js';
import { SessionService } from '../../src/services/sessions.js';
import { StateService } from '../../src/services/state.js';
import { TEST_JWT_SECRET } from '../fixtures/auth.js';
import { describeWithEmulator, isolatedFirestore } from '../fixtures/firestore.js';

/**
 * End-to-end tests for BE-23 (APIs 25 and 26): phones join over HTTP, the round, prompts,
 * scores and result are written to Firestore (emulator) as the game would, and each phone
 * reads its prompt status and its result.
 */

const PASSWORD = 'correct horse battery staple';

interface World {
  close: () => Promise<void>;
  repos: Repositories;
  app: ReturnType<typeof createApp>;
  controller: string;
}

async function world(): Promise<World> {
  const { db, close } = isolatedFirestore();
  const clock = new FakeClock('2026-12-05T09:00:00.000Z');
  const repos = createRepositories(db, clock);
  const tokens = new TokenService(TEST_JWT_SECRET, clock);
  const logger = pino({ level: 'silent' });
  const playerAuth = new PlayerAuthService(firestorePlayerAuthStore(repos), tokens);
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
    requireJoinToken: requireJoinToken(playerAuth),
    requirePlayer: requirePlayer(playerAuth),
    state: new StateService({
      store: firestoreStateStore(repos),
      clock,
      logger,
      joinUrl: 'heist.example',
      images: { signedUrl: (_s, candidateId, ttl) => Promise.resolve(`https://images.example/${candidateId}.jpg?ttl=${ttl}`) },
    }),
  });
  const login = await request(app).post('/api/controller/auth/login').send({ username: 'controller', password: PASSWORD });
  return { close, repos, app, controller: `Bearer ${login.body.token as string}` };
}

let w: World;
const ts = (iso: string) => Timestamp.fromDate(new Date(iso));

/** A session with Meera (slot 1) and Isha (slot 2), and a played round with prompts and scores. */
async function playedRound() {
  const res = await request(w.app).post('/api/controller/sessions').set('Authorization', w.controller).send({ capacity: 4, roundDurationSeconds: 90 });
  const sessionId = res.body.session.id as string;
  const codes = (res.body.slots as Array<{ code: string }>).map((s) => s.code);
  const eventId = (await request(w.app).get('/api/controller/sessions/active').set('Authorization', w.controller)).body.eventDay.id as string;
  const ref = { eventId, sessionId };
  const join = async (code: string, fullName: string, entranceId: string) => {
    const check = await request(w.app).post('/api/player/join/code').send({ code });
    const joined = await request(w.app).post('/api/player/join').set('Authorization', `Bearer ${check.body.joinToken as string}`).send({ fullName, entranceId });
    return { token: joined.body.playerToken as string, id: joined.body.player.id as string };
  };
  const meera = await join(codes[0]!, 'Meera Rao', 'ENTRY-ONE');
  const isha = await join(codes[1]!, 'Isha Patil', 'ENTRY-TWO');

  await w.repos.candidates(ref).create('cnd_1', {
    visible: { title: 'The Golden Mango', visibleBackstory: 'Barnaby is underpaid.', visibleLockObjective: 'Unlock the mango.' },
    rubric: { criteria: ['RUBRIC-SECRET'] },
    contentCheck: 'ALLOWED',
    approval: 'APPROVED',
    model: 'fake',
    createdAt: ts('2026-12-05T09:05:00.000Z'),
  });
  await w.repos.rounds(ref).create('rnd_1', {
    sessionId,
    candidateId: 'cnd_1',
    roundDurationSeconds: 90,
    roundStartedAt: ts('2026-12-05T09:10:00.000Z'),
    roundEndAt: ts('2026-12-05T09:11:30.000Z'),
    replacesRoundId: null,
    promptCounter: 4,
  });
  const round = { ...ref, roundId: 'rnd_1' };
  const prompt = (id: string, playerId: string, sequence: number, status: 'DISPLAYED' | 'BLOCKED' | 'FAILED' | 'SCORING') =>
    w.repos.prompts(round).set(id, {
      roundId: 'rnd_1',
      playerId,
      idempotencyKey: id,
      receivedAt: ts(`2026-12-05T09:10:0${sequence}.000Z`),
      sequence,
      rawText: `RAW-SECRET-${id}`,
      status,
      filterDecision: status === 'BLOCKED' ? 'BLOCKED' : 'ALLOWED',
      displayText: status === 'BLOCKED' ? null : `text ${id}`,
    });
  await prompt('prm_1', meera.id, 1, 'DISPLAYED');
  await prompt('prm_2', meera.id, 2, 'BLOCKED');
  await prompt('prm_3', isha.id, 3, 'DISPLAYED');
  await prompt('prm_4', meera.id, 4, 'FAILED');
  await prompt('prm_5', isha.id, 5, 'SCORING');
  const score = (promptId: string, playerId: string, value: number) =>
    w.repos.scores(round).set(promptId, {
      promptId, playerId, score: value, feedback: `The Guard says ${value}`, rubricVersion: 'RUBRIC-SECRET', promptVersion: 'guard-v1', model: 'fake', modelVersion: null, committedAt: ts('2026-12-05T09:10:10.000Z'),
    });
  await score('prm_1', meera.id, 45);
  await score('prm_3', isha.id, 73);
  await w.repos.sessions(eventId).update(sessionId, { phase: 'PLAYING' });
  return { eventId, sessionId, ref, round, meera, isha };
}

type Game = Awaited<ReturnType<typeof playedRound>>;

const get = (path: string, token: string) => request(w.app).get(path).set('Authorization', `Bearer ${token}`);

async function setPhase(g: Game, phase: SessionDoc['phase']) {
  await w.repos.sessions(g.eventId).update(g.sessionId, { phase });
}

function result(g: Game, confirmation: ResultDoc['confirmation']): ResultDoc {
  return {
    roundId: 'rnd_1',
    ranking: [
      { playerId: g.isha.id, slotNumber: 2, label: 'Isha', bestScore: 73, promptId: 'prm_3', sequence: 3, receivedAt: ts('2026-12-05T09:10:03.000Z') },
      { playerId: g.meera.id, slotNumber: 1, label: 'Meera', bestScore: 45, promptId: 'prm_1', sequence: 1, receivedAt: ts('2026-12-05T09:10:01.000Z') },
    ],
    winnerPlayerId: g.isha.id,
    bestScore: 73,
    decidingPromptId: 'prm_3',
    tieBreak: null,
    confirmation,
    ...(confirmation === 'CONFIRMED' ? { roundNumber: 2, confirmedAt: ts('2026-12-05T09:12:00.000Z') } : {}),
  };
}

function expectNoSecrets(body: unknown) {
  const json = JSON.stringify(body);
  for (const secret of ['Meera Rao', 'Isha Patil', 'ENTRY-', 'RUBRIC-SECRET', 'RAW-SECRET', 'rawText', 'fullName', 'entranceId']) {
    expect(json, secret).not.toContain(secret);
  }
}

describeWithEmulator('BE-23 prompt status and player result (APIs 25 and 26), end to end (emulator)', { timeout: 30_000 }, () => {
  beforeEach(async () => {
    w = await world();
  });

  afterEach(async () => {
    await w.close();
  });

  it('API 25: a scored prompt has its score and feedback', async () => {
    const g = await playedRound();
    const res = await get('/api/player/prompts/prm_1', g.meera.token);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      promptId: 'prm_1',
      status: 'DISPLAYED',
      score: 45,
      feedback: 'The Guard says 45',
      message: null,
      receivedAt: '2026-12-05T09:10:01.000Z',
      sequence: 1,
    });
    expectNoSecrets(res.body);
  });

  it('API 25: blocked and failed prompts carry the safe message, never the text', async () => {
    const g = await playedRound();
    const blocked = await get('/api/player/prompts/prm_2', g.meera.token);
    expect(blocked.body).toMatchObject({ status: 'BLOCKED', score: null, feedback: null, message: BLOCKED_MESSAGE, sequence: 2 });
    const failed = await get('/api/player/prompts/prm_4', g.meera.token);
    expect(failed.body).toMatchObject({ status: 'FAILED', score: null, feedback: null, message: FAILED_MESSAGE, sequence: 4 });
    expectNoSecrets([blocked.body, failed.body]);
  });

  it('API 25: a prompt still being scored has no score yet', async () => {
    const g = await playedRound();
    expect((await get('/api/player/prompts/prm_5', g.isha.token)).body).toMatchObject({ status: 'SCORING', score: null, feedback: null, message: null });
  });

  it("API 25: someone else's prompt is 404, exactly like a missing one", async () => {
    const g = await playedRound();
    const theirs = await get('/api/player/prompts/prm_3', g.meera.token);
    const missing = await get('/api/player/prompts/prm_nope', g.meera.token);
    expect(theirs.status).toBe(404);
    expect(missing.status).toBe(404);
    expect(theirs.body.error.code).toBe('NOT_FOUND');
    expect({ ...theirs.body.error, correlationId: '' }).toEqual({ ...missing.body.error, correlationId: '' });
  });

  it('API 25: 404 before the round has started, and for an unsafe ID', async () => {
    const g = await playedRound();
    await w.repos.rounds(g.ref).update('rnd_1', { roundStartedAt: null, roundEndAt: null });
    expect((await get('/api/player/prompts/prm_1', g.meera.token)).status).toBe(404);
    expect((await get('/api/player/prompts/__bad__', g.meera.token)).status).toBe(404);
  });

  it('API 26: PENDING while playing and while the result is provisional (no provisional winner on phones)', async () => {
    const g = await playedRound();
    expect((await get('/api/player/result', g.meera.token)).body).toEqual({ status: 'PENDING' });
    await setPhase(g, 'RESULT_PENDING');
    await w.repos.result(g.round).set(result(g, 'PROVISIONAL'));
    const res = await get('/api/player/result', g.meera.token);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: 'PENDING' });
  });

  it('QE: before and after confirming', async () => {
    const g = await playedRound();
    await setPhase(g, 'RESULT_PENDING');
    await w.repos.result(g.round).set(result(g, 'PROVISIONAL'));
    expect((await get('/api/player/result', g.meera.token)).body).toEqual({ status: 'PENDING' });

    await w.repos.result(g.round).set(result(g, 'CONFIRMED'));
    await setPhase(g, 'RESULTS');
    const meera = (await get('/api/player/result', g.meera.token)).body;
    expect(meera).toEqual({
      status: 'CONFIRMED',
      roundNumber: 2,
      myRank: 2,
      winner: { slotNumber: 2, label: 'Isha', shape: 'RED_SQUARE', bestScore: 73 },
      ranking: [
        { rank: 1, slotNumber: 2, label: 'Isha', shape: 'RED_SQUARE', bestScore: 73 },
        { rank: 2, slotNumber: 1, label: 'Meera', shape: 'BLUE_CIRCLE', bestScore: 45 },
      ],
      tieBreakExplanation: null,
      story: { title: 'The Golden Mango', backstory: 'Barnaby is underpaid.', imageUrl: 'https://images.example/cnd_1.jpg?ttl=14400' },
    });
    expectNoSecrets(meera);
    // myRank comes from the token: Isha sees 1.
    expect((await get('/api/player/result', g.isha.token)).body.myRank).toBe(1);
  });

  it('API 26: a player with no score has bestScore null', async () => {
    const g = await playedRound();
    const confirmed = result(g, 'CONFIRMED');
    confirmed.ranking[1] = { ...confirmed.ranking[1]!, bestScore: null, promptId: null, sequence: null, receivedAt: null };
    await w.repos.result(g.round).set(confirmed);
    await setPhase(g, 'RESULTS');
    const res = (await get('/api/player/result', g.meera.token)).body;
    expect(res.ranking[1]).toEqual({ rank: 2, slotNumber: 1, label: 'Meera', shape: 'BLUE_CIRCLE', bestScore: null });
    expect(res.myRank).toBe(2);
  });

  it('401 without a token, and SESSION_CLOSED once the session is closed', async () => {
    const g = await playedRound();
    for (const path of ['/api/player/prompts/prm_1', '/api/player/result']) {
      expect((await request(w.app).get(path)).status).toBe(401);
    }
    await setPhase(g, 'CLOSED');
    const closed = await get('/api/player/result', g.meera.token);
    expect(closed.status).toBe(401);
    expect(closed.body.error.code).toBe('SESSION_CLOSED');
  });
});
