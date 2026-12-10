import { describe, expect, it } from 'vitest';
import { firstNameOf, labelPlayers } from '../../src/services/join.js';

describe('BE-11 player labels', () => {
  it('the label is the first word of the full name', () => {
    expect(firstNameOf('  Aman   Sharma ')).toBe('Aman');
    expect(firstNameOf('Cher')).toBe('Cher');
    expect(labelPlayers([{ fullName: 'Aman Sharma', slotNumber: 1 }])).toEqual(['Aman']);
  });

  it('on a first-name collision ALL colliding players get their slot number', () => {
    expect(
      labelPlayers([
        { fullName: 'Meera Rao', slotNumber: 2 },
        { fullName: 'Aman Sharma', slotNumber: 3 },
        { fullName: 'Meera Joshi', slotNumber: 5 },
      ]),
    ).toEqual(['Meera (Player 2)', 'Aman', 'Meera (Player 5)']);
  });

  it('first names collide ignoring case, and each keeps its own spelling', () => {
    expect(
      labelPlayers([
        { fullName: 'meera rao', slotNumber: 1 },
        { fullName: 'MEERA Joshi', slotNumber: 4 },
      ]),
    ).toEqual(['meera (Player 1)', 'MEERA (Player 4)']);
  });

  it('duplicate full names are allowed and labelled the same way', () => {
    expect(
      labelPlayers([
        { fullName: 'Isha Patil', slotNumber: 1 },
        { fullName: 'Isha Patil', slotNumber: 2 },
      ]),
    ).toEqual(['Isha (Player 1)', 'Isha (Player 2)']);
  });

  it('a lone first name keeps a plain label', () => {
    expect(
      labelPlayers([
        { fullName: 'Meera Rao', slotNumber: 1 },
        { fullName: 'Meeraj Shah', slotNumber: 2 },
      ]),
    ).toEqual(['Meera', 'Meeraj']);
  });
});
