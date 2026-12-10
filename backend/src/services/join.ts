import type { Logger } from 'pino';
import type { TokenService } from '../auth/tokens.js';
import { AppError } from '../core/errors.js';
import type { Shape } from '../data/types.js';
import type { SessionPhase } from '../domain/state-machines/index.js';

/**
 * Phases in which a join code works: before the round starts. The round can only start once
 * every slot is joined (BE-20), so players may still join while the treasure is reviewed.
 */
export const JOINABLE_PHASES: readonly SessionPhase[] = ['JOINING', 'TREASURE_REVIEW', 'READY'];

/** What the join code points at. */
export type CodeLookup =
  | { kind: 'NO_ACTIVE_SESSION' }
  | { kind: 'CODE_INVALID' }
  | {
      kind: 'FOUND';
      eventId: string;
      sessionId: string;
      capacity: number;
      slot: { slotNumber: number; shape: Shape; claimed: boolean };
    };

export interface JoinStore {
  /** Reads only. The joinable session of the current event day, and its slot with this code. */
  findCode(code: string): Promise<CodeLookup>;
}

export interface JoinServiceDeps {
  store: JoinStore;
  tokens: Pick<TokenService, 'signJoin'>;
  logger: Logger;
}

/** API 20 response. */
export interface CodeCheckView {
  joinToken: string;
  expiresAt: string;
  slot: { slotNumber: number; capacity: number; shape: Shape };
}

/** Join codes are two digits, 10 to 99 (BE-08). */
const CODE_PATTERN = /^\d{2}$/;

/**
 * Join code check (BE-10), the first step of joining. Validates only: the slot is claimed in
 * step two (BE-11, API 21) with the 5-minute join token returned here. A failure changes
 * nothing and retries are unlimited.
 */
export class JoinService {
  constructor(private readonly deps: JoinServiceDeps) {}

  /** API 20 · `POST /api/player/join/code`. */
  async checkCode(code: unknown): Promise<CodeCheckView> {
    const text = typeof code === 'string' ? code.trim() : '';
    const found = await this.deps.store.findCode(CODE_PATTERN.test(text) ? text : '');

    if (found.kind === 'NO_ACTIVE_SESSION') {
      throw new AppError(409, 'NO_ACTIVE_SESSION', 'No game is open right now. Please wait for the next one.');
    }
    if (found.kind === 'CODE_INVALID') {
      throw new AppError(404, 'CODE_INVALID', 'That code is not right. Please check the screen and try again.');
    }
    if (found.slot.claimed) {
      throw new AppError(409, 'CODE_ALREADY_CLAIMED', 'Someone has already used that code.');
    }

    const { token, expiresAt } = await this.deps.tokens.signJoin({
      eventId: found.eventId,
      sessionId: found.sessionId,
      slotNumber: found.slot.slotNumber,
    });
    // Never log the code or the token.
    this.deps.logger.info({ sessionId: found.sessionId, slotNumber: found.slot.slotNumber }, 'Join code accepted');
    return {
      joinToken: token,
      expiresAt: expiresAt.toISOString(),
      slot: { slotNumber: found.slot.slotNumber, capacity: found.capacity, shape: found.slot.shape },
    };
  }
}
