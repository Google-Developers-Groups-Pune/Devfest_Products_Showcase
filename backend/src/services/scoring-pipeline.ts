import type { Logger } from 'pino';
import { isAgentError } from '../agents/errors.js';
import type {
  AgentName,
  EmojiAgent,
  EmojiReaction,
  FilterAgent,
  FilterResult,
  GuardAgent,
  GuardInput,
  GuardResult,
  HiddenRubric,
} from '../agents/types.js';
import type { Clock } from '../core/clock.js';
import type { PromptEvent, PromptStatus } from '../domain/state-machines/index.js';
import type { RealtimeEmitter } from '../realtime/emitter.js';
import type { SlotNumber } from '../realtime/events.js';
import type { PromptQueue, QueuedPrompt } from './prompt-intake.js';
import { shapeFor, type RoundMonitorService } from './round-monitor.js';

/** Player-facing texts. Never the filter's reason (D50) or the agent error. */
export const BLOCKED_MESSAGE = 'That prompt cannot be displayed. Try a different game-focused prompt.';
export const FAILED_MESSAGE = 'We could not score that one. Please try again.';

/** emojiAgent answers within 2 seconds or not at all (BE-18). The pipeline enforces it too. */
export const EMOJI_TIMEOUT_MS = 2000;

/** Prompts scored at the same time. Enough for 5 players typing fast; keeps the model quota safe. */
export const DEFAULT_CONCURRENCY = 16;

const NO_REACTION: EmojiReaction = { reaction: null, expression: 'NEUTRAL' };

/** What the pipeline needs to score one prompt. The rubric stays on the server. */
export interface ScoringContext {
  status: PromptStatus;
  sequence: number;
  /** The player's trimmed text. Untrusted. */
  text: string;
  player: { slotNumber: number; label: string };
  treasure: GuardInput['treasure'];
  rubric: HiddenRubric;
}

/** A stored score and what it changed. */
export interface CommittedScore {
  /** False if a score was already stored: that one is returned, unchanged. */
  committed: boolean;
  score: number;
  feedback: string;
  /** The player's best score in the round, this one included. */
  bestScore: number;
  /** True only if this commit moved the player to LOCKED_100. */
  unlocked: boolean;
  /** Labels of every player who has scored 100 in the round, in slot order. */
  unlockedLabels: string[];
  /** False once the session is no longer PLAYING or RESULT_PENDING (discarded, closed): nothing more is shown. */
  sessionLive: boolean;
}

export interface ScoringStore {
  /** Undefined if the prompt, its round or its treasure is missing. */
  load(prompt: QueuedPrompt): Promise<ScoringContext | undefined>;
  /**
   * Moves the prompt's status with the prompt state machine. Returns false, changing nothing,
   * if the move is not allowed from the stored status (another worker got there first).
   */
  transition(
    prompt: QueuedPrompt,
    event: PromptEvent,
    fields?: { filterDecision: 'ALLOWED' | 'BLOCKED'; displayText: string | null },
  ): Promise<boolean>;
  /**
   * One transaction: skips if a score already exists for this prompt (a score never changes),
   * otherwise stores it, moves the prompt SCORING to SCORED, and on 100 moves the player
   * PLAYING to LOCKED_100. Returns undefined, storing nothing, if the prompt is no longer
   * SCORING: the round end marked it FAILED (BE-24).
   */
  commitScore(prompt: QueuedPrompt, result: GuardResult, committedAt: Date): Promise<CommittedScore | undefined>;
  /** The stored score of a SCORED prompt, for recovery. `committed` and `unlocked` are false. */
  loadScore(prompt: QueuedPrompt): Promise<CommittedScore | undefined>;
  /** Only display-safe reactions are passed in. */
  saveReaction(prompt: QueuedPrompt, reaction: { expression: string; reaction: string }): Promise<void>;
  /** One failed agent call, counted on the live monitor (BE-26). Never the prompt text. */
  recordAgentError(prompt: QueuedPrompt, error: { agent: AgentName; code: string; at: Date }): Promise<void>;
  /** Prompts of PLAYING or RESULT_PENDING sessions that are not BLOCKED, FAILED or DISPLAYED. */
  listUnfinished(): Promise<QueuedPrompt[]>;
}

export interface ScoringPipelineDeps {
  store: ScoringStore;
  agents: { filter: FilterAgent; guard: GuardAgent; emoji: EmojiAgent };
  emit: Pick<RealtimeEmitter, 'toAll' | 'toPlayer' | 'toController' | 'toDisplay'>;
  /** Sends `monitor:stats` after a tile moves (BE-26). Optional until it is wired in. */
  monitor?: Pick<RoundMonitorService, 'publishStats'>;
  clock: Clock;
  logger: Logger;
  concurrency?: number;
  emojiTimeoutMs?: number;
}

/**
 * The async scoring pipeline (BE-22): filter, guard, commit once, publish.
 *
 * In-process: the backend is a single instance (D1). Each prompt runs on its own, up to
 * `concurrency` at a time, so one slow prompt never holds up another player. A player may
 * have several prompts in flight, and those still running when the player unlocks finish
 * normally. Identical text from two players is scored independently (D18).
 */
export class ScoringPipeline implements PromptQueue {
  private readonly inFlight = new Set<string>();
  private readonly waiting: QueuedPrompt[] = [];
  private running = 0;
  private idleWaiters: Array<() => void> = [];
  private readonly concurrency: number;
  private readonly emojiTimeoutMs: number;

  constructor(private readonly deps: ScoringPipelineDeps) {
    this.concurrency = deps.concurrency ?? DEFAULT_CONCURRENCY;
    this.emojiTimeoutMs = deps.emojiTimeoutMs ?? EMOJI_TIMEOUT_MS;
  }

  /** Never blocks: the prompt is already stored (BE-21). A prompt already queued is ignored. */
  enqueue(prompt: QueuedPrompt): void {
    if (this.inFlight.has(prompt.promptId)) return;
    this.inFlight.add(prompt.promptId);
    this.waiting.push(prompt);
    this.drain();
  }

  /** Drops prompts not yet started, when the event day closes (BE-29). Those running finish. */
  clear(): void {
    for (const prompt of this.waiting.splice(0)) this.inFlight.delete(prompt.promptId);
  }

  /** On process start: re-queues every prompt that is not in a final state. */
  async recover(): Promise<number> {
    const unfinished = await this.deps.store.listUnfinished();
    for (const prompt of unfinished) this.enqueue(prompt);
    if (unfinished.length > 0) this.deps.logger.info({ count: unfinished.length }, 'Re-queued unfinished prompts');
    return unfinished.length;
  }

  /** Resolves once nothing is queued or running. For tests and shutdown. */
  idle(): Promise<void> {
    if (this.inFlight.size === 0) return Promise.resolve();
    return new Promise((resolve) => this.idleWaiters.push(resolve));
  }

  private drain(): void {
    while (this.running < this.concurrency) {
      const next = this.waiting.shift();
      if (!next) return;
      this.running += 1;
      void this.process(next).finally(() => {
        this.running -= 1;
        this.inFlight.delete(next.promptId);
        this.drain();
        if (this.inFlight.size === 0) {
          const waiters = this.idleWaiters;
          this.idleWaiters = [];
          for (const resolve of waiters) resolve();
        }
      });
    }
  }

  private async process(prompt: QueuedPrompt): Promise<void> {
    try {
      await this.run(prompt);
    } catch (err) {
      // Storage or emit failure. Fail the prompt if it can still move, so the player can retry.
      this.deps.logger.error({ err, promptId: prompt.promptId, roundId: prompt.roundId }, 'Scoring pipeline error');
      try {
        if (await this.deps.store.transition(prompt, 'FAIL')) this.failed(prompt);
      } catch (failErr) {
        this.deps.logger.error({ err: failErr, promptId: prompt.promptId }, 'Could not mark prompt FAILED');
      }
    }
  }

  private async run(prompt: QueuedPrompt): Promise<void> {
    const { store } = this.deps;
    const ctx = await store.load(prompt);
    if (!ctx) {
      this.deps.logger.warn({ promptId: prompt.promptId, roundId: prompt.roundId }, 'Prompt to score not found');
      return;
    }
    let status = ctx.status;

    if (status === 'RECEIVED' || status === 'FILTERING') {
      if (status === 'RECEIVED' && !(await store.transition(prompt, 'START_FILTER'))) return;
      const filter = await this.filter(prompt, ctx.text);
      if (filter.decision === 'BLOCK') {
        // Stop here: no score, no feed, no emoji. Only this player hears about it.
        if (!(await store.transition(prompt, 'FILTER_BLOCKED', { filterDecision: 'BLOCKED', displayText: null }))) return;
        this.deps.emit.toPlayer(prompt.playerId, 'prompt:blocked', { promptId: prompt.promptId, message: BLOCKED_MESSAGE });
        await this.publishStats(prompt);
        return;
      }
      if (!(await store.transition(prompt, 'FILTER_APPROVED', { filterDecision: 'ALLOWED', displayText: ctx.text }))) return;
      status = 'APPROVED';
    }

    if (status === 'APPROVED') {
      if (!(await store.transition(prompt, 'START_SCORING'))) return;
      status = 'SCORING';
    }

    let scored: CommittedScore | undefined;
    if (status === 'SCORING') {
      let result: GuardResult;
      try {
        result = await this.deps.agents.guard.score({ promptText: ctx.text, treasure: ctx.treasure, rubric: ctx.rubric });
      } catch (err) {
        // The gateway has already retried. No score for this prompt.
        await this.agentError(prompt, 'guard', err);
        if (await store.transition(prompt, 'FAIL')) this.failed(prompt);
        await this.publishStats(prompt);
        return;
      }
      scored = await store.commitScore(prompt, result, this.deps.clock.now());
    } else if (status === 'SCORED') {
      scored = await store.loadScore(prompt);
    }
    if (!scored) return;

    await this.publish(prompt, ctx, scored);
  }

  /** Score first, so the emoji can never hold it up; then the reaction and the feed. */
  private async publish(prompt: QueuedPrompt, ctx: ScoringContext, scored: CommittedScore): Promise<void> {
    const { emit } = this.deps;
    emit.toPlayer(prompt.playerId, 'prompt:scored', {
      promptId: prompt.promptId,
      score: scored.score,
      feedback: scored.feedback,
      bestScore: scored.bestScore,
    });
    if (scored.unlocked && scored.sessionLive) {
      emit.toAll(prompt.sessionId, 'player:unlocked', {
        slotNumber: ctx.player.slotNumber as SlotNumber,
        label: ctx.player.label,
        unlocked: scored.unlockedLabels,
      });
    }
    await this.publishStats(prompt);
    // A discarded or closed session's prompt never reaches the next group's screen.
    if (!scored.sessionLive) return;

    const reaction = await this.react(prompt, ctx, scored.score);
    if (reaction.reaction !== null) {
      await this.deps.store.saveReaction(prompt, { expression: reaction.expression, reaction: reaction.reaction });
    }
    const feed = {
      roundId: prompt.roundId,
      sequence: ctx.sequence,
      slotNumber: ctx.player.slotNumber as SlotNumber,
      label: ctx.player.label,
      shape: shapeFor(ctx.player.slotNumber),
      text: ctx.text,
      score: scored.score,
      bestScore: scored.bestScore,
      reaction: reaction.reaction,
      expression: reaction.expression,
    };
    emit.toDisplay('feed:update', feed);
    emit.toController('feed:update', feed);
    await this.deps.store.transition(prompt, 'DISPLAYED');
  }

  /** A filter that throws blocks to stay safe, like one that fails closed, and both count as agent errors. */
  private async filter(prompt: QueuedPrompt, text: string): Promise<FilterResult> {
    try {
      const result = await this.deps.agents.filter.checkPrompt(text);
      if (result.failedClosed) {
        await this.deps.store.recordAgentError(prompt, { agent: 'filter', code: 'FAILED_CLOSED', at: this.deps.clock.now() });
      }
      return result;
    } catch (err) {
      await this.agentError(prompt, 'filter', err);
      return { decision: 'BLOCK', reason: 'Filter failed', failedClosed: true };
    }
  }

  /**
   * The reaction, checked by the filter before it can be shown (BE-18). No fallback lines
   * (D42): on timeout, failure or a blocked reaction, no text and a neutral face (D49).
   */
  private async react(prompt: QueuedPrompt, ctx: ScoringContext, score: number): Promise<EmojiReaction> {
    let timer: NodeJS.Timeout | undefined;
    try {
      const timeout = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error('Emoji timeout')), this.emojiTimeoutMs);
      });
      const reaction = await Promise.race([
        this.deps.agents.emoji.react({ label: ctx.player.label, promptText: ctx.text, score }),
        timeout,
      ]);
      clearTimeout(timer);
      if (reaction.reaction === null) return { reaction: null, expression: reaction.expression };
      const text = [...reaction.reaction].slice(0, 100).join('');
      const check = await this.deps.agents.filter.checkReaction(text);
      if (check.decision !== 'ALLOW') return NO_REACTION;
      return { reaction: text, expression: reaction.expression };
    } catch (err) {
      clearTimeout(timer);
      await this.agentError(prompt, 'emoji', err).catch(() => undefined);
      return NO_REACTION;
    }
  }

  private failed(prompt: QueuedPrompt): void {
    this.deps.emit.toPlayer(prompt.playerId, 'prompt:failed', {
      promptId: prompt.promptId,
      message: FAILED_MESSAGE,
      canRetry: true,
    });
  }

  private async agentError(prompt: QueuedPrompt, agent: AgentName, err: unknown): Promise<void> {
    const code = isAgentError(err) ? err.code : err instanceof Error && err.message === 'Emoji timeout' ? 'TIMEOUT' : 'ERROR';
    this.deps.logger.warn({ agent, code, promptId: prompt.promptId, roundId: prompt.roundId }, 'Agent failed while scoring');
    await this.deps.store.recordAgentError(prompt, { agent, code, at: this.deps.clock.now() });
  }

  /** Best effort: a monitor failure never affects scoring. */
  private async publishStats(prompt: QueuedPrompt): Promise<void> {
    if (!this.deps.monitor) return;
    try {
      await this.deps.monitor.publishStats(prompt.roundId);
    } catch (err) {
      this.deps.logger.warn({ err, roundId: prompt.roundId }, 'Could not publish monitor stats');
    }
  }
}
