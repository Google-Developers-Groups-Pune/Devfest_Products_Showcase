import { Timestamp } from 'firebase-admin/firestore';
import { AppError } from '../core/errors.js';
import { publicPlayers } from '../projections/state.js';
import { NAME_REVIEW_PHASES, planNameReview, type NameReviewOutcome, type NameReviewStore } from '../services/name-review.js';
import type { SessionRef } from './paths.js';
import type { Repositories } from './repositories/index.js';
import type { PlayerDoc, SlotDoc } from './types.js';

/** The repositories this store uses. A narrow type, so tests can see what it touches. */
export type NameReviewStoreRepos = Pick<
  Repositories,
  'db' | 'eventStatus' | 'events' | 'sessions' | 'slots' | 'players' | 'auditEvents'
>;

const notFound = () => new AppError(404, 'NOT_FOUND', 'That player was not found.');

/** Firestore-backed `NameReviewStore` (BE-39). Finds the current event day itself, like BE-08. */
export function firestoreNameReviewStore(repos: NameReviewStoreRepos): NameReviewStore {
  /** The session of the current event day holding this player. */
  async function findPlayer(playerId: string): Promise<SessionRef | undefined> {
    // A path-unsafe ID cannot name a player.
    if (playerId === '' || playerId.includes('/') || playerId === '.' || playerId === '..' || /^__.*__$/.test(playerId)) {
      return undefined;
    }
    const current = (await repos.events.list())
      .filter(({ data }) => data.status === 'OPEN')
      .sort((a, b) => b.data.createdAt.toMillis() - a.data.createdAt.toMillis())[0];
    if (!current) return undefined;
    const sessions = await repos.sessions(current.id).list();
    const found = await Promise.all(
      sessions.map(async ({ id: sessionId }) => {
        const ref = { eventId: current.id, sessionId };
        return (await repos.players(ref).get(playerId)) ? ref : undefined;
      }),
    );
    return found.find((ref) => ref !== undefined);
  }

  return {
    async eventStatus() {
      return (await repos.eventStatus.get())?.status;
    },

    async review(command): Promise<NameReviewOutcome> {
      const ref = await findPlayer(command.playerId);
      if (!ref) throw notFound();
      const { eventId, sessionId } = ref;
      const players = repos.players(ref);

      return repos.db.runTransaction(async (tx): Promise<NameReviewOutcome> => {
        const session = (await tx.get(repos.sessions(eventId).ref(sessionId))).data();
        if (!session) throw notFound();
        if (!NAME_REVIEW_PHASES.includes(session.phase)) {
          throw new AppError(409, 'INVALID_PHASE', 'Names are locked once the round starts.');
        }
        // Every slot is read, as in join (BE-11), which writes one: a join and a rename never
        // run at once, so each sees the other's name when it works out the labels.
        const slotRefs = Array.from({ length: session.capacity }, (_, i) => repos.slots(ref).ref(i + 1));
        const [slotSnaps, playerSnaps] = await Promise.all([tx.getAll(...slotRefs), tx.get(players.collection)]);
        const stored = playerSnaps.docs
          .map((doc) => ({ id: doc.id, data: doc.data() as PlayerDoc }))
          .sort((a, b) => a.data.slotNumber - b.data.slotNumber);

        const plan = planNameReview(session, stored, command.playerId, command.replacement);
        if (!plan) throw notFound();
        const shapes = new Map(
          slotSnaps
            .map((snap) => snap.data() as SlotDoc | undefined)
            .filter((slot): slot is SlotDoc => slot !== undefined)
            .map((slot) => [slot.slotNumber, slot.shape]),
        );

        // Writes, after every read.
        for (const { id, fields } of plan.updates) tx.update(players.ref(id), fields);
        if (plan.changed) {
          const renamed = command.replacement !== null;
          tx.create(repos.auditEvents(eventId).collection.doc(), {
            at: Timestamp.fromDate(command.at),
            actor: 'CONTROLLER',
            controllerId: command.controllerId,
            action: renamed ? 'NAME_RENAMED' : 'NAME_APPROVED',
            // The slot, never a name: a rejected name must not live on in the audit log.
            summary: `Name ${renamed ? 'replaced' : 'approved'} - Player ${plan.slotNumber}`,
            reason: null,
            correlationId: command.correlationId,
          });
        }

        return {
          sessionId,
          changed: plan.changed,
          label: plan.label,
          allApproved: plan.allApproved,
          reveal: plan.reveal ? publicPlayers({ session: { id: sessionId, data: session }, shapes, players: plan.players }) : null,
        };
      });
    },
  };
}
