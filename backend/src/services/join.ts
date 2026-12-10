import { randomUUID } from 'node:crypto';
import type { Logger } from 'pino';
import type { JoinClaims, TokenService } from '../auth/tokens.js';
import { AppError } from '../core/errors.js';
import type { Shape } from '../data/types.js';
import type { SessionPhase } from '../domain/state-machines/index.js';
import type { RealtimeEmitter } from '../realtime/emitter.js';
import type { ControllerPlayerListItem } from '../realtime/events.js';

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

/** A checked join request (API 21). `fullName` is trimmed; `entranceId` is as typed. */
export interface NewPlayer {
  playerId: string;
  fullName: string;
  entranceId: string;
  /** Stored as `player.activeTokenId`, so the new player token works (BE-05). */
  tokenId: string;
}

/** What the join transaction returns. */
export interface JoinedPlayer {
  player: { id: string; slotNumber: number; label: string; shape: Shape };
  capacity: number;
  /** Every player of the session after this join, in slot order, with their current labels. */
  players: ControllerPlayerListItem[];
}

export interface JoinStore {
  /** Reads only. The joinable session of the current event day, and its slot with this code. */
  findCode(code: string): Promise<CodeLookup>;
  /**
   * One transaction (BE-11): claims the slot, creates the player and reserves the entrance ID,
   * and relabels players whose first names now collide. Throws the API 21 errors.
   */
  join(claims: Pick<JoinClaims, 'eventId' | 'sessionId' | 'slotNumber'>, player: NewPlayer): Promise<JoinedPlayer>;
}

export interface JoinServiceDeps {
  store: JoinStore;
  tokens: Pick<TokenService, 'signJoin' | 'signPlayer'>;
  logger: Logger;
  emit?: Pick<RealtimeEmitter, 'toController' | 'toDisplay' | 'toPlayers'> | undefined;
}

/** API 21 response. */
export interface JoinView {
  playerToken: string;
  player: { id: string; slotNumber: number; label: string; shape: Shape; state: 'LOBBY' };
}

/** Contract limits for API 21. */
export const FULL_NAME_MAX_CHARS = 80;
export const ENTRANCE_ID_MAX_CHARS = 128;

/** The first word of a full name. */
export function firstNameOf(fullName: string): string {
  return fullName.trim().split(/\s+/)[0] ?? '';
}

/**
 * Public labels for every player of a session (BE-11). A player's label is their first name.
 * When two or more players share a first name (ignoring case), ALL of them get their slot
 * number added, for example `Meera (Player 2)` and `Meera (Player 5)`. Full names may repeat.
 */
export function labelPlayers(players: ReadonlyArray<{ fullName: string; slotNumber: number }>): string[] {
  const key = (fullName: string) => firstNameOf(fullName).toLowerCase();
  const counts = new Map<string, number>();
  for (const { fullName } of players) counts.set(key(fullName), (counts.get(key(fullName)) ?? 0) + 1);
  return players.map(({ fullName, slotNumber }) => {
    const first = firstNameOf(fullName);
    return (counts.get(key(fullName)) ?? 0) > 1 ? `${first} (Player ${slotNumber})` : first;
  });
}

/** Length in characters, counting emoji and other non-BMP characters once. */
const chars = (text: string) => [...text].length;
const badRequest = () => new AppError(400, 'BAD_REQUEST', 'The request could not be read.');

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

  /**
   * API 21 · `POST /api/player/join` (BE-11). The slot comes from the join token, never the body.
   * Name and entrance ID are stored as entered, without encryption (D3).
   */
  async join(claims: JoinClaims, body: { fullName?: unknown; entranceId?: unknown }): Promise<JoinView> {
    const { fullName, entranceId } = body;
    if (fullName !== undefined && fullName !== null && typeof fullName !== 'string') throw badRequest();
    if (entranceId !== undefined && entranceId !== null && typeof entranceId !== 'string') throw badRequest();
    const name = (fullName ?? '').trim();
    const id = entranceId ?? '';
    if (name === '') throw new AppError(422, 'NAME_REQUIRED', 'Please enter your name.');
    if (id.trim() === '') throw new AppError(422, 'ENTRANCE_ID_REQUIRED', 'Please enter your entrance ID.');
    if (chars(name) > FULL_NAME_MAX_CHARS || chars(id) > ENTRANCE_ID_MAX_CHARS) throw badRequest();

    const playerId = `ply_${randomUUID()}`;
    const { token, tokenId } = await this.deps.tokens.signPlayer({
      eventId: claims.eventId,
      sessionId: claims.sessionId,
      playerId,
    });
    const joined = await this.deps.store.join(claims, { playerId, fullName: name, entranceId: id, tokenId });

    // The whole list: a collision can change an earlier player's label. Names go to the
    // Controller only. Display and phones get the count until `players:revealed` (D16).
    const count = { joinedCount: joined.players.length, capacity: joined.capacity };
    this.deps.emit?.toController('player:joined', { ...count, players: joined.players });
    this.deps.emit?.toDisplay('player:joined', count);
    this.deps.emit?.toPlayers(claims.sessionId, 'player:joined', count);
    // Never log the name, entrance ID or token.
    this.deps.logger.info({ sessionId: claims.sessionId, slotNumber: claims.slotNumber, playerId }, 'Player joined');

    return { playerToken: token, player: { ...joined.player, state: 'LOBBY' } };
  }
}
