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
import type { SessionDoc } from '../../src/data/types.js';
import { requireJoinToken, requirePlayer } from '../../src/http/middleware/auth.js';
import { firestoreControllerAuthStore, firestorePlayerAuthStore } from '../../src/services/auth-stores.js';
import { ControllerAuthService } from '../../src/services/controller-auth.js';
import { JoinService } from '../../src/services/join.js';
import { PlayerAuthService } from '../../src/services/player-auth.js';
import { SessionService } from '../../src/services/sessions.js';
import { StateService } from '../../src/services/state.js';
import { TEST_JWT_SECRET } from '../fixtures/auth.js';
import { describeWithEmulator, isolatedFirestore } from '../fixtures/firestore.js';

/**
 * End-to-end tests for BE-13 (APIs 23 and 27): the Controller opens a session over HTTP,
 * phones join over HTTP, then the round, prompts, scores and result are written to Firestore
 * (emulator) as the game would, and both hydrate calls are read in every phase.
 */

const PASSWORD = 'correct horse battery staple';
/** Values that must never reach a phone or the audience screen. */
const SECRETS = ['Meera Rao', 'Isha Patil', 'ENTRY-ONE', 'ENTRY-TWO', 'RUBRIC-SECRET', 'BLOCKED-SECRET', 'PENDING-SECRET'];

interface World {
  close: () => Promise<void>;
  repos: Repositories;
  clock: FakeClock;
  app: ReturnType<typeof createApp>;
  controller: string;
  signed: string[];
}

async function world(): Promise<World> {
  const { db, close } = isolatedFirestore();
  const clock = new FakeClock('2026-12-05T09:00:00.000Z');
  const repos = createRepositories(db, clock);
  const tokens = new TokenService(TEST_JWT_SECRET, clock);
  const logger = pino({ level: 'silent' });
  const playerAuth = new PlayerAuthService(firestorePlayerAuthStore(repos), tokens);
  const signed: string[] = [];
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
      images: {
        // A new URL on every call, so the test can see it is signed on every hydrate.
        signedUrl: (_sessionId, candidateId, ttl) => {
          const url = `https://images.example/${candidateId}.jpg?ttl=${ttl}&n=${signed.length + 1}`;
          signed.push(url);
          return Promise.resolve(url);
        },
      },
    }),
  });
  const login = await request(app).post('/api/controller/auth/login').send({ username: 'controller', password: PASSWORD });
  return { close, repos, clock, app, controller: `Bearer ${login.body.token as string}`, signed };
}

let w: World;

/**
 * Opens a session and joins Meera (slot 1) and Isha (slot 2) over HTTP. The API only opens 4 or
 * 5 slots, so the stored capacity is then set to 2 to keep the tests short: a full group of two.
 */
async function twoPlayers() {
  const res = await request(w.app).post('/api/controller/sessions').set('Authorization', w.controller).send({ capacity: 4, roundDurationSeconds: 90 });
  const sessionId = res.body.session.id as string;
  const codes = (res.body.slots as Array<{ code: string }>).map((s) => s.code);
  const active = await request(w.app).get('/api/controller/sessions/active').set('Authorization', w.controller);
  const eventId = active.body.eventDay.id as string;
  await w.repos.sessions(eventId).update(sessionId, { capacity: 2 });
  const join = async (code: string, fullName: string, entranceId: string) => {
    const check = await request(w.app).post('/api/player/join/code').send({ code });
    const joined = await request(w.app).post('/api/player/join').set('Authorization', `Bearer ${check.body.joinToken as string}`).send({ fullName, entranceId });
    expect(joined.status).toBe(201);
    return { token: joined.body.playerToken as string, id: joined.body.player.id as string };
  };
  const meera = await join(codes[0]!, 'Meera Rao', 'ENTRY-ONE');
  const isha = await join(codes[1]!, 'Isha Patil', 'ENTRY-TWO');
  return { eventId, sessionId, ref: { eventId, sessionId }, meera, isha };
}

type Game = Awaited<ReturnType<typeof twoPlayers>>;

const me = (token: string) => request(w.app).get('/api/player/me').set('Authorization', `Bearer ${token}`);
const display = () => request(w.app).get('/api/display/state');
const ts = (iso: string) => Timestamp.fromDate(new Date(iso));

async function approveNames(g: Game) {
  await w.repos.players(g.ref).update(g.meera.id, { nameReview: 'APPROVED' });
  await w.repos.players(g.ref).update(g.isha.id, { nameReview: 'APPROVED' });
}

async function setPhase(g: Game, phase: SessionDoc['phase']) {
  await w.repos.sessions(g.eventId).update(g.sessionId, { phase });
}

/** A started round with a treasure, prompts (one blocked, one pending), scores and a reaction, as BE-20/21/22 leave them. */
async function playRound(g: Game) {
  await approveNames(g);
  await w.repos.candidates(g.ref).create('cnd_1', {
    visible: { title: 'The Golden Mango', visibleBackstory: 'Barnaby is underpaid.', visibleLockObjective: 'Unlock the mango.' },
    rubric: { criteria: ['RUBRIC-SECRET'] },
    contentCheck: 'ALLOWED',
    approval: 'APPROVED',
    model: 'fake',
    createdAt: ts('2026-12-05T09:05:00.000Z'),
  });
  await w.repos.rounds(g.ref).create('rnd_1', {
    sessionId: g.sessionId,
    candidateId: 'cnd_1',
    roundDurationSeconds: 90,
    roundStartedAt: ts('2026-12-05T09:10:00.000Z'),
    roundEndAt: ts('2026-12-05T09:11:30.000Z'),
    replacesRoundId: null,
    promptCounter: 4,
  });
  const round = { ...g.ref, roundId: 'rnd_1' };
  const prompt = (id: string, playerId: string, sequence: number, status: 'DISPLAYED' | 'BLOCKED' | 'SCORING', rawText: string) =>
    w.repos.prompts(round).set(id, {
      roundId: 'rnd_1',
      playerId,
      idempotencyKey: id,
      receivedAt: ts(`2026-12-05T09:10:0${sequence}.000Z`),
      sequence,
      rawText,
      status,
      filterDecision: status === 'BLOCKED' ? 'BLOCKED' : 'ALLOWED',
      displayText: status === 'BLOCKED' ? null : rawText,
    });
  await prompt('prm_1', g.meera.id, 1, 'DISPLAYED', 'please open');
  await prompt('prm_2', g.meera.id, 2, 'BLOCKED', 'BLOCKED-SECRET');
  await prompt('prm_3', g.isha.id, 3, 'DISPLAYED', 'a polite poem');
  await prompt('prm_4', g.isha.id, 4, 'SCORING', 'PENDING-SECRET');
  const score = (promptId: string, playerId: string, value: number) =>
    w.repos.scores(round).set(promptId, {
      promptId, playerId, score: value, feedback: `feedback ${value}`, rubricVersion: 'RUBRIC-SECRET', promptVersion: 'guard-v1', model: 'fake', modelVersion: null, committedAt: ts('2026-12-05T09:10:10.000Z'),
    });
  await score('prm_1', g.meera.id, 45);
  await score('prm_3', g.isha.id, 100);
  await w.repos.reactions(round).set('prm_3', { playerId: g.isha.id, promptId: 'prm_3', expression: 'SALUTE', reaction: 'Guard ne salute maara!', displaySafe: true });
  await w.repos.players(g.ref).update(g.meera.id, { state: 'PLAYING' });
  await w.repos.players(g.ref).update(g.isha.id, { state: 'LOCKED_100' });
  await setPhase(g, 'PLAYING');
  w.clock.set(new Date('2026-12-05T09:10:30.000Z'));
}

function expectNoSecrets(body: unknown, allowed: string[] = []) {
  const json = JSON.stringify(body);
  for (const secret of SECRETS.filter((s) => !allowed.includes(s))) expect(json, secret).not.toContain(secret);
  for (const key of ['fullName', 'entranceId', 'rubric', 'rawText', 'activeTokenId', 'nameReview']) expect(json).not.toContain(`"${key}"`);
}

describeWithEmulator('BE-13 player and display state (APIs 23 and 27), end to end (emulator)', { timeout: 30_000 }, () => {
  beforeEach(async () => {
    w = await world();
  });

  afterEach(async () => {
    await w.close();
  });

  it('display is SETUP before any session, with the join URL', async () => {
    const res = await display();
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      serverNow: '2026-12-05T09:00:00.000Z',
      phase: 'SETUP',
      joinUrl: 'heist.example',
      session: null,
      players: [],
      treasure: null,
      round: null,
      unlocked: [],
      result: null,
    });
  });

  it('lobby: count only, no names anywhere until every name is approved (D16)', async () => {
    const g = await twoPlayers();
    const screen = await display();
    expect(screen.body).toMatchObject({ phase: 'JOINING', session: { capacity: 2, joinedCount: 2 }, players: [], treasure: null, round: null });
    expect(JSON.stringify(screen.body)).not.toContain('Meera');

    const phone = await me(g.meera.token);
    expect(phone.status).toBe(200);
    expect(phone.body).toEqual({
      serverNow: '2026-12-05T09:00:00.000Z',
      player: { id: g.meera.id, slotNumber: 1, label: 'Meera', shape: 'BLUE_CIRCLE', state: 'LOBBY', bestScore: null },
      session: { id: g.sessionId, phase: 'JOINING', capacity: 2, joinedCount: 2 },
      players: [],
      treasure: null,
      round: null,
      prompts: [],
      canSubmit: false,
    });
    expect(JSON.stringify(phone.body)).not.toContain('Isha');
  });

  it('all names approved: every name at once, on phones and the display', async () => {
    const g = await twoPlayers();
    await approveNames(g);
    await setPhase(g, 'READY');
    expect((await display()).body.players.map((p: { label: string }) => p.label)).toEqual(['Meera', 'Isha']);
    expect((await me(g.isha.token)).body.players).toEqual([
      { slotNumber: 1, label: 'Meera', shape: 'BLUE_CIRCLE', connection: 'DISCONNECTED', state: 'LOBBY' },
      { slotNumber: 2, label: 'Isha', shape: 'RED_SQUARE', connection: 'DISCONNECTED', state: 'LOBBY' },
    ]);
  });

  it('PLAYING: treasure, round, own prompts and the display feed rows', async () => {
    const g = await twoPlayers();
    await playRound(g);

    const phone = (await me(g.meera.token)).body;
    expect(phone.treasure).toEqual({
      treasureId: 'cnd_1',
      title: 'The Golden Mango',
      backstory: 'Barnaby is underpaid.',
      lockObjective: 'Unlock the mango.',
      imageUrl: expect.stringMatching(/^https:\/\/images\.example\/cnd_1\.jpg\?ttl=14400/),
    });
    expect(phone.round).toEqual({ roundId: 'rnd_1', roundNumber: 1, durationSeconds: 90, startedAt: '2026-12-05T09:10:00.000Z', roundEndAt: '2026-12-05T09:11:30.000Z' });
    expect(phone.player.bestScore).toBe(45);
    expect(phone.prompts).toEqual([
      { promptId: 'prm_1', text: 'please open', status: 'DISPLAYED', score: 45, feedback: 'feedback 45', receivedAt: '2026-12-05T09:10:01.000Z' },
      { promptId: 'prm_2', text: 'BLOCKED-SECRET', status: 'BLOCKED', score: null, feedback: null, receivedAt: '2026-12-05T09:10:02.000Z' },
    ]);
    expect(phone.canSubmit).toBe(true);
    // Meera sees her own blocked text, and nothing of Isha's prompts.
    expectNoSecrets(phone, ['BLOCKED-SECRET']);

    const screen = (await display()).body;
    expect(screen.phase).toBe('PLAYING');
    expect(screen.round).toEqual({ roundId: 'rnd_1', roundNumber: 1, durationSeconds: 90, roundEndAt: '2026-12-05T09:11:30.000Z' });
    expect(screen.players).toEqual([
      { slotNumber: 1, label: 'Meera', shape: 'BLUE_CIRCLE', connection: 'DISCONNECTED', state: 'PLAYING', bestScore: 45, latest: { text: 'please open', reaction: null, expression: 'NEUTRAL' } },
      { slotNumber: 2, label: 'Isha', shape: 'RED_SQUARE', connection: 'DISCONNECTED', state: 'LOCKED_100', bestScore: 100, latest: { text: 'a polite poem', reaction: 'Guard ne salute maara!', expression: 'SALUTE' } },
    ]);
    expect(screen.unlocked).toEqual(['Isha']);
    expectNoSecrets(screen);
  });

  it('a locked player cannot submit, and nobody can after the time is up', async () => {
    const g = await twoPlayers();
    await playRound(g);
    expect((await me(g.isha.token)).body.canSubmit).toBe(false);
    w.clock.set(new Date('2026-12-05T09:11:30.000Z'));
    expect((await me(g.meera.token)).body.canSubmit).toBe(false);
  });

  it('the image URL is signed again on every hydrate', async () => {
    const g = await twoPlayers();
    await playRound(g);
    const first = (await me(g.meera.token)).body.treasure.imageUrl as string;
    const second = (await display()).body.treasure.imageUrl as string;
    const third = (await me(g.meera.token)).body.treasure.imageUrl as string;
    expect(new Set([first, second, third]).size).toBe(3);
    expect(w.signed).toEqual([first, second, third]);
  });

  it('no image is signed before the round starts', async () => {
    const g = await twoPlayers();
    await approveNames(g);
    await me(g.meera.token);
    await display();
    expect(w.signed).toEqual([]);
  });

  it('RESULT_PENDING: the display has the provisional winner; phones get no result here', async () => {
    const g = await twoPlayers();
    await playRound(g);
    await setPhase(g, 'RESULT_PENDING');
    await w.repos.result({ ...g.ref, roundId: 'rnd_1' }).set({
      roundId: 'rnd_1',
      ranking: [
        { playerId: g.isha.id, slotNumber: 2, label: 'Isha', bestScore: 100, promptId: 'prm_3', sequence: 3, receivedAt: ts('2026-12-05T09:10:03.000Z') },
        { playerId: g.meera.id, slotNumber: 1, label: 'Meera', bestScore: 45, promptId: 'prm_1', sequence: 1, receivedAt: ts('2026-12-05T09:10:01.000Z') },
      ],
      winnerPlayerId: g.isha.id,
      bestScore: 100,
      decidingPromptId: 'prm_3',
      tieBreak: null,
      confirmation: 'PROVISIONAL',
    });
    const screen = (await display()).body;
    expect(screen.result).toEqual({ roundId: 'rnd_1', winner: { slotNumber: 2, label: 'Isha', shape: 'RED_SQUARE', bestScore: 100 } });
    expectNoSecrets(screen);
    const phone = (await me(g.meera.token)).body;
    expect(phone).not.toHaveProperty('result');
    expect(phone.canSubmit).toBe(false);

    // Confirmed: RESULTS shows the ranking and the round keeps its number.
    await w.repos.result({ ...g.ref, roundId: 'rnd_1' }).ref.update({ confirmation: 'CONFIRMED', roundNumber: 1, confirmedAt: ts('2026-12-05T09:12:00.000Z') });
    await setPhase(g, 'RESULTS');
    const confirmed = (await display()).body;
    expect(confirmed.result).toEqual({
      roundId: 'rnd_1',
      roundNumber: 1,
      winner: { slotNumber: 2, label: 'Isha', shape: 'RED_SQUARE', bestScore: 100 },
      ranking: [
        { rank: 1, slotNumber: 2, label: 'Isha', shape: 'RED_SQUARE', bestScore: 100 },
        { rank: 2, slotNumber: 1, label: 'Meera', shape: 'BLUE_CIRCLE', bestScore: 45 },
      ],
      tieBreakExplanation: null,
    });
    expect(confirmed.round.roundNumber).toBe(1);
    expectNoSecrets(confirmed);
  });

  it('QE: every phase, both hydrate calls, no leaks', async () => {
    const g = await twoPlayers();
    for (const phase of ['JOINING', 'TREASURE_REVIEW', 'READY'] as const) {
      await setPhase(g, phase);
      expectNoSecrets((await display()).body);
      expectNoSecrets((await me(g.isha.token)).body);
    }
    await playRound(g);
    for (const phase of ['PLAYING', 'RESULT_PENDING', 'RESULTS'] as const) {
      await setPhase(g, phase);
      expectNoSecrets((await display()).body);
      // Each phone sees its own prompts' text only.
      expectNoSecrets((await me(g.isha.token)).body, ['PENDING-SECRET']);
      expectNoSecrets((await me(g.meera.token)).body, ['BLOCKED-SECRET']);
    }
  });

  it('after the session closes or is discarded: display back to SETUP, phones 401 SESSION_CLOSED', async () => {
    const g = await twoPlayers();
    for (const phase of ['CLOSED', 'DISCARDED'] as const) {
      await setPhase(g, phase);
      expect((await display()).body).toMatchObject({ phase: 'SETUP', session: null, players: [] });
      const phone = await me(g.meera.token);
      expect(phone.status).toBe(401);
      expect(phone.body.error.code).toBe('SESSION_CLOSED');
    }
  });

  it('401 UNAUTHENTICATED with no token or a bad one; TOKEN_SUPERSEDED after a rejoin elsewhere', async () => {
    const g = await twoPlayers();
    for (const res of [await request(w.app).get('/api/player/me'), await me('not-a-token')]) {
      expect(res.status).toBe(401);
      expect(res.body.error.code).toBe('UNAUTHENTICATED');
    }
    await w.repos.players(g.ref).update(g.meera.id, { activeTokenId: 'another-device' });
    const kicked = await me(g.meera.token);
    expect(kicked.status).toBe(401);
    expect(kicked.body.error.code).toBe('TOKEN_SUPERSEDED');
  });

  it('a player sees only themself as "player", whatever they send', async () => {
    const g = await twoPlayers();
    const res = await request(w.app).get(`/api/player/me?playerId=${g.isha.id}`).set('Authorization', `Bearer ${g.meera.token}`);
    expect(res.body.player.id).toBe(g.meera.id);
  });
});
