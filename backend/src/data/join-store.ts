import { JOINABLE_PHASES, type CodeLookup, type JoinStore } from '../services/join.js';
import type { Repositories } from './repositories/index.js';

/** The repositories this store uses. A narrow type, so tests can see what it touches. */
export type JoinStoreRepos = Pick<Repositories, 'events' | 'sessions' | 'slots'>;

/** Firestore-backed `JoinStore` (BE-10). Finds the current event day itself, like BE-08. */
export function firestoreJoinStore(repos: JoinStoreRepos): JoinStore {
  return {
    async findCode(code): Promise<CodeLookup> {
      const events = await repos.events.list();
      const current = events
        .filter(({ data }) => data.status === 'OPEN')
        .sort((a, b) => b.data.createdAt.toMillis() - a.data.createdAt.toMillis())[0];
      if (!current) return { kind: 'NO_ACTIVE_SESSION' };

      const sessions = await repos.sessions(current.id).list();
      // Only one session is open at a time (BE-08). Take the newest, to be safe.
      const session = sessions
        .filter(({ data }) => JOINABLE_PHASES.includes(data.phase))
        .sort((a, b) => b.data.createdAt.toMillis() - a.data.createdAt.toMillis())[0];
      if (!session) return { kind: 'NO_ACTIVE_SESSION' };
      if (code === '') return { kind: 'CODE_INVALID' };

      const ref = { eventId: current.id, sessionId: session.id };
      const slot = (await repos.slots(ref).list()).find(({ data }) => data.code === code)?.data;
      if (!slot) return { kind: 'CODE_INVALID' };
      return {
        kind: 'FOUND',
        eventId: current.id,
        sessionId: session.id,
        capacity: session.data.capacity,
        slot: { slotNumber: slot.slotNumber, shape: slot.shape, claimed: slot.claimed },
      };
    },
  };
}
