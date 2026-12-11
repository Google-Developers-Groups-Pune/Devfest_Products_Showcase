import type { Expression, PublicPlayer, PublicRankingEntry, SlotNumber, Winner } from '../realtime/events.js';
import type { Connection, PlayerDoc, PromptDoc, ReactionDoc, ResultDoc, RoundDoc, ScoreDoc, SessionDoc, Shape } from '../data/types.js';
import type { PlayerState, PromptStatus, SessionPhase } from '../domain/state-machines/index.js';

/**
 * Allow-listed state projections (BE-13): the one place that decides what a phone (API 23)
 * and the audience screen (API 27) may see. Every output object is built field by field from
 * named fields. A stored document is never spread, so a new private field added to a
 * document can never leak.
 */

/** The public treasure card. Built by the store from `candidate.visible` only, never the rubric. */
export interface TreasureCard {
  treasureId: string;
  title: string;
  backstory: string;
  lockObjective: string;
}

/** Everything the projections read about one session, as stored. */
export interface SessionSnapshot {
  session: { id: string; data: SessionDoc };
  /** Slot shapes, by slot number. */
  shapes: ReadonlyMap<number, Shape>;
  players: ReadonlyArray<{ id: string; data: PlayerDoc }>;
  /** The session's started round, or null before the round starts. */
  round: { id: string; data: RoundDoc; roundNumber: number } | null;
  /** The started round's treasure, or null. */
  treasure: TreasureCard | null;
  result: ResultDoc | null;
  prompts: ReadonlyArray<{ id: string; data: PromptDoc }>;
  scores: readonly ScoreDoc[];
  /** By prompt ID. */
  reactions: ReadonlyMap<string, ReactionDoc>;
}

/** Phases in which the treasure and round are public: from the round start on. */
const ROUND_PHASES: readonly SessionPhase[] = ['PLAYING', 'RESULT_PENDING', 'RESULTS'];
/** Prompts that reached the screen: approved by the filter and scored (the live feed's rule). */
const SHOWN_STATUSES: readonly PromptStatus[] = ['SCORED', 'DISPLAYED'];

// --------------------------------------------------------------------- outputs

export interface TreasureView {
  treasureId: string;
  title: string;
  backstory: string;
  lockObjective: string;
  imageUrl: string;
}

export interface PlayerPromptView {
  promptId: string;
  text: string;
  status: PromptStatus;
  score: number | null;
  feedback: string | null;
  receivedAt: string;
}

/** API 23 response. */
export interface PlayerDto {
  serverNow: string;
  player: { id: string; slotNumber: SlotNumber; label: string; shape: Shape; state: PlayerState; bestScore: number | null };
  session: { id: string; phase: SessionPhase; capacity: number; joinedCount: number };
  players: PublicPlayer[];
  treasure: TreasureView | null;
  round: { roundId: string; roundNumber: number; durationSeconds: number; startedAt: string; roundEndAt: string } | null;
  prompts: PlayerPromptView[];
  canSubmit: boolean;
}

export interface DisplayPlayer {
  slotNumber: SlotNumber;
  label: string;
  shape: Shape;
  connection: Connection;
  state: PlayerState;
  bestScore: number | null;
  latest: { text: string; reaction: string | null; expression: Expression } | null;
}

export type DisplayResult =
  | { roundId: string; winner: Winner | null }
  | { roundId: string; roundNumber: number; winner: Winner; ranking: PublicRankingEntry[]; tieBreakExplanation: string | null };

/** API 27 response. */
export interface DisplayDto {
  serverNow: string;
  phase: SessionPhase | 'SETUP';
  joinUrl: string;
  session: { capacity: number; joinedCount: number } | null;
  players: DisplayPlayer[];
  treasure: TreasureView | null;
  round: { roundId: string; roundNumber: number; durationSeconds: number; roundEndAt: string } | null;
  unlocked: string[];
  result: DisplayResult | null;
}

// --------------------------------------------------------------------- helpers

const iso = (value: { toDate(): Date } | null | undefined): string => value?.toDate().toISOString() ?? '';
const slotNumber = (value: number) => value as SlotNumber;

/**
 * True once `players:revealed` has been sent (D16): every slot is joined and every name
 * approved (BE-39), or the round has started.
 */
export function namesRevealed(session: SessionDoc, players: readonly PlayerDoc[]): boolean {
  if (ROUND_PHASES.includes(session.phase) || session.phase === 'CLOSED' || session.phase === 'DISCARDED') return true;
  return players.length >= session.capacity && players.every((player) => player.nameReview === 'APPROVED');
}

function sortedPlayers(s: Pick<SessionSnapshot, 'players'>) {
  return [...s.players].sort((a, b) => a.data.slotNumber - b.data.slotNumber);
}

function shapeOf(s: Pick<SessionSnapshot, 'shapes'>, slot: number): Shape {
  return s.shapes.get(slot) ?? 'BLUE_CIRCLE';
}

/** Best score per player ID. */
function bestScores(s: SessionSnapshot): Map<string, number> {
  const best = new Map<string, number>();
  for (const score of s.scores) best.set(score.playerId, Math.max(best.get(score.playerId) ?? 0, score.score));
  return best;
}

function roundIsPublic(s: SessionSnapshot): boolean {
  return s.round !== null && ROUND_PHASES.includes(s.session.data.phase);
}

function treasureView(s: SessionSnapshot, imageUrl: string | null): TreasureView | null {
  if (!roundIsPublic(s) || !s.treasure || imageUrl === null) return null;
  return {
    treasureId: s.treasure.treasureId,
    title: s.treasure.title,
    backstory: s.treasure.backstory,
    lockObjective: s.treasure.lockObjective,
    imageUrl,
  };
}

/** The public player list: API 23 `players` and `players:revealed` (BE-39). Empty until revealed. */
export function publicPlayers(s: Pick<SessionSnapshot, 'session' | 'shapes' | 'players'>): PublicPlayer[] {
  if (!namesRevealed(s.session.data, s.players.map((p) => p.data))) return [];
  return sortedPlayers(s).map(({ data }) => ({
    slotNumber: slotNumber(data.slotNumber),
    label: data.firstName,
    shape: shapeOf(s, data.slotNumber),
    connection: data.connection,
    state: data.state,
  }));
}

function winnerFrom(s: SessionSnapshot, result: ResultDoc): Winner | null {
  const entry = result.ranking.find((row) => row.playerId === result.winnerPlayerId);
  if (!entry || entry.bestScore === null) return null;
  return { slotNumber: slotNumber(entry.slotNumber), label: entry.label, shape: shapeOf(s, entry.slotNumber), bestScore: entry.bestScore };
}

function displayResult(s: SessionSnapshot): DisplayResult | null {
  const { result } = s;
  const phase = s.session.data.phase;
  if (!result) return null;
  if (phase === 'RESULT_PENDING' && result.confirmation === 'PROVISIONAL') {
    return { roundId: result.roundId, winner: winnerFrom(s, result) };
  }
  if (phase === 'RESULTS' && result.confirmation === 'CONFIRMED') {
    const winner = winnerFrom(s, result);
    if (!winner) return null;
    return {
      roundId: result.roundId,
      roundNumber: result.roundNumber ?? s.round?.roundNumber ?? 0,
      winner,
      ranking: result.ranking.map((row, i) => ({
        rank: i + 1,
        slotNumber: slotNumber(row.slotNumber),
        label: row.label,
        shape: shapeOf(s, row.slotNumber),
        bestScore: row.bestScore,
      })),
      tieBreakExplanation: result.tieBreak,
    };
  }
  return null;
}

// --------------------------------------------------------------------- projections

/** API 23 · the player's own view. `imageUrl` is freshly signed, or null if it could not be. */
export function toPlayerDto(s: SessionSnapshot, playerId: string, now: Date, imageUrl: string | null): PlayerDto | undefined {
  const me = s.players.find((p) => p.id === playerId);
  if (!me) return undefined;
  const best = bestScores(s);
  const scoreByPrompt = new Map(s.scores.map((score) => [score.promptId, score]));
  const round = roundIsPublic(s) ? s.round : null;
  const roundEndAt = round?.data.roundEndAt?.toDate();
  const phase = s.session.data.phase;

  return {
    serverNow: now.toISOString(),
    player: {
      id: me.id,
      slotNumber: slotNumber(me.data.slotNumber),
      label: me.data.firstName,
      shape: shapeOf(s, me.data.slotNumber),
      state: me.data.state,
      bestScore: best.get(me.id) ?? null,
    },
    session: { id: s.session.id, phase, capacity: s.session.data.capacity, joinedCount: s.players.length },
    players: publicPlayers(s),
    treasure: treasureView(s, imageUrl),
    round: round
      ? {
          roundId: round.id,
          roundNumber: round.roundNumber,
          durationSeconds: round.data.roundDurationSeconds,
          startedAt: iso(round.data.roundStartedAt),
          roundEndAt: iso(round.data.roundEndAt),
        }
      : null,
    // Only this player's own prompts, oldest first. Their own text, as they typed it.
    prompts: round
      ? s.prompts
          .filter(({ data }) => data.playerId === me.id)
          .sort((a, b) => a.data.sequence - b.data.sequence)
          .map(({ id, data }) => {
            const score = scoreByPrompt.get(id);
            return {
              promptId: id,
              text: data.rawText,
              status: data.status,
              score: score?.score ?? null,
              feedback: score?.feedback ?? null,
              receivedAt: iso(data.receivedAt),
            };
          })
      : [],
    canSubmit: phase === 'PLAYING' && me.data.state === 'PLAYING' && roundEndAt !== undefined && now < roundEndAt,
  };
}

/** API 27 · the audience screen. `s` is null when no session is open (SETUP). */
export function toDisplayDto(s: SessionSnapshot | null, now: Date, joinUrl: string, imageUrl: string | null): DisplayDto {
  if (!s) {
    return { serverNow: now.toISOString(), phase: 'SETUP', joinUrl, session: null, players: [], treasure: null, round: null, unlocked: [], result: null };
  }
  const best = bestScores(s);
  const round = roundIsPublic(s) ? s.round : null;
  const revealed = publicPlayers(s).length > 0;

  // The latest prompt per player that reached the screen (approved and scored).
  const latest = new Map<string, { id: string; data: PromptDoc }>();
  for (const prompt of s.prompts) {
    if (!SHOWN_STATUSES.includes(prompt.data.status) || prompt.data.filterDecision !== 'ALLOWED') continue;
    const current = latest.get(prompt.data.playerId);
    if (!current || prompt.data.sequence > current.data.sequence) latest.set(prompt.data.playerId, prompt);
  }

  const players: DisplayPlayer[] = revealed
    ? sortedPlayers(s).map(({ id, data }) => {
        const prompt = round ? latest.get(id) : undefined;
        const reaction = prompt ? s.reactions.get(prompt.id) : undefined;
        const shown = reaction?.displaySafe === true;
        return {
          slotNumber: slotNumber(data.slotNumber),
          label: data.firstName,
          shape: shapeOf(s, data.slotNumber),
          connection: data.connection,
          state: data.state,
          bestScore: round ? (best.get(id) ?? null) : null,
          latest: prompt
            ? {
                text: prompt.data.displayText ?? '',
                reaction: shown ? reaction.reaction : null,
                // No reaction: a neutral face (D49).
                expression: shown ? (reaction.expression as Expression) : 'NEUTRAL',
              }
            : null,
        };
      })
    : [];

  const unlockedIds = new Set(s.scores.filter((score) => score.score === 100).map((score) => score.playerId));
  return {
    serverNow: now.toISOString(),
    phase: s.session.data.phase,
    joinUrl,
    session: { capacity: s.session.data.capacity, joinedCount: s.players.length },
    players,
    treasure: treasureView(s, imageUrl),
    round: round
      ? { roundId: round.id, roundNumber: round.roundNumber, durationSeconds: round.data.roundDurationSeconds, roundEndAt: iso(round.data.roundEndAt) }
      : null,
    unlocked: round && revealed ? sortedPlayers(s).filter(({ id }) => unlockedIds.has(id)).map(({ data }) => data.firstName) : [],
    result: displayResult(s),
  };
}

// --------------------------------------------------------------------- BE-23

/** API 25 response. */
export interface PromptStatusDto {
  promptId: string;
  status: PromptStatus;
  score: number | null;
  feedback: string | null;
  /** Safe text for a blocked or failed prompt, else null. */
  message: string | null;
  receivedAt: string;
  sequence: number;
}

/** API 26 response. */
export type PlayerResultDto =
  | { status: 'PENDING' }
  | {
      status: 'CONFIRMED';
      roundNumber: number;
      myRank: number;
      winner: Winner;
      ranking: PublicRankingEntry[];
      tieBreakExplanation: string | null;
      story: { title: string; backstory: string; imageUrl: string } | null;
    };

/** API 25 · one of the player's own prompts. Built field by field: never the raw text. */
export function toPromptStatusDto(
  prompt: { id: string; data: PromptDoc },
  score: ScoreDoc | undefined,
  messages: { blocked: string; failed: string },
): PromptStatusDto {
  const { status } = prompt.data;
  return {
    promptId: prompt.id,
    status,
    score: score?.score ?? null,
    feedback: score?.feedback ?? null,
    message: status === 'BLOCKED' ? messages.blocked : status === 'FAILED' ? messages.failed : null,
    receivedAt: iso(prompt.data.receivedAt),
    sequence: prompt.data.sequence,
  };
}

/**
 * API 26 · the player's result. `PENDING` until the Controller confirms: a provisional winner
 * is never shown to players. `myRank` is this player's row, found from the token's player ID.
 */
export function toPlayerResultDto(s: SessionSnapshot, playerId: string, imageUrl: string | null): PlayerResultDto {
  const { result } = s;
  if (!result || result.confirmation !== 'CONFIRMED' || s.session.data.phase !== 'RESULTS') return { status: 'PENDING' };
  const winner = winnerFrom(s, result);
  if (!winner) return { status: 'PENDING' };
  const myIndex = result.ranking.findIndex((row) => row.playerId === playerId);
  return {
    status: 'CONFIRMED',
    roundNumber: result.roundNumber ?? s.round?.roundNumber ?? 0,
    myRank: myIndex === -1 ? result.ranking.length + 1 : myIndex + 1,
    winner,
    ranking: result.ranking.map((row, i) => ({
      rank: i + 1,
      slotNumber: slotNumber(row.slotNumber),
      label: row.label,
      shape: shapeOf(s, row.slotNumber),
      // A player with no score shows as zero on the phone (D40); the value stays null.
      bestScore: row.bestScore,
    })),
    tieBreakExplanation: result.tieBreak,
    story: s.treasure && imageUrl !== null ? { title: s.treasure.title, backstory: s.treasure.backstory, imageUrl } : null,
  };
}
