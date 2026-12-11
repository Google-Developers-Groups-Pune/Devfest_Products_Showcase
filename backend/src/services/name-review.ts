import type { Logger } from 'pino';
import type { Clock } from '../core/clock.js';
import { AppError } from '../core/errors.js';
import { currentContext } from '../core/request-context.js';
import type { EventStatus, PlayerDoc, SessionDoc } from '../data/types.js';
import type { SessionPhase } from '../domain/state-machines/index.js';
import { namesRevealed } from '../projections/state.js';
import type { RealtimeEmitter } from '../realtime/emitter.js';
import type { PublicPlayer } from '../realtime/events.js';
import { FULL_NAME_MAX_CHARS, labelPlayers } from './join.js';

/**
 * Controller name review (BE-39, API 30, D16). The Controller approves a name, or rejects it
 * and types a replacement. Nobody else sees any name until every one is approved: then
 * `players:revealed` sends them all at once.
 */

/** Names can be reviewed before the round starts. From PLAYING on they are locked. */
export const NAME_REVIEW_PHASES: readonly SessionPhase[] = ['JOINING', 'TREASURE_REVIEW', 'READY'];

export interface NameReviewCommand {
  playerId: string;
  /** The name typed by the Controller, trimmed. Null to approve the name as it is. */
  replacement: string | null;
  controllerId: string;
  correlationId: string;
  at: Date;
}

export interface NameReviewOutcome {
  sessionId: string;
  /** False for a repeated call that had nothing left to do: nothing was written. */
  changed: boolean;
  label: string;
  allApproved: boolean;
  /** The public list to send as `players:revealed`, or null when nothing is to be sent. */
  reveal: PublicPlayer[] | null;
}

export interface NameReviewStore {
  /** `system/eventStatus`. Undefined until the first close: the day is OPEN. */
  eventStatus(): Promise<EventStatus | undefined>;
  /**
   * In one transaction: applies `planNameReview` to the player's session, writing the changed
   * players and an audit entry.
   * Throws 404 NOT_FOUND (no such player in this event day) or 409 INVALID_PHASE.
   */
  review(command: NameReviewCommand): Promise<NameReviewOutcome>;
}

export interface NameReviewPlan {
  changed: boolean;
  /** Every player of the session after the review. */
  players: Array<{ id: string; data: PlayerDoc }>;
  /** Only what has to be written. */
  updates: Array<{ id: string; fields: Partial<PlayerDoc> }>;
  label: string;
  slotNumber: number;
  allApproved: boolean;
  /** True if `players:revealed` must be sent. */
  reveal: boolean;
}

/**
 * What one review changes. A replacement replaces the full name, and the public labels of the
 * whole session are worked out again with the join collision rule (BE-11), because a rename
 * can create or remove a collision for someone else.
 *
 * `players:revealed` is due when the last name is approved. It is also due when a name is
 * replaced after that and a label changes, so no screen keeps showing the rejected name.
 * Undefined if the player is not in this session.
 */
export function planNameReview(
  session: SessionDoc,
  players: ReadonlyArray<{ id: string; data: PlayerDoc }>,
  playerId: string,
  replacement: string | null,
): NameReviewPlan | undefined {
  const target = players.find((player) => player.id === playerId);
  if (!target) return undefined;

  const changed =
    target.data.nameReview !== 'APPROVED' || (replacement !== null && replacement !== target.data.fullName);
  const reviewed = players.map(({ id, data }) =>
    id === playerId
      ? { id, data: { ...data, fullName: replacement ?? data.fullName, nameReview: 'APPROVED' as const } }
      : { id, data },
  );
  const labels = labelPlayers(reviewed.map(({ data }) => data));
  const after = reviewed.map(({ id, data }, i) => ({ id, data: { ...data, firstName: labels[i] ?? '' } }));

  let labelChanged = false;
  const updates: NameReviewPlan['updates'] = [];
  for (const [i, { id, data }] of after.entries()) {
    const before = players[i]!.data;
    const fields: Partial<PlayerDoc> = {};
    if (data.firstName !== before.firstName) {
      fields.firstName = data.firstName;
      labelChanged = true;
    }
    if (data.fullName !== before.fullName) fields.fullName = data.fullName;
    if (data.nameReview !== before.nameReview) fields.nameReview = 'APPROVED';
    if (Object.keys(fields).length > 0) updates.push({ id, fields });
  }

  const data = after.map((player) => player.data);
  const allApproved = namesRevealed(session, data);
  const wasRevealed = namesRevealed(
    session,
    players.map((player) => player.data),
  );
  const mine = after.find((player) => player.id === playerId)!.data;
  return {
    changed,
    players: changed ? after : [...players],
    updates: changed ? updates : [],
    label: changed ? mine.firstName : target.data.firstName,
    slotNumber: mine.slotNumber,
    allApproved,
    reveal: changed && allApproved && (!wasRevealed || labelChanged),
  };
}

export interface NameReviewServiceDeps {
  store: NameReviewStore;
  clock: Clock;
  logger: Logger;
  /** Absent in tests that do not check sockets. */
  emit?: Pick<RealtimeEmitter, 'toDisplay' | 'toPlayers'> | undefined;
}

/** API 30 response. */
export interface NameReviewView {
  player: { id: string; label: string; nameReview: 'APPROVED' };
  allApproved: boolean;
}

const badRequest = () => new AppError(400, 'BAD_REQUEST', 'The request could not be read.');

/** The replacement name from an API 30 body, or null for an approval. */
export function parseNameReview(body: unknown): string | null {
  if (typeof body !== 'object' || body === null) throw badRequest();
  const { decision, fullName } = body as { decision?: unknown; fullName?: unknown };
  if (decision === 'APPROVED') return null;
  if (decision !== 'RENAMED') throw badRequest();
  if (fullName !== undefined && fullName !== null && typeof fullName !== 'string') throw badRequest();
  const name = (fullName ?? '').trim();
  if (name === '') throw new AppError(422, 'NAME_REQUIRED', 'Please type the replacement name.');
  // Counted like join: emoji and other non-BMP characters once.
  if ([...name].length > FULL_NAME_MAX_CHARS) throw badRequest();
  return name;
}

export class NameReviewService {
  constructor(private readonly deps: NameReviewServiceDeps) {}

  /** API 30 · `POST /api/controller/players/:id/name-review`. Safe to repeat. */
  async review(playerId: string, body: unknown, controllerId: string): Promise<NameReviewView> {
    const replacement = parseNameReview(body);
    await this.assertEventWritable();
    const outcome = await this.deps.store.review({
      playerId,
      replacement,
      controllerId,
      correlationId: currentContext()?.correlationId ?? 'unknown',
      at: this.deps.clock.now(),
    });

    const { sessionId, reveal } = outcome;
    if (reveal) {
      this.deps.emit?.toDisplay('players:revealed', { players: reveal });
      this.deps.emit?.toPlayers(sessionId, 'players:revealed', { players: reveal });
    }
    // Never log a name.
    if (outcome.changed) {
      this.deps.logger.info(
        { sessionId, playerId, renamed: replacement !== null, allApproved: outcome.allApproved },
        'Name reviewed',
      );
    }
    return { player: { id: playerId, label: outcome.label, nameReview: 'APPROVED' }, allApproved: outcome.allApproved };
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
