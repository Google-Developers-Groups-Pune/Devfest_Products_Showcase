import { pino } from 'pino';
import request from 'supertest';
import { beforeEach, describe, expect, it } from 'vitest';
import { createFakeAgents } from '../../src/agents/fakes/index.js';
import { AgentHealthService } from '../../src/agents/health.js';
import { createApp } from '../../src/app.js';
import { FakeClock } from '../../src/core/clock.js';
import { AppError } from '../../src/core/errors.js';
import type { RealtimeEmitter } from '../../src/realtime/emitter.js';
import type { EventCloseService } from '../../src/services/event-close.js';
import {
  RoundDecisionService,
  type ConfirmOutcome,
  type DecisionCommand,
  type RoundDecisionStore,
} from '../../src/services/round-decision.js';
import { signedInControllerAuth } from '../fixtures/auth.js';

const NOW = '2026-12-05T10:03:00.000Z';

/** In-memory store with one round, rnd_1 in ses_1. */
class MemoryDecisionStore implements RoundDecisionStore {
  confirmed: ConfirmOutcome | null = null;
  failWith: AppError | null = null;
  readonly confirms: Array<{ roundId: string; command: DecisionCommand }> = [];
  readonly discards: Array<{ roundId: string; command: DecisionCommand & { reason: string } }> = [];

  confirm(roundId: string, command: DecisionCommand): Promise<ConfirmOutcome> {
    this.confirms.push({ roundId, command });
    if (this.failWith) return Promise.reject(this.failWith);
    if (roundId !== 'rnd_1') return Promise.reject(new AppError(404, 'NOT_FOUND', 'Not found'));
    if (this.confirmed) return Promise.resolve({ ...this.confirmed, changed: false });
    this.confirmed = {
      sessionId: 'ses_1',
      changed: true,
      roundNumber: 3,
      confirmedAt: command.at,
      phase: 'RESULTS',
      winner: { slotNumber: 2, label: 'Asha', bestScore: 92 },
      ranking: [
        { slotNumber: 2, label: 'Asha', bestScore: 92 },
        { slotNumber: 1, label: 'Ravi', bestScore: 80 },
        { slotNumber: 3, label: 'Meera', bestScore: null },
      ],
      tieBreakExplanation: null,
    };
    return Promise.resolve(this.confirmed);
  }

  discard(roundId: string, command: DecisionCommand & { reason: string }) {
    this.discards.push({ roundId, command });
    if (this.failWith) return Promise.reject(this.failWith);
    return Promise.resolve({ sessionId: 'ses_1' });
  }
}

function recordingEmitter() {
  const sent: Array<{ sessionId: string; event: string; payload: unknown }> = [];
  const emit: Pick<RealtimeEmitter, 'toAll'> = {
    toAll: (sessionId, event, payload) => void sent.push({ sessionId, event, payload }),
  };
  return { sent, emit };
}

function setup(writable: 'OPEN' | 'CLOSING_FAILED' = 'OPEN') {
  const clock = new FakeClock(NOW);
  const store = new MemoryDecisionStore();
  const { sent, emit } = recordingEmitter();
  const logger = pino({ level: 'silent' });
  const decisions = new RoundDecisionService({ store, emit, clock, logger });
  const events = {
    assertWritable: () =>
      writable === 'OPEN'
        ? Promise.resolve()
        : Promise.reject(new AppError(409, 'EVENT_CLOSING_FAILED', 'Closing the event day failed.')),
  } as unknown as EventCloseService;
  const app = createApp({
    clock,
    logger,
    corsOrigins: [],
    controllerAuth: signedInControllerAuth(),
    agentHealth: new AgentHealthService(createFakeAgents(), clock),
    decisions,
    events,
  });
  return { app, store, sent };
}

describe('POST /api/controller/rounds/:id/confirm (API 13)', () => {
  let ctx: ReturnType<typeof setup>;
  beforeEach(() => {
    ctx = setup();
  });

  it('confirms the stored winner and answers with the contract shape', async () => {
    const res = await request(ctx.app).post('/api/controller/rounds/rnd_1/confirm');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      result: { status: 'CONFIRMED', roundNumber: 3, confirmedAt: NOW },
      session: { phase: 'RESULTS' },
    });
    expect(ctx.store.confirms[0]?.command.controllerId).toBe('ctl_test');
  });

  it('takes no winner input: a winner in the body is ignored', async () => {
    await request(ctx.app).post('/api/controller/rounds/rnd_1/confirm').send({ winnerSlot: 1, playerId: 'ply_1' });
    expect(ctx.store.confirms).toEqual([
      { roundId: 'rnd_1', command: { controllerId: 'ctl_test', correlationId: expect.any(String), at: new Date(NOW) } },
    ]);
  });

  it('tells everyone, with public data only', async () => {
    await request(ctx.app).post('/api/controller/rounds/rnd_1/confirm');
    expect(ctx.sent.map((s) => s.event)).toEqual(['phase:changed', 'result:confirmed']);
    expect(ctx.sent[0]?.payload).toEqual({ sessionId: 'ses_1', phase: 'RESULTS', previousPhase: 'RESULT_PENDING', at: NOW });
    expect(ctx.sent[1]?.payload).toEqual({
      roundId: 'rnd_1',
      roundNumber: 3,
      winner: { slotNumber: 2, label: 'Asha', shape: 'RED_SQUARE', bestScore: 92 },
      ranking: [
        { rank: 1, slotNumber: 2, label: 'Asha', shape: 'RED_SQUARE', bestScore: 92 },
        { rank: 2, slotNumber: 1, label: 'Ravi', shape: 'BLUE_CIRCLE', bestScore: 80 },
        { rank: 3, slotNumber: 3, label: 'Meera', shape: 'YELLOW_DIAMOND', bestScore: null },
      ],
      tieBreakExplanation: null,
    });
  });

  it('is safe to repeat: same answer, nothing sent twice', async () => {
    const first = await request(ctx.app).post('/api/controller/rounds/rnd_1/confirm');
    const second = await request(ctx.app).post('/api/controller/rounds/rnd_1/confirm');
    expect(second.status).toBe(200);
    expect(second.body).toEqual(first.body);
    expect(ctx.sent).toHaveLength(2);
  });

  it.each([
    [409, 'NO_WINNER'],
    [409, 'INVALID_PHASE'],
    [404, 'NOT_FOUND'],
  ])('passes on %i %s from the store and sends nothing', async (status, code) => {
    ctx.store.failWith = new AppError(status, code, 'Refused');
    const res = await request(ctx.app).post('/api/controller/rounds/rnd_1/confirm');
    expect(res.status).toBe(status);
    expect(res.body.error.code).toBe(code);
    expect(ctx.sent).toEqual([]);
  });

  it('409 EVENT_CLOSING_FAILED while closing the event has failed, before the store is touched', async () => {
    const closing = setup('CLOSING_FAILED');
    const res = await request(closing.app).post('/api/controller/rounds/rnd_1/confirm');
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('EVENT_CLOSING_FAILED');
    expect(closing.store.confirms).toEqual([]);
  });
});

describe('POST /api/controller/rounds/:id/discard (API 14)', () => {
  let ctx: ReturnType<typeof setup>;
  beforeEach(() => {
    ctx = setup();
  });

  it('discards with a reason and ends the session', async () => {
    const res = await request(ctx.app).post('/api/controller/rounds/rnd_1/discard').send({ reason: '  Wi-Fi dropped for two players ' });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ session: { id: 'ses_1', phase: 'DISCARDED' } });
    expect(ctx.store.discards[0]).toEqual({
      roundId: 'rnd_1',
      command: { controllerId: 'ctl_test', correlationId: expect.any(String), at: new Date(NOW), reason: 'Wi-Fi dropped for two players' },
    });
  });

  it('sends round:discarded to everyone, and never the reason', async () => {
    await request(ctx.app).post('/api/controller/rounds/rnd_1/discard').send({ reason: 'Wi-Fi dropped' });
    expect(ctx.sent.map((s) => s.event)).toEqual(['phase:changed', 'round:discarded']);
    expect(ctx.sent[1]?.payload).toEqual({ sessionId: 'ses_1', roundId: 'rnd_1' });
    expect(JSON.stringify(ctx.sent)).not.toContain('Wi-Fi');
  });

  it.each([
    ['no body', undefined],
    ['no reason', {}],
    ['a blank reason', { reason: '   ' }],
    ['a reason that is not text', { reason: 42 }],
  ])('422 REASON_REQUIRED with %s, and nothing changes', async (_label, body) => {
    const req = request(ctx.app).post('/api/controller/rounds/rnd_1/discard');
    const res = await (body === undefined ? req : req.send(body));
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe('REASON_REQUIRED');
    expect(ctx.store.discards).toEqual([]);
    expect(ctx.sent).toEqual([]);
  });

  it('passes on 409 INVALID_PHASE from the store and sends nothing', async () => {
    ctx.store.failWith = new AppError(409, 'INVALID_PHASE', 'Refused');
    const res = await request(ctx.app).post('/api/controller/rounds/rnd_1/discard').send({ reason: 'Wi-Fi dropped' });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('INVALID_PHASE');
    expect(ctx.sent).toEqual([]);
  });

  it('409 EVENT_CLOSING_FAILED while closing the event has failed', async () => {
    const closing = setup('CLOSING_FAILED');
    const res = await request(closing.app).post('/api/controller/rounds/rnd_1/discard').send({ reason: 'Wi-Fi dropped' });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('EVENT_CLOSING_FAILED');
    expect(closing.store.discards).toEqual([]);
  });
});
