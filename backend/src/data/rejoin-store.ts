import type { FoundPlayer, RejoinedPlayer, RejoinStore } from '../services/rejoin.js';
import type { Repositories } from './repositories/index.js';
import type { EventDoc, SessionDoc } from './types.js';

/** The repositories this store uses. A narrow type, so tests can see what it touches. */
export type RejoinStoreRepos = Pick<Repositories, 'db' | 'events' | 'sessions' | 'slots' | 'players' | 'entranceIds'>;

/** Sessions that have ended: nobody can rejoin them. */
const ENDED: readonly SessionDoc['phase'][] = ['CLOSED', 'DISCARDED'];

const active = (event: EventDoc | undefined, session: SessionDoc | undefined) =>
  event?.status === 'OPEN' && session !== undefined && !ENDED.includes(session.phase);

/** Firestore-backed `RejoinStore` (BE-12). Finds the current event day itself, like BE-08 and BE-10. */
export function firestoreRejoinStore(repos: RejoinStoreRepos): RejoinStore {
  return {
    async find(entranceId): Promise<FoundPlayer | undefined> {
      const current = (await repos.events.list())
        .filter(({ data }) => data.status === 'OPEN')
        .sort((a, b) => b.data.createdAt.toMillis() - a.data.createdAt.toMillis())[0];
      if (!current) return undefined;
      // Matched after trimming and lower-casing: the doc ID is a hash of that (D26).
      const held = await repos.entranceIds(current.id).get(entranceId);
      if (!held) return undefined;
      return { eventId: current.id, sessionId: held.sessionId, playerId: held.playerId };
    },

    async replaceToken(found, tokenId): Promise<RejoinedPlayer | undefined> {
      const ref = { eventId: found.eventId, sessionId: found.sessionId };
      const playerDoc = repos.players(ref).ref(found.playerId);
      return repos.db.runTransaction(async (tx) => {
        const [event, session, player] = await Promise.all([
          tx.get(repos.events.ref(found.eventId)),
          tx.get(repos.sessions(found.eventId).ref(found.sessionId)),
          tx.get(playerDoc),
        ]);
        const stored = player.data();
        if (!active(event.data(), session.data()) || !stored) return undefined;
        const slot = (await tx.get(repos.slots(ref).ref(stored.slotNumber))).data();
        if (!slot) return undefined;

        // Only the token changes. The state stays as stored, so LOCKED_100 stays LOCKED_100.
        tx.update(playerDoc, { activeTokenId: tokenId });
        return {
          player: { id: found.playerId, slotNumber: stored.slotNumber, label: stored.firstName, shape: slot.shape, state: stored.state },
          oldTokenId: stored.activeTokenId,
        };
      });
    },
  };
}
