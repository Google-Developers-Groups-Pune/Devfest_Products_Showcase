/**
 * Leak scanning (BE-32). Finds known private values, such as a player's full name or entrance
 * ID, inside text that must not hold them: socket payloads, REST responses, log lines.
 *
 * Used by the security tests and by `npm run security:log-scan`. A finding names the category
 * and which secret matched, never the value, so the report itself leaks nothing.
 */

export const SECRET_CATEGORIES = [
  'FULL_NAME',
  'ENTRANCE_ID',
  'RUBRIC',
  'BLOCKED_TEXT',
  'PROMPT_TEXT',
  'SYSTEM_PROMPT',
  'CREDENTIAL',
] as const;
export type SecretCategory = (typeof SECRET_CATEGORIES)[number];

export interface Secret {
  category: SecretCategory;
  value: string;
}

export interface Leak {
  category: SecretCategory;
  /** Index into the secrets list, so the caller can look the value up privately. */
  secretIndex: number;
}

/** Shorter values match too much ordinary text to be meaningful. */
export const MIN_SECRET_LENGTH = 4;

const normalise = (text: string) => text.toLowerCase().replace(/\s+/g, ' ').trim();

/**
 * Every secret found in `haystack`, ignoring case and runs of whitespace. JSON escapes are
 * undone first, so a value inside a serialised payload is still found.
 */
export function findLeaks(haystack: string, secrets: readonly Secret[]): Leak[] {
  const text = normalise(unescapeJson(haystack));
  const leaks: Leak[] = [];
  secrets.forEach((secret, secretIndex) => {
    const value = normalise(secret.value);
    if (value.length >= MIN_SECRET_LENGTH && text.includes(value)) leaks.push({ category: secret.category, secretIndex });
  });
  return leaks;
}

/** Counts per category, for a report. */
export function summarise(leaks: readonly Leak[]): Partial<Record<SecretCategory, number>> {
  const counts: Partial<Record<SecretCategory, number>> = {};
  for (const leak of leaks) counts[leak.category] = (counts[leak.category] ?? 0) + 1;
  return counts;
}

function unescapeJson(text: string): string {
  return text.replace(/\\u([0-9a-fA-F]{4})/g, (_m, hex: string) => String.fromCharCode(parseInt(hex, 16))).replace(/\\(["\\/])/g, '$1');
}
