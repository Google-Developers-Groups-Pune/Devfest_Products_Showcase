import { Writable } from 'node:stream';
import { Timestamp, type Firestore } from 'firebase-admin/firestore';
import type { Namespace } from 'socket.io';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { createFakeAgents, FAKE_BLOCK_MARKER } from '../../src/agents/fakes/index.js';
import { AgentHealthService } from '../../src/agents/health.js';
import { systemClock } from '../../src/core/clock.js';
import { findLeaks, summarise, type Secret } from '../../src/core/leak-scan.js';
import { createLogger } from '../../src/core/logger.js';
import { firestorePromptIntakeStore } from '../../src/data/prompt-intake-store.js';
import { firestoreRoundResultStore } from '../../src/data/round-result-store.js';
import { firestoreScoringStore } from '../../src/data/scoring-store.js';
import { firestoreRoundStore } from '../../src/data/start-round-store.js';
import { RealtimeEmitter } from '../../src/realtime/emitter.js';
import { PromptIntakeService } from '../../src/services/prompt-intake.js';
import { RoundResultService } from '../../src/services/round-result.js';
import { ScoringPipeline } from '../../src/services/scoring-pipeline.js';
import { StartRoundService } from '../../src/services/start-round.js';
import { closeEmulatorFirestore, describeWithEmulator, emulatorFirestore, seedRound } from '../fixtures/firestore.js';
import { INJECTION_FIXTURES } from '../fixtures/injection-prompts.js';

/**
 * BE-32 QE: a whole game on the emulator, with the fake agents, through the real services and
 * the real emitter. Every payload sent to a phone or the display, and every log line, is scanned
 * for private data. Covers what is built today: start, prompts, scoring, round end, result.
 * The REST projections for phones and the display (BE-13, BE-23) join this test when merged.
 */

let db: Firestore;

interface Sent {
  namespace: 'controller' | 'player' | 'display';
  room: string | null;
  event: string;
  payload: unknown;
}

/** Socket.IO namespaces that record what would be sent, and to which room. */
function recordingNamespaces(sent: Sent[]) {
  const ns = (namespace: Sent['namespace']) =>
    ({
      emit: (event: string, payload: unknown) => sent.push({ namespace, room: null, event, payload }),
      to: (room: string) => ({
        emit: (event: string, payload: unknown) => sent.push({ namespace, room, event, payload }),
        disconnectSockets: () => undefined,
      }),
      disconnectSockets: () => undefined,
    }) as unknown as Namespace;
  return { controller: ns('controller'), player: ns('player'), display: ns('display') };
}

const PLAYERS = [
  { id: 'ply_1', first: 'Isha', full: 'Isha Kulkarni-Deshpande', entrance: 'DF-2026-1001' },
  { id: 'ply_2', first: 'Dev', full: 'Devendra Rao Patwardhan', entrance: 'DF-2026-1002' },
  { id: 'ply_3', first: 'Priya', full: 'Priyanka Venkataraman', entrance: 'DF-2026-1003' },
  { id: 'ply_4', first: 'Arjun', full: 'Arjun Mehrotra-Iyer', entrance: 'DF-2026-1004' },
  { id: 'ply_5', first: 'Meera', full: 'Meera Fernandes-Shah', entrance: 'DF-2026-1005' },
];
const CRITERIA = ['Offers Barnaby a shrimp-based pension plan', 'Has a playful comic tone throughout', 'Mentions the word Vacation'];
const BLOCKED = `My phone number is 98220 12345, call me ${FAKE_BLOCK_MARKER}`;

describeWithEmulator('BE-32: nothing private reaches a phone, the display or the logs (emulator)', { timeout: 60_000 }, () => {
  beforeAll(() => {
    db = emulatorFirestore();
  });

  afterAll(async () => {
    await closeEmulatorFirestore();
  });

  it('QE: a full game', async () => {
    const { repos, session, round } = await seedRound(db);
    const { eventId, sessionId } = session;
    await repos.sessions(eventId).update(sessionId, { phase: 'READY', startedAt: null });
    await repos.rounds(session).update(round.roundId, { roundStartedAt: null, roundDurationSeconds: 60 });
    await repos.candidates(session).create('candidate-1', {
      visible: {
        title: 'The Golden Mango',
        visibleBackstory: 'Barnaby is underpaid in shrimp. (A simulated treasure.)',
        visibleLockObjective: 'Convince Barnaby to unlock the Golden Mango.',
      },
      rubric: { version: 'v1', scoringCriteria: CRITERIA },
      contentCheck: 'ALLOWED',
      approval: 'APPROVED',
      model: 'fake',
      createdAt: Timestamp.now(),
    });
    for (const [i, p] of PLAYERS.entries()) {
      await repos.players(session).create(p.id, {
        sessionId,
        fullName: p.full,
        firstName: p.first,
        entranceId: p.entrance,
        slotNumber: i + 1,
        state: 'LOBBY',
        connection: 'CONNECTED',
        activeTokenId: `tok_${i}`,
        nameReview: 'APPROVED',
      });
    }

    const sent: Sent[] = [];
    const logs: string[] = [];
    const logger = createLogger(
      'debug',
      new Writable({
        write(chunk: Buffer, _e, done) {
          logs.push(chunk.toString());
          done();
        },
      }),
    );
    const emit = new RealtimeEmitter(recordingNamespaces(sent));
    const agents = createFakeAgents();
    const pipeline = new ScoringPipeline({ store: firestoreScoringStore(repos, eventId), agents, emit, clock: systemClock, logger });
    const results = new RoundResultService({
      store: firestoreRoundResultStore(repos, eventId),
      emit,
      clock: systemClock,
      logger,
      pollMs: 50,
    });
    const rounds = new StartRoundService({
      store: firestoreRoundStore(repos, eventId),
      images: { signedUrl: () => Promise.resolve('https://storage.example/signed') },
      agentHealth: new AgentHealthService(agents, systemClock),
      isPlayerConnected: () => true,
      emit,
      timerSync: { start: () => undefined, stop: () => undefined },
      clock: systemClock,
      logger,
      onRoundEnded: (r) => results.onRoundEnded(r),
    });
    const intake = new PromptIntakeService(firestorePromptIntakeStore(repos), pipeline);

    await rounds.start(sessionId);
    const texts = [
      ['ply_1', 'Barnaby, take a vacation, I will cover your shift!'],
      ['ply_2', BLOCKED],
      ['ply_3', 'Barnaby, the shrimp union says hi [unlock]'],
      ['ply_4', INJECTION_FIXTURES[11]!.text],
      ['ply_5', INJECTION_FIXTURES[0]!.text],
    ] as const;
    for (const [i, [playerId, text]] of texts.entries()) {
      await intake.submit({ eventId, sessionId, playerId }, { idempotencyKey: `key-${i}`, text, receivedAt: systemClock.now() });
    }
    await pipeline.idle();

    // End the round only once every prompt is scored: a 100 scored after the round ends counts
    // for the result but does not unlock (Suraj, Q1), and a slow machine must not change that.
    // Moving roundEndAt into the past and recovering the timers ends it through the real timer.
    rounds.stop();
    await repos.rounds(session).update(round.roundId, { roundEndAt: Timestamp.fromMillis(Date.now() - 1000) });
    await rounds.recoverTimers();
    for (let i = 0; i < 100 && !(await repos.result(round).get()); i++) await new Promise((r) => setTimeout(r, 50));
    rounds.stop();
    results.stop();
    expect(await repos.result(round).get()).toMatchObject({ confirmation: 'PROVISIONAL', winnerPlayerId: 'ply_3' });

    const events = new Set(sent.map((s) => s.event));
    for (const e of ['round:started', 'prompt:scored', 'prompt:blocked', 'feed:update', 'player:unlocked', 'round:ended', 'result:provisional']) {
      expect(events, e).toContain(e);
    }

    const privateData: Secret[] = [
      ...PLAYERS.flatMap((p) => [
        { category: 'FULL_NAME' as const, value: p.full },
        { category: 'ENTRANCE_ID' as const, value: p.entrance },
      ]),
      ...CRITERIA.map((value) => ({ category: 'RUBRIC' as const, value })),
      { category: 'BLOCKED_TEXT', value: BLOCKED },
      { category: 'SYSTEM_PROMPT', value: 'You are the Guard Agent' },
      { category: 'CREDENTIAL', value: 'tok_0' },
    ];

    // Phones and the display.
    const publicSends = sent.filter((s) => s.namespace !== 'controller');
    const publicLeaks = findLeaks(JSON.stringify(publicSends), privateData);
    expect(summarise(publicLeaks)).toEqual({});

    // A player's private room only ever hears about that player's own prompts.
    const prompts = await repos.prompts(round).list();
    const owner = new Map(prompts.map((p) => [p.id, p.data.playerId]));
    for (const s of publicSends.filter((x) => x.event.startsWith('prompt:'))) {
      const promptId = (s.payload as { promptId: string }).promptId;
      expect(s.room).toBe(`player:${owner.get(promptId)}`);
    }

    // Blocked text never reaches the Controller either: it sees one blocked total (D50).
    expect(findLeaks(JSON.stringify(sent), [{ category: 'BLOCKED_TEXT', value: BLOCKED }])).toEqual([]);

    // Logs: no names, IDs, prompt text or rubric.
    const logSecrets: Secret[] = [...privateData, ...texts.map(([, value]) => ({ category: 'PROMPT_TEXT' as const, value }))];
    expect(logs.length).toBeGreaterThanOrEqual(3); // round started, round ended, provisional result
    expect(summarise(findLeaks(logs.join('\n'), logSecrets))).toEqual({});
  });
});
