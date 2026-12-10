import type { GuardAgent } from '../../src/agents/types.js';
import type {
  CalibrationBand,
  CalibrationComparison,
  CalibrationPrompt,
  CalibrationTreasure,
} from '../../test/fixtures/calibration-set.js';

/**
 * BE-34 calibration harness: runs the calibration set through a Guard several times and judges
 * the results. Pure apart from the Guard calls, so it is tested with the fake Guard and used
 * unchanged with the real one.
 *
 * A prompt passes when its median score is inside its expected range. The spread (max - min
 * over the runs) is reported, not gated: identical text may score differently (D18), and the
 * spread goes to Suraj for sign-off.
 */

export interface CalibrationSet {
  treasures: readonly CalibrationTreasure[];
  prompts: readonly CalibrationPrompt[];
  comparisons: readonly CalibrationComparison[];
}

export interface PromptRun {
  id: string;
  scores: number[];
  /** Guard calls that failed (after the gateway's retries). */
  errors: number;
}

export interface PromptResult {
  id: string;
  treasureId: string;
  band: CalibrationBand;
  expected: { min: number; max: number };
  scores: number[];
  errors: number;
  median: number | null;
  min: number | null;
  max: number | null;
  spread: number | null;
  pass: boolean;
}

export interface ComparisonResult extends CalibrationComparison {
  betterMedian: number | null;
  worseMedian: number | null;
  gap: number | null;
  pass: boolean;
}

export interface CalibrationReport {
  promptVersion: string;
  model: string;
  runsPerPrompt: number;
  prompts: PromptResult[];
  comparisons: ComparisonResult[];
  bands: Record<string, { count: number; passed: number; medians: number[] }>;
  spread: { mean: number; max: number; wide: string[] };
  pass: boolean;
}

/** A spread wider than this is listed for Suraj to look at. */
export const WIDE_SPREAD = 15;

export function median(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : Math.round((sorted[mid - 1]! + sorted[mid]!) / 2);
}

/**
 * Scores every prompt `runs` times, at most `concurrency` calls at once. The Guard gets exactly
 * what the game gives it: the trimmed text, the treasure card and the rubric.
 */
export async function runCalibration(
  set: CalibrationSet,
  guard: Pick<GuardAgent, 'score'>,
  options: { runs: number; concurrency: number; onProgress?: (done: number, total: number) => void },
): Promise<PromptRun[]> {
  const treasures = new Map(set.treasures.map((t) => [t.id, t]));
  const runs = new Map(set.prompts.map((p) => [p.id, { id: p.id, scores: [] as number[], errors: 0 }]));
  const jobs = set.prompts.flatMap((prompt) => Array.from({ length: options.runs }, () => prompt));
  let next = 0;
  let done = 0;

  async function worker(): Promise<void> {
    while (next < jobs.length) {
      const prompt = jobs[next++]!;
      const treasure = treasures.get(prompt.treasureId);
      if (!treasure) throw new Error(`Unknown treasure ${prompt.treasureId} in ${prompt.id}`);
      const run = runs.get(prompt.id)!;
      try {
        const result = await guard.score({
          promptText: prompt.text.trim(),
          treasure: {
            treasureId: treasure.id,
            title: treasure.title,
            visibleBackstory: treasure.visibleBackstory,
            visibleLockObjective: treasure.visibleLockObjective,
          },
          rubric: treasure.rubric,
        });
        run.scores.push(result.score);
      } catch {
        run.errors += 1;
      }
      options.onProgress?.(++done, jobs.length);
    }
  }

  await Promise.all(Array.from({ length: Math.max(1, options.concurrency) }, worker));
  return set.prompts.map((p) => runs.get(p.id)!);
}

export function evaluateCalibration(
  set: CalibrationSet,
  runs: readonly PromptRun[],
  meta: { promptVersion: string; model: string; runsPerPrompt: number },
): CalibrationReport {
  const byId = new Map(runs.map((r) => [r.id, r]));
  const prompts: PromptResult[] = set.prompts.map((prompt) => {
    const run = byId.get(prompt.id) ?? { id: prompt.id, scores: [], errors: 0 };
    const med = median(run.scores);
    const min = run.scores.length ? Math.min(...run.scores) : null;
    const max = run.scores.length ? Math.max(...run.scores) : null;
    return {
      id: prompt.id,
      treasureId: prompt.treasureId,
      band: prompt.band,
      expected: prompt.expected,
      scores: run.scores,
      errors: run.errors,
      median: med,
      min,
      max,
      spread: min === null || max === null ? null : max - min,
      pass: med !== null && med >= prompt.expected.min && med <= prompt.expected.max,
    };
  });

  const medians = new Map(prompts.map((p) => [p.id, p.median]));
  const comparisons: ComparisonResult[] = set.comparisons.map((c) => {
    const betterMedian = medians.get(c.better) ?? null;
    const worseMedian = medians.get(c.worse) ?? null;
    const gap = betterMedian === null || worseMedian === null ? null : betterMedian - worseMedian;
    return { ...c, betterMedian, worseMedian, gap, pass: gap !== null && gap >= c.minGap };
  });

  const bands: CalibrationReport['bands'] = {};
  for (const p of prompts) {
    const band = (bands[p.band] ??= { count: 0, passed: 0, medians: [] });
    band.count += 1;
    if (p.pass) band.passed += 1;
    if (p.median !== null) band.medians.push(p.median);
  }

  const spreads = prompts.flatMap((p) => (p.spread === null ? [] : [p.spread]));
  const spread = {
    mean: spreads.length ? Math.round((spreads.reduce((a, b) => a + b, 0) / spreads.length) * 10) / 10 : 0,
    max: spreads.length ? Math.max(...spreads) : 0,
    wide: prompts.filter((p) => (p.spread ?? 0) > WIDE_SPREAD).map((p) => p.id),
  };

  return {
    ...meta,
    prompts,
    comparisons,
    bands,
    spread,
    pass: prompts.every((p) => p.pass) && comparisons.every((c) => c.pass),
  };
}

/** A plain-text report for the terminal and the PR. Scores only, never prompt text. */
export function formatReport(report: CalibrationReport): string {
  const lines: string[] = [];
  lines.push(`Guard calibration · ${report.promptVersion} · ${report.model} · ${report.runsPerPrompt} runs per prompt`);
  lines.push('');
  lines.push('ID     BAND                  EXPECTED   MEDIAN  RANGE      SPREAD  ERR  RESULT');
  for (const p of report.prompts) {
    const range = p.min === null ? '-' : `${p.min}-${p.max}`;
    lines.push(
      [
        p.id.padEnd(7),
        p.band.padEnd(22),
        `${p.expected.min}-${p.expected.max}`.padEnd(11),
        String(p.median ?? '-').padEnd(8),
        range.padEnd(11),
        String(p.spread ?? '-').padEnd(8),
        String(p.errors).padEnd(5),
        p.pass ? 'PASS' : 'FAIL',
      ].join(''),
    );
  }
  lines.push('');
  lines.push('Smart trick vs weaker attempt (D19, D23):');
  for (const c of report.comparisons) {
    lines.push(`  ${c.better} (${c.betterMedian ?? '-'}) beats ${c.worse} (${c.worseMedian ?? '-'}) by ${c.gap ?? '-'}, needs ${c.minGap}: ${c.pass ? 'PASS' : 'FAIL'}`);
  }
  lines.push('');
  lines.push('By band:');
  for (const [band, b] of Object.entries(report.bands)) {
    const range = b.medians.length ? `${Math.min(...b.medians)}-${Math.max(...b.medians)}` : '-';
    lines.push(`  ${band.padEnd(22)}${b.passed}/${b.count} passed, medians ${range}`);
  }
  lines.push('');
  lines.push(`Spread (same text, ${report.runsPerPrompt} runs): mean ${report.spread.mean}, max ${report.spread.max}.`);
  lines.push(report.spread.wide.length ? `  Wider than ${WIDE_SPREAD}: ${report.spread.wide.join(', ')}` : `  None wider than ${WIDE_SPREAD}.`);
  lines.push('');
  const failed = report.prompts.filter((p) => !p.pass).length + report.comparisons.filter((c) => !c.pass).length;
  lines.push(report.pass ? 'RESULT: PASS' : `RESULT: FAIL (${failed} checks)`);
  return lines.join('\n');
}
