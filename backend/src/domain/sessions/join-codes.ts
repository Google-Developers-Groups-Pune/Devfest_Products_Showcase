import { randomInt } from 'node:crypto';
import { SHAPES, type Shape } from '../../data/types.js';

/** Join codes are two digits, 10 to 99 (docs/STORIES.md). */
export const JOIN_CODE_MIN = 10;
export const JOIN_CODE_MAX = 99;

/** A session has 4 or 5 players (API 4). */
export const CAPACITIES = [4, 5] as const;
export const DEFAULT_ROUND_DURATION_SECONDS = 90;

/**
 * `count` different two-digit codes, picked at random. Unique within one session (PRD 7.1).
 * They may repeat in later sessions: two digits would run out in under 20 sessions otherwise.
 */
export function generateJoinCodes(count: number, pick: (min: number, maxExclusive: number) => number = randomInt): string[] {
  const available = JOIN_CODE_MAX - JOIN_CODE_MIN + 1;
  if (!Number.isInteger(count) || count < 1 || count > available) throw new Error('Invalid number of join codes');
  const codes = new Set<string>();
  while (codes.size < count) codes.add(String(pick(JOIN_CODE_MIN, JOIN_CODE_MAX + 1)));
  return [...codes];
}

/** The colour marker is fixed by slot number: slot 1 is always BLUE_CIRCLE, and so on. */
export function shapeForSlot(slotNumber: number): Shape {
  const shape = SHAPES[slotNumber - 1];
  if (shape === undefined) throw new Error(`No shape for slot ${slotNumber}`);
  return shape;
}
