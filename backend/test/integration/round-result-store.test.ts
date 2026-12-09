import { Timestamp, type Firestore } from 'firebase-admin/firestore';
import { afterAll, beforeAll, expect, it } from 'vitest';
import type { GuardResult } from '../../src/agents/types.js';
import { firestorePromptIntakeStore } from '../../src/data/prompt-intake-store.js';
import { firestoreRoundResultStore } from '../../src/data/round-result-store.js';
import { firestoreScoringStore } from '../../src/data/scoring-store.js';
import type { PlayerDoc } from '../../src/data/types.js';
import type { QueuedPrompt } from '../../src/services/prompt-intake.js';
import { closeEmulatorFirestore, describeWithEmulator, emulatorFirestore, seedRound } from '../fixtures/firestore.js';

let db: Firestore;

const START = new Date('2026-12-05T10:00:00.000Z');
const END = new Date('2026-12-05T10:01:30.000Z');
const DEADLINE = new Date(END.getTime() + 60_000);
const after = (ms: number) => new Date(END.getTime() + ms);

const guard = (score: number): GuardResult => ({
  score,
  playerFeedback: 'ok',
  rubricVersion: 'v1',
  promptVersion: 'guard-v1',
  model: 'fake',
  modelVersion: null,
});

/** A round that has just ended: session RESULT_PENDING, players RESULT_PENDING. */
async function seed() {
  const seeded = await seedRound(db);
  const { repos, session, round } = seeded;
  await repos.rounds(session).update(round.roundId, { roundStartedAt: Timestamp.fromDate(START), roundEndAt: Timestamp.fromDate(END) });
  await repos.sessions(session.eventId).update(session.sessionId, { phase: 'RESULT_PENDING' });
  const labels = ['Isha', 'Dev', 'Priya', 'Arjun'];
  for (let slot = 1; slot <= labels.length; slot++) {
    const player: PlayerDoc = {
      sessionId: session.sessionId,
      fullName: `Full ${slot}`,
      firstName: labels[slot - 1]!,
      entranceId: `DF-${slot}`,
      slotNumber: slot,
      state: 'RESULT_PENDING',
      connection: 'CONNECTED',
      activeTokenId: null,
    };
    await repos.players(session).create(`ply_${slot}`, player);
  }
  const intake = firestorePromptIntakeStore(repos);
  const scoring = firestoreScoringStore(repos, session.eventId);
  const results = firestoreRoundResultStore(repos, session.eventId);
  let key = 0;
  /** Submits a prompt received `msBeforeEnd` before roundEndAt and moves it to SCORING. */
  const submit = async (slot: number, msBeforeEnd: number): Promise<QueuedPrompt> => {
    key += 1;
    const player = { eventId: session.eventId, sessionId: session.sessionId, playerId: `ply_${slot}` };
    const r = await intake.create(player, { idempotencyKey: `k${key}`, text: `prompt ${key}`, receivedAt: after(-msBeforeEnd) });
    const p = { ...player, roundId: r.roundId, promptId: r.receipt.promptId };
    for (const event of ['START_FILTER', 'FILTER_APPROVED', 'START_SCORING'] as const) await scoring.transition(p, event);
    return p;
  };
  return { ...seeded, intake, scoring, results, submit, ref: { sessionId: session.sessionId, roundId: round.roundId } };
}

describeWithEmulator('firestoreRoundResultStore (emulator)', { timeout: 60_000 }, () => {
  beforeAll(() => {
    db = emulatorFirestore();
  });

  afterAll(async () => {
    await closeEmulatorFirestore();
  });

  it('QE: waits for a prompt accepted before expiry, and counts it once scored after expiry', async () => {
    const { scoring, results, submit, ref } = await seed();
    const early = await submit(1, 5000);
    const late = await submit(2, 1);
    await scoring.commitScore(early, guard(80), after(-4000));

    expect(await results.settle(ref, { now: after(1000), deadline: DEADLINE })).toEqual({ kind: 'WAITING', unfinished: 1 });

    await scoring.commitScore(late, guard(100), after(9000)); // scored 9 s after the end
    const outcome = await results.settle(ref, { now: after(10_000), deadline: DEADLINE });
    expect(outcome).toMatchObject({ kind: 'SAVED', created: true, failed: [] });
    if (outcome.kind !== 'SAVED') return;
    expect(outcome.result.winner).toMatchObject({ playerId: 'ply_2', bestScore: 100 });
    expect(outcome.result.ranking.map((r) => [r.label, r.bestScore])).toEqual([
      ['Dev', 100],
      ['Isha', 80],
      ['Arjun', null],
      ['Priya', null],
    ]);
  });

  it('after 60 seconds, fails what is left; a late guard answer can no longer score', async () => {
    const { scoring, results, submit, ref, repos, round } = await seed();
    const scored = await submit(1, 3000);
    const stuck = await submit(3, 2000);
    await scoring.commitScore(scored, guard(40), after(0));

    const outcome = await results.settle(ref, { now: DEADLINE, deadline: DEADLINE });
    expect(outcome).toMatchObject({ kind: 'SAVED', created: true, failed: [{ playerId: 'ply_3', promptId: stuck.promptId }] });
    expect((await repos.prompts(round).get(stuck.promptId))?.status).toBe('FAILED');

    expect(await scoring.commitScore(stuck, guard(100), after(61_000))).toBeUndefined();
    expect(await repos.result(round).get()).toMatchObject({
      winnerPlayerId: 'ply_1',
      bestScore: 40,
      decidingPromptId: scored.promptId,
      confirmation: 'PROVISIONAL',
      tieBreak: null,
    });
  });

  it('stores the result once: a second settle returns it unchanged', async () => {
    const { scoring, results, submit, ref } = await seed();
    const a = await submit(1, 3000);
    await scoring.commitScore(a, guard(70), after(0));
    const first = await results.settle(ref, { now: after(0), deadline: DEADLINE });
    const second = await results.settle(ref, { now: after(5), deadline: DEADLINE });
    expect(first).toMatchObject({ created: true });
    expect(second).toMatchObject({ kind: 'SAVED', created: false });
    if (first.kind === 'SAVED' && second.kind === 'SAVED') expect(second.result).toEqual(first.result);
  });

  it('two settles at once store exactly one result', async () => {
    const { scoring, results, submit, ref } = await seed();
    await scoring.commitScore(await submit(1, 3000), guard(70), after(0));
    const outcomes = await Promise.all([1, 2, 3].map(() => results.settle(ref, { now: after(0), deadline: DEADLINE })));
    expect(outcomes.filter((o) => o.kind === 'SAVED' && o.created)).toHaveLength(1);
  });

  it('refuses a prompt once the result exists, even with an early receipt time', async () => {
    const { intake, results, ref, session } = await seed();
    await results.settle(ref, { now: after(0), deadline: DEADLINE });
    const player = { eventId: session.eventId, sessionId: session.sessionId, playerId: 'ply_1' };
    await expect(intake.create(player, { idempotencyKey: 'x', text: 'sneaky', receivedAt: after(-1) })).rejects.toMatchObject({
      code: 'ROUND_EXPIRED',
    });
  });

  it('lists pending rounds and finds a result by round ID', async () => {
    const { results, ref, round } = await seed();
    expect(await results.listPending()).toEqual([{ sessionId: ref.sessionId, roundId: round.roundId, roundEndAt: END }]);
    expect(await results.find(round.roundId)).toEqual({ sessionId: ref.sessionId, result: undefined });

    await results.settle(ref, { now: after(0), deadline: DEADLINE });
    expect(await results.listPending()).toEqual([]);
    expect((await results.find(round.roundId))?.result).toMatchObject({ confirmation: 'PROVISIONAL', winner: null });
    expect(await results.find('no-such-round')).toBeUndefined();
  });
});
