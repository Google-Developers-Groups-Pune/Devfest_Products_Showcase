import express from 'express';
import { pino } from 'pino';
import request from 'supertest';
import { beforeEach, describe, expect, it } from 'vitest';
import { FakeClock } from '../../src/core/clock.js';
import { calculateResult } from '../../src/domain/result/result-calculator.js';
import { correlationId } from '../../src/http/middleware/correlation-id.js';
import { errorHandler } from '../../src/http/middleware/error-handler.js';
import { roundResultRouter } from '../../src/http/routes/controller/round-result.js';
import type { TimedRound } from '../../src/jobs/round-timer.js';
import {
  RESULT_WAIT_MS,
  RoundResultService,
  UNFINISHED_MESSAGE,
  type RoundResultStore,
  type SettleOutcome,
  type StoredResult,
} from '../../src/services/round-result.js';

const END = new Date('2026-12-05T10:01:30.000Z');
const ROUND: TimedRound = { sessionId: 'ses_1', roundId: 'rnd_1', roundEndAt: END };
const PLAYERS = [
  { playerId: 'ply_1', slotNumber: 1, label: 'Isha' },
  { playerId: 'ply_2', slotNumber: 2, label: 'Dev' },
  { playerId: 'ply_3', slotNumber: 3, label: 'Priya' },
];

/** In-memory store: a prompt list that the test moves along, and the same settle rules. */
class MemoryResultStore implements RoundResultStore {
  prompts: Array<{ promptId: string; playerId: string; status: string; score?: number | undefined; sequence: number; receivedAt: Date }> = [];
  result: StoredResult | undefined;
  settleCalls = 0;
  failNext = false;
  /** Runs before each settle, so a test can finish a prompt "while waiting". */
  beforeSettle: (call: number) => void = () => undefined;

  settle(_round: unknown, { now, deadline }: { now: Date; deadline: Date }): Promise<SettleOutcome> {
    this.settleCalls += 1;
    this.beforeSettle(this.settleCalls);
    if (this.failNext) {
      this.failNext = false;
      return Promise.reject(new Error('Firestore down'));
    }
    if (this.result) return Promise.resolve({ kind: 'SAVED', created: false, result: this.result, failed: [] });
    const unscored = this.prompts.filter((p) => ['RECEIVED', 'FILTERING', 'APPROVED', 'SCORING'].includes(p.status));
    if (unscored.length > 0 && now < deadline) return Promise.resolve({ kind: 'WAITING', unfinished: unscored.length });
    for (const p of unscored) p.status = 'FAILED';
    const subs = this.prompts
      .filter((p) => p.score !== undefined && p.status !== 'FAILED')
      .map((p) => ({ promptId: p.promptId, playerId: p.playerId, score: p.score!, sequence: p.sequence, receivedAt: p.receivedAt }));
    this.result = { roundId: 'rnd_1', confirmation: 'PROVISIONAL', ...calculateResult(PLAYERS, subs) };
    return Promise.resolve({
      kind: 'SAVED',
      created: true,
      result: this.result,
      failed: unscored.map((p) => ({ playerId: p.playerId, promptId: p.promptId })),
    });
  }

  listPending(): Promise<TimedRound[]> {
    return Promise.resolve(this.result ? [] : [ROUND]);
  }

  find(roundId: string) {
    return Promise.resolve(roundId === 'rnd_1' ? { sessionId: 'ses_1', result: this.result } : undefined);
  }
}

let clock: FakeClock;
let store: MemoryResultStore;
let emitted: Array<{ to: string; event: string; payload: unknown }>;
let service: RoundResultService;

const prompt = (n: number, playerId: string, status: string, score?: number) => ({
  promptId: `prm_${n}`,
  playerId,
  status,
  score,
  sequence: n,
  receivedAt: new Date(END.getTime() - 10_000 + n),
});

beforeEach(() => {
  clock = new FakeClock(END);
  store = new MemoryResultStore();
  emitted = [];
  service = new RoundResultService({
    store,
    emit: {
      toController: (event, payload) => emitted.push({ to: 'controller', event, payload }),
      toDisplay: (event, payload) => emitted.push({ to: 'display', event, payload }),
      toPlayer: (playerId, event, payload) => emitted.push({ to: `player:${playerId}`, event, payload }),
    },
    clock,
    logger: pino({ level: 'silent' }),
    // Waiting moves the fake clock instead of sleeping.
    sleep: (ms) => {
      clock.advance(ms);
      return Promise.resolve();
    },
  });
});

describe('RoundResultService.finalize (BE-24)', () => {
  it('stores the result and sends result:provisional to display and Controller only', async () => {
    store.prompts = [prompt(1, 'ply_1', 'DISPLAYED', 80), prompt(2, 'ply_2', 'DISPLAYED', 95)];
    const result = await service.finalize(ROUND);

    expect(result?.winner?.label).toBe('Dev');
    const winner = { slotNumber: 2, label: 'Dev', shape: 'RED_SQUARE', bestScore: 95 };
    expect(emitted).toEqual([
      { to: 'display', event: 'result:provisional', payload: { roundId: 'rnd_1', winner } },
      { to: 'controller', event: 'result:provisional', payload: { roundId: 'rnd_1', winner } },
    ]);
  });

  it('QE: a prompt accepted before expiry but scored after expiry counts', async () => {
    store.prompts = [prompt(1, 'ply_1', 'DISPLAYED', 80), prompt(2, 'ply_2', 'SCORING')];
    // The guard finishes 7 seconds after roundEndAt.
    store.beforeSettle = () => {
      if (clock.now().getTime() >= END.getTime() + 7000) Object.assign(store.prompts[1]!, { status: 'SCORED', score: 100 });
    };
    const result = await service.finalize(ROUND);

    expect(result?.winner).toMatchObject({ label: 'Dev', bestScore: 100 });
    expect(clock.now().getTime() - END.getTime()).toBe(7000);
    expect(emitted.filter((e) => e.event === 'prompt:failed')).toEqual([]);
  });

  it('waits at most 60 seconds, then fails what is left quietly: only its player hears (D41)', async () => {
    store.prompts = [prompt(1, 'ply_1', 'DISPLAYED', 40), prompt(2, 'ply_2', 'SCORING')];
    const result = await service.finalize(ROUND);

    expect(clock.now().getTime() - END.getTime()).toBe(RESULT_WAIT_MS);
    expect(store.prompts[1]?.status).toBe('FAILED');
    expect(result?.winner?.label).toBe('Isha');
    expect(emitted.map((e) => `${e.to} ${e.event}`)).toEqual([
      'player:ply_2 prompt:failed',
      'display result:provisional',
      'controller result:provisional',
    ]);
    expect(emitted[0]?.payload).toEqual({ promptId: 'prm_2', message: UNFINISHED_MESSAGE, canRetry: false });
  });

  it('nobody scored: winner null', async () => {
    await service.finalize(ROUND);
    expect(emitted[0]?.payload).toEqual({ roundId: 'rnd_1', winner: null });
  });

  it('a second call does not recalculate or send again', async () => {
    store.prompts = [prompt(1, 'ply_1', 'DISPLAYED', 80)];
    await service.finalize(ROUND);
    store.prompts.push(prompt(2, 'ply_2', 'DISPLAYED', 100));
    const again = await service.finalize(ROUND);
    expect(again?.winner?.label).toBe('Isha');
    expect(emitted.filter((e) => e.event === 'result:provisional')).toHaveLength(2); // display + controller, once
  });

  it('on process start, settles rounds left in RESULT_PENDING with no result', async () => {
    store.prompts = [prompt(1, 'ply_3', 'DISPLAYED', 60)];
    expect(await service.recover()).toBe(1);
    await new Promise((r) => setImmediate(r));
    expect(store.result?.winner?.label).toBe('Priya');
    expect(await service.recover()).toBe(0);
  });

  it('onRoundEnded retries after a storage failure', async () => {
    const retrying = new RoundResultService({
      store,
      emit: { toController: () => undefined, toDisplay: () => undefined, toPlayer: () => undefined },
      clock,
      logger: pino({ level: 'silent' }),
      retryMs: 5,
    });
    store.failNext = true;
    retrying.onRoundEnded(ROUND);
    await new Promise((r) => setTimeout(r, 30));
    expect(store.result).toBeDefined();
    retrying.stop();
  });
});

describe('API 12 · GET /api/controller/rounds/:id/result', () => {
  const app = () => {
    const a = express();
    a.use(correlationId());
    a.use(roundResultRouter(service));
    a.use(errorHandler(pino({ level: 'silent' })));
    return a;
  };

  it('returns the provisional ranking with deciding submissions and the tie-break text', async () => {
    store.prompts = [prompt(32, 'ply_1', 'DISPLAYED', 100), prompt(19, 'ply_2', 'DISPLAYED', 100)];
    await service.finalize(ROUND);
    const res = await request(app()).get('/rounds/rnd_1/result');

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      status: 'PROVISIONAL',
      winner: { slotNumber: 2, label: 'Dev', shape: 'RED_SQUARE', bestScore: 100 },
      ranking: [
        {
          rank: 1, playerId: 'ply_2', slotNumber: 2, label: 'Dev', shape: 'RED_SQUARE', bestScore: 100,
          decidingSubmissionId: 'prm_19', decidingSequence: 19, decidingReceivedAt: '2026-12-05T10:01:20.019Z',
        },
        {
          rank: 2, playerId: 'ply_1', slotNumber: 1, label: 'Isha', shape: 'BLUE_CIRCLE', bestScore: 100,
          decidingSubmissionId: 'prm_32', decidingSequence: 32, decidingReceivedAt: '2026-12-05T10:01:20.032Z',
        },
        // No score: no deciding fields.
        { rank: 3, playerId: 'ply_3', slotNumber: 3, label: 'Priya', shape: 'YELLOW_DIAMOND', bestScore: null },
      ],
      tieBreakExplanation: 'Tie on 100. Dev reached it first (submission #19 before #32).',
      canConfirm: true,
    });
  });

  it('canConfirm is false and winner null when nobody scored', async () => {
    await service.finalize(ROUND);
    const res = await request(app()).get('/rounds/rnd_1/result');
    expect(res.body).toMatchObject({ winner: null, canConfirm: false });
  });

  it('canConfirm is false once confirmed', async () => {
    store.prompts = [prompt(1, 'ply_1', 'DISPLAYED', 50)];
    await service.finalize(ROUND);
    store.result = { ...store.result!, confirmation: 'CONFIRMED' };
    const res = await request(app()).get('/rounds/rnd_1/result');
    expect(res.body).toMatchObject({ status: 'CONFIRMED', canConfirm: false });
  });

  it('409 RESULT_NOT_READY before the result exists, 404 for an unknown round', async () => {
    const notReady = await request(app()).get('/rounds/rnd_1/result');
    expect(notReady.status).toBe(409);
    expect(notReady.body.error.code).toBe('RESULT_NOT_READY');
    expect((await request(app()).get('/rounds/nope/result')).status).toBe(404);
  });
});
