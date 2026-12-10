import type { Logger } from 'pino';
import type { Clock } from '../core/clock.js';
import { AppError } from '../core/errors.js';
import { currentContext } from '../core/request-context.js';
import type { EventStatus, Shape } from '../data/types.js';
import type { SessionPhase } from '../domain/state-machines/index.js';
import type { RealtimeEmitter } from '../realtime/emitter.js';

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
  /** Filled in by BE-19 (treasure review). Null until then. */
  treasure: null;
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
}

export interface SessionServiceDeps {
  store: SessionStore;
  clock: Clock;
  logger: Logger;
  /** Absent in tests that do not check sockets. */
  emit?: Pick<RealtimeEmitter, 'toController' | 'toDisplay'> | undefined;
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

  async dashboard(): Promise<DashboardView> {
    const now = this.deps.clock.now();
    return { serverNow: now.toISOString(), ...(await this.deps.store.dashboard(now)) };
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

/** "Round length changed - 120s", for the audit panel. */
export function durationChangedSummary(roundDurationSeconds: number): string {
  return `Round length changed - ${roundDurationSeconds}s`;
}

/** "Session opened - 5 players - 90s round", as in the contract's audit example. */
export function sessionOpenedSummary(input: OpenSessionInput): string {
  return `Session opened - ${input.capacity} players - ${input.roundDurationSeconds}s round`;
}
