/**
 * resultCalculator (BE-24). Picks the winner in plain code, never by AI (D51). Pure: no
 * database, no clock, no I/O, so it is easy to test with random score sets.
 *
 * Ranking:
 * 1. Highest best score.
 * 2. Earliest `receivedAt` of that best score.
 * 3. Lowest sequence.
 * A player with two prompts on the same best score is judged by the earlier receipt, whichever
 * finished scoring first. Players with no score rank last with `bestScore: null`, in
 * alphabetical order by label (D40).
 */

export interface ResultPlayer {
  playerId: string;
  slotNumber: number;
  label: string;
}

/** A prompt with a committed score. Blocked, failed and unscored prompts are left out. */
export interface ScoredSubmission {
  promptId: string;
  playerId: string;
  score: number;
  sequence: number;
  receivedAt: Date;
}

export interface DecidingSubmission {
  promptId: string;
  sequence: number;
  receivedAt: Date;
}

export interface RankedPlayer extends ResultPlayer {
  rank: number;
  bestScore: number | null;
  /** The submission that set the best score. Null for a player with no score. */
  deciding: DecidingSubmission | null;
}

export interface CalculatedResult {
  ranking: RankedPlayer[];
  /** Rank 1, or null when nobody scored. */
  winner: RankedPlayer | null;
  /** Set only when the top two share the best score, such as "Tie on 100. Dev reached it first (...)". */
  tieBreakExplanation: string | null;
}

/** Earlier receipt first, then lower sequence. */
function earlier(a: DecidingSubmission, b: DecidingSubmission): number {
  return a.receivedAt.getTime() - b.receivedAt.getTime() || a.sequence - b.sequence;
}

function byLabel(a: ResultPlayer, b: ResultPlayer): number {
  // A fixed locale, so the order does not depend on the server's settings. Slot breaks exact ties.
  return a.label.localeCompare(b.label, 'en', { sensitivity: 'base' }) || a.slotNumber - b.slotNumber;
}

export function calculateResult(players: readonly ResultPlayer[], submissions: readonly ScoredSubmission[]): CalculatedResult {
  const best = new Map<string, { score: number; deciding: DecidingSubmission }>();
  for (const s of submissions) {
    const deciding = { promptId: s.promptId, sequence: s.sequence, receivedAt: s.receivedAt };
    const current = best.get(s.playerId);
    if (!current || s.score > current.score || (s.score === current.score && earlier(deciding, current.deciding) < 0)) {
      best.set(s.playerId, { score: s.score, deciding });
    }
  }

  const scored = players
    .filter((p) => best.has(p.playerId))
    .map((p) => ({ player: p, ...best.get(p.playerId)! }))
    .sort((a, b) => b.score - a.score || earlier(a.deciding, b.deciding));
  const unscored = players.filter((p) => !best.has(p.playerId)).sort(byLabel);

  const ranking: RankedPlayer[] = [
    ...scored.map(({ player, score, deciding }) => ({ ...player, bestScore: score, deciding })),
    ...unscored.map((player) => ({ ...player, bestScore: null, deciding: null })),
  ].map((entry, i) => ({ ...entry, rank: i + 1 }));

  const winner = ranking[0]?.bestScore != null ? ranking[0] : null;
  const runnerUp = ranking[1];
  const tie = winner && runnerUp && runnerUp.bestScore === winner.bestScore;
  const tieBreakExplanation = tie
    ? `Tie on ${winner.bestScore}. ${winner.label} reached it first (submission #${winner.deciding!.sequence} before #${runnerUp.deciding!.sequence}).`
    : null;

  return { ranking, winner, tieBreakExplanation };
}
