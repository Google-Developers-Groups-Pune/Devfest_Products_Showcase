import type { SessionSnapshot, TreasureCard } from '../projections/state.js';
import type { StateStore } from '../services/state.js';
import { latestStarted } from './start-round-store.js';
import type { Repositories } from './repositories/index.js';
import type { CandidateDoc, ReactionDoc, SessionDoc } from './types.js';

/** The repositories this store uses. A narrow type, so tests can see what it touches. */
export type StateStoreRepos = Pick<
  Repositories,
  'events' | 'sessions' | 'slots' | 'players' | 'rounds' | 'candidates' | 'result' | 'prompts' | 'scores' | 'reactions'
>;

const ENDED: readonly SessionDoc['phase'][] = ['CLOSED', 'DISCARDED'];
const text = (value: unknown): string => (typeof value === 'string' ? value : '');

/**
 * The public card from `candidate.visible` only: the rubric is never copied. Field names of
 * `visible` are set by BE-16/BE-19, so both the agent's and the contract's names are read,
 * as in BE-20.
 */
function treasureCard(candidateId: string, candidate: CandidateDoc): TreasureCard {
  return {
    treasureId: candidateId,
    title: text(candidate.visible.title),
    backstory: text(candidate.visible.visibleBackstory ?? candidate.visible.backstory),
    lockObjective: text(candidate.visible.visibleLockObjective ?? candidate.visible.lockObjective),
  };
}

/** Firestore-backed `StateStore` (BE-13). Reads only. */
export function firestoreStateStore(repos: StateStoreRepos): StateStore {
  /** Confirmed rounds of the day (D35), counted as BE-20 and BE-26 do. */
  async function confirmedCount(eventId: string): Promise<number> {
    const sessions = await repos.sessions(eventId).list();
    const counts = await Promise.all(
      sessions.map(async ({ id: sessionId }) => {
        const rounds = await repos.rounds({ eventId, sessionId }).list();
        const results = await Promise.all(rounds.map(({ id }) => repos.result({ eventId, sessionId, roundId: id }).get()));
        return results.filter((result) => result?.confirmation === 'CONFIRMED').length;
      }),
    );
    return counts.reduce((sum, count) => sum + count, 0);
  }

  async function snapshot(eventId: string, sessionId: string): Promise<SessionSnapshot | undefined> {
    const ref = { eventId, sessionId };
    const session = await repos.sessions(eventId).get(sessionId);
    if (!session) return undefined;
    const [slots, players, rounds] = await Promise.all([repos.slots(ref).list(), repos.players(ref).list(), repos.rounds(ref).list()]);
    const started = latestStarted(rounds);
    const shapes = new Map(slots.map(({ data }) => [data.slotNumber, data.shape]));
    if (!started) {
      return { session: { id: sessionId, data: session }, shapes, players, round: null, treasure: null, result: null, prompts: [], scores: [], reactions: new Map() };
    }

    const roundRef = { ...ref, roundId: started.id };
    const [candidate, result, prompts, scores, reactions] = await Promise.all([
      repos.candidates(ref).get(started.data.candidateId),
      repos.result(roundRef).get(),
      repos.prompts(roundRef).list(),
      repos.scores(roundRef).list(),
      repos.reactions(roundRef).list(),
    ]);
    // A confirmed round keeps its number; otherwise it is the next one (D35).
    const roundNumber =
      result?.confirmation === 'CONFIRMED' && typeof result.roundNumber === 'number'
        ? result.roundNumber
        : (await confirmedCount(eventId)) + 1;
    return {
      session: { id: sessionId, data: session },
      shapes,
      players,
      round: { id: started.id, data: started.data, roundNumber },
      treasure: candidate ? treasureCard(started.data.candidateId, candidate) : null,
      result: result ?? null,
      prompts,
      scores: scores.map(({ data }) => data),
      reactions: new Map<string, ReactionDoc>(reactions.map(({ id, data }) => [id, data])),
    };
  }

  return {
    forPlayer: (claims) => snapshot(claims.eventId, claims.sessionId),

    async prompt(claims, promptId) {
      const ref = { eventId: claims.eventId, sessionId: claims.sessionId };
      const started = latestStarted(await repos.rounds(ref).list());
      if (!started) return undefined;
      const roundRef = { ...ref, roundId: started.id };
      // A path-unsafe ID cannot name a prompt: treat it as not found.
      let data;
      try {
        data = await repos.prompts(roundRef).get(promptId);
      } catch {
        return undefined;
      }
      if (!data) return undefined;
      return { prompt: { id: promptId, data }, score: await repos.scores(roundRef).get(promptId) };
    },

    async forDisplay() {
      const current = (await repos.events.list())
        .filter(({ data }) => data.status === 'OPEN')
        .sort((a, b) => b.data.createdAt.toMillis() - a.data.createdAt.toMillis())[0];
      if (!current) return null;
      // Only one session is open at a time (BE-08). Take the newest, to be safe.
      const open = (await repos.sessions(current.id).list())
        .filter(({ data }) => !ENDED.includes(data.phase))
        .sort((a, b) => b.data.createdAt.toMillis() - a.data.createdAt.toMillis())[0];
      if (!open) return null;
      return (await snapshot(current.id, open.id)) ?? null;
    },
  };
}
