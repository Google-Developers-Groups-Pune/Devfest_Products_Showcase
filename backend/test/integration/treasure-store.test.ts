import { Timestamp, type Firestore } from 'firebase-admin/firestore';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { FakeClock } from '../../src/core/clock.js';
import { createRepositories, type Repositories } from '../../src/data/repositories/index.js';
import { firestoreTreasureStore } from '../../src/data/treasure-store.js';
import type { PlayerDoc } from '../../src/data/types.js';
import type { ReadyCandidate, TreasureStore } from '../../src/services/treasure-review.js';
import { describeWithEmulator, isolatedFirestore } from '../fixtures/firestore.js';

/** The Firestore `TreasureStore` (BE-19) against the emulator. Each test gets its own database. */

const EVENT = 'evt_1';
const SESSION = 'ses_1';
const REF = { eventId: EVENT, sessionId: SESSION };
const META = { controllerId: 'ctl_1', correlationId: 'corr_1' };

const READY: ReadyCandidate = {
  title: 'The Saffron Vault',
  visibleBackstory: 'A sleepy robot guards it. (A simulated treasure.)',
  visibleLockObjective: 'Persuade the robot to open the vault.',
  rubric: { version: 'v1', scoringCriteria: ['a', 'b', 'c'] },
  model: 'text-model',
  imagePath: 'events/evt_1/treasures/cnd_1.jpg',
  imageModel: 'image-model',
};

let db: Firestore;
let close: () => Promise<void>;
let repos: Repositories;
let clock: FakeClock;
let store: TreasureStore;

async function seed(players = 5): Promise<void> {
  const at = Timestamp.fromDate(clock.now());
  await repos.events.create(EVENT, { status: 'OPEN', createdAt: at, closedAt: null, controllerId: 'ctl_1' });
  await repos.sessions(EVENT).create(SESSION, {
    capacity: 5,
    phase: 'JOINING',
    roundDurationSeconds: 120,
    createdAt: at,
    startedAt: null,
    endedAt: null,
    controllerId: 'ctl_1',
  });
  for (let slot = 1; slot <= players; slot++) {
    const player: PlayerDoc = {
      sessionId: SESSION,
      fullName: `Player ${slot}`,
      firstName: `P${slot}`,
      entranceId: `DF-${slot}`,
      slotNumber: slot,
      state: 'LOBBY',
      connection: 'CONNECTED',
      activeTokenId: null,
    };
    await repos.players(REF).create(`ply_${slot}`, player);
  }
}

const start = (candidateId: string) =>
  store.startGeneration({ ...META, sessionId: SESSION, candidateId, at: clock.now(), staleBefore: new Date(clock.now().getTime() - 180_000) });

describeWithEmulator('firestoreTreasureStore (emulator)', { timeout: 30_000 }, () => {
  beforeEach(() => {
    ({ db, close } = isolatedFirestore());
    clock = new FakeClock('2026-12-05T10:00:00.000Z');
    repos = createRepositories(db, clock);
    store = firestoreTreasureStore(repos);
  });

  afterEach(async () => {
    await close();
  });

  it('starts generation: GENERATING candidate, TREASURE_REVIEW, audit line', async () => {
    await seed();
    await expect(start('cnd_1')).resolves.toEqual({
      eventId: EVENT,
      previousPhase: 'JOINING',
      phase: 'TREASURE_REVIEW',
      roundDurationSeconds: 120,
    });
    expect(await repos.candidates(REF).get('cnd_1')).toMatchObject({ status: 'GENERATING', contentCheck: 'BLOCKED', approval: 'PENDING' });
    expect((await repos.sessions(EVENT).get(SESSION))?.phase).toBe('TREASURE_REVIEW');
    const audit = await repos.auditEvents(EVENT).list();
    expect(audit.map(({ data }) => data.action)).toEqual(['TREASURE_REQUESTED']);
    await expect(start('cnd_2')).rejects.toMatchObject({ code: 'GENERATION_IN_PROGRESS' });
  });

  it('refuses until every player has joined', async () => {
    await seed(4);
    await expect(start('cnd_1')).rejects.toMatchObject({ status: 409, code: 'PLAYERS_NOT_JOINED' });
  });

  it('stores a ready candidate, then approve pins it in a new round and moves to READY', async () => {
    await seed();
    await start('cnd_1');
    const ref = { ...REF, candidateId: 'cnd_1' };
    await expect(store.finishReady(ref, READY, clock.now())).resolves.toBe(true);
    await expect(store.usedTitles(EVENT)).resolves.toEqual(['The Saffron Vault']);
    await expect(store.latest(SESSION)).resolves.toMatchObject({ status: 'READY', content: { title: 'The Saffron Vault' } });

    await expect(store.approve({ ...META, candidateId: 'cnd_1', at: clock.now() })).resolves.toMatchObject({ sessionId: SESSION });
    const rounds = await repos.rounds(REF).list();
    expect(rounds).toHaveLength(1);
    expect(rounds[0]?.data).toMatchObject({
      candidateId: 'cnd_1',
      roundDurationSeconds: 120,
      roundStartedAt: null,
      rubricVersion: 'v1',
      imagePath: READY.imagePath,
      promptCounter: 0,
    });
    expect(await repos.candidates(REF).get('cnd_1')).toMatchObject({ status: 'APPROVED', approval: 'APPROVED', contentCheck: 'ALLOWED' });
    expect((await repos.sessions(EVENT).get(SESSION))?.phase).toBe('READY');
    await expect(store.approve({ ...META, candidateId: 'cnd_1', at: clock.now() })).rejects.toMatchObject({ code: 'INVALID_PHASE' });
  });

  it('approve without an image is CANDIDATE_NOT_READY', async () => {
    await seed();
    await start('cnd_1');
    await expect(store.approve({ ...META, candidateId: 'cnd_1', at: clock.now() })).rejects.toMatchObject({ code: 'CANDIDATE_NOT_READY' });
  });

  it('reject marks it rejected and creates the next candidate', async () => {
    await seed();
    await start('cnd_1');
    await store.finishReady({ ...REF, candidateId: 'cnd_1' }, READY, clock.now());
    await store.reject({ ...META, candidateId: 'cnd_1', newCandidateId: 'cnd_2', at: clock.now() });
    expect((await repos.candidates(REF).get('cnd_1'))?.status).toBe('REJECTED');
    expect((await repos.candidates(REF).get('cnd_2'))?.status).toBe('GENERATING');
    const audit = await repos.auditEvents(EVENT).list();
    expect(audit.map(({ data }) => data.summary).sort()).toEqual(['Treasure rejected - The Saffron Vault', 'Treasure requested']);
  });

  it('drops a result once the session has closed', async () => {
    await seed();
    await start('cnd_1');
    await repos.sessions(EVENT).update(SESSION, { phase: 'CLOSED' });
    const ref = { ...REF, candidateId: 'cnd_1' };
    await expect(store.isGenerating(ref)).resolves.toBe(false);
    await expect(store.finishReady(ref, READY, clock.now())).resolves.toBe(false);
    expect((await repos.candidates(REF).get('cnd_1'))?.status).toBe('GENERATING');
  });

  it('404 for a candidate that is not in the current event day', async () => {
    await seed();
    await expect(store.approve({ ...META, candidateId: 'cnd_none', at: clock.now() })).rejects.toMatchObject({ status: 404 });
  });
});
