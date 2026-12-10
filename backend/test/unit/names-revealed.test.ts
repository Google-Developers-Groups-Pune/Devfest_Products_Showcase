import { Timestamp } from 'firebase-admin/firestore';
import { describe, expect, it } from 'vitest';
import { namesRevealed } from '../../src/data/player-connection-store.js';
import type { PlayerDoc, SessionDoc } from '../../src/data/types.js';

const session = (phase: SessionDoc['phase'], capacity = 2): SessionDoc => ({
  capacity,
  phase,
  createdAt: Timestamp.now(),
  startedAt: null,
  endedAt: null,
  controllerId: 'ctl_1',
});

const player = (nameReview?: 'PENDING' | 'APPROVED'): PlayerDoc => ({
  sessionId: 'ses_1',
  fullName: 'Aman Sharma',
  firstName: 'Aman',
  entranceId: 'A-1',
  slotNumber: 1,
  state: 'LOBBY',
  connection: 'CONNECTED',
  activeTokenId: null,
  ...(nameReview ? { nameReview } : {}),
});

describe('BE-12 namesRevealed (D16)', () => {
  it('not revealed while any name is pending or a slot is empty', () => {
    expect(namesRevealed(session('JOINING'), [player('APPROVED'), player('PENDING')])).toBe(false);
    expect(namesRevealed(session('READY'), [player('APPROVED')])).toBe(false);
    expect(namesRevealed(session('READY'), [player(), player('APPROVED')])).toBe(false);
  });

  it('revealed when every slot is joined and every name approved', () => {
    expect(namesRevealed(session('READY'), [player('APPROVED'), player('APPROVED')])).toBe(true);
  });

  it.each(['PLAYING', 'RESULT_PENDING', 'RESULTS', 'CLOSED', 'DISCARDED'] as const)('always revealed in %s', (phase) => {
    expect(namesRevealed(session(phase), [player('PENDING')])).toBe(true);
  });
});
