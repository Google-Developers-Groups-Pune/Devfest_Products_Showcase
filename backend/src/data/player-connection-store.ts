import type { Connection, SlotNumber } from '../realtime/events.js';
import type { PlayerConnectionInfo, PlayerConnectionStore, PlayerIdentity } from '../realtime/ports.js';
import type { Repositories } from './repositories/index.js';
import type { PlayerDoc, SessionDoc } from './types.js';

/** The repositories this store uses. A narrow type, so tests can see what it touches. */
export type PlayerConnectionRepos = Pick<Repositories, 'db' | 'events' | 'sessions' | 'players'>;

const ENDED: readonly SessionDoc['phase'][] = ['CLOSED', 'DISCARDED'];
/** Phases from the round start on: every name is public by then. */
const STARTED: readonly SessionDoc['phase'][] = ['PLAYING', 'RESULT_PENDING', 'RESULTS', 'CLOSED', 'DISCARDED'];

/**
 * True once `players:revealed` has been sent (D16): every slot is joined and every name
 * approved (BE-39), or the round has started.
 */
export function namesRevealed(session: SessionDoc, players: readonly PlayerDoc[]): boolean {
  if (STARTED.includes(session.phase)) return true;
  return players.length >= session.capacity && players.every((player) => player.nameReview === 'APPROVED');
}

/**
 * Firestore-backed `PlayerConnectionStore` (BE-12). Stores each player's `connection`, so the
 * hydrate calls and the Controller slot states show it.
 */
export function firestorePlayerConnectionStore(repos: PlayerConnectionRepos): PlayerConnectionStore {
  return {
    async recordConnection(identity: PlayerIdentity, connection: Connection): Promise<PlayerConnectionInfo | null> {
      const { eventId, sessionId, playerId } = identity;
      if (eventId === undefined) return null;
      const ref = { eventId, sessionId };
      const playerDoc = repos.players(ref).ref(playerId);

      return repos.db.runTransaction(async (tx) => {
        const [event, session, player, players] = await Promise.all([
          tx.get(repos.events.ref(eventId)),
          tx.get(repos.sessions(eventId).ref(sessionId)),
          tx.get(playerDoc),
          tx.get(repos.players(ref).collection),
        ]);
        const stored = player.data();
        const sessionData = session.data();
        // Gone (for example deleted when the event day closed): never recreate it.
        if (!stored || !sessionData) return null;

        tx.update(playerDoc, { connection });
        return {
          slotNumber: stored.slotNumber as SlotNumber,
          label: stored.firstName,
          revealed: namesRevealed(sessionData, players.docs.map((doc) => doc.data())),
          inActiveSession: event.data()?.status === 'OPEN' && !ENDED.includes(sessionData.phase),
        };
      });
    },
  };
}
