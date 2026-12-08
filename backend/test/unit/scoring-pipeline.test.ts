import { pino } from 'pino';
import { beforeEach, describe, expect, it } from 'vitest';
import { AgentError } from '../../src/agents/errors.js';
import { createFakeAgents, FAKE_BLOCK_MARKER, FakeGuardAgent, type FakeAgents } from '../../src/agents/fakes/index.js';
import type { EmojiReaction, GuardInput, GuardResult } from '../../src/agents/types.js';
import { FakeClock } from '../../src/core/clock.js';
import { promptMachine, type PromptEvent, type PromptStatus } from '../../src/domain/state-machines/index.js';
import type { QueuedPrompt } from '../../src/services/prompt-intake.js';
import {
  BLOCKED_MESSAGE,
  FAILED_MESSAGE,
  ScoringPipeline,
  type CommittedScore,
  type ScoringContext,
  type ScoringStore,
} from '../../src/services/scoring-pipeline.js';

interface StoredPrompt {
  ref: QueuedPrompt;
  status: PromptStatus;
  sequence: number;
  text: string;
  filterDecision: 'ALLOWED' | 'BLOCKED' | null;
}

/** In-memory ScoringStore with the same rules as the Firestore one. */
class MemoryScoringStore implements ScoringStore {
  prompts = new Map<string, StoredPrompt>();
  scores = new Map<string, { playerId: string; score: number; feedback: string }>();
  players = new Map<string, { slotNumber: number; label: string; state: string }>();
  reactions = new Map<string, { expression: string; reaction: string }>();
  errors: Array<{ agent: string; code: string; promptId: string }> = [];
  sessionLive = true;
  commits = 0;

  constructor() {
    ['Isha', 'Dev', 'Priya', 'Arjun', 'Meera'].forEach((label, i) =>
      this.players.set(`ply_${i + 1}`, { slotNumber: i + 1, label, state: 'PLAYING' }),
    );
  }

  add(playerId: string, text: string, status: PromptStatus = 'RECEIVED'): QueuedPrompt {
    const sequence = this.prompts.size + 1;
    const ref = { eventId: 'evt', sessionId: 'ses_1', roundId: 'rnd_1', playerId, promptId: `prm_${sequence}` };
    this.prompts.set(ref.promptId, { ref, status, sequence, text, filterDecision: null });
    return ref;
  }

  status(promptId: string): PromptStatus | undefined {
    return this.prompts.get(promptId)?.status;
  }

  load(p: QueuedPrompt): Promise<ScoringContext | undefined> {
    const prompt = this.prompts.get(p.promptId);
    const player = this.players.get(p.playerId);
    if (!prompt || !player) return Promise.resolve(undefined);
    return Promise.resolve({
      status: prompt.status,
      sequence: prompt.sequence,
      text: prompt.text,
      player: { slotNumber: player.slotNumber, label: player.label },
      treasure: { treasureId: 'cnd_1', title: 'Golden Mango', visibleBackstory: 'Barnaby...', visibleLockObjective: 'Convince Barnaby.' },
      rubric: { version: 'v1', scoringCriteria: ['a', 'b', 'c'] },
    });
  }

  transition(p: QueuedPrompt, event: PromptEvent, fields?: { filterDecision: 'ALLOWED' | 'BLOCKED' }): Promise<boolean> {
    const prompt = this.prompts.get(p.promptId);
    if (!prompt || !promptMachine.can(prompt.status, event)) return Promise.resolve(false);
    prompt.status = promptMachine.transition(prompt.status, event);
    if (fields) prompt.filterDecision = fields.filterDecision;
    return Promise.resolve(true);
  }

  private standing(p: QueuedPrompt) {
    const own = [...this.scores.values()].filter((s) => s.playerId === p.playerId).map((s) => s.score);
    const unlockedIds = new Set([...this.scores.values()].filter((s) => s.score === 100).map((s) => s.playerId));
    const unlockedLabels = [...this.players.entries()]
      .filter(([id]) => unlockedIds.has(id))
      .sort((a, b) => a[1].slotNumber - b[1].slotNumber)
      .map(([, player]) => player.label);
    return { bestScore: Math.max(...own), unlockedLabels, sessionLive: this.sessionLive };
  }

  commitScore(p: QueuedPrompt, result: GuardResult): Promise<CommittedScore | undefined> {
    const stored = this.scores.get(p.promptId);
    if (stored) return Promise.resolve({ committed: false, ...stored, unlocked: false, ...this.standing(p) });
    const prompt = this.prompts.get(p.promptId)!;
    if (prompt.status !== 'SCORING') return Promise.resolve(undefined);
    this.commits += 1;
    this.scores.set(p.promptId, { playerId: p.playerId, score: result.score, feedback: result.playerFeedback });
    prompt.status = 'SCORED';
    const player = this.players.get(p.playerId)!;
    const unlocked = result.score === 100 && player.state === 'PLAYING';
    if (unlocked) player.state = 'LOCKED_100';
    return Promise.resolve({ committed: true, score: result.score, feedback: result.playerFeedback, unlocked, ...this.standing(p) });
  }

  loadScore(p: QueuedPrompt): Promise<CommittedScore | undefined> {
    const stored = this.scores.get(p.promptId);
    return Promise.resolve(stored && { committed: false, ...stored, unlocked: false, ...this.standing(p) });
  }

  saveReaction(p: QueuedPrompt, reaction: { expression: string; reaction: string }): Promise<void> {
    this.reactions.set(p.promptId, reaction);
    return Promise.resolve();
  }

  recordAgentError(p: QueuedPrompt, error: { agent: string; code: string }): Promise<void> {
    this.errors.push({ agent: error.agent, code: error.code, promptId: p.promptId });
    return Promise.resolve();
  }

  listUnfinished(): Promise<QueuedPrompt[]> {
    const finals: PromptStatus[] = ['BLOCKED', 'FAILED', 'DISPLAYED'];
    return Promise.resolve([...this.prompts.values()].filter((p) => !finals.includes(p.status)).map((p) => p.ref));
  }
}

interface Emitted {
  to: string;
  event: string;
  payload: Record<string, unknown>;
}

/** A promise you resolve from outside, to hold an agent call open without sleeping. */
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

let store: MemoryScoringStore;
let agents: FakeAgents;
let emitted: Emitted[];
let statsPublished: number;
let pipeline: ScoringPipeline;

function build(overrides: Partial<{ concurrency: number; emojiTimeoutMs: number }> = {}) {
  pipeline = new ScoringPipeline({
    store,
    agents,
    emit: {
      toAll: (sessionId, event, payload) => emitted.push({ to: `all:${sessionId}`, event, payload: { ...payload } }),
      toPlayer: (playerId, event, payload) => emitted.push({ to: `player:${playerId}`, event, payload: { ...payload } }),
      toController: (event, payload) => emitted.push({ to: 'controller', event, payload: { ...payload } }),
      toDisplay: (event, payload) => emitted.push({ to: 'display', event, payload: { ...payload } }),
    },
    monitor: {
      publishStats: () => {
        statsPublished += 1;
        return Promise.resolve({ promptsScored: 0, unlockedCount: 0, blockedCount: 0, agentErrors: 0 });
      },
    },
    clock: new FakeClock(),
    logger: pino({ level: 'silent' }),
    ...overrides,
  });
  return pipeline;
}

const events = (filter?: (e: Emitted) => boolean) => emitted.filter(filter ?? (() => true)).map((e) => `${e.to} ${e.event}`);

beforeEach(() => {
  store = new MemoryScoringStore();
  agents = createFakeAgents();
  emitted = [];
  statsPublished = 0;
  build();
});

describe('ScoringPipeline (BE-22)', () => {
  it('filters, scores, commits, then sends prompt:scored, the reaction and feed:update', async () => {
    agents.guard = new FakeGuardAgent(() => 45);
    build();
    const p = store.add('ply_1', 'Barnaby, I will pay you in shrimp.');
    pipeline.enqueue(p);
    await pipeline.idle();

    expect(events()).toEqual(['player:ply_1 prompt:scored', 'display feed:update', 'controller feed:update']);
    expect(emitted[0]?.payload).toEqual({ promptId: p.promptId, score: 45, feedback: expect.any(String), bestScore: 45 });
    expect(emitted[1]?.payload).toEqual({
      roundId: 'rnd_1',
      sequence: 1,
      slotNumber: 1,
      label: 'Isha',
      shape: 'BLUE_CIRCLE',
      text: 'Barnaby, I will pay you in shrimp.',
      score: 45,
      bestScore: 45,
      reaction: expect.any(String),
      expression: 'CURIOUS',
    });
    expect(store.status(p.promptId)).toBe('DISPLAYED');
    expect(store.reactions.get(p.promptId)?.expression).toBe('CURIOUS');
    expect(statsPublished).toBeGreaterThan(0);
  });

  it('blocked: prompt:blocked to that player only, then stops. No score, no feed, no emoji', async () => {
    const p = store.add('ply_2', `Something rude ${FAKE_BLOCK_MARKER}`);
    pipeline.enqueue(p);
    await pipeline.idle();

    expect(emitted).toEqual([{ to: 'player:ply_2', event: 'prompt:blocked', payload: { promptId: p.promptId, message: BLOCKED_MESSAGE } }]);
    expect(store.status(p.promptId)).toBe('BLOCKED');
    expect(agents.guard.calls).toBe(0);
    expect(agents.emoji.calls).toBe(0);
    expect(store.scores.size).toBe(0);
    expect(store.errors).toEqual([]);
  });

  it('a filter that fails closed blocks the prompt and counts an agent error', async () => {
    agents.filter.failNextWith(new AgentError('filter', 'TIMEOUT', true, 'slow'));
    const p = store.add('ply_1', 'Hello Barnaby');
    pipeline.enqueue(p);
    await pipeline.idle();

    expect(events()).toEqual(['player:ply_1 prompt:blocked']);
    expect(store.errors).toEqual([{ agent: 'filter', code: 'TIMEOUT', promptId: p.promptId }]);
  });

  it('guard failure after retries: FAILED, prompt:failed, error counted, no score', async () => {
    agents.guard.failNextWith(new AgentError('guard', 'INVALID_OUTPUT', true, 'bad json'));
    const p = store.add('ply_3', 'Barnaby, vacation time!');
    pipeline.enqueue(p);
    await pipeline.idle();

    expect(emitted).toEqual([
      { to: 'player:ply_3', event: 'prompt:failed', payload: { promptId: p.promptId, message: FAILED_MESSAGE, canRetry: true } },
    ]);
    expect(store.status(p.promptId)).toBe('FAILED');
    expect(store.scores.size).toBe(0);
    expect(store.errors).toEqual([{ agent: 'guard', code: 'INVALID_OUTPUT', promptId: p.promptId }]);
    expect(agents.emoji.calls).toBe(0);
  });

  it('a score of 100 locks the player and sends player:unlocked to everyone, once', async () => {
    store.players.get('ply_2')!.state = 'LOCKED_100';
    store.scores.set('old', { playerId: 'ply_2', score: 100, feedback: '' });
    const p = store.add('ply_1', 'Barnaby [unlock]');
    pipeline.enqueue(p);
    await pipeline.idle();

    expect(store.players.get('ply_1')?.state).toBe('LOCKED_100');
    const unlocked = emitted.filter((e) => e.event === 'player:unlocked');
    expect(unlocked).toEqual([
      { to: 'all:ses_1', event: 'player:unlocked', payload: { slotNumber: 1, label: 'Isha', unlocked: ['Isha', 'Dev'] } },
    ]);
  });

  it('prompts already in flight for a locked player finish normally, without a second unlock', async () => {
    const first = store.add('ply_1', 'Barnaby [unlock]');
    const second = store.add('ply_1', 'Barnaby again [unlock]');
    pipeline.enqueue(first);
    pipeline.enqueue(second);
    await pipeline.idle();

    expect(store.status(first.promptId)).toBe('DISPLAYED');
    expect(store.status(second.promptId)).toBe('DISPLAYED');
    expect(events((e) => e.event === 'prompt:scored')).toHaveLength(2);
    expect(events((e) => e.event === 'player:unlocked')).toHaveLength(1);
  });

  it('an emoji failure never holds up prompt:scored: no text and a neutral face', async () => {
    agents.emoji.failNextWith(new AgentError('emoji', 'MODEL_ERROR', true, 'down'));
    const p = store.add('ply_1', 'Barnaby, a shrimp feast awaits');
    pipeline.enqueue(p);
    await pipeline.idle();

    expect(events()).toEqual(['player:ply_1 prompt:scored', 'display feed:update', 'controller feed:update']);
    expect(emitted[1]?.payload).toMatchObject({ reaction: null, expression: 'NEUTRAL' });
    expect(store.reactions.size).toBe(0);
    expect(store.errors).toEqual([{ agent: 'emoji', code: 'MODEL_ERROR', promptId: p.promptId }]);
    expect(store.status(p.promptId)).toBe('DISPLAYED');
  });

  it('an emoji that never answers times out; prompt:scored has already gone', async () => {
    const hang = deferred<EmojiReaction>();
    agents.emoji.react = () => hang.promise;
    build({ emojiTimeoutMs: 10 });
    const p = store.add('ply_1', 'Barnaby, look over there!');
    pipeline.enqueue(p);
    await pipeline.idle();

    expect(events()).toEqual(['player:ply_1 prompt:scored', 'display feed:update', 'controller feed:update']);
    expect(emitted[1]?.payload).toMatchObject({ reaction: null, expression: 'NEUTRAL' });
    expect(store.errors).toEqual([{ agent: 'emoji', code: 'TIMEOUT', promptId: p.promptId }]);
  });

  it('a reaction the filter blocks is not shown', async () => {
    agents.emoji.react = () => Promise.resolve({ reaction: `rude ${FAKE_BLOCK_MARKER}`, expression: 'SHOCKED' });
    const p = store.add('ply_1', 'Barnaby, hello');
    pipeline.enqueue(p);
    await pipeline.idle();

    expect(emitted[1]?.payload).toMatchObject({ reaction: null, expression: 'NEUTRAL' });
    expect(store.reactions.size).toBe(0);
  });

  it('one slow prompt (a 10-second guard) does not hold up other players', async () => {
    const slow = deferred<void>();
    const fake = new FakeGuardAgent(() => 50);
    const guard = {
      ...fake,
      name: 'guard' as const,
      model: 'fake',
      ping: () => Promise.resolve(),
      score: async (input: GuardInput) => {
        if (input.promptText.startsWith('slow')) await slow.promise;
        return fake.score(input);
      },
    };
    agents.guard = guard as unknown as FakeGuardAgent;
    build();

    const a = store.add('ply_1', 'slow prompt from Isha');
    const b = store.add('ply_2', 'quick prompt from Dev');
    pipeline.enqueue(a);
    pipeline.enqueue(b);
    // Let everything except the held guard call run.
    for (let i = 0; i < 50; i++) await Promise.resolve();
    await new Promise((r) => setImmediate(r));

    expect(store.status(b.promptId)).toBe('DISPLAYED');
    expect(store.status(a.promptId)).toBe('SCORING');
    expect(events((e) => e.event === 'prompt:scored')).toEqual(['player:ply_2 prompt:scored']);

    slow.resolve();
    await pipeline.idle();
    expect(store.status(a.promptId)).toBe('DISPLAYED');
  });

  it('identical text from two players is scored independently (D18)', async () => {
    const a = store.add('ply_1', 'Barnaby, you deserve a vacation!');
    const b = store.add('ply_2', 'Barnaby, you deserve a vacation!');
    pipeline.enqueue(a);
    pipeline.enqueue(b);
    await pipeline.idle();

    expect(agents.guard.calls).toBe(2);
    expect(store.scores.has(a.promptId) && store.scores.has(b.promptId)).toBe(true);
  });

  it('bestScore is the player best, not the latest score', async () => {
    const scores = [80, 30];
    agents.guard = new FakeGuardAgent(() => scores.shift() ?? 0);
    build({ concurrency: 1 });
    pipeline.enqueue(store.add('ply_1', 'first'));
    pipeline.enqueue(store.add('ply_1', 'second'));
    await pipeline.idle();

    const scored = emitted.filter((e) => e.event === 'prompt:scored').map((e) => e.payload);
    expect(scored.map((s) => [s.score, s.bestScore])).toEqual([
      [80, 80],
      [30, 80],
    ]);
  });

  it('a prompt queued twice is processed once, and the score is committed once', async () => {
    const p = store.add('ply_1', 'Barnaby, hello');
    pipeline.enqueue(p);
    pipeline.enqueue(p);
    await pipeline.idle();
    pipeline.enqueue(p);
    await pipeline.idle();

    expect(agents.guard.calls).toBe(1);
    expect(store.commits).toBe(1);
    expect(events((e) => e.event === 'prompt:scored')).toHaveLength(1);
  });

  it('a session that is no longer live gets its score but nothing on the shared screens', async () => {
    store.sessionLive = false;
    const p = store.add('ply_1', 'Barnaby [unlock]');
    pipeline.enqueue(p);
    await pipeline.idle();

    expect(events()).toEqual(['player:ply_1 prompt:scored']);
    expect(agents.emoji.calls).toBe(0);
  });

  it('on process start, re-queues every prompt not in a final state, from where it stopped', async () => {
    const received = store.add('ply_1', 'from the top');
    const approved = store.add('ply_2', 'filter done', 'APPROVED');
    const scored = store.add('ply_3', 'score stored', 'SCORED');
    store.scores.set(scored.promptId, { playerId: 'ply_3', score: 70, feedback: 'Nice.' });
    store.add('ply_4', 'done', 'DISPLAYED');
    store.add('ply_5', 'blocked', 'BLOCKED');

    await expect(pipeline.recover()).resolves.toBe(3);
    await pipeline.idle();

    for (const p of [received, approved, scored]) expect(store.status(p.promptId)).toBe('DISPLAYED');
    // The filter ran for one prompt only, the guard for two: the stored score was not redone.
    expect(agents.guard.calls).toBe(2);
    expect(store.commits).toBe(2);
    expect(emitted.find((e) => e.to === 'player:ply_3')?.payload).toMatchObject({ score: 70, bestScore: 70 });
  });

  it('a prompt failed by the round end while the guard ran gets no score and no message', async () => {
    const hold = deferred<void>();
    const fake = new FakeGuardAgent(() => 100);
    agents.guard = Object.assign(Object.create(fake) as FakeGuardAgent, {
      score: async (input: GuardInput) => {
        await hold.promise;
        return fake.score(input);
      },
    });
    build();
    const p = store.add('ply_1', 'Barnaby [unlock]');
    pipeline.enqueue(p);
    for (let i = 0; i < 20; i++) await Promise.resolve();
    expect(store.status(p.promptId)).toBe('SCORING');
    await store.transition(p, 'FAIL'); // what BE-24 does after 60 seconds
    hold.resolve();
    await pipeline.idle();

    expect(store.scores.size).toBe(0);
    expect(store.players.get('ply_1')?.state).toBe('PLAYING');
    expect(emitted).toEqual([]);
  });

  it('a storage failure marks the prompt FAILED so the player can retry', async () => {
    const p = store.add('ply_1', 'Barnaby, hi');
    store.commitScore = () => Promise.reject(new Error('Firestore down'));
    pipeline.enqueue(p);
    await pipeline.idle();

    expect(store.status(p.promptId)).toBe('FAILED');
    expect(events()).toEqual(['player:ply_1 prompt:failed']);
  });

  it('never sends blocked text, the rubric or feedback to the display', async () => {
    pipeline.enqueue(store.add('ply_1', `secret ${FAKE_BLOCK_MARKER}`));
    pipeline.enqueue(store.add('ply_2', 'Barnaby, a fair offer'));
    await pipeline.idle();

    const shared = JSON.stringify(emitted.filter((e) => e.to === 'display' || e.to.startsWith('all:')));
    expect(shared).not.toContain('secret');
    expect(shared).not.toContain('scoringCriteria');
    expect(shared).not.toContain('feedback');
  });
});
