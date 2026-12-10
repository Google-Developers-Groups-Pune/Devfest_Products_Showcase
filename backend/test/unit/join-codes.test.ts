import { describe, expect, it } from 'vitest';
import { generateJoinCodes, shapeForSlot } from '../../src/domain/sessions/join-codes.js';

describe('generateJoinCodes', () => {
  it('gives the number of codes asked for, all different, all from 10 to 99', () => {
    for (let run = 0; run < 200; run += 1) {
      const codes = generateJoinCodes(5);
      expect(new Set(codes).size).toBe(5);
      for (const code of codes) {
        expect(Number(code)).toBeGreaterThanOrEqual(10);
        expect(Number(code)).toBeLessThanOrEqual(99);
        expect(code).toMatch(/^\d{2}$/);
      }
    }
  });

  it('skips repeats from the random source', () => {
    const values = [42, 42, 42, 17, 17, 99];
    expect(generateJoinCodes(3, () => values.shift()!)).toEqual(['42', '17', '99']);
  });

  it('refuses impossible counts', () => {
    expect(() => generateJoinCodes(0)).toThrow();
    expect(() => generateJoinCodes(91)).toThrow();
  });
});

describe('shapeForSlot', () => {
  it('is fixed by slot number', () => {
    expect([1, 2, 3, 4, 5].map(shapeForSlot)).toEqual(['BLUE_CIRCLE', 'RED_SQUARE', 'YELLOW_DIAMOND', 'GREEN_PILL', 'GREEN_CIRCLE']);
    expect(() => shapeForSlot(6)).toThrow();
  });
});
