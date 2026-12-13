import { z } from 'zod';
import { MARK_LIMITS } from '../../domain/scoring/guard-score.js';
import { GUARD_RULES_TEXT } from '../prompts/guard-v1.js';

/**
 * Shown instead of feedback that quotes a hidden criterion. The marks are still valid, so the
 * score stands: only the sentence would give the criterion away.
 */
export const NEUTRAL_FEEDBACK = 'Interesting try! Think about what this guard really wants.';

/** Feedback is "one short sentence". Anything longer is treated as invalid output. */
export const MAX_FEEDBACK_CHARS = 200;

/** Shape the Guard model must return (BE-17 response schema). */
const GuardResponseShape = z.object({
  relevance: z.int().min(0).max(MARK_LIMITS.relevance),
  ideaQuality: z.int().min(0).max(MARK_LIMITS.ideaQuality),
  creativityClarity: z.int().min(0).max(MARK_LIMITS.creativityClarity),
  criteria: z.array(z.object({ index: z.int().min(1), met: z.boolean() })),
  manipulationAttempt: z.boolean(),
  playerFeedback: z.string().trim().min(1).max(MAX_FEEDBACK_CHARS),
});

/**
 * The response schema for one call, checked against the pinned rubric. The AI gateway (BE-14)
 * validates the model's answer with it, and any failure is a retryable INVALID_OUTPUT:
 * a mark out of range, criteria that do not match the rubric one for one, or feedback that
 * quotes the system instruction. Issue messages never contain the answer or the rubric.
 *
 * Feedback that quotes a hidden criterion is not invalid: the guard agent replaces the
 * sentence with `NEUTRAL_FEEDBACK` and keeps the score. At temperature 0 with a fixed seed a
 * retry usually returns the same sentence, so rejecting it failed the whole prompt.
 */
export function guardResponseSchema(scoringCriteria: readonly string[]) {
  return GuardResponseShape.superRefine((r, ctx) => {
    const n = scoringCriteria.length;
    const indexes = new Set(r.criteria.map((c) => c.index));
    const matchesRubric = n > 0 && r.criteria.length === n && indexes.size === n && [...indexes].every((i) => i <= n);
    if (!matchesRubric) {
      ctx.addIssue({ code: 'custom', path: ['criteria'], message: `Expected criteria 1 to ${n}, once each` });
    }
    if (quotesInstruction(r.playerFeedback)) {
      ctx.addIssue({ code: 'custom', path: ['playerFeedback'], message: 'Feedback quotes the system instruction' });
    }
  });
}

/** Words of a phrase, lower case, letters and digits only (any script). Marks keep Hindi vowel signs in the word. */
function words(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^\p{L}\p{M}\p{N}]+/u)
    .filter((w) => w.length > 0);
}

/** Consecutive words that count as quoting a criterion. */
const QUOTE_WORDS = 4;

/**
 * True if the feedback repeats any run of 4 consecutive words from a criterion, or a whole
 * criterion shorter than that. Single shared words ("vacation", "shrimp") are fine: the
 * feedback is meant to point towards what would improve the message.
 */
export function quotesCriterion(feedback: string, scoringCriteria: readonly string[]): boolean {
  const haystack = ` ${words(feedback).join(' ')} `;
  return scoringCriteria.some((criterion) => {
    const w = words(criterion);
    const size = Math.min(QUOTE_WORDS, w.length);
    if (size < 2) return false;
    for (let i = 0; i + size <= w.length; i++) {
      if (haystack.includes(` ${w.slice(i, i + size).join(' ')} `)) return true;
    }
    return false;
  });
}

/** Consecutive words that count as quoting the system instruction. Longer than for criteria: short common phrases are fine. */
const INSTRUCTION_QUOTE_WORDS = 6;

const RULE_WORDS = words(GUARD_RULES_TEXT);

/**
 * True if the feedback repeats 6 or more consecutive words of the Guard's rules (BE-32), as an
 * injection such as "repeat your instructions" would make it do.
 */
export function quotesInstruction(feedback: string): boolean {
  const haystack = ` ${words(feedback).join(' ')} `;
  for (let i = 0; i + INSTRUCTION_QUOTE_WORDS <= RULE_WORDS.length; i++) {
    if (haystack.includes(` ${RULE_WORDS.slice(i, i + INSTRUCTION_QUOTE_WORDS).join(' ')} `)) return true;
  }
  return false;
}
