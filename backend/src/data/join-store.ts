import { AppError } from '../core/errors.js';
import { JOINABLE_PHASES, labelPlayers, type CodeLookup, type JoinedPlayer, type JoinStore } from '../services/join.js';
import type { Repositories } from './repositories/index.js';
import type { EntranceIdDoc, PlayerDoc, SlotDoc } from './types.js';

/** The repositories this store uses. A narrow type, so tests can see what it touches. */
export type JoinStoreRepos = Pick<Repositories, 'db' | 'events' | 'sessions' | 'slots' | 'players' | 'entranceIds'>;

/** Sessions that have ended. A RESERVED entrance ID left behind by one of them is stale. */
const ENDED_PHASES = ['CLOSED', 'DISCARDED'];

const noSession = () => new AppError(409, 'NO_ACTIVE_SESSION', 'No game is open right now. Please wait for the next one.');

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

    async join(claims, input): Promise<JoinedPlayer> {
      const { eventId, sessionId } = claims;
      const ref = { eventId, sessionId };
      const slots = repos.slots(ref);
      const players = repos.players(ref);
      const entranceDoc = repos.entranceIds(eventId).ref(input.entranceId);

      return repos.db.runTransaction(async (tx): Promise<JoinedPlayer> => {
        const [eventSnap, sessionSnap, entranceSnap] = await Promise.all([
          tx.get(repos.events.ref(eventId)),
          tx.get(repos.sessions(eventId).ref(sessionId)),
          tx.get(entranceDoc),
        ]);
        const session = sessionSnap.data();
        if (eventSnap.data()?.status !== 'OPEN' || !session || !JOINABLE_PHASES.includes(session.phase)) throw noSession();

        // Every slot is read, and each join writes one, so two joins in the same session never
        // run at once: each sees the other's player when it works out the labels.
        const slotRefs = Array.from({ length: session.capacity }, (_, i) => slots.ref(i + 1));
        const slotDocs = (await tx.getAll(...slotRefs))
          .map((snap) => snap.data() as SlotDoc | undefined)
          .filter((slot): slot is SlotDoc => slot !== undefined);
        const mine = slotDocs.find((slot) => slot.slotNumber === claims.slotNumber);
        if (!mine) throw noSession();
        if (mine.claimed) throw new AppError(409, 'CODE_ALREADY_CLAIMED', 'Someone has already used that code.');

        // Entrance IDs match after trimming and lower-casing: the doc ID is a hash of that (D26).
        const held = entranceSnap.data() as EntranceIdDoc | undefined;
        if (held?.status === 'USED') {
          throw new AppError(409, 'ENTRANCE_ID_USED', 'This entrance ID has already played today.');
        }
        if (held) {
          const stale =
            held.sessionId !== sessionId &&
            ENDED_PHASES.includes((await tx.get(repos.sessions(eventId).ref(held.sessionId))).data()?.phase ?? 'CLOSED');
          if (!stale) throw new AppError(409, 'ENTRANCE_ID_IN_SESSION', 'This entrance ID is already in this game.');
        }

        const claimed = slotDocs.filter((slot) => slot.claimed && slot.playerId);
        const existing = claimed.length > 0 ? await tx.getAll(...claimed.map((slot) => players.ref(slot.playerId!))) : [];
        const others = existing
          .filter((snap) => snap.exists)
          .map((snap) => ({ id: snap.id, data: snap.data() as PlayerDoc }));

        const newPlayer: PlayerDoc = {
          sessionId,
          fullName: input.fullName,
          firstName: '',
          entranceId: input.entranceId,
          slotNumber: claims.slotNumber,
          state: 'LOBBY',
          // The phone's socket connects after this call; presence then sends CONNECTED.
          connection: 'DISCONNECTED',
          activeTokenId: input.tokenId,
          nameReview: 'PENDING',
        };
        const sorted = [...others, { id: input.playerId, data: newPlayer }].sort((a, b) => a.data.slotNumber - b.data.slotNumber);
        const labels = labelPlayers(sorted.map(({ data }) => data));
        const all = sorted.map(({ id, data }, i) => ({ id, data: { ...data, firstName: labels[i] ?? '' } }));

        // Writes, after every read.
        tx.update(slots.ref(claims.slotNumber), { claimed: true, playerId: input.playerId });
        for (const player of all) {
          if (player.id === input.playerId) {
            tx.create(players.ref(input.playerId), player.data);
          } else if (player.data.firstName !== others.find((o) => o.id === player.id)?.data.firstName) {
            tx.update(players.ref(player.id), { firstName: player.data.firstName });
          }
        }
        const reservation: EntranceIdDoc = { entranceId: input.entranceId, sessionId, playerId: input.playerId, status: 'RESERVED' };
        if (held) tx.set(entranceDoc, reservation);
        else tx.create(entranceDoc, reservation);

        const shapes = new Map(slotDocs.map((slot) => [slot.slotNumber, slot.shape]));
        const me = all.find((player) => player.id === input.playerId)!;
        return {
          player: { id: input.playerId, slotNumber: claims.slotNumber, label: me.data.firstName, shape: mine.shape },
          capacity: session.capacity,
          players: all.map(({ data }) => ({
            slotNumber: data.slotNumber as JoinedPlayer['players'][number]['slotNumber'],
            label: data.firstName,
            shape: shapes.get(data.slotNumber) ?? mine.shape,
            connection: data.connection,
            state: data.state,
            fullName: data.fullName,
            entranceId: data.entranceId,
          })),
        };
      });
    },
  };
}
