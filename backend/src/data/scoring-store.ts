import { Timestamp, type Transaction } from 'firebase-admin/firestore';
import { playerMachine, promptMachine, type SessionPhase } from '../domain/state-machines/index.js';
import type { QueuedPrompt } from '../services/prompt-intake.js';
import type { CommittedScore, ScoringContext, ScoringStore } from '../services/scoring-pipeline.js';
import type { RoundRef, SessionRef } from './paths.js';
import type { Repositories } from './repositories/index.js';
import type { PromptDoc, ScoreDoc } from './types.js';

/** The repositories this store uses. A narrow type, so tests can pass their own. */
export type ScoringStoreRepos = Pick<
  Repositories,
  'db' | 'sessions' | 'rounds' | 'candidates' | 'players' | 'prompts' | 'scores' | 'reactions' | 'agentErrors'
>;

/** Sessions whose prompts can still be scored and shown. */
const LIVE_PHASES: readonly SessionPhase[] = ['PLAYING', 'RESULT_PENDING'];

/** Not BLOCKED, FAILED or DISPLAYED: still has work to do. */
const UNFINISHED = ['RECEIVED', 'FILTERING', 'APPROVED', 'SCORING', 'SCORED'] as const;

const text = (value: unknown): string => (typeof value === 'string' ? value : '');

/** Firestore-backed `ScoringStore` for one event day (BE-22). */
export function firestoreScoringStore(repos: ScoringStoreRepos, eventId: string): ScoringStore {
  const sessionOf = (p: QueuedPrompt): SessionRef => ({ eventId, sessionId: p.sessionId });
  const roundOf = (p: QueuedPrompt): RoundRef => ({ eventId, sessionId: p.sessionId, roundId: p.roundId });

  /**
   * In the caller's transaction: the player's best score (`extra` included), the labels of
   * everyone who has scored 100, and whether the session is still live. Reads only.
   */
  async function standing(tx: Transaction, p: QueuedPrompt, extra?: ScoreDoc) {
    const scores = repos.scores(roundOf(p)).collection;
    const [own, hundreds, players, session] = await Promise.all([
      tx.get(scores.where('playerId', '==', p.playerId)),
      tx.get(scores.where('score', '==', 100)),
      tx.get(repos.players(sessionOf(p)).collection),
      tx.get(repos.sessions(eventId).ref(p.sessionId)),
    ]);
    const ownScores = own.docs.map((doc) => doc.data().score);
    if (extra) ownScores.push(extra.score);
    const unlockedIds = new Set(hundreds.docs.map((doc) => doc.data().playerId));
    if (extra?.score === 100) unlockedIds.add(extra.playerId);
    const unlockedLabels = players.docs
      .filter((doc) => unlockedIds.has(doc.id))
      .sort((a, b) => a.data().slotNumber - b.data().slotNumber)
      .map((doc) => doc.data().firstName);
    const phase = session.data()?.phase;
    return {
      bestScore: Math.max(...ownScores),
      unlockedLabels,
      sessionLive: phase !== undefined && LIVE_PHASES.includes(phase),
    };
  }

  return {
    async load(p): Promise<ScoringContext | undefined> {
      const [prompt, round, player] = await Promise.all([
        repos.prompts(roundOf(p)).get(p.promptId),
        repos.rounds(sessionOf(p)).get(p.roundId),
        repos.players(sessionOf(p)).get(p.playerId),
      ]);
      if (!prompt || !round || !player || prompt.playerId !== p.playerId) return undefined;
      const candidate = await repos.candidates(sessionOf(p)).get(round.candidateId);
      if (!candidate) return undefined;
      const criteria = candidate.rubric.scoringCriteria;
      return {
        status: prompt.status,
        sequence: prompt.sequence,
        text: prompt.rawText,
        // TODO(BE-11/BE-13): use the public label with the collision rule once it is stored.
        player: { slotNumber: player.slotNumber, label: player.firstName },
        // Field names of `visible` are set by BE-16/BE-19, so both spellings are read (as in BE-20).
        treasure: {
          treasureId: round.candidateId,
          title: text(candidate.visible.title),
          visibleBackstory: text(candidate.visible.visibleBackstory ?? candidate.visible.backstory),
          visibleLockObjective: text(candidate.visible.visibleLockObjective ?? candidate.visible.lockObjective),
        },
        rubric: {
          version: text(candidate.rubric.version),
          scoringCriteria: Array.isArray(criteria) ? criteria.filter((c): c is string => typeof c === 'string') : [],
        },
      };
    },

    async transition(p, event, fields) {
      const ref = repos.prompts(roundOf(p)).ref(p.promptId);
      return repos.db.runTransaction(async (tx) => {
        const status = (await tx.get(ref)).data()?.status;
        if (!status || !promptMachine.can(status, event)) return false;
        const update: Partial<PromptDoc> = { status: promptMachine.transition(status, event), ...fields };
        tx.update(ref, update);
        return true;
      });
    },

    async commitScore(p, result, committedAt): Promise<CommittedScore | undefined> {
      const scoreRef = repos.scores(roundOf(p)).ref(p.promptId);
      const promptRef = repos.prompts(roundOf(p)).ref(p.promptId);
      const playerRef = repos.players(sessionOf(p)).ref(p.playerId);

      return repos.db.runTransaction(async (tx): Promise<CommittedScore | undefined> => {
        const [existing, prompt, player] = await Promise.all([tx.get(scoreRef), tx.get(promptRef), tx.get(playerRef)]);
        const stored = existing.data();
        if (stored) {
          // A score never changes: return the one already committed.
          const now = await standing(tx, p);
          return { committed: false, score: stored.score, feedback: stored.feedback, unlocked: false, ...now };
        }
        // Only a prompt still being scored can get a score. One failed at round end (BE-24) never does.
        if (prompt.data()?.status !== 'SCORING') return undefined;
        const doc: ScoreDoc = {
          promptId: p.promptId,
          playerId: p.playerId,
          score: result.score,
          feedback: result.playerFeedback,
          rubricVersion: result.rubricVersion,
          promptVersion: result.promptVersion,
          model: result.model,
          modelVersion: result.modelVersion,
          committedAt: Timestamp.fromDate(committedAt),
        };
        const now = await standing(tx, p, doc);

        tx.create(scoreRef, doc);
        tx.update(promptRef, { status: promptMachine.transition('SCORING', 'SCORE_COMMITTED') });
        // Only PLAYING can lock: once LOCKED_100 a player stays there, and after the round ends
        // the score still counts for the result (BE-24) but the state no longer moves.
        const state = player.data()?.state;
        const unlocked = result.score === 100 && state !== undefined && playerMachine.can(state, 'SCORED_100');
        if (unlocked) tx.update(playerRef, { state: playerMachine.transition(state, 'SCORED_100') });

        return { committed: true, score: doc.score, feedback: doc.feedback, unlocked, ...now };
      });
    },

    async loadScore(p): Promise<CommittedScore | undefined> {
      const scoreRef = repos.scores(roundOf(p)).ref(p.promptId);
      return repos.db.runTransaction(async (tx) => {
        const stored = (await tx.get(scoreRef)).data();
        if (!stored) return undefined;
        const now = await standing(tx, p);
        return { committed: false, score: stored.score, feedback: stored.feedback, unlocked: false, ...now };
      });
    },

    async saveReaction(p, reaction) {
      await repos.reactions(roundOf(p)).set(p.promptId, {
        playerId: p.playerId,
        promptId: p.promptId,
        expression: reaction.expression,
        reaction: reaction.reaction,
        displaySafe: true,
      });
    },

    async recordAgentError(p, error) {
      await repos.agentErrors(roundOf(p)).collection.add({
        at: Timestamp.fromDate(error.at),
        agent: error.agent,
        code: error.code,
        promptId: p.promptId,
      });
    },

    async listUnfinished(): Promise<QueuedPrompt[]> {
      const live = await repos.sessions(eventId).collection.where('phase', 'in', [...LIVE_PHASES]).get();
      const perSession = await Promise.all(
        live.docs.map(async ({ id: sessionId }) => {
          const rounds = await repos.rounds({ eventId, sessionId }).list();
          const perRound = await Promise.all(
            rounds.map(async ({ id: roundId }) => {
              const snap = await repos
                .prompts({ eventId, sessionId, roundId })
                .collection.where('status', 'in', [...UNFINISHED])
                .get();
              return snap.docs
                .sort((a, b) => a.data().sequence - b.data().sequence)
                .map((doc) => ({ eventId, sessionId, roundId, playerId: doc.data().playerId, promptId: doc.id }));
            }),
          );
          return perRound.flat();
        }),
      );
      return perSession.flat();
    },
  };
}
