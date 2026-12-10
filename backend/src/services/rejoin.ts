import type { Logger } from 'pino';
import type { TokenService } from '../auth/tokens.js';
import { AppError } from '../core/errors.js';
import type { Shape } from '../data/types.js';
import type { PlayerState } from '../domain/state-machines/index.js';
import type { RealtimeEmitter } from '../realtime/emitter.js';

/** Rejoins allowed per IP address per minute. The entrance ID is the only credential (BE-12). */
export const REJOIN_ATTEMPTS_PER_MINUTE = 10;

/** The player an entrance ID points at in the session open now. */
export interface FoundPlayer {
  eventId: string;
  sessionId: string;
  playerId: string;
}

/** The player after a rejoin, with the token that was replaced. */
export interface RejoinedPlayer {
  player: { id: string; slotNumber: number; label: string; shape: Shape; state: PlayerState };
  /** The token the old device used, or null if it had none. */
  oldTokenId: string | null;
}

export interface RejoinStore {
  /** Reads only. The player holding this entrance ID in the current event day's active session. */
  find(entranceId: string): Promise<FoundPlayer | undefined>;
  /**
   * One transaction: checks the player is still in the active session and sets
   * `activeTokenId` to the new token. The player's state is never changed. Undefined if the
   * player or session is gone.
   */
  replaceToken(found: FoundPlayer, tokenId: string): Promise<RejoinedPlayer | undefined>;
}

export interface RejoinServiceDeps {
  store: RejoinStore;
  tokens: Pick<TokenService, 'signPlayer'>;
  logger: Logger;
  emit?: Pick<RealtimeEmitter, 'kickPlayer'> | undefined;
}

/** API 22 response. */
export interface RejoinView {
  playerToken: string;
  player: { id: string; slotNumber: number; label: string; shape: Shape; state: PlayerState };
}

const noGame = () =>
  new AppError(404, 'NO_ACTIVE_GAME', 'We could not find you in the game that is on now. Please check your entrance ID.');

/**
 * Rejoin (BE-12): a player comes back on any device with their entrance ID. A new token
 * replaces the old one, and the old device is told and disconnected. The stored state is
 * kept as it is, including `LOCKED_100` (never back to `PLAYING`), and the round never pauses.
 */
export class RejoinService {
  constructor(private readonly deps: RejoinServiceDeps) {}

  /** API 22 · `POST /api/player/rejoin`. */
  async rejoin(entranceId: unknown): Promise<RejoinView> {
    if (entranceId !== undefined && entranceId !== null && typeof entranceId !== 'string') {
      throw new AppError(400, 'BAD_REQUEST', 'The request could not be read.');
    }
    const id = entranceId ?? '';
    if (id.trim() === '' || [...id].length > 128) throw noGame();

    const found = await this.deps.store.find(id);
    if (!found) throw noGame();
    const { token, tokenId } = await this.deps.tokens.signPlayer(found);
    const rejoined = await this.deps.store.replaceToken(found, tokenId);
    if (!rejoined) throw noGame();

    if (rejoined.oldTokenId) {
      this.deps.emit?.kickPlayer(rejoined.oldTokenId, 'player:kicked', { reason: 'REJOINED_ON_ANOTHER_DEVICE' });
    }
    // Never log the entrance ID or the token.
    this.deps.logger.info({ sessionId: found.sessionId, playerId: found.playerId }, 'Player rejoined');
    return { playerToken: token, player: rejoined.player };
  }
}
