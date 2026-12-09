import { Timestamp } from 'firebase-admin/firestore';
import { calculateResult, type RankedPlayer } from '../domain/result/result-calculator.js';
import { promptMachine, type PromptStatus } from '../domain/state-machines/index.js';
import type { TimedRound } from '../jobs/round-timer.js';
import type { RoundResultStore, SettleOutcome, StoredResult } from '../services/round-result.js';
import type { RoundRef } from './paths.js';
import type { Repositories } from './repositories/index.js';
import { latestStarted } from './start-round-store.js';
import type { ResultDoc } from './types.js';

/** The repositories this store uses. A narrow type, so tests can pass their own. */
export type RoundResultRepos = Pick<Repositories, 'db' | 'sessions' | 'rounds' | 'players' | 'prompts' | 'scores' | 'result'>;

/** Accepted but not yet scored. SCORED counts as finished: its score is committed. */
const UNSCORED: readonly PromptStatus[] = ['RECEIVED', 'FILTERING', 'APPROVED', 'SCORING'];

function toStored(roundId: string, doc: ResultDoc): StoredResult {
  const ranking: RankedPlayer[] = doc.ranking.map((entry, i) => ({
    rank: i + 1,
    playerId: entry.playerId,
    slotNumber: entry.slotNumber,
    label: entry.label,
    bestScore: entry.bestScore,
    deciding:
      entry.promptId !== null && entry.sequence !== null && entry.receivedAt !== null
        ? { promptId: entry.promptId, sequence: entry.sequence, receivedAt: entry.receivedAt.toDate() }
        : null,
  }));
  const winner = doc.winnerPlayerId === null ? null : (ranking.find((r) => r.playerId === doc.winnerPlayerId) ?? null);
  return { roundId, confirmation: doc.confirmation, ranking, winner, tieBreakExplanation: doc.tieBreak };
}

/** Firestore-backed `RoundResultStore` for one event day (BE-24). */
export function firestoreRoundResultStore(repos: RoundResultRepos, eventId: string): RoundResultStore {
  return {
    async settle({ sessionId, roundId }, { now, deadline }): Promise<SettleOutcome> {
      const ref: RoundRef = { eventId, sessionId, roundId };
      const session = { eventId, sessionId };
      const resultRef = repos.result(ref).ref;
      const roundDoc = repos.rounds(session).ref(roundId);

      return repos.db.runTransaction(async (tx): Promise<SettleOutcome> => {
        // The round doc is read so a prompt created meanwhile (it bumps the counter) forces a retry.
        const [existing, , prompts, scores, players] = await Promise.all([
          tx.get(resultRef),
          tx.get(roundDoc),
          tx.get(repos.prompts(ref).collection),
          tx.get(repos.scores(ref).collection),
          tx.get(repos.players(session).collection),
        ]);
        const stored = existing.data();
        if (stored) return { kind: 'SAVED', created: false, result: toStored(roundId, stored), failed: [] };

        const unscored = prompts.docs.filter((doc) => UNSCORED.includes(doc.data().status));
        if (unscored.length > 0 && now.getTime() < deadline.getTime()) return { kind: 'WAITING', unfinished: unscored.length };

        // Still unscored after 60 seconds: FAILED, with no Controller warning (D41).
        for (const doc of unscored) tx.update(doc.ref, { status: promptMachine.transition(doc.data().status, 'FAIL') });

        const promptById = new Map(prompts.docs.map((doc) => [doc.id, doc.data()]));
        const submissions = scores.docs.flatMap((doc) => {
          const score = doc.data();
          const prompt = promptById.get(score.promptId);
          if (!prompt || prompt.status === 'FAILED' || prompt.status === 'BLOCKED') return [];
          return [{ promptId: score.promptId, playerId: prompt.playerId, score: score.score, sequence: prompt.sequence, receivedAt: prompt.receivedAt.toDate() }];
        });
        // TODO(BE-11/BE-13): use the public label with the collision rule once it is stored.
        const result = calculateResult(
          players.docs.map((doc) => ({ playerId: doc.id, slotNumber: doc.data().slotNumber, label: doc.data().firstName })),
          submissions,
        );

        const doc: ResultDoc = {
          roundId,
          ranking: result.ranking.map((r) => ({
            playerId: r.playerId,
            slotNumber: r.slotNumber,
            label: r.label,
            bestScore: r.bestScore,
            promptId: r.deciding?.promptId ?? null,
            sequence: r.deciding?.sequence ?? null,
            receivedAt: r.deciding ? Timestamp.fromDate(r.deciding.receivedAt) : null,
          })),
          winnerPlayerId: result.winner?.playerId ?? null,
          bestScore: result.winner?.bestScore ?? null,
          decidingPromptId: result.winner?.deciding?.promptId ?? null,
          tieBreak: result.tieBreakExplanation,
          confirmation: 'PROVISIONAL',
          calculatedAt: Timestamp.fromDate(now),
        };
        tx.create(resultRef, doc);
        return {
          kind: 'SAVED',
          created: true,
          result: { roundId, confirmation: 'PROVISIONAL', ...result },
          failed: unscored.map((d) => ({ playerId: d.data().playerId, promptId: d.id })),
        };
      });
    },

    async listPending(): Promise<TimedRound[]> {
      const pending = await repos.sessions(eventId).collection.where('phase', '==', 'RESULT_PENDING').get();
      const rounds = await Promise.all(
        pending.docs.map(async ({ id: sessionId }) => {
          const started = latestStarted(await repos.rounds({ eventId, sessionId }).list());
          if (!started?.data.roundEndAt) return undefined;
          const result = await repos.result({ eventId, sessionId, roundId: started.id }).get();
          return result ? undefined : { sessionId, roundId: started.id, roundEndAt: started.data.roundEndAt.toDate() };
        }),
      );
      return rounds.filter((round): round is TimedRound => round !== undefined);
    },

    async find(roundId) {
      const sessions = await repos.sessions(eventId).list();
      for (const { id: sessionId } of sessions) {
        const round = await repos.rounds({ eventId, sessionId }).get(roundId);
        if (!round) continue;
        const doc = await repos.result({ eventId, sessionId, roundId }).get();
        return { sessionId, result: doc && toStored(roundId, doc) };
      }
      return undefined;
    },
  };
}
