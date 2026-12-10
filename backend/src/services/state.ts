import type { Logger } from 'pino';
import type { PlayerClaims } from '../auth/tokens.js';
import type { Clock } from '../core/clock.js';
import { AppError } from '../core/errors.js';
import type { PromptDoc, ScoreDoc } from '../data/types.js';
import {
  toDisplayDto,
  toPlayerDto,
  toPlayerResultDto,
  toPromptStatusDto,
  type DisplayDto,
  type PlayerDto,
  type PlayerResultDto,
  type PromptStatusDto,
  type SessionSnapshot,
} from '../projections/state.js';
import { assertPublicPayload } from '../realtime/public-payload.js';
import { BLOCKED_MESSAGE, FAILED_MESSAGE } from './scoring-pipeline.js';
import { ROUND_IMAGE_URL_TTL_SECONDS, type TreasureImageUrls } from './start-round.js';

export interface StateStore {
  /** The player's session, or undefined if it is gone. */
  forPlayer(claims: Pick<PlayerClaims, 'eventId' | 'sessionId'>): Promise<SessionSnapshot | undefined>;
  /** The open session of the current event day, or null in SETUP. */
  forDisplay(): Promise<SessionSnapshot | null>;
  /** One prompt of the session's round, with its score if scored. Undefined if there is none. */
  prompt(
    claims: Pick<PlayerClaims, 'eventId' | 'sessionId'>,
    promptId: string,
  ): Promise<{ prompt: { id: string; data: PromptDoc }; score: ScoreDoc | undefined } | undefined>;
}

export interface StateServiceDeps {
  store: StateStore;
  clock: Clock;
  logger: Logger;
  /** Shown on the audience screen (config, D24). */
  joinUrl: string;
  /** Signs the treasure image (BE-35). Without it, or if signing fails, `treasure` is null. */
  images?: TreasureImageUrls | undefined;
}

/**
 * Hydrate calls (BE-13): API 23 for phones and API 27 for the audience screen, used on load
 * and after every reconnect. The projections in `projections/state.ts` decide what is shown;
 * every response is also checked for private fields before it leaves (BE-32).
 */
export class StateService {
  constructor(private readonly deps: StateServiceDeps) {}

  /** API 23 · `GET /api/player/me`. The token check (BE-05) has already passed. */
  async playerMe(claims: PlayerClaims): Promise<PlayerDto> {
    const snapshot = await this.deps.store.forPlayer(claims);
    const imageUrl = snapshot ? await this.imageUrl(snapshot) : null;
    const dto = snapshot ? toPlayerDto(snapshot, claims.playerId, this.deps.clock.now(), imageUrl) : undefined;
    if (!dto) throw new AppError(401, 'UNAUTHENTICATED', 'Please join again.');
    assertPublicPayload('GET /api/player/me', dto);
    return dto;
  }

  /** API 27 · `GET /api/display/state`. Public. */
  async displayState(): Promise<DisplayDto> {
    const snapshot = await this.deps.store.forDisplay();
    const imageUrl = snapshot ? await this.imageUrl(snapshot) : null;
    const dto = toDisplayDto(snapshot, this.deps.clock.now(), this.deps.joinUrl, imageUrl);
    assertPublicPayload('GET /api/display/state', dto);
    return dto;
  }

  /** API 25 · `GET /api/player/prompts/:id`. Owner only: someone else's prompt is 404, like a missing one. */
  async promptStatus(claims: PlayerClaims, promptId: string): Promise<PromptStatusDto> {
    const found = promptId === '' ? undefined : await this.deps.store.prompt(claims, promptId);
    if (!found || found.prompt.data.playerId !== claims.playerId) {
      throw new AppError(404, 'NOT_FOUND', 'That prompt was not found.');
    }
    const dto = toPromptStatusDto(found.prompt, found.score, { blocked: BLOCKED_MESSAGE, failed: FAILED_MESSAGE });
    assertPublicPayload('GET /api/player/prompts/:id', dto);
    return dto;
  }

  /** API 26 · `GET /api/player/result`. */
  async playerResult(claims: PlayerClaims): Promise<PlayerResultDto> {
    const snapshot = await this.deps.store.forPlayer(claims);
    if (!snapshot) throw new AppError(401, 'UNAUTHENTICATED', 'Please join again.');
    const pending = toPlayerResultDto(snapshot, claims.playerId, null);
    // The story image is only signed once the result is confirmed.
    const dto = pending.status === 'PENDING' ? pending : toPlayerResultDto(snapshot, claims.playerId, await this.imageUrl(snapshot));
    assertPublicPayload('GET /api/player/result', dto);
    return dto;
  }

  /** A fresh signed URL on every hydrate, only when the treasure is shown. */
  private async imageUrl(snapshot: SessionSnapshot): Promise<string | null> {
    if (!snapshot.round || !snapshot.treasure || !this.deps.images) return null;
    try {
      return await this.deps.images.signedUrl(snapshot.session.id, snapshot.treasure.treasureId, ROUND_IMAGE_URL_TTL_SECONDS);
    } catch (err) {
      this.deps.logger.error({ err, sessionId: snapshot.session.id }, 'Could not sign the treasure image URL');
      return null;
    }
  }
}
