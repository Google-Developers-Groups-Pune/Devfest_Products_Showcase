import { Timestamp } from 'firebase-admin/firestore';
import { pino } from 'pino';
import request from 'supertest';
import { beforeEach, describe, expect, it } from 'vitest';
import { createFakeAgents } from '../../src/agents/fakes/index.js';
import { AgentHealthService } from '../../src/agents/health.js';
import { createApp } from '../../src/app.js';
import { FakeClock } from '../../src/core/clock.js';
import type { EventStatus, PlayerDoc, SessionDoc } from '../../src/data/types.js';
import type { PublicPlayer } from '../../src/realtime/events.js';
import {
  NameReviewService,
  parseNameReview,
  planNameReview,
  type NameReviewOutcome,
  type NameReviewStore,
} from '../../src/services/name-review.js';
import { signedInControllerAuth } from '../fixtures/auth.js';

const session = (capacity = 3, phase: SessionDoc['phase'] = 'JOINING'): SessionDoc => ({
  capacity,
  phase,
  createdAt: Timestamp.now(),
  startedAt: null,
  endedAt: null,
  controllerId: 'ctl_1',
});

const player = (slotNumber: number, fullName: string, firstName: string, nameReview: 'PENDING' | 'APPROVED' = 'PENDING') => ({
  id: `ply_${slotNumber}`,
  data: {
    sessionId: 'ses_1',
    fullName,
    firstName,
    entranceId: `E-${slotNumber}`,
    slotNumber,
    state: 'LOBBY',
    connection: 'CONNECTED',
    activeTokenId: null,
    nameReview,
  } satisfies PlayerDoc,
});

describe('BE-39 planNameReview', () => {
  const three = () => [player(1, 'Aman Sharma', 'Aman'), player(2, 'Meera Rao', 'Meera'), player(3, 'Dev Shah', 'Dev')];

  it('approves one name: only that player is written, nothing revealed', () => {
    const plan = planNameReview(session(), three(), 'ply_1', null);
    expect(plan).toMatchObject({ changed: true, label: 'Aman', allApproved: false, reveal: false });
    expect(plan?.updates).toEqual([{ id: 'ply_1', fields: { nameReview: 'APPROVED' } }]);
  });

  it('a replacement changes the full name and label, and approves it', () => {
    const plan = planNameReview(session(), three(), 'ply_1', 'Ravi Kumar');
    expect(plan?.label).toBe('Ravi');
    expect(plan?.updates).toEqual([{ id: 'ply_1', fields: { fullName: 'Ravi Kumar', firstName: 'Ravi', nameReview: 'APPROVED' } }]);
  });

  it('a replacement that collides relabels every colliding player, ignoring case', () => {
    const plan = planNameReview(session(), three(), 'ply_3', 'meera Iyer');
    expect(plan?.label).toBe('meera (Player 3)');
    expect(plan?.updates).toEqual([
      { id: 'ply_2', fields: { firstName: 'Meera (Player 2)' } },
      { id: 'ply_3', fields: { fullName: 'meera Iyer', firstName: 'meera (Player 3)', nameReview: 'APPROVED' } },
    ]);
  });

  it('a replacement that ends a collision removes the slot number from the other player', () => {
    const players = [player(1, 'Meera A', 'Meera (Player 1)'), player(2, 'Meera B', 'Meera (Player 2)'), player(3, 'Dev', 'Dev')];
    const plan = planNameReview(session(), players, 'ply_2', 'Isha');
    expect(plan?.updates).toContainEqual({ id: 'ply_1', fields: { firstName: 'Meera' } });
    expect(plan?.label).toBe('Isha');
  });

  it('reveals when the last name is approved, and not before every slot is joined', () => {
    const last = [player(1, 'A', 'A', 'APPROVED'), player(2, 'B', 'B', 'APPROVED'), player(3, 'C', 'C')];
    expect(planNameReview(session(), last, 'ply_3', null)).toMatchObject({ allApproved: true, reveal: true });
    expect(planNameReview(session(4), last, 'ply_3', null)).toMatchObject({ allApproved: false, reveal: false });
  });

  it('a repeated approval changes nothing and does not reveal again', () => {
    const all = [player(1, 'A', 'A', 'APPROVED'), player(2, 'B', 'B', 'APPROVED'), player(3, 'C', 'C', 'APPROVED')];
    expect(planNameReview(session(), all, 'ply_3', null)).toMatchObject({ changed: false, updates: [], allApproved: true, reveal: false });
    expect(planNameReview(session(), all, 'ply_3', 'C')).toMatchObject({ changed: false, reveal: false });
  });

  it('a rename after the reveal is sent again only if a public label changes', () => {
    const all = [player(1, 'A One', 'A', 'APPROVED'), player(2, 'B', 'B', 'APPROVED'), player(3, 'C', 'C', 'APPROVED')];
    expect(planNameReview(session(), all, 'ply_1', 'Zed')).toMatchObject({ reveal: true, label: 'Zed' });
    expect(planNameReview(session(), all, 'ply_1', 'A Two')).toMatchObject({ changed: true, reveal: false });
  });

  it('returns undefined for a player who is not in the session', () => {
    expect(planNameReview(session(), three(), 'nobody', null)).toBeUndefined();
  });
});

describe('BE-39 parseNameReview', () => {
  it('reads an approval and a trimmed replacement', () => {
    expect(parseNameReview({ decision: 'APPROVED', fullName: 'ignored' })).toBeNull();
    expect(parseNameReview({ decision: 'RENAMED', fullName: '  Aman Sharma ' })).toBe('Aman Sharma');
  });

  it.each([{}, { fullName: null }, { fullName: '' }, { fullName: '   ' }])('RENAMED with %o is 422 NAME_REQUIRED', (body) => {
    expect(() => parseNameReview({ decision: 'RENAMED', ...body })).toThrow(expect.objectContaining({ status: 422, code: 'NAME_REQUIRED' }));
  });

  it('allows 80 characters, counting emoji once, and refuses 81', () => {
    const eighty = `${'a'.repeat(79)}\u{1F600}`;
    expect(parseNameReview({ decision: 'RENAMED', fullName: eighty })).toBe(eighty);
    expect(() => parseNameReview({ decision: 'RENAMED', fullName: 'a'.repeat(81) })).toThrow(expect.objectContaining({ code: 'BAD_REQUEST' }));
  });

  it.each([undefined, null, 'APPROVED', {}, { decision: 'REJECTED' }, { decision: 'RENAMED', fullName: 5 }])(
    'refuses %o with 400',
    (body) => {
      expect(() => parseNameReview(body)).toThrow(expect.objectContaining({ status: 400, code: 'BAD_REQUEST' }));
    },
  );
});

describe('BE-39 NameReviewService and route (API 30)', () => {
  const revealed: PublicPlayer[] = [{ slotNumber: 1, label: 'Aman', shape: 'BLUE_CIRCLE', connection: 'CONNECTED', state: 'LOBBY' }];
  let status: EventStatus | undefined;
  let outcome: NameReviewOutcome;
  let calls: number;
  let sent: Array<{ to: string; event: string; payload: unknown }>;

  const store: NameReviewStore = {
    eventStatus: () => Promise.resolve(status),
    review: () => {
      calls++;
      return Promise.resolve(outcome);
    },
  };
  const names = () =>
    new NameReviewService({
      store,
      clock: new FakeClock(),
      logger: pino({ level: 'silent' }),
      emit: {
        toDisplay: (event, payload) => void sent.push({ to: 'display', event, payload }),
        toPlayers: (sessionId, event, payload) => void sent.push({ to: `players ${sessionId}`, event, payload }),
      },
    });
  const app = () => {
    const clock = new FakeClock();
    return createApp({
      clock,
      logger: pino({ level: 'silent' }),
      corsOrigins: [],
      controllerAuth: signedInControllerAuth(),
      agentHealth: new AgentHealthService(createFakeAgents(), clock),
      nameReview: names(),
    });
  };
  const post = (body: object) => request(app()).post('/api/controller/players/ply_1/name-review').send(body);

  beforeEach(() => {
    status = undefined;
    calls = 0;
    sent = [];
    outcome = { sessionId: 'ses_1', changed: true, label: 'Aman', allApproved: false, reveal: null };
  });

  it('returns the contract body and sends nothing until the last name', async () => {
    const res = await post({ decision: 'APPROVED' });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ player: { id: 'ply_1', label: 'Aman', nameReview: 'APPROVED' }, allApproved: false });
    expect(sent).toEqual([]);
  });

  it('sends players:revealed to the audience and the session phones only', async () => {
    outcome = { ...outcome, allApproved: true, reveal: revealed };
    await post({ decision: 'APPROVED' });
    expect(sent).toEqual([
      { to: 'display', event: 'players:revealed', payload: { players: revealed } },
      { to: 'players ses_1', event: 'players:revealed', payload: { players: revealed } },
    ]);
  });

  it.each<[EventStatus, string]>([
    ['CLOSING_FAILED', 'EVENT_CLOSING_FAILED'],
    ['CLOSING', 'EVENT_CLOSED'],
    ['CLOSED', 'EVENT_CLOSED'],
  ])('is refused while the event is %s', async (value, code) => {
    status = value;
    const res = await post({ decision: 'APPROVED' });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe(code);
    expect(calls).toBe(0);
  });
});
