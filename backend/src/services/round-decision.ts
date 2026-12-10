import type { Logger } from 'pino';
import type { Clock } from '../core/clock.js';
import { AppError } from '../core/errors.js';
import { currentContext } from '../core/request-context.js';
import type { SessionPhase } from '../domain/state-machines/index.js';
import type { RealtimeEmitter } from '../realtime/emitter.js';
import type { PublicRankingEntry, SlotNumber, Winner } from '../realtime/events.js';
import { shapeFor } from './round-monitor.js';

/** Who did it, when, and the request it came from. Written to the audit log. */
export interface DecisionCommand {
  controllerId: string;
  correlationId: string;
  at: Date;
}

/** One ranked player, as stored in the result. */
export interface DecisionRankingEntry {
  slotNumber: number;
  label: string;
  bestScore: number | null;
}

export interface ConfirmOutcome {
  sessionId: string;
  /** True if this call confirmed it. False if it was already confirmed: nothing changed. */
  changed: boolean;
  roundNumber: number;
  confirmedAt: Date;
  /** The session phase after the call. */
  phase: SessionPhase;
  winner: DecisionRankingEntry;
  ranking: DecisionRankingEntry[];
  tieBreakExplanation: string | null;
}

export interface RoundDecisionStore {
  /**
   * One transaction: result CONFIRMED with `roundNumber` (confirmed rounds of the day plus one)
   * and `confirmedAt`, every player's entrance ID USED, players COMPLETE, phase RESULTS, the
   * event's CSV marked out of date, and an audit entry. The winner is the one already stored in
   * the result: nothing here can change it. If the result is already CONFIRMED, returns it and
   * changes nothing.
   * Throws 404 NOT_FOUND (no such round), 409 INVALID_PHASE or 409 NO_WINNER.
   */
  confirm(roundId: string, command: DecisionCommand): Promise<ConfirmOutcome>;
  /**
   * One transaction: phase DISCARDED, result DISCARDED (no winner), the players' entrance IDs
   * released, their player tokens revoked, and an audit entry with the reason.
   * Throws 404 NOT_FOUND or 409 INVALID_PHASE.
   */
  discard(roundId: string, command: DecisionCommand & { reason: string }): Promise<{ sessionId: string }>;
}

export interface RoundDecisionDeps {
  store: RoundDecisionStore;
  emit: Pick<RealtimeEmitter, 'toAll'>;
  clock: Clock;
  logger: Logger;
}

/** API 13 response. */
export interface ConfirmedView {
  result: { status: 'CONFIRMED'; roundNumber: number; confirmedAt: string };
  session: { phase: SessionPhase };
}

/** API 14 response. */
export interface DiscardedView {
  session: { id: string; phase: 'DISCARDED' };
}

const publicEntry = (entry: DecisionRankingEntry, rank: number): PublicRankingEntry => ({
  rank,
  slotNumber: entry.slotNumber as SlotNumber,
  label: entry.label,
  shape: shapeFor(entry.slotNumber),
  bestScore: entry.bestScore,
});

/**
 * Confirm and discard (BE-25): the only two actions after a round. Confirm takes no winner
 * input; it accepts the system's winner. Discard ends the session with no winner (D34).
 */
export class RoundDecisionService {
  constructor(private readonly deps: RoundDecisionDeps) {}

  /** API 13 · `POST /api/controller/rounds/:id/confirm`. Safe to repeat. */
  async confirm(roundId: string, controllerId: string): Promise<ConfirmedView> {
    const at = this.deps.clock.now();
    const outcome = await this.deps.store.confirm(roundId, { controllerId, correlationId: correlationId(), at });

    if (outcome.changed) {
      const { emit, logger } = this.deps;
      emit.toAll(outcome.sessionId, 'phase:changed', {
        sessionId: outcome.sessionId,
        phase: 'RESULTS',
        previousPhase: 'RESULT_PENDING',
        at: at.toISOString(),
      });
      const winner: Winner = {
        slotNumber: outcome.winner.slotNumber as SlotNumber,
        label: outcome.winner.label,
        shape: shapeFor(outcome.winner.slotNumber),
        bestScore: outcome.winner.bestScore ?? 0,
      };
      emit.toAll(outcome.sessionId, 'result:confirmed', {
        roundId,
        roundNumber: outcome.roundNumber,
        winner,
        ranking: outcome.ranking.map((entry, i) => publicEntry(entry, i + 1)),
        tieBreakExplanation: outcome.tieBreakExplanation,
      });
      logger.info({ sessionId: outcome.sessionId, roundId, roundNumber: outcome.roundNumber }, 'Result confirmed');
    }

    return {
      result: { status: 'CONFIRMED', roundNumber: outcome.roundNumber, confirmedAt: outcome.confirmedAt.toISOString() },
      session: { phase: outcome.phase },
    };
  }

  /** API 14 · `POST /api/controller/rounds/:id/discard`. The reason goes to the audit log only. */
  async discard(roundId: string, reason: unknown, controllerId: string): Promise<DiscardedView> {
    const text = typeof reason === 'string' ? reason.trim() : '';
    if (text === '') throw new AppError(422, 'REASON_REQUIRED', 'Please give a reason for discarding.');

    const at = this.deps.clock.now();
    const { sessionId } = await this.deps.store.discard(roundId, {
      controllerId,
      correlationId: correlationId(),
      at,
      reason: text,
    });

    // The reason is never sent to phones or the display, and never logged.
    const { emit, logger } = this.deps;
    emit.toAll(sessionId, 'phase:changed', {
      sessionId,
      phase: 'DISCARDED',
      previousPhase: 'RESULT_PENDING',
      at: at.toISOString(),
    });
    emit.toAll(sessionId, 'round:discarded', { sessionId, roundId });
    logger.info({ sessionId, roundId }, 'Round discarded');
    return { session: { id: sessionId, phase: 'DISCARDED' } };
  }
}

function correlationId(): string {
  return currentContext()?.correlationId ?? 'none';
}
