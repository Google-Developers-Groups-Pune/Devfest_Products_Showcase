import { describe, expect, it } from 'vitest';
import { calculateResult, type ResultPlayer, type ScoredSubmission } from '../../src/domain/result/result-calculator.js';

const T0 = Date.parse('2026-12-05T10:00:00.000Z');
const at = (ms: number) => new Date(T0 + ms);

const PLAYERS: ResultPlayer[] = [
  { playerId: 'ply_1', slotNumber: 1, label: 'Isha' },
  { playerId: 'ply_2', slotNumber: 2, label: 'Dev' },
  { playerId: 'ply_3', slotNumber: 3, label: 'priya' },
  { playerId: 'ply_4', slotNumber: 4, label: 'Arjun' },
  { playerId: 'ply_5', slotNumber: 5, label: 'Meera' },
];

const sub = (playerId: string, score: number, sequence: number, ms = sequence * 1000): ScoredSubmission => ({
  promptId: `prm_${sequence}`,
  playerId,
  score,
  sequence,
  receivedAt: at(ms),
});

const order = (r: ReturnType<typeof calculateResult>) => r.ranking.map((e) => e.label);

describe('calculateResult (BE-24)', () => {
  it('ranks by best score, not the latest one', () => {
    const r = calculateResult(PLAYERS.slice(0, 2), [sub('ply_1', 90, 1), sub('ply_1', 20, 3), sub('ply_2', 80, 2)]);
    expect(order(r)).toEqual(['Isha', 'Dev']);
    expect(r.ranking[0]).toMatchObject({ rank: 1, bestScore: 90, deciding: { promptId: 'prm_1', sequence: 1 } });
    expect(r.tieBreakExplanation).toBeNull();
  });

  it('a tie goes to the earlier receipt, with the tie-break text', () => {
    const r = calculateResult(PLAYERS.slice(0, 2), [sub('ply_1', 100, 32), sub('ply_2', 100, 19)]);
    expect(r.winner?.label).toBe('Dev');
    expect(r.tieBreakExplanation).toBe('Tie on 100. Dev reached it first (submission #19 before #32).');
  });

  it('the same receipt time falls back to the lower sequence', () => {
    const r = calculateResult(PLAYERS.slice(0, 2), [sub('ply_1', 70, 5, 500), sub('ply_2', 70, 4, 500)]);
    expect(r.winner?.label).toBe('Dev');
  });

  it('two prompts on the same best score: the earlier receipt counts, whichever finished first', () => {
    // The later receipt was listed (scored) first.
    const r = calculateResult(PLAYERS.slice(0, 2), [sub('ply_1', 100, 8), sub('ply_1', 100, 3), sub('ply_2', 100, 5)]);
    expect(r.winner).toMatchObject({ label: 'Isha', deciding: { promptId: 'prm_3', sequence: 3 } });
    expect(r.tieBreakExplanation).toBe('Tie on 100. Isha reached it first (submission #3 before #5).');
  });

  it('players with no score rank last with null, alphabetically by label (D40)', () => {
    const r = calculateResult(PLAYERS, [sub('ply_5', 10, 1)]);
    expect(order(r)).toEqual(['Meera', 'Arjun', 'Dev', 'Isha', 'priya']);
    expect(r.ranking.slice(1).every((e) => e.bestScore === null && e.deciding === null)).toBe(true);
    expect(r.ranking.map((e) => e.rank)).toEqual([1, 2, 3, 4, 5]);
  });

  it('nobody scored: no winner, no tie-break', () => {
    const r = calculateResult(PLAYERS, []);
    expect(r.winner).toBeNull();
    expect(r.tieBreakExplanation).toBeNull();
    expect(order(r)).toEqual(['Arjun', 'Dev', 'Isha', 'Meera', 'priya']);
  });

  it('a score of 0 still counts as a score', () => {
    const r = calculateResult(PLAYERS.slice(0, 2), [sub('ply_2', 0, 1)]);
    expect(r.winner).toMatchObject({ label: 'Dev', bestScore: 0 });
    expect(r.ranking[1]?.bestScore).toBeNull();
  });
});

// ------------------------------------------------------------------ QE: randomised

/** Small deterministic PRNG (mulberry32), so a failure can be replayed from its seed. */
function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Reference ranking, worked out a different way: sort every submission by the rules, then
 * each player's first appearance is their deciding one and their position.
 */
function reference(players: ResultPlayer[], subs: ScoredSubmission[]): string[] {
  const sorted = [...subs].sort(
    (a, b) => b.score - a.score || a.receivedAt.getTime() - b.receivedAt.getTime() || a.sequence - b.sequence,
  );
  const seen: string[] = [];
  for (const s of sorted) if (!seen.includes(s.playerId)) seen.push(s.playerId);
  const rest = players
    .filter((p) => !seen.includes(p.playerId))
    .sort((a, b) => a.label.localeCompare(b.label, 'en', { sensitivity: 'base' }) || a.slotNumber - b.slotNumber)
    .map((p) => p.playerId);
  return [...seen, ...rest];
}

function shuffle<T>(items: T[], next: () => number): T[] {
  const copy = [...items];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(next() * (i + 1));
    [copy[i], copy[j]] = [copy[j]!, copy[i]!];
  }
  return copy;
}

describe('calculateResult, randomised (QE)', () => {
  it('matches the reference ranking over 2000 random score sets, in any input order', () => {
    for (let seed = 1; seed <= 2000; seed++) {
      const next = rng(seed);
      const players = PLAYERS.slice(0, 4 + Math.floor(next() * 2));
      const count = Math.floor(next() * 25);
      const subs: ScoredSubmission[] = [];
      for (let seq = 1; seq <= count; seq++) {
        const player = players[Math.floor(next() * players.length)]!;
        // Few distinct scores and coarse times, so ties are common.
        const score = [0, 40, 55, 90, 99, 100][Math.floor(next() * 6)]!;
        // Receipt mostly follows sequence, but equal times happen.
        subs.push(sub(player.playerId, score, seq, Math.floor(seq / 3) * 1000));
      }
      const result = calculateResult(shuffle(players, next), shuffle(subs, next));
      const ids = result.ranking.map((e) => e.playerId);
      expect(ids, `seed ${seed}`).toEqual(reference(players, subs));

      const top = Math.max(...subs.map((s) => s.score));
      if (subs.length === 0) expect(result.winner, `seed ${seed}`).toBeNull();
      else expect(result.winner?.bestScore, `seed ${seed}`).toBe(top);
      // Every best score is the player's real maximum.
      for (const entry of result.ranking) {
        const own = subs.filter((s) => s.playerId === entry.playerId).map((s) => s.score);
        expect(entry.bestScore, `seed ${seed}`).toBe(own.length ? Math.max(...own) : null);
      }
    }
  });
});
