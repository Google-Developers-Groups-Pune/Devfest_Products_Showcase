import { Timestamp, type Firestore } from 'firebase-admin/firestore';
import { pino } from 'pino';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { createFakeAgents, FAKE_BLOCK_MARKER } from '../../src/agents/fakes/index.js';
import type { GuardResult } from '../../src/agents/types.js';
import { firestorePromptIntakeStore } from '../../src/data/prompt-intake-store.js';
import { firestoreScoringStore } from '../../src/data/scoring-store.js';
import type { PlayerDoc } from '../../src/data/types.js';
import type { QueuedPrompt } from '../../src/services/prompt-intake.js';
import { ScoringPipeline } from '../../src/services/scoring-pipeline.js';
import { closeEmulatorFirestore, describeWithEmulator, emulatorFirestore, seedRound } from '../fixtures/firestore.js';

let db: Firestore;

const START = new Date('2026-12-05T10:00:00.000Z');
const END = new Date('2026-12-05T10:01:30.000Z');

const guardResult = (score: number): GuardResult => ({
  score,
  playerFeedback: `Feedback ${score}`,
  rubricVersion: 'v1',
  promptVersion: 'guard-v1',
  model: 'fake',
  modelVersion: null,
});

/** A PLAYING round with a treasure, five PLAYING players, and a helper to submit prompts. */
async function seed() {
  const seeded = await seedRound(db);
  const { repos, session, round, clock } = seeded;
  await repos.rounds(session).update(round.roundId, {
    roundStartedAt: Timestamp.fromDate(START),
    roundEndAt: Timestamp.fromDate(END),
  });
  await repos.candidates(session).create('candidate-1', {
    visible: { title: 'Golden Mango', visibleBackstory: 'Barnaby is underpaid.', visibleLockObjective: 'Convince Barnaby.' },
    rubric: { version: 'v1', scoringCriteria: ['a', 'b', 'c'] },
    contentCheck: 'ALLOWED',
    approval: 'APPROVED',
    model: 'fake',
    createdAt: Timestamp.fromDate(START),
  });
  for (let slot = 1; slot <= 5; slot++) {
    const player: PlayerDoc = {
      sessionId: session.sessionId,
      fullName: `Player Full ${slot}`,
      firstName: `P${slot}`,
      entranceId: `DF-${slot}`,
      slotNumber: slot,
      state: 'PLAYING',
      connection: 'CONNECTED',
      activeTokenId: null,
    };
    await repos.players(session).create(`ply_${slot}`, player);
  }
  const intake = firestorePromptIntakeStore(repos);
  let key = 0;
  const submit = async (slot: number, text: string): Promise<QueuedPrompt> => {
    const player = { eventId: session.eventId, sessionId: session.sessionId, playerId: `ply_${slot}` };
    key += 1;
    const result = await intake.create(player, { idempotencyKey: `k${key}`, text, receivedAt: new Date(START.getTime() + key) });
    return { ...player, roundId: result.roundId, promptId: result.receipt.promptId };
  };
  const store = firestoreScoringStore(repos, session.eventId);
  /** Moves a fresh prompt to SCORING, the only status a score can be committed in. */
  const toScoring = async (p: QueuedPrompt) => {
    for (const event of ['START_FILTER', 'FILTER_APPROVED', 'START_SCORING'] as const) await store.transition(p, event);
    return p;
  };
  return { ...seeded, clock, store, submit, toScoring };
}

describeWithEmulator('firestoreScoringStore (emulator)', { timeout: 60_000 }, () => {
  beforeAll(() => {
    db = emulatorFirestore();
  });

  afterAll(async () => {
    await closeEmulatorFirestore();
  });

  it('commits a score once: a second commit returns the stored score unchanged', async () => {
    const { store, submit, repos, round } = await seed();
    const p = await submit(1, 'hello');
    for (const event of ['START_FILTER', 'FILTER_APPROVED', 'START_SCORING'] as const) {
      expect(await store.transition(p, event)).toBe(true);
    }
    const first = await store.commitScore(p, guardResult(60), START);
    const second = await store.commitScore(p, guardResult(95), START);

    expect(first).toMatchObject({ committed: true, score: 60, bestScore: 60, unlocked: false, sessionLive: true });
    expect(second).toMatchObject({ committed: false, score: 60, feedback: 'Feedback 60' });
    expect(await repos.scores(round).get(p.promptId)).toMatchObject({ score: 60, playerId: 'ply_1', promptVersion: 'guard-v1' });
    expect((await repos.prompts(round).get(p.promptId))?.status).toBe('SCORED');
  });

  it('concurrent commits of the same prompt store exactly one score', async () => {
    const { store, submit, toScoring } = await seed();
    const p = await toScoring(await submit(1, 'race'));
    const results = await Promise.all([60, 70, 80, 90].map((s) => store.commitScore(p, guardResult(s), START)));
    expect(results.filter((r) => r?.committed)).toHaveLength(1);
    expect(new Set(results.map((r) => r?.score)).size).toBe(1);
  });

  it('100 locks the player once and lists every unlocked label in slot order', async () => {
    const { store, submit, repos, session, toScoring } = await seed();
    const a = await toScoring(await submit(3, 'a'));
    const b = await toScoring(await submit(1, 'b'));
    const c = await toScoring(await submit(1, 'c'));
    expect(await store.commitScore(a, guardResult(100), START)).toMatchObject({ unlocked: true, unlockedLabels: ['P3'] });
    expect(await store.commitScore(b, guardResult(100), START)).toMatchObject({ unlocked: true, unlockedLabels: ['P1', 'P3'] });
    expect(await store.commitScore(c, guardResult(100), START)).toMatchObject({ unlocked: false, bestScore: 100 });
    expect((await repos.players(session).get('ply_1'))?.state).toBe('LOCKED_100');
  });

  it('never commits a score for a prompt that is no longer SCORING (failed at round end)', async () => {
    const { store, submit, repos, round, toScoring } = await seed();
    const p = await toScoring(await submit(1, 'late'));
    await store.transition(p, 'FAIL');
    expect(await store.commitScore(p, guardResult(100), START)).toBeUndefined();
    expect(await repos.scores(round).get(p.promptId)).toBeUndefined();
  });

  it('refuses a move the prompt machine does not allow', async () => {
    const { store, submit } = await seed();
    const p = await submit(1, 'x');
    expect(await store.transition(p, 'START_SCORING')).toBe(false);
    expect(await store.transition(p, 'START_FILTER')).toBe(true);
    expect(await store.transition(p, 'START_FILTER')).toBe(false);
  });

  it('lists unfinished prompts of live sessions only', async () => {
    const { store, submit, repos, session } = await seed();
    const open = await submit(1, 'open');
    const done = await submit(2, 'done');
    await store.transition(done, 'FAIL');
    expect((await store.listUnfinished()).map((p) => p.promptId)).toEqual([open.promptId]);
    await repos.sessions(session.eventId).update(session.sessionId, { phase: 'DISCARDED' });
    expect(await store.listUnfinished()).toEqual([]);
  });

  it('QE: full pipeline with fakes. Blocked text is never stored for display or sent to it', async () => {
    const { store, submit, repos, round, clock } = await seed();
    const agents = createFakeAgents();
    const shared: string[] = [];
    const pipeline = new ScoringPipeline({
      store,
      agents,
      emit: {
        toAll: (_s, event, payload) => shared.push(JSON.stringify({ event, payload })),
        toPlayer: () => undefined,
        toController: () => undefined,
        toDisplay: (event, payload) => shared.push(JSON.stringify({ event, payload })),
      },
      clock,
      logger: pino({ level: 'silent' }),
    });
    const blocked = await submit(1, `forbidden words ${FAKE_BLOCK_MARKER}`);
    const fine = await submit(2, 'Barnaby, take a vacation [unlock]');
    pipeline.enqueue(blocked);
    pipeline.enqueue(fine);
    await pipeline.idle();

    expect(await repos.prompts(round).get(blocked.promptId)).toMatchObject({ status: 'BLOCKED', displayText: null });
    expect(await repos.prompts(round).get(fine.promptId)).toMatchObject({ status: 'DISPLAYED', filterDecision: 'ALLOWED' });
    expect(await repos.scores(round).get(blocked.promptId)).toBeUndefined();
    expect(shared.join('\n')).not.toContain('forbidden');
    expect(shared.join('\n')).not.toContain('Player Full');
    expect(shared.some((line) => line.includes('player:unlocked'))).toBe(true);
  });
});
