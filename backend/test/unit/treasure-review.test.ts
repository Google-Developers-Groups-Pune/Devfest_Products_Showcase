import { Writable } from 'node:stream';
import { pino } from 'pino';
import request from 'supertest';
import { beforeEach, describe, expect, it } from 'vitest';
import { AgentError } from '../../src/agents/errors.js';
import { createFakeAgents } from '../../src/agents/fakes/index.js';
import { AgentHealthService } from '../../src/agents/health.js';
import { createApp } from '../../src/app.js';
import { FakeClock } from '../../src/core/clock.js';
import { AppError } from '../../src/core/errors.js';
import { createLogger } from '../../src/core/logger.js';
import type { CandidateStatus, EventStatus, TreasureStage } from '../../src/data/types.js';
import type { SessionPhase } from '../../src/domain/state-machines/index.js';
import { MemoryImageStore, TreasureImageService } from '../../src/services/treasure-image.js';
import {
  GENERATION_STALE_MS,
  MAX_TREASURE_TRIES,
  TreasureService,
  type ActionMeta,
  type CandidateRef,
  type ReadyCandidate,
  type TreasureStore,
} from '../../src/services/treasure-review.js';
import { signedInControllerAuth } from '../fixtures/auth.js';

const EVENT = 'evt_1';
const SESSION = 'ses_1';

interface MemCandidate {
  sessionId: string;
  status: CandidateStatus;
  createdAt: number;
  content: ReadyCandidate | null;
  failure: { stage: TreasureStage; retryable: boolean } | null;
}

/**
 * In-memory `TreasureStore` with the same rules as the Firestore one, so the service can be
 * tested without the emulator. test/integration/treasure-store.test.ts checks the real store.
 */
class MemoryTreasureStore implements TreasureStore {
  status: EventStatus | undefined;
  sessions = new Map<string, { phase: SessionPhase; capacity: number; players: number; roundDurationSeconds: number }>();
  candidates = new Map<string, MemCandidate>();
  rounds: Array<{ sessionId: string; candidateId: string; rubricVersion: string; imagePath: string; roundDurationSeconds: number }> = [];
  audit: Array<{ action: string; summary: string; controllerId: string }> = [];

  constructor() {
    this.sessions.set(SESSION, { phase: 'JOINING', capacity: 5, players: 5, roundDurationSeconds: 90 });
  }

  eventStatus() {
    return Promise.resolve(this.status);
  }

  startGeneration(command: ActionMeta & { sessionId: string; candidateId: string; staleBefore: Date }) {
    const session = this.sessions.get(command.sessionId);
    if (!session) return Promise.reject(new AppError(404, 'NOT_FOUND', 'Session not found.'));
    if (session.phase !== 'JOINING' && session.phase !== 'TREASURE_REVIEW') {
      return Promise.reject(new AppError(409, 'INVALID_PHASE', 'x'));
    }
    if (session.players < session.capacity) return Promise.reject(new AppError(409, 'PLAYERS_NOT_JOINED', 'x'));
    for (const c of this.of(command.sessionId)) {
      if (c.status === 'GENERATING' && c.createdAt >= command.staleBefore.getTime()) {
        return Promise.reject(new AppError(409, 'GENERATION_IN_PROGRESS', 'x'));
      }
      if (c.status === 'READY' || c.status === 'APPROVED') return Promise.reject(new AppError(409, 'INVALID_PHASE', 'x'));
    }
    for (const c of this.of(command.sessionId)) if (c.status === 'GENERATING') c.status = 'FAILED';
    this.add(command.candidateId, command.sessionId, command.at);
    const previousPhase = session.phase;
    session.phase = 'TREASURE_REVIEW';
    this.audit.push({ action: 'TREASURE_REQUESTED', summary: 'Treasure requested', controllerId: command.controllerId });
    return Promise.resolve({ eventId: EVENT, previousPhase, phase: session.phase, roundDurationSeconds: session.roundDurationSeconds });
  }

  usedTitles() {
    return Promise.resolve([...this.candidates.values()].flatMap((c) => (c.content ? [c.content.title] : [])));
  }

  isGenerating(ref: CandidateRef) {
    return Promise.resolve(this.generating(ref));
  }

  finishReady(ref: CandidateRef, ready: ReadyCandidate) {
    if (!this.generating(ref)) return Promise.resolve(false);
    Object.assign(this.candidates.get(ref.candidateId)!, { status: 'READY', content: ready });
    return Promise.resolve(true);
  }

  finishFailed(ref: CandidateRef, failure: { stage: TreasureStage; retryable: boolean }) {
    if (!this.generating(ref)) return Promise.resolve(false);
    Object.assign(this.candidates.get(ref.candidateId)!, { status: 'FAILED', failure });
    return Promise.resolve(true);
  }

  approve(command: ActionMeta & { candidateId: string }) {
    const c = this.candidates.get(command.candidateId);
    if (!c) return Promise.reject(new AppError(404, 'NOT_FOUND', 'x'));
    const session = this.sessions.get(c.sessionId)!;
    if (session.phase !== 'TREASURE_REVIEW' || c.status === 'APPROVED' || c.status === 'REJECTED') {
      return Promise.reject(new AppError(409, 'INVALID_PHASE', 'x'));
    }
    if (c.status !== 'READY' || !c.content?.imagePath) return Promise.reject(new AppError(409, 'CANDIDATE_NOT_READY', 'x'));
    c.status = 'APPROVED';
    session.phase = 'READY';
    this.rounds.push({
      sessionId: c.sessionId,
      candidateId: command.candidateId,
      rubricVersion: c.content.rubric.version,
      imagePath: c.content.imagePath,
      roundDurationSeconds: session.roundDurationSeconds,
    });
    this.audit.push({ action: 'TREASURE_APPROVED', summary: `Treasure approved - ${c.content.title}`, controllerId: command.controllerId });
    return Promise.resolve({ eventId: EVENT, sessionId: c.sessionId, title: c.content.title });
  }

  reject(command: ActionMeta & { candidateId: string; newCandidateId: string }) {
    const c = this.candidates.get(command.candidateId);
    if (!c) return Promise.reject(new AppError(404, 'NOT_FOUND', 'x'));
    const session = this.sessions.get(c.sessionId)!;
    if (session.phase !== 'TREASURE_REVIEW' || (c.status !== 'READY' && c.status !== 'FAILED')) {
      return Promise.reject(new AppError(409, 'INVALID_PHASE', 'x'));
    }
    c.status = 'REJECTED';
    this.add(command.newCandidateId, c.sessionId, command.at);
    this.audit.push({ action: 'TREASURE_REJECTED', summary: 'Treasure rejected', controllerId: command.controllerId });
    return Promise.resolve({ eventId: EVENT, sessionId: c.sessionId, roundDurationSeconds: session.roundDurationSeconds });
  }

  latest(sessionId: string) {
    const entries = [...this.candidates.entries()].filter(([, c]) => c.sessionId === sessionId);
    const last = entries[entries.length - 1];
    if (!last) return Promise.resolve(undefined);
    const [candidateId, c] = last;
    return Promise.resolve({ ref: { eventId: EVENT, sessionId, candidateId }, status: c.status, content: c.content });
  }

  private add(candidateId: string, sessionId: string, at: Date): void {
    this.candidates.set(candidateId, { sessionId, status: 'GENERATING', createdAt: at.getTime(), content: null, failure: null });
  }

  private of(sessionId: string): MemCandidate[] {
    return [...this.candidates.values()].filter((c) => c.sessionId === sessionId);
  }

  private generating(ref: CandidateRef): boolean {
    return this.sessions.get(ref.sessionId)?.phase === 'TREASURE_REVIEW' && this.candidates.get(ref.candidateId)?.status === 'GENERATING';
  }
}

interface Emitted {
  to: 'controller' | 'all';
  event: string;
  payload: Record<string, unknown>;
}

function setup(options: { logStream?: Writable } = {}) {
  const clock = new FakeClock('2026-12-05T10:00:00.000Z');
  const store = new MemoryTreasureStore();
  const agents = createFakeAgents();
  const imageStore = new MemoryImageStore(clock);
  const images = new TreasureImageService({ images: agents.image, filter: agents.filter, store: imageStore });
  const emitted: Emitted[] = [];
  let n = 0;
  const service = new TreasureService({
    store,
    agents,
    images,
    clock,
    logger: options.logStream ? createLogger('debug', options.logStream) : pino({ level: 'silent' }),
    emit: {
      toController: (event, payload) => emitted.push({ to: 'controller', event, payload: payload as unknown as Record<string, unknown> }),
      toAll: (_sessionId, event, payload) => emitted.push({ to: 'all', event, payload: payload as unknown as Record<string, unknown> }),
    },
    newId: () => `cnd_${++n}`,
  });
  const events = (name: string) => emitted.filter((e) => e.event === name);
  return { clock, store, agents, imageStore, service, emitted, events };
}

describe('TreasureService.generate (API 7)', () => {
  it('answers 202 at once, moves JOINING to TREASURE_REVIEW, and writes the audit line', async () => {
    const { service, store, events } = setup();
    await expect(service.generate(SESSION, 'ctl_1')).resolves.toEqual({ candidate: { candidateId: 'cnd_1', status: 'GENERATING' } });
    expect(store.sessions.get(SESSION)?.phase).toBe('TREASURE_REVIEW');
    expect(events('phase:changed')[0]).toMatchObject({
      to: 'all',
      payload: { sessionId: SESSION, phase: 'TREASURE_REVIEW', previousPhase: 'JOINING' },
    });
    expect(store.audit).toEqual([{ action: 'TREASURE_REQUESTED', summary: 'Treasure requested', controllerId: 'ctl_1' }]);
  });

  it('runs text, text filter, image, image filter, then treasure:ready to the Controller only', async () => {
    const { service, store, agents, imageStore, events } = setup();
    await service.generate(SESSION, 'ctl_1');
    await service.settled();

    expect(agents.treasure.calls).toBe(1);
    // Text, then the image.
    expect(agents.filter.calls).toBe(2);
    expect(agents.image.calls).toBe(1);
    const candidate = store.candidates.get('cnd_1');
    expect(candidate?.status).toBe('READY');
    expect(imageStore.files.has(candidate!.content!.imagePath)).toBe(true);

    const [ready] = events('treasure:ready');
    expect(ready?.to).toBe('controller');
    expect(ready?.payload).toMatchObject({
      candidateId: 'cnd_1',
      title: candidate?.content?.title,
      filterPassed: true,
      rubric: { version: 'v1' },
    });
    expect((ready?.payload.rubric as { scoringCriteria: string[] }).scoringCriteria).toHaveLength(3);
    // A 15-minute review URL.
    expect(ready?.payload.imageUrl).toContain(encodeURIComponent('2026-12-05T10:15:00.000Z'));
    // Nothing about the treasure goes to the phones or the display.
    expect(events('treasure:ready').every((e) => e.to === 'controller')).toBe(true);
    expect(store.sessions.get(SESSION)?.phase).toBe('TREASURE_REVIEW');
  });

  it('regenerates silently after a text block, and never shows the blocked one', async () => {
    const { service, agents, events, store } = setup();
    let checks = 0;
    agents.filter.checkTreasure = () => {
      checks += 1;
      return Promise.resolve(checks === 1 ? { decision: 'BLOCK', reason: 'unsafe' } : { decision: 'ALLOW', reason: 'ok' });
    };
    await service.generate(SESSION, 'ctl_1');
    await service.settled();
    expect(agents.treasure.calls).toBe(2);
    expect(events('treasure:ready')).toHaveLength(1);
    expect(events('treasure:failed')).toHaveLength(0);
    // The second draft is the one stored, not the blocked first one.
    expect(store.candidates.get('cnd_1')?.content?.title).toBe((events('treasure:ready')[0]?.payload as { title: string }).title);
  });

  it('regenerates after an image block, and never stores the blocked image', async () => {
    const { service, agents, imageStore, events } = setup();
    let checks = 0;
    agents.filter.checkImage = () => {
      checks += 1;
      return Promise.resolve(checks === 1 ? { decision: 'BLOCK', reason: 'logo' } : { decision: 'ALLOW', reason: 'ok' });
    };
    await service.generate(SESSION, 'ctl_1');
    await service.settled();
    expect(agents.image.calls).toBe(2);
    expect(imageStore.files.size).toBe(1);
    expect(events('treasure:ready')).toHaveLength(1);
  });

  it(`after ${MAX_TREASURE_TRIES} blocked tries: FAILED and treasure:failed at stage FILTER, retryable`, async () => {
    const { service, agents, store, events, imageStore } = setup();
    agents.filter.checkTreasure = () => Promise.resolve({ decision: 'BLOCK', reason: 'unsafe' });
    await service.generate(SESSION, 'ctl_1');
    await service.settled();
    expect(agents.treasure.calls).toBe(MAX_TREASURE_TRIES);
    expect(agents.image.calls).toBe(0);
    expect(imageStore.files.size).toBe(0);
    expect(store.candidates.get('cnd_1')).toMatchObject({ status: 'FAILED', content: null });
    expect(events('treasure:failed')).toEqual([
      { to: 'controller', event: 'treasure:failed', payload: { candidateId: 'cnd_1', stage: 'FILTER', retryable: true } },
    ]);
    expect(events('treasure:ready')).toHaveLength(0);
  });

  it('reports the stage of an agent failure: TEXT and IMAGE, with the agent’s retryable flag', async () => {
    const text = setup();
    text.agents.treasure.failNextWith(new AgentError('treasure', 'INVALID_OUTPUT', true, 'bad'));
    await text.service.generate(SESSION, 'ctl_1');
    await text.service.settled();
    expect(text.events('treasure:failed')[0]?.payload).toEqual({ candidateId: 'cnd_1', stage: 'TEXT', retryable: true });

    const image = setup();
    image.agents.image.failNextWith(new AgentError('image', 'MODEL_ERROR', false, 'bad model'));
    await image.service.generate(SESSION, 'ctl_1');
    await image.service.settled();
    expect(image.events('treasure:failed')[0]?.payload).toEqual({ candidateId: 'cnd_1', stage: 'IMAGE', retryable: false });
  });

  it('the Controller can retry after a failure', async () => {
    const { service, agents, store, events } = setup();
    agents.treasure.failNextWith(new AgentError('treasure', 'TIMEOUT', true, 'slow'));
    await service.generate(SESSION, 'ctl_1');
    await service.settled();
    await expect(service.generate(SESSION, 'ctl_1')).resolves.toMatchObject({ candidate: { candidateId: 'cnd_2' } });
    await service.settled();
    expect(store.candidates.get('cnd_2')?.status).toBe('READY');
    // Only the first request changed the phase.
    expect(events('phase:changed')).toHaveLength(1);
  });

  it('drops the result if the session closes during generation', async () => {
    const { service, agents, store, events, imageStore } = setup();
    const original = agents.treasure.generate.bind(agents.treasure);
    agents.treasure.generate = async (input) => {
      const draft = await original(input);
      store.sessions.get(SESSION)!.phase = 'CLOSED';
      return draft;
    };
    await service.generate(SESSION, 'ctl_1');
    await service.settled();
    expect(agents.image.calls).toBe(0);
    expect(imageStore.files.size).toBe(0);
    expect(store.candidates.get('cnd_1')?.status).toBe('GENERATING');
    expect(events('treasure:ready')).toHaveLength(0);
    expect(events('treasure:failed')).toHaveLength(0);
  });

  it('refuses a second request while one is generating, but not once it is stale', async () => {
    const { service, clock, agents } = setup();
    // Never finishes, like a server restart cut it off.
    agents.treasure.generate = () => new Promise(() => undefined);
    await service.generate(SESSION, 'ctl_1');
    await expect(service.generate(SESSION, 'ctl_1')).rejects.toMatchObject({ status: 409, code: 'GENERATION_IN_PROGRESS' });
    clock.advance(GENERATION_STALE_MS + 1);
    await expect(service.generate(SESSION, 'ctl_1')).resolves.toMatchObject({ candidate: { candidateId: 'cnd_3' } });
  });

  it('passes the store’s refusals through: players not joined, wrong phase', async () => {
    const { service, store } = setup();
    store.sessions.get(SESSION)!.players = 4;
    await expect(service.generate(SESSION, 'ctl_1')).rejects.toMatchObject({ code: 'PLAYERS_NOT_JOINED' });
    store.sessions.get(SESSION)!.players = 5;
    store.sessions.get(SESSION)!.phase = 'READY';
    await expect(service.generate(SESSION, 'ctl_1')).rejects.toMatchObject({ code: 'INVALID_PHASE' });
  });

  it('refuses while closing the event has failed, or once it is closed', async () => {
    const { service, store } = setup();
    store.status = 'CLOSING_FAILED';
    await expect(service.generate(SESSION, 'ctl_1')).rejects.toMatchObject({ status: 409, code: 'EVENT_CLOSING_FAILED' });
    store.status = 'CLOSED';
    await expect(service.approve('cnd_1', 'ctl_1')).rejects.toMatchObject({ status: 409, code: 'EVENT_CLOSED' });
    await expect(service.reject('cnd_1', 'ctl_1')).rejects.toMatchObject({ code: 'EVENT_CLOSED' });
  });

  it('logs the pipeline without the treasure text, rubric or image prompt', async () => {
    const lines: string[] = [];
    const logStream = new Writable({
      write(chunk, _enc, done) {
        lines.push(chunk.toString());
        done();
      },
    });
    const { service, store, agents } = setup({ logStream });
    let checks = 0;
    agents.filter.checkTreasure = () => {
      checks += 1;
      return Promise.resolve(checks === 1 ? { decision: 'BLOCK', reason: 'unsafe' } : { decision: 'ALLOW', reason: 'ok' });
    };
    await service.generate(SESSION, 'ctl_1');
    await service.settled();
    const raw = lines.join('');
    const content = store.candidates.get('cnd_1')!.content!;
    expect(raw).toContain('Treasure blocked');
    expect(raw).toContain('Treasure ready');
    for (const secret of [content.title, content.visibleLockObjective, ...content.rubric.scoringCriteria]) {
      expect(raw).not.toContain(secret);
    }
  });
});

describe('TreasureService.approve and reject (APIs 8 and 9)', () => {
  let ctx: ReturnType<typeof setup>;

  beforeEach(async () => {
    ctx = setup();
    await ctx.service.generate(SESSION, 'ctl_1');
    await ctx.service.settled();
  });

  it('approve pins the candidate, rubric version and image path, and moves to READY', async () => {
    const { service, store, events } = ctx;
    await expect(service.approve('cnd_1', 'ctl_1')).resolves.toEqual({
      session: { id: SESSION, phase: 'READY' },
      treasure: { candidateId: 'cnd_1', status: 'APPROVED' },
    });
    const content = store.candidates.get('cnd_1')!.content!;
    expect(store.rounds).toEqual([
      { sessionId: SESSION, candidateId: 'cnd_1', rubricVersion: 'v1', imagePath: content.imagePath, roundDurationSeconds: 90 },
    ]);
    expect(events('phase:changed').at(-1)?.payload).toMatchObject({ phase: 'READY', previousPhase: 'TREASURE_REVIEW' });
    expect(store.audit.at(-1)).toEqual({
      action: 'TREASURE_APPROVED',
      summary: `Treasure approved - ${content.title}`,
      controllerId: 'ctl_1',
    });
  });

  it('an approved treasure cannot be approved again or rejected', async () => {
    const { service } = ctx;
    await service.approve('cnd_1', 'ctl_1');
    await expect(service.approve('cnd_1', 'ctl_1')).rejects.toMatchObject({ code: 'INVALID_PHASE' });
    await expect(service.reject('cnd_1', 'ctl_1')).rejects.toMatchObject({ code: 'INVALID_PHASE' });
  });

  it('approve is refused without a stored image: GENERATING or FAILED is CANDIDATE_NOT_READY', async () => {
    const generating = setup();
    generating.agents.treasure.generate = () => new Promise(() => undefined);
    await generating.service.generate(SESSION, 'ctl_1');
    await expect(generating.service.approve('cnd_1', 'ctl_1')).rejects.toMatchObject({ status: 409, code: 'CANDIDATE_NOT_READY' });

    const failed = setup();
    failed.agents.treasure.failNextWith(new AgentError('treasure', 'TIMEOUT', true, 'slow'));
    await failed.service.generate(SESSION, 'ctl_1');
    await failed.service.settled();
    await expect(failed.service.approve('cnd_1', 'ctl_1')).rejects.toMatchObject({ code: 'CANDIDATE_NOT_READY' });
  });

  it('reject marks it rejected, starts a new candidate in one action, and audits it', async () => {
    const { service, store, events } = ctx;
    await expect(service.reject('cnd_1', 'ctl_1')).resolves.toEqual({
      rejectedCandidateId: 'cnd_1',
      candidate: { candidateId: 'cnd_2', status: 'GENERATING' },
    });
    await service.settled();
    expect(store.candidates.get('cnd_1')?.status).toBe('REJECTED');
    expect(store.candidates.get('cnd_2')?.status).toBe('READY');
    expect(events('treasure:ready').map((e) => e.payload.candidateId)).toEqual(['cnd_1', 'cnd_2']);
    expect(store.audit.map((a) => a.action)).toEqual(['TREASURE_REQUESTED', 'TREASURE_REJECTED']);
  });

  it('a new treasure does not repeat a title already used today', async () => {
    const { service, agents } = ctx;
    const seen: string[][] = [];
    const original = agents.treasure.generate.bind(agents.treasure);
    agents.treasure.generate = (input) => {
      seen.push([...input.usedTitles]);
      return original(input);
    };
    await service.reject('cnd_1', 'ctl_1');
    await service.settled();
    expect(seen[0]).toHaveLength(1);
  });

  it('generate, reject, generate, approve: the QE flow', async () => {
    const { service, store } = ctx;
    await service.reject('cnd_1', 'ctl_1');
    await service.settled();
    await service.approve('cnd_2', 'ctl_1');
    expect(store.sessions.get(SESSION)?.phase).toBe('READY');
    expect(store.rounds.map((r) => r.candidateId)).toEqual(['cnd_2']);
  });

  it('404 for an unknown candidate', async () => {
    await expect(ctx.service.approve('cnd_404', 'ctl_1')).rejects.toMatchObject({ status: 404 });
    await expect(ctx.service.reject('cnd_404', 'ctl_1')).rejects.toMatchObject({ status: 404 });
  });
});

describe('TreasureService.view (dashboard, API 5)', () => {
  it('is null until ready, then the ControllerTreasure with a fresh 15-minute URL', async () => {
    const { service, clock } = setup();
    await expect(service.view(SESSION)).resolves.toBeNull();
    await service.generate(SESSION, 'ctl_1');
    await expect(service.view(SESSION)).resolves.toBeNull();
    await service.settled();
    clock.advance(60_000);
    const view = await service.view(SESSION);
    expect(view).toMatchObject({ candidateId: 'cnd_1', status: 'READY', filterPassed: true, rubric: { version: 'v1' } });
    expect(view?.imageUrl).toContain(encodeURIComponent('2026-12-05T10:16:00.000Z'));
    await service.approve('cnd_1', 'ctl_1');
    await expect(service.view(SESSION)).resolves.toMatchObject({ status: 'APPROVED' });
  });
});

describe('Treasure routes (APIs 7, 8, 9)', () => {
  function app() {
    const ctx = setup();
    const clock = ctx.clock;
    const server = createApp({
      clock,
      logger: pino({ level: 'silent' }),
      corsOrigins: [],
      agentHealth: new AgentHealthService(createFakeAgents(), clock),
      controllerAuth: signedInControllerAuth(),
      treasure: ctx.service,
    });
    const post = (path: string) => request(server).post(`/api/controller${path}`).set('Authorization', 'Bearer test-token');
    return { ...ctx, server, post };
  }

  it('202, 200 and 202 with the contract shapes, and the controller from the token', async () => {
    const { post, service, store } = app();
    const generated = await post(`/sessions/${SESSION}/treasure`);
    expect(generated.status).toBe(202);
    expect(generated.body).toEqual({ candidate: { candidateId: 'cnd_1', status: 'GENERATING' } });
    await service.settled();

    const rejected = await post('/treasure/cnd_1/reject');
    expect(rejected.status).toBe(202);
    expect(rejected.body).toEqual({ rejectedCandidateId: 'cnd_1', candidate: { candidateId: 'cnd_2', status: 'GENERATING' } });
    await service.settled();

    const approved = await post('/treasure/cnd_2/approve');
    expect(approved.status).toBe(200);
    expect(approved.body).toEqual({ session: { id: SESSION, phase: 'READY' }, treasure: { candidateId: 'cnd_2', status: 'APPROVED' } });
    expect(new Set(store.audit.map((a) => a.controllerId))).toEqual(new Set(['ctl_test']));
  });

  it('errors use the shared envelope', async () => {
    const { post } = app();
    const res = await post('/treasure/cnd_404/approve');
    expect(res.status).toBe(404);
    expect(res.body.error).toMatchObject({ code: 'NOT_FOUND' });
  });
});
