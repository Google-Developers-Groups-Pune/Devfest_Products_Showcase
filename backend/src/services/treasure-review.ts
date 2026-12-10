import { randomUUID } from 'node:crypto';
import type { Logger } from 'pino';
import { isAgentError } from '../agents/errors.js';
import type { FilterAgent, HiddenRubric, TreasureAgent } from '../agents/types.js';
import type { Clock } from '../core/clock.js';
import { AppError } from '../core/errors.js';
import { currentContext } from '../core/request-context.js';
import type { CandidateStatus, EventStatus, TreasureStage } from '../data/types.js';
import type { SessionPhase } from '../domain/state-machines/index.js';
import type { RealtimeEmitter } from '../realtime/emitter.js';
import { SIGNED_URL_TTL_SECONDS, type TreasureImageService } from './treasure-image.js';

/**
 * Treasure review (BE-19): APIs 7, 8 and 9, and the generation pipeline behind them.
 *
 * Pipeline, per try: text (treasureAgent), filter the text, image (BE-35, which filters the
 * image), then `treasure:ready` to the Controller. A filter block starts a new try silently,
 * up to 3 tries; blocked content is never stored or shown. After 3 blocked tries, or when an
 * agent fails (it has already retried itself), the candidate is FAILED and `treasure:failed`
 * lets the Controller retry.
 *
 * Generation runs in the background: API 7 answers 202 at once, because text and image take
 * 20 to 40 seconds. If the session closes meanwhile, the result is dropped.
 */

/** Tries per candidate before `treasure:failed`. */
export const MAX_TREASURE_TRIES = 3;

/**
 * A candidate still GENERATING after this long was cut off, such as by a server restart. A new
 * request marks it FAILED instead of refusing with GENERATION_IN_PROGRESS forever.
 */
export const GENERATION_STALE_MS = 3 * 60 * 1000;

export interface CandidateRef {
  eventId: string;
  sessionId: string;
  candidateId: string;
}

/** A candidate that passed every check, ready to store. */
export interface ReadyCandidate {
  title: string;
  visibleBackstory: string;
  visibleLockObjective: string;
  rubric: HiddenRubric;
  model: string;
  imagePath: string;
  imageModel: string;
}

/** Who did it, for the audit log. */
export interface ActionMeta {
  controllerId: string;
  correlationId: string;
  at: Date;
}

export interface StartedGeneration {
  eventId: string;
  previousPhase: SessionPhase;
  phase: SessionPhase;
  roundDurationSeconds: number;
}

/** The newest candidate of a session, for the dashboard (API 5). */
export interface LatestCandidate {
  ref: CandidateRef;
  status: CandidateStatus;
  /** Present when READY or APPROVED. */
  content: ReadyCandidate | null;
}

export interface TreasureStore {
  /** `system/eventStatus`. Undefined until the first close: the day is OPEN. */
  eventStatus(): Promise<EventStatus | undefined>;
  /**
   * API 7, one transaction. 404 NOT_FOUND if the session is not in the current event day.
   * 409 INVALID_PHASE unless JOINING or TREASURE_REVIEW, or while a READY or APPROVED candidate
   * waits. 409 PLAYERS_NOT_JOINED while a slot is empty. 409 GENERATION_IN_PROGRESS while a
   * candidate newer than `staleBefore` is GENERATING (older ones become FAILED). Otherwise
   * creates the GENERATING candidate, moves JOINING to TREASURE_REVIEW and writes the audit line.
   */
  startGeneration(command: ActionMeta & { sessionId: string; candidateId: string; staleBefore: Date }): Promise<StartedGeneration>;
  /** Titles of every candidate of the event day, so the agent does not repeat one. */
  usedTitles(eventId: string): Promise<string[]>;
  /** True while the candidate is GENERATING and its session is still in TREASURE_REVIEW. */
  isGenerating(ref: CandidateRef): Promise<boolean>;
  /** One transaction: stores the content and READY, only if still generating. False if dropped. */
  finishReady(ref: CandidateRef, ready: ReadyCandidate, at: Date): Promise<boolean>;
  /** One transaction: FAILED, only if still generating. False if dropped. */
  finishFailed(ref: CandidateRef, failure: { stage: TreasureStage; retryable: boolean }, at: Date): Promise<boolean>;
  /**
   * API 8, one transaction. 404 NOT_FOUND; 409 INVALID_PHASE unless the session is in
   * TREASURE_REVIEW and the candidate is not decided; 409 CANDIDATE_NOT_READY unless READY
   * with a stored image. Then pins it: candidate APPROVED, the session's round created with the
   * candidate, rubric version and image path, session READY, audit line.
   */
  approve(command: ActionMeta & { candidateId: string }): Promise<{ eventId: string; sessionId: string; title: string }>;
  /**
   * API 9, one transaction. 404 NOT_FOUND; 409 INVALID_PHASE unless the session is in
   * TREASURE_REVIEW and the candidate is READY or FAILED. Marks it REJECTED, creates the new
   * GENERATING candidate and writes the audit line.
   */
  reject(
    command: ActionMeta & { candidateId: string; newCandidateId: string },
  ): Promise<{ eventId: string; sessionId: string; roundDurationSeconds: number }>;
  /** The session's newest candidate, or undefined if it has none. */
  latest(sessionId: string): Promise<LatestCandidate | undefined>;
}

/** Contract `ControllerTreasure`: the Controller's view, with the rubric. */
export interface ControllerTreasureView {
  candidateId: string;
  status: CandidateStatus;
  title: string;
  backstory: string;
  lockObjective: string;
  imageUrl: string;
  filterPassed: boolean;
  rubric: HiddenRubric;
}

export interface CandidateStatusRef {
  candidateId: string;
  status: CandidateStatus;
}

export interface TreasureServiceDeps {
  store: TreasureStore;
  agents: { treasure: TreasureAgent; filter: FilterAgent };
  images: Pick<TreasureImageService, 'create' | 'signImageUrl'>;
  clock: Clock;
  logger: Logger;
  /** Absent in tests that do not check sockets. */
  emit?: Pick<RealtimeEmitter, 'toController' | 'toAll'> | undefined;
  /** Candidate IDs. */
  newId?: () => string;
}

export class TreasureService {
  private readonly running = new Set<Promise<void>>();
  private readonly newId: () => string;

  constructor(private readonly deps: TreasureServiceDeps) {
    this.newId = deps.newId ?? (() => `cnd_${randomUUID()}`);
  }

  /** API 7 · `POST /api/controller/sessions/:id/treasure`. 202: the result comes on a socket. */
  async generate(sessionId: string, controllerId: string): Promise<{ candidate: CandidateStatusRef }> {
    await this.assertEventWritable();
    const candidateId = this.newId();
    const at = this.deps.clock.now();
    const started = await this.deps.store.startGeneration({
      sessionId,
      candidateId,
      staleBefore: new Date(at.getTime() - GENERATION_STALE_MS),
      ...this.meta(controllerId, at),
    });
    if (started.previousPhase !== started.phase) {
      this.deps.emit?.toAll(sessionId, 'phase:changed', {
        sessionId,
        phase: started.phase,
        previousPhase: started.previousPhase,
        at: at.toISOString(),
      });
    }
    this.deps.logger.info({ sessionId, candidateId }, 'Treasure requested');
    this.launch({ eventId: started.eventId, sessionId, candidateId }, started.roundDurationSeconds);
    return { candidate: { candidateId, status: 'GENERATING' } };
  }

  /** API 8 · `POST /api/controller/treasure/:id/approve`. Pins the treasure; the session is READY. */
  async approve(
    candidateId: string,
    controllerId: string,
  ): Promise<{ session: { id: string; phase: 'READY' }; treasure: CandidateStatusRef }> {
    await this.assertEventWritable();
    const at = this.deps.clock.now();
    const { sessionId } = await this.deps.store.approve({ candidateId, ...this.meta(controllerId, at) });
    this.deps.emit?.toAll(sessionId, 'phase:changed', {
      sessionId,
      phase: 'READY',
      previousPhase: 'TREASURE_REVIEW',
      at: at.toISOString(),
    });
    this.deps.logger.info({ sessionId, candidateId }, 'Treasure approved');
    return { session: { id: sessionId, phase: 'READY' }, treasure: { candidateId, status: 'APPROVED' } };
  }

  /** API 9 · `POST /api/controller/treasure/:id/reject`. Rejects and starts a new candidate (D32). */
  async reject(
    candidateId: string,
    controllerId: string,
  ): Promise<{ rejectedCandidateId: string; candidate: CandidateStatusRef }> {
    await this.assertEventWritable();
    const newCandidateId = this.newId();
    const at = this.deps.clock.now();
    const { eventId, sessionId, roundDurationSeconds } = await this.deps.store.reject({
      candidateId,
      newCandidateId,
      ...this.meta(controllerId, at),
    });
    this.deps.logger.info({ sessionId, candidateId, newCandidateId }, 'Treasure rejected');
    this.launch({ eventId, sessionId, candidateId: newCandidateId }, roundDurationSeconds);
    return { rejectedCandidateId: candidateId, candidate: { candidateId: newCandidateId, status: 'GENERATING' } };
  }

  /**
   * The dashboard's treasure (API 5): the newest candidate if READY or APPROVED, with a fresh
   * 15-minute image URL. Null otherwise; a GENERATING or FAILED one shows by its socket event.
   */
  async view(sessionId: string): Promise<ControllerTreasureView | null> {
    const latest = await this.deps.store.latest(sessionId);
    if (!latest?.content || (latest.status !== 'READY' && latest.status !== 'APPROVED')) return null;
    try {
      const imageUrl = await this.deps.images.signImageUrl(latest.content.imagePath, SIGNED_URL_TTL_SECONDS.review);
      return toView(latest.ref.candidateId, latest.status, latest.content, imageUrl);
    } catch (err) {
      // The dashboard must still load; the Controller can reload to get a new URL.
      this.deps.logger.error({ err, ...latest.ref }, 'Could not sign the treasure image');
      return null;
    }
  }

  /** Resolves once every background generation has finished. For tests and shutdown. */
  async settled(): Promise<void> {
    while (this.running.size > 0) await Promise.all([...this.running]);
  }

  private launch(ref: CandidateRef, roundDurationSeconds: number): void {
    const run = this.runPipeline(ref, roundDurationSeconds).catch((err: unknown) => {
      this.deps.logger.error({ err, ...ref }, 'Treasure generation crashed');
    });
    this.running.add(run);
    void run.finally(() => this.running.delete(run));
  }

  private async runPipeline(ref: CandidateRef, roundDurationSeconds: number): Promise<void> {
    const { store, agents, images, logger } = this.deps;
    let stage: TreasureStage = 'TEXT';
    try {
      const usedTitles = await store.usedTitles(ref.eventId);
      for (let attempt = 1; attempt <= MAX_TREASURE_TRIES; attempt += 1) {
        if (!(await store.isGenerating(ref))) return this.dropped(ref);

        stage = 'TEXT';
        const draft = await agents.treasure.generate({ usedTitles, roundDurationSeconds });

        stage = 'FILTER';
        const card = {
          title: draft.title,
          visibleBackstory: draft.visibleBackstory,
          visibleLockObjective: draft.visibleLockObjective,
        };
        const textCheck = await agents.filter.checkTreasure(card);
        if (textCheck.decision === 'BLOCK') {
          // The reason is the filter's own short text; never the treasure itself.
          logger.warn({ ...ref, attempt, stage, failedClosed: textCheck.failedClosed === true }, 'Treasure blocked');
          continue;
        }
        // A new try is costly, and an image is the slowest step: check once more first.
        if (!(await store.isGenerating(ref))) return this.dropped(ref);

        stage = 'IMAGE';
        const image = await images.create({ eventId: ref.eventId, candidateId: ref.candidateId, prompt: draft.visualAssetPrompt });
        if (image.status === 'BLOCKED') {
          logger.warn({ ...ref, attempt, stage, failedClosed: image.failedClosed }, 'Treasure blocked');
          continue;
        }
        // Signed before storing READY, so a READY candidate always has a working image.
        const imageUrl = await images.signImageUrl(image.path, SIGNED_URL_TTL_SECONDS.review);
        const ready: ReadyCandidate = {
          ...card,
          rubric: draft.hiddenRubric,
          model: agents.treasure.model,
          imagePath: image.path,
          imageModel: image.model,
        };
        if (!(await store.finishReady(ref, ready, this.deps.clock.now()))) return this.dropped(ref);
        this.deps.emit?.toController('treasure:ready', toView(ref.candidateId, 'READY', ready, imageUrl));
        logger.info({ ...ref, attempt }, 'Treasure ready');
        return;
      }
      await this.fail(ref, 'FILTER', true, `Blocked ${MAX_TREASURE_TRIES} times`);
    } catch (err) {
      const retryable = isAgentError(err) ? err.retryable : true;
      const code = isAgentError(err) ? err.code : 'ERROR';
      await this.fail(ref, stage, retryable, code, err);
    }
  }

  private async fail(ref: CandidateRef, stage: TreasureStage, retryable: boolean, code: string, err?: unknown): Promise<void> {
    const failed = await this.deps.store.finishFailed(ref, { stage, retryable }, this.deps.clock.now());
    if (!failed) return this.dropped(ref);
    this.deps.emit?.toController('treasure:failed', { candidateId: ref.candidateId, stage, retryable });
    this.deps.logger.warn({ ...ref, stage, retryable, code, err }, 'Treasure failed');
  }

  private dropped(ref: CandidateRef): void {
    this.deps.logger.info(ref, 'Treasure dropped: the session moved on');
  }

  private meta(controllerId: string, at: Date): ActionMeta {
    return { controllerId, correlationId: currentContext()?.correlationId ?? 'unknown', at };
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

function toView(candidateId: string, status: CandidateStatus, content: ReadyCandidate, imageUrl: string): ControllerTreasureView {
  return {
    candidateId,
    status,
    title: content.title,
    backstory: content.visibleBackstory,
    lockObjective: content.visibleLockObjective,
    imageUrl,
    // Only candidates that passed the text and image checks are ever stored as READY.
    filterPassed: true,
    rubric: { version: content.rubric.version, scoringCriteria: [...content.rubric.scoringCriteria] },
  };
}

/** Audit lines for the Controller's panel (API 19). */
export const TREASURE_REQUESTED_SUMMARY = 'Treasure requested';

export function treasureDecidedSummary(decision: 'approved' | 'rejected', title: string): string {
  return title ? `Treasure ${decision} - ${title}` : `Treasure ${decision}`;
}
