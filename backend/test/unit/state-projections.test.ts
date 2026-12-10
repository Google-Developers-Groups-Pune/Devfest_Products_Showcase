import { Timestamp } from 'firebase-admin/firestore';
import { describe, expect, it } from 'vitest';
import type { PlayerDoc, PromptDoc, ResultDoc, RoundDoc, SessionDoc } from '../../src/data/types.js';
import { namesRevealed, toDisplayDto, toPlayerDto, type SessionSnapshot } from '../../src/projections/state.js';
import { assertPublicPayload } from '../../src/realtime/public-payload.js';

const at = (iso: string) => Timestamp.fromDate(new Date(iso));
const NOW = new Date('2026-12-05T10:00:30.000Z');
const IMAGE = 'https://storage.example.com/t.png?sig=1';

/** Private values that must never appear in any output, anywhere. */
const SECRETS = ['Meera Rao Secret', 'ENTRANCE-SECRET-1', 'RUBRIC-SECRET', 'token-secret-1', 'Isha Patil Secret', 'ENTRANCE-SECRET-2'];
/** A blocked prompt's text: its author sees what they typed, nobody else ever does. */
const BLOCKED_TEXT = 'BLOCKED-RAW-SECRET';

function player(slot: number, over: Partial<PlayerDoc> = {}): PlayerDoc {
  return {
    sessionId: 'ses_1',
    fullName: slot === 1 ? 'Meera Rao Secret' : 'Isha Patil Secret',
    firstName: slot === 1 ? 'Meera' : 'Isha',
    entranceId: slot === 1 ? 'ENTRANCE-SECRET-1' : 'ENTRANCE-SECRET-2',
    slotNumber: slot,
    state: 'PLAYING',
    connection: 'CONNECTED',
    activeTokenId: 'token-secret-1',
    nameReview: 'APPROVED',
    ...over,
  };
}

function prompt(playerId: string, sequence: number, over: Partial<PromptDoc> = {}): { id: string; data: PromptDoc } {
  return {
    id: `prm_${playerId}_${sequence}`,
    data: {
      roundId: 'rnd_1',
      playerId,
      idempotencyKey: `k${sequence}`,
      receivedAt: at(`2026-12-05T10:00:0${sequence}.000Z`),
      sequence,
      rawText: `raw ${playerId} ${sequence}`,
      status: 'DISPLAYED',
      filterDecision: 'ALLOWED',
      displayText: `shown ${playerId} ${sequence}`,
      ...over,
    },
  };
}

const round: RoundDoc = {
  sessionId: 'ses_1',
  candidateId: 'cnd_1',
  roundDurationSeconds: 90,
  roundStartedAt: at('2026-12-05T10:00:00.000Z'),
  roundEndAt: at('2026-12-05T10:01:30.000Z'),
  replacesRoundId: null,
  promptCounter: 4,
};

function snapshot(phase: SessionDoc['phase'], over: Partial<SessionSnapshot> = {}): SessionSnapshot {
  const started = ['PLAYING', 'RESULT_PENDING', 'RESULTS'].includes(phase);
  return {
    session: {
      id: 'ses_1',
      data: { capacity: 2, phase, createdAt: at('2026-12-05T09:00:00.000Z'), startedAt: null, endedAt: null, controllerId: 'ctl_1' },
    },
    shapes: new Map([
      [1, 'BLUE_CIRCLE'],
      [2, 'RED_SQUARE'],
    ]),
    players: [
      { id: 'ply_1', data: player(1) },
      { id: 'ply_2', data: player(2, { state: 'LOCKED_100' }) },
    ],
    round: started ? { id: 'rnd_1', data: round, roundNumber: 3 } : null,
    treasure: started ? { treasureId: 'cnd_1', title: 'Mango', backstory: 'Barnaby', lockObjective: 'Unlock it' } : null,
    result: null,
    prompts: started
      ? [
          prompt('ply_1', 1),
          prompt('ply_1', 2, { status: 'BLOCKED', filterDecision: 'BLOCKED', displayText: null, rawText: 'BLOCKED-RAW-SECRET' }),
          prompt('ply_2', 3),
          prompt('ply_1', 4, { status: 'SCORING', displayText: 'pending text' }),
        ]
      : [],
    scores: started
      ? [
          { promptId: 'prm_ply_1_1', playerId: 'ply_1', score: 45, feedback: 'meh', rubricVersion: 'RUBRIC-SECRET', promptVersion: 'g', model: 'm', modelVersion: null, committedAt: at('2026-12-05T10:00:05.000Z') },
          { promptId: 'prm_ply_2_3', playerId: 'ply_2', score: 100, feedback: 'yes', rubricVersion: 'RUBRIC-SECRET', promptVersion: 'g', model: 'm', modelVersion: null, committedAt: at('2026-12-05T10:00:06.000Z') },
        ]
      : [],
    reactions: new Map([['prm_ply_2_3', { playerId: 'ply_2', promptId: 'prm_ply_2_3', expression: 'SALUTE', reaction: 'Salute!', displaySafe: true }]]),
    ...over,
  };
}

/** Serialises a payload and fails on any private value or key. */
function expectNoLeaks(payload: unknown, extra: string[] = []) {
  const json = JSON.stringify(payload);
  for (const secret of [...SECRETS, ...extra]) expect(json).not.toContain(secret);
  expect(() => assertPublicPayload('test', payload)).not.toThrow();
}

const PHASES = ['JOINING', 'TREASURE_REVIEW', 'READY', 'PLAYING', 'RESULT_PENDING', 'RESULTS'] as const;

describe('BE-13 state projections', () => {
  it.each(PHASES)('no private field or value leaks in %s (player and display)', (phase) => {
    expectNoLeaks(toPlayerDto(snapshot(phase), 'ply_1', NOW, IMAGE));
    expectNoLeaks(toPlayerDto(snapshot(phase), 'ply_2', NOW, IMAGE), [BLOCKED_TEXT]);
    expectNoLeaks(toDisplayDto(snapshot(phase), NOW, 'heist.example', IMAGE), [BLOCKED_TEXT, 'raw ply_', 'pending text']);
  });

  it('built field by field: extra fields on stored documents never come out', () => {
    const leaky = snapshot('PLAYING');
    const players = leaky.players.map(({ id, data }) => ({ id, data: { ...data, secretNote: 'SECRET-EXTRA' } as PlayerDoc }));
    const s = { ...leaky, players, treasure: { ...leaky.treasure!, rubric: 'SECRET-EXTRA' } as never };
    expect(JSON.stringify(toPlayerDto(s, 'ply_1', NOW, IMAGE))).not.toContain('SECRET-EXTRA');
    expect(JSON.stringify(toDisplayDto(s, NOW, '', IMAGE))).not.toContain('SECRET-EXTRA');
  });

  it.each(['JOINING', 'TREASURE_REVIEW', 'READY'] as const)('treasure and round are null in %s', (phase) => {
    const s = snapshot(phase, {
      round: { id: 'rnd_1', data: round, roundNumber: 1 },
      treasure: { treasureId: 'cnd_1', title: 'Mango', backstory: 'b', lockObjective: 'l' },
    });
    expect(toPlayerDto(s, 'ply_1', NOW, IMAGE)).toMatchObject({ treasure: null, round: null, prompts: [], canSubmit: false });
    expect(toDisplayDto(s, NOW, '', IMAGE)).toMatchObject({ treasure: null, round: null, unlocked: [] });
  });

  it('from PLAYING on, the treasure has the freshly signed URL and never the rubric', () => {
    const dto = toPlayerDto(snapshot('PLAYING'), 'ply_1', NOW, IMAGE);
    expect(dto?.treasure).toEqual({ treasureId: 'cnd_1', title: 'Mango', backstory: 'Barnaby', lockObjective: 'Unlock it', imageUrl: IMAGE });
    expect(toDisplayDto(snapshot('PLAYING'), NOW, '', 'https://other')?.treasure?.imageUrl).toBe('https://other');
  });

  it('no signed URL: the treasure is null rather than a broken card', () => {
    expect(toPlayerDto(snapshot('PLAYING'), 'ply_1', NOW, null)?.treasure).toBeNull();
  });

  it('players lists stay empty until every name is approved (D16)', () => {
    const pending = snapshot('READY', {
      players: [
        { id: 'ply_1', data: player(1) },
        { id: 'ply_2', data: player(2, { nameReview: 'PENDING' }) },
      ],
    });
    expect(toPlayerDto(pending, 'ply_1', NOW, null)?.players).toEqual([]);
    expect(toDisplayDto(pending, NOW, '', null).players).toEqual([]);
    expect(toDisplayDto(pending, NOW, '', null).session).toEqual({ capacity: 2, joinedCount: 2 });

    const approved = snapshot('READY');
    expect(toPlayerDto(approved, 'ply_1', NOW, null)?.players).toEqual([
      { slotNumber: 1, label: 'Meera', shape: 'BLUE_CIRCLE', connection: 'CONNECTED', state: 'PLAYING' },
      { slotNumber: 2, label: 'Isha', shape: 'RED_SQUARE', connection: 'CONNECTED', state: 'LOCKED_100' },
    ]);
  });

  it('a slot still empty keeps the names hidden even if every joined name is approved', () => {
    const s = snapshot('JOINING', { players: [{ id: 'ply_1', data: player(1) }] });
    expect(namesRevealed(s.session.data, s.players.map((p) => p.data))).toBe(false);
    expect(toDisplayDto(s, NOW, '', null).players).toEqual([]);
  });

  it("the player's own view: own prompts only (incl. blocked, with their own text), own best score", () => {
    const dto = toPlayerDto(snapshot('PLAYING', { players: [{ id: 'ply_1', data: player(1, { activeTokenId: null }) }, { id: 'ply_2', data: player(2) }] }), 'ply_1', NOW, IMAGE)!;
    expect(dto.player).toEqual({ id: 'ply_1', slotNumber: 1, label: 'Meera', shape: 'BLUE_CIRCLE', state: 'PLAYING', bestScore: 45 });
    expect(dto.session).toEqual({ id: 'ses_1', phase: 'PLAYING', capacity: 2, joinedCount: 2 });
    expect(dto.round).toEqual({ roundId: 'rnd_1', roundNumber: 3, durationSeconds: 90, startedAt: '2026-12-05T10:00:00.000Z', roundEndAt: '2026-12-05T10:01:30.000Z' });
    expect(dto.prompts.map((p) => [p.promptId, p.status, p.score, p.feedback])).toEqual([
      ['prm_ply_1_1', 'DISPLAYED', 45, 'meh'],
      ['prm_ply_1_2', 'BLOCKED', null, null],
      ['prm_ply_1_4', 'SCORING', null, null],
    ]);
    // Other players' best scores are not included.
    expect(JSON.stringify(dto.players)).not.toContain('bestScore');
    expect(dto.canSubmit).toBe(true);
  });

  it('canSubmit is false when locked, after the time, or outside PLAYING', () => {
    expect(toPlayerDto(snapshot('PLAYING'), 'ply_2', NOW, null)?.canSubmit).toBe(false);
    expect(toPlayerDto(snapshot('PLAYING'), 'ply_1', new Date('2026-12-05T10:01:30.000Z'), null)?.canSubmit).toBe(false);
    expect(toPlayerDto(snapshot('RESULT_PENDING'), 'ply_1', NOW, null)?.canSubmit).toBe(false);
  });

  it('display rows: best score and the latest approved, scored prompt only, with its reaction', () => {
    const dto = toDisplayDto(snapshot('PLAYING'), NOW, 'heist.example', IMAGE);
    expect(dto.phase).toBe('PLAYING');
    expect(dto.joinUrl).toBe('heist.example');
    expect(dto.round).toEqual({ roundId: 'rnd_1', roundNumber: 3, durationSeconds: 90, roundEndAt: '2026-12-05T10:01:30.000Z' });
    expect(dto.players).toEqual([
      // Its latest prompts were blocked and still scoring: the screen keeps the last shown one, with a neutral face.
      { slotNumber: 1, label: 'Meera', shape: 'BLUE_CIRCLE', connection: 'CONNECTED', state: 'PLAYING', bestScore: 45, latest: { text: 'shown ply_1 1', reaction: null, expression: 'NEUTRAL' } },
      { slotNumber: 2, label: 'Isha', shape: 'RED_SQUARE', connection: 'CONNECTED', state: 'LOCKED_100', bestScore: 100, latest: { text: 'shown ply_2 3', reaction: 'Salute!', expression: 'SALUTE' } },
    ]);
    expect(dto.unlocked).toEqual(['Isha']);
    expect(dto.result).toBeNull();
  });

  it('a reaction that is not display-safe is never shown', () => {
    const s = snapshot('PLAYING', {
      reactions: new Map([['prm_ply_2_3', { playerId: 'ply_2', promptId: 'prm_ply_2_3', expression: 'SHOCKED', reaction: 'nope', displaySafe: false }]]),
    });
    expect(toDisplayDto(s, NOW, '', null).players[1]?.latest).toEqual({ text: 'shown ply_2 3', reaction: null, expression: 'NEUTRAL' });
  });

  it('SETUP when no session is open', () => {
    expect(toDisplayDto(null, NOW, 'heist.example', null)).toEqual({
      serverNow: NOW.toISOString(),
      phase: 'SETUP',
      joinUrl: 'heist.example',
      session: null,
      players: [],
      treasure: null,
      round: null,
      unlocked: [],
      result: null,
    });
  });

  const result = (confirmation: ResultDoc['confirmation']): ResultDoc => ({
    roundId: 'rnd_1',
    ranking: [
      { playerId: 'ply_2', slotNumber: 2, label: 'Isha', bestScore: 100, promptId: 'prm_ply_2_3', sequence: 3, receivedAt: at('2026-12-05T10:00:03.000Z') },
      { playerId: 'ply_1', slotNumber: 1, label: 'Meera', bestScore: 45, promptId: 'prm_ply_1_1', sequence: 1, receivedAt: at('2026-12-05T10:00:01.000Z') },
    ],
    winnerPlayerId: 'ply_2',
    bestScore: 100,
    decidingPromptId: 'prm_ply_2_3',
    tieBreak: null,
    confirmation,
    ...(confirmation === 'CONFIRMED' ? { roundNumber: 3, confirmedAt: at('2026-12-05T10:02:00.000Z') } : {}),
  });

  it('RESULT_PENDING: the provisional winner only, same shape as result:provisional', () => {
    const dto = toDisplayDto(snapshot('RESULT_PENDING', { result: result('PROVISIONAL') }), NOW, '', null);
    expect(dto.result).toEqual({ roundId: 'rnd_1', winner: { slotNumber: 2, label: 'Isha', shape: 'RED_SQUARE', bestScore: 100 } });
    expectNoLeaks(dto, [BLOCKED_TEXT]);
  });

  it('RESULTS: the full public ranking, same shape as result:confirmed', () => {
    const dto = toDisplayDto(snapshot('RESULTS', { result: result('CONFIRMED') }), NOW, '', null);
    expect(dto.result).toEqual({
      roundId: 'rnd_1',
      roundNumber: 3,
      winner: { slotNumber: 2, label: 'Isha', shape: 'RED_SQUARE', bestScore: 100 },
      ranking: [
        { rank: 1, slotNumber: 2, label: 'Isha', shape: 'RED_SQUARE', bestScore: 100 },
        { rank: 2, slotNumber: 1, label: 'Meera', shape: 'BLUE_CIRCLE', bestScore: 45 },
      ],
      tieBreakExplanation: null,
    });
    expectNoLeaks(dto, [BLOCKED_TEXT]);
  });

  it('a provisional result is not shown once the phase moved on, and a confirmed one not before', () => {
    expect(toDisplayDto(snapshot('RESULTS', { result: result('PROVISIONAL') }), NOW, '', null).result).toBeNull();
    expect(toDisplayDto(snapshot('RESULT_PENDING', { result: result('CONFIRMED') }), NOW, '', null).result).toBeNull();
  });

  it('an unknown player gets nothing', () => {
    expect(toPlayerDto(snapshot('PLAYING'), 'ply_9', NOW, null)).toBeUndefined();
  });
});
