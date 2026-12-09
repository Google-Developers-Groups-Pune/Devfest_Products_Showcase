import type { Logger } from 'pino';
import type { Clock } from '../core/clock.js';
import { AppError } from '../core/errors.js';
import type { RankedPlayer } from '../domain/result/result-calculator.js';
import type { TimedRound } from '../jobs/round-timer.js';
import type { RealtimeEmitter } from '../realtime/emitter.js';
import type { Shape, SlotNumber, Timestamp, Winner } from '../realtime/events.js';
import { shapeFor } from './round-monitor.js';

/** Results wait up to 60 seconds after `roundEndAt` for accepted prompts to finish (D41). */
export const RESULT_WAIT_MS = 60_000;
/** How often the wait checks for unfinished prompts. */
export const RESULT_POLL_MS = 1000;
/** If saving the result fails, try again after this. A restart recovers it too. */
export const RESULT_RETRY_MS = 2000;

/** Player text for a prompt still unscored when results are taken. */
export const UNFINISHED_MESSAGE = 'Time ran out before we could score that one.';

export interface StoredResult {
  roundId: string;
  confirmation: 'PROVISIONAL' | 'CONFIRMED' | 'DISCARDED';
  ranking: RankedPlayer[];
  winner: RankedPlayer | null;
  tieBreakExplanation: string | null;
}

export type SettleOutcome =
  | { kind: 'WAITING'; unfinished: number }
  | {
      kind: 'SAVED';
      /** False if a result was already stored: that one is returned, unchanged. */
      created: boolean;
      result: StoredResult;
      /** Prompts this call marked FAILED, so their players can be told. */
      failed: Array<{ playerId: string; promptId: string }>;
    };

export interface RoundResultStore {
  /**
   * One transaction. If a result exists, returns it. Otherwise, if any accepted prompt is not
   * yet scored and `now` is before `deadline`, changes nothing and returns WAITING. Otherwise
   * marks the unscored prompts FAILED, calculates the result in plain code and stores it as
   * PROVISIONAL. Prompt intake refuses new prompts once the result exists (BE-21), so none can
   * slip in after it is calculated.
   */
  settle(round: { sessionId: string; roundId: string }, at: { now: Date; deadline: Date }): Promise<SettleOutcome>;
  /** RESULT_PENDING sessions whose round has no result yet, to finish on process start. */
  listPending(): Promise<TimedRound[]>;
  /** Undefined if no round has this ID; `result` undefined if it has none yet. */
  find(roundId: string): Promise<{ sessionId: string; result: StoredResult | undefined } | undefined>;
}

export interface RoundResultDeps {
  store: RoundResultStore;
  emit: Pick<RealtimeEmitter, 'toController' | 'toDisplay' | 'toPlayer'>;
  clock: Clock;
  logger: Logger;
  /** Waits between checks. Tests pass one that advances a FakeClock. */
  sleep?: (ms: number) => Promise<void>;
  waitMs?: number;
  pollMs?: number;
  retryMs?: number;
}

export interface RankingEntryView {
  rank: number;
  playerId: string;
  slotNumber: SlotNumber;
  label: string;
  shape: Shape;
  bestScore: number | null;
  decidingSubmissionId?: string;
  decidingSequence?: number;
  decidingReceivedAt?: Timestamp;
}

/** API 12 response. */
export interface RoundResultView {
  status: 'PROVISIONAL' | 'CONFIRMED';
  winner: Winner | null;
  ranking: RankingEntryView[];
  tieBreakExplanation: string | null;
  canConfirm: boolean;
}

export function winnerView(winner: RankedPlayer | null): Winner | null {
  if (!winner || winner.bestScore === null) return null;
  return {
    slotNumber: winner.slotNumber as SlotNumber,
    label: winner.label,
    shape: shapeFor(winner.slotNumber),
    bestScore: winner.bestScore,
  };
}

/**
 * Round end and resultCalculator (BE-24). Called once the round timer has moved the session to
 * RESULT_PENDING and sent `round:ended` (BE-20). Waits for accepted prompts, then stores the
 * provisional result and sends `result:provisional`. No AI anywhere in this path (D51).
 */
export class RoundResultService {
  private readonly settling = new Set<string>();
  private readonly retries = new Map<string, NodeJS.Timeout>();
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly waitMs: number;
  private readonly pollMs: number;
  private readonly retryMs: number;

  constructor(private readonly deps: RoundResultDeps) {
    this.sleep = deps.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.waitMs = deps.waitMs ?? RESULT_WAIT_MS;
    this.pollMs = deps.pollMs ?? RESULT_POLL_MS;
    this.retryMs = deps.retryMs ?? RESULT_RETRY_MS;
  }

  /** For the BE-20 timer: starts settling and returns at once. Retries until it succeeds. */
  onRoundEnded(round: TimedRound): void {
    void this.finalize(round).catch((err: unknown) => {
      this.deps.logger.error({ err, roundId: round.roundId }, 'Could not settle the result, retrying');
      if (this.retries.has(round.roundId)) return;
      this.retries.set(
        round.roundId,
        setTimeout(() => {
          this.retries.delete(round.roundId);
          this.onRoundEnded(round);
        }, this.retryMs),
      );
    });
  }

  /**
   * Waits until every accepted prompt is scored, or `roundEndAt + 60 s`, then stores the
   * result. Safe to call twice: a second call while one runs returns undefined, and a call
   * after it is stored returns the stored result without sending anything again.
   */
  async finalize(round: TimedRound): Promise<StoredResult | undefined> {
    if (this.settling.has(round.roundId)) return undefined;
    this.settling.add(round.roundId);
    try {
      const deadline = new Date(round.roundEndAt.getTime() + this.waitMs);
      for (;;) {
        const outcome = await this.deps.store.settle(round, { now: this.deps.clock.now(), deadline });
        if (outcome.kind === 'SAVED') {
          if (outcome.created) this.publish(outcome);
          return outcome.result;
        }
        await this.sleep(this.pollMs);
      }
    } finally {
      this.settling.delete(round.roundId);
    }
  }

  /** On process start: settles every round left in RESULT_PENDING with no result. */
  async recover(): Promise<number> {
    const pending = await this.deps.store.listPending();
    for (const round of pending) this.onRoundEnded(round);
    return pending.length;
  }

  stop(): void {
    for (const handle of this.retries.values()) clearTimeout(handle);
    this.retries.clear();
  }

  /** API 12 · `GET /api/controller/rounds/:id/result`. */
  async view(roundId: string): Promise<RoundResultView> {
    const found = await this.deps.store.find(roundId);
    if (!found) throw new AppError(404, 'NOT_FOUND', 'That round was not found.');
    const { result } = found;
    // A discarded round has no result to show (BE-25).
    if (!result || result.confirmation === 'DISCARDED') {
      throw new AppError(409, 'RESULT_NOT_READY', 'The result is not ready yet.');
    }
    const winner = winnerView(result.winner);
    return {
      status: result.confirmation,
      winner,
      ranking: result.ranking.map((entry) => ({
        rank: entry.rank,
        playerId: entry.playerId,
        slotNumber: entry.slotNumber as SlotNumber,
        label: entry.label,
        shape: shapeFor(entry.slotNumber),
        bestScore: entry.bestScore,
        ...(entry.deciding && {
          decidingSubmissionId: entry.deciding.promptId,
          decidingSequence: entry.deciding.sequence,
          decidingReceivedAt: entry.deciding.receivedAt.toISOString(),
        }),
      })),
      tieBreakExplanation: result.tieBreakExplanation,
      canConfirm: result.confirmation === 'PROVISIONAL' && winner !== null,
    };
  }

  private publish(outcome: Extract<SettleOutcome, { kind: 'SAVED' }>): void {
    const { emit } = this.deps;
    // Unscored prompts fail quietly: no Controller warning (D41). Only their player hears.
    for (const prompt of outcome.failed) {
      emit.toPlayer(prompt.playerId, 'prompt:failed', { promptId: prompt.promptId, message: UNFINISHED_MESSAGE, canRetry: false });
    }
    const payload = { roundId: outcome.result.roundId, winner: winnerView(outcome.result.winner) };
    emit.toDisplay('result:provisional', payload);
    emit.toController('result:provisional', payload);
    this.deps.logger.info(
      { roundId: outcome.result.roundId, failed: outcome.failed.length, hasWinner: payload.winner !== null },
      'Provisional result stored',
    );
  }
}
