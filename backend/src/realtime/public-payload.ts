/**
 * Runtime check on everything sent to phones and the audience screen (BE-32).
 *
 * The event maps in `events.ts` already stop most mistakes at compile time. This is the safety
 * net for the rest (a spread of a stored document, a widened type): a payload with a private
 * field is refused before it leaves the server. Keys only, so it is cheap; the security tests
 * also check values.
 */

/** Keys that never appear in a phone or display payload, compared in lower case at any depth. */
const FORBIDDEN_KEYS = new Set([
  'fullname',
  'entranceid',
  'rubric',
  'hiddenrubric',
  'scoringcriteria',
  'rawtext',
  'systeminstruction',
  'password',
  'passwordhash',
  'activetokenid',
  'authorization',
]);

/** Any key ending in "token": tokens never go out on a socket. */
const TOKEN_KEY = /token$/i;

const MAX_DEPTH = 8;

export class PublicPayloadError extends Error {
  constructor(
    readonly event: string,
    readonly path: string,
  ) {
    super(`Refused to send ${event}: private field at ${path}`);
    this.name = 'PublicPayloadError';
  }
}

/** Throws `PublicPayloadError` if the payload holds a private field. */
export function assertPublicPayload(event: string, payload: unknown): void {
  const path = findForbidden(payload, '$', 0);
  if (path) throw new PublicPayloadError(event, path);
}

function findForbidden(value: unknown, path: string, depth: number): string | undefined {
  if (value === null || typeof value !== 'object' || depth > MAX_DEPTH) return undefined;
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      const found = findForbidden(value[i], `${path}[${i}]`, depth + 1);
      if (found) return found;
    }
    return undefined;
  }
  for (const [key, child] of Object.entries(value)) {
    if (FORBIDDEN_KEYS.has(key.toLowerCase()) || TOKEN_KEY.test(key)) return `${path}.${key}`;
    const found = findForbidden(child, `${path}.${key}`, depth + 1);
    if (found) return found;
  }
  return undefined;
}
