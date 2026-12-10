import type { Logger } from 'pino';
import type { Clock } from '../core/clock.js';
import { AppError } from '../core/errors.js';
import { currentContext } from '../core/request-context.js';
import type { EventStatus, Shape } from '../data/types.js';
import type { SessionPhase } from '../domain/state-machines/index.js';
import type { RealtimeEmitter } from '../realtime/emitter.js';
import type { ControllerTreasureView, TreasureService } from './treasure-review.js';

/**
 * Open a session (API 4) and the Controller dashboard hydrate (API 5). BE-08.
 *
 * Only one session is open at a time. A new one is allowed once the current one has ended:
 * CLOSED, or DISCARDED (D34: "the same people can join a new session with new codes").
 */

export interface OpenSessionInput {
  capacity: number;
  roundDurationSeconds: number;
}

export type SlotState = 'UNJOINED' | 'LOBBY' | 'PLAYING' | 'LOCKED_100' | 'DISCONNECTED' | 'RESULT_PENDING' | 'COMPLETE';

/** Controller view of a slot (contract `ControllerSlot`). Holds full names and entrance IDs. */
export interface ControllerSlotView {
  slotNumber: number;
  code: string;
  shape: Shape;
  slotState: SlotState;
  player: {
    id: string;
    label: string;
    fullName: string;
    entranceId: string;
    connection: 'CONNECTED' | 'DISCONNECTED';
    bestScore: number | null;
    nameReview: 'PENDING' | 'APPROVED';
  } | null;
}

export interface OpenedSession {
  session: {
    id: string;
    phase: SessionPhase;
    capacity: number;
    roundDurationSeconds: number;
    joinedCount: number;
    createdAt: string;
  };
  slots: ControllerSlotView[];
}

/** API 5 body (contract `ControllerDashboard`). */
export interface DashboardView {
  serverNow: string;
  eventDay: {
    /** Null before the first session of the day, and after closure deleted the event day. */
    id: string | null;
    status: EventStatus;
    confirmedCount: number;
    csvExportedAt: string | null;
    csvUpToDate: boolean;
    lastSettings: { capacity: number; roundDurationSeconds: number } | null;
    winners: Array<{ roundNumber: number; fullName: string; score: number }>;
  };
  session: {
    id: string;
    phase: SessionPhase;
    capacity: number;
    roundDurationSeconds: number;
    joinedCount: number;
  } | null;
  slots: ControllerSlotView[];
  /** The session's treasure once READY or APPROVED, with a fresh 15-minute image URL (BE-19). */
  treasure: ControllerTreasureView | null;
  round: {
    roundId: string;
    roundNumber: number;
    durationSeconds: number;
    startedAt: string | null;
    roundEndAt: string | null;
  } | null;
  audit: Array<{ at: string; summary: string }>;
}

export interface OpenSessionCommand extends OpenSessionInput {
  controllerId: string;
  correlationId: string;
  at: Date;
}

/** Phases in which the round length can still change (API 6). It is locked once the round starts. */
export const DURATION_CHANGE_PHASES: readonly SessionPhase[] = ['JOINING', 'TREASURE_REVIEW', 'READY'];

export interface ChangeDurationCommand {
  sessionId: string;
  roundDurationSeconds: number;
  controllerId: string;
  correlationId: string;
  at: Date;
}

/** API 6 response. */
export interface ChangedDuration {
  session: { id: string; roundDurationSeconds: number };
}

/** Phases a session can be abandoned from (API 28, D31). A reason is required. */
export const ABANDON_PHASES: readonly SessionPhase[] = ['JOINING', 'TREASURE_REVIEW', 'READY'];

export interface CloseSessionCommand {
  sessionId: string;
  /** Trimmed. Null if none was given. Required to abandon, optional from RESULTS. */
  reason: string | null;
  controllerId: string;
  correlationId: string;
  at: Date;
}

export interface NextGroupCommand {
  sessionId: string;
  idempotencyKey: string;
  controllerId: string;
  correlationId: string;
  at: Date;
}

export interface NextGroupResult extends OpenedSession {
  closedSessionId: string;
  /** True if this key was used before: nothing changed and the same new session is returned. */
  replayed: boolean;
}

/** API 28 response. */
export interface ClosedSessionView {
  session: { id: string; phase: 'CLOSED' };
}

/** API 29 response. */
export interface NextGroupView extends OpenedSession {
  closedSessionId: string;
}

export interface SessionStore {
  /** `system/eventStatus`. Undefined until the first close: the day is OPEN. */
  eventStatus(): Promise<EventStatus | undefined>;
  /**
   * In one transaction: creates the event day if there is none, refuses with 409
   * SESSION_ALREADY_ACTIVE if a session is still open, then writes the session, its slots
   * and the audit entry.
   */
  openSession(command: OpenSessionCommand): Promise<OpenedSession>;
  dashboard(now: Date): Promise<Omit<DashboardView, 'serverNow'>>;
  /**
   * In one transaction: 404 NOT_FOUND if the session is not in the current event day,
   * 409 INVALID_PHASE unless it is in `DURATION_CHANGE_PHASES`; otherwise sets the session's
   * round length and that of its round if one exists and has not started (BE-20 reads it
   * inside its start transaction), and writes an audit entry.
   */
  changeDuration(command: ChangeDurationCommand): Promise<ChangedDuration>;
  /**
   * API 28, in one transaction: from `ABANDON_PHASES` (422 REASON_REQUIRED without a reason)
   * releases the players' RESERVED entrance IDs; from RESULTS keeps them (they are USED).
   * Either way: phase CLOSED, player tokens revoked, audit "Session closed" with the reason.
   * 404 NOT_FOUND, 409 INVALID_PHASE from any other phase.
   */
  closeSession(command: CloseSessionCommand): Promise<void>;
  /**
   * API 29, in one transaction: closes a RESULTS session (tokens revoked) and opens the next
   * one with the same capacity and round length, with new codes. A repeated key returns the
   * session it opened, changing nothing. 404 NOT_FOUND, 409 INVALID_PHASE.
   */
  nextGroup(command: NextGroupCommand): Promise<NextGroupResult>;
}

export interface SessionServiceDeps {
  store: SessionStore;
  clock: Clock;
  logger: Logger;
  /** Absent in tests that do not check sockets. */
  emit?: Pick<RealtimeEmitter, 'toController' | 'toDisplay' | 'toAll' | 'disconnectSession'> | undefined;
  /** Fills the dashboard's treasure (BE-19). Absent: always null. */
  treasure?: Pick<TreasureService, 'view'> | undefined;
}

export class SessionService {
  constructor(private readonly deps: SessionServiceDeps) {}

  async open(input: OpenSessionInput, controllerId: string): Promise<OpenedSession> {
    await this.assertEventWritable();

    const opened = await this.deps.store.openSession({
      ...input,
      controllerId,
      correlationId: currentContext()?.correlationId ?? 'unknown',
      at: this.deps.clock.now(),
    });

    const payload = {
      sessionId: opened.session.id,
      capacity: opened.session.capacity,
      roundDurationSeconds: opened.session.roundDurationSeconds,
    };
    this.deps.emit?.toController('session:opened', payload);
    this.deps.emit?.toDisplay('session:opened', payload);
    this.deps.logger.info(payload, 'Session opened');
    return opened;
  }

  /** API 6 · `PATCH /api/controller/sessions/:id/duration` (BE-09). Positive whole seconds, no maximum. */
  async changeDuration(sessionId: string, roundDurationSeconds: number, controllerId: string): Promise<ChangedDuration> {
    await this.assertEventWritable();
    const changed = await this.deps.store.changeDuration({
      sessionId,
      roundDurationSeconds,
      controllerId,
      correlationId: currentContext()?.correlationId ?? 'unknown',
      at: this.deps.clock.now(),
    });
    this.deps.logger.info({ sessionId, roundDurationSeconds }, 'Round length changed');
    return changed;
  }

  /** API 28 · `POST /api/controller/sessions/:id/close` (BE-36). Abandon, or end after results. */
  async close(sessionId: string, reason: unknown, controllerId: string): Promise<ClosedSessionView> {
    await this.assertEventWritable();
    const text = typeof reason === 'string' ? reason.trim() : '';
    await this.deps.store.closeSession({
      sessionId,
      reason: text === '' ? null : text,
      controllerId,
      correlationId: currentContext()?.correlationId ?? 'unknown',
      at: this.deps.clock.now(),
    });
    this.ended(sessionId, false);
    return { session: { id: sessionId, phase: 'CLOSED' } };
  }

  /**
   * API 29 · `POST /api/controller/sessions/:id/next-group` (BE-36). Only the Controller
   * moves on from RESULTS: nothing here runs on a timer (D2).
   */
  async nextGroup(sessionId: string, idempotencyKey: string | undefined, controllerId: string): Promise<NextGroupView> {
    const key = idempotencyKey?.trim() ?? '';
    if (key === '') throw new AppError(400, 'IDEMPOTENCY_KEY_REQUIRED', 'Something went wrong. Please try again.');
    await this.assertEventWritable();
    const { replayed, closedSessionId, ...opened } = await this.deps.store.nextGroup({
      sessionId,
      idempotencyKey: key,
      controllerId,
      correlationId: currentContext()?.correlationId ?? 'unknown',
      at: this.deps.clock.now(),
    });
    if (!replayed) {
      this.ended(closedSessionId, true);
      const payload = {
        sessionId: opened.session.id,
        capacity: opened.session.capacity,
        roundDurationSeconds: opened.session.roundDurationSeconds,
      };
      this.deps.emit?.toController('session:opened', payload);
      this.deps.emit?.toDisplay('session:opened', payload);
      this.deps.logger.info({ closedSessionId, ...payload }, 'Next group opened');
    }
    return { closedSessionId, ...opened };
  }

  async dashboard(): Promise<DashboardView> {
    const now = this.deps.clock.now();
    const view = await this.deps.store.dashboard(now);
    const treasure = view.session && this.deps.treasure ? await this.deps.treasure.view(view.session.id) : null;
    return { serverNow: now.toISOString(), ...view, treasure };
  }

  /** `session:closed` first, then the phones are disconnected: they keep the result until now (D30). */
  private ended(sessionId: string, nextSessionOpened: boolean): void {
    this.deps.emit?.toAll(sessionId, 'session:closed', { sessionId, nextSessionOpened });
    this.deps.emit?.disconnectSession(sessionId);
    this.deps.logger.info({ sessionId, nextSessionOpened }, 'Session closed');
  }

  /** Controller game actions are refused once the event day is closing or closed (D44, BE-29). */
  private async assertEventWritable(): Promise<void> {
    const status = await this.deps.store.eventStatus();
    if (status === 'CLOSING_FAILED') {
      throw new AppError(409, 'EVENT_CLOSING_FAILED', 'Closing the event failed. Retry the close first.');
    }
    if (status === 'CLOSED' || status === 'CLOSING') {
      throw new AppError(409, 'EVENT_CLOSED', 'The event day is closed.');
    }
  }
}

/** "Session closed", with the reason where given (BE-36). The reason is stored separately too. */
export const SESSION_CLOSED_SUMMARY = 'Session closed';

/** "Round length changed - 120s", for the audit panel. */
export function durationChangedSummary(roundDurationSeconds: number): string {
  return `Round length changed - ${roundDurationSeconds}s`;
}

/** "Session opened - 5 players - 90s round", as in the contract's audit example. */
export function sessionOpenedSummary(input: OpenSessionInput): string {
  return `Session opened - ${input.capacity} players - ${input.roundDurationSeconds}s round`;
}
