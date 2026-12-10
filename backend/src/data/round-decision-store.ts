import { Timestamp } from 'firebase-admin/firestore';
import { AppError } from '../core/errors.js';
import { playerMachine, sessionMachine } from '../domain/state-machines/index.js';
import type { ConfirmOutcome, RoundDecisionStore } from '../services/round-decision.js';
import type { SessionRef } from './paths.js';
import type { Repositories } from './repositories/index.js';
import type { AuditEventDoc, ResultDoc } from './types.js';

/** The repositories this store uses. A narrow type, so tests can pass their own. */
export type RoundDecisionRepos = Pick<
  Repositories,
  'db' | 'events' | 'entranceIds' | 'auditEvents' | 'sessions' | 'players' | 'rounds' | 'result'
>;

const notFound = () => new AppError(404, 'NOT_FOUND', 'That round was not found.');
const invalidPhase = (message: string) => new AppError(409, 'INVALID_PHASE', message);

/** Firestore-backed `RoundDecisionStore` for one event day (BE-25). */
export function firestoreRoundDecisionStore(repos: RoundDecisionRepos, eventId: string): RoundDecisionStore {
  /** The session that holds this round, or undefined. */
  async function findSession(roundId: string): Promise<string | undefined> {
    const sessions = await repos.sessions(eventId).list();
    for (const { id: sessionId } of sessions) {
      if (await repos.rounds({ eventId, sessionId }).get(roundId)) return sessionId;
    }
    return undefined;
  }

  /** Every round's result doc of the day, to count confirmed rounds (D35). */
  async function allResultRefs() {
    const sessions = await repos.sessions(eventId).list();
    const perSession = await Promise.all(
      sessions.map(async ({ id: sessionId }) => {
        const rounds = await repos.rounds({ eventId, sessionId }).list();
        return rounds.map(({ id: roundId }) => repos.result({ eventId, sessionId, roundId }).ref);
      }),
    );
    return perSession.flat();
  }

  const audit = (command: { controllerId: string; correlationId: string; at: Date }, action: string, summary: string, reason: string | null): AuditEventDoc => ({
    at: Timestamp.fromDate(command.at),
    actor: 'CONTROLLER',
    controllerId: command.controllerId,
    action,
    summary,
    reason,
    correlationId: command.correlationId,
  });

  return {
    async confirm(roundId, command): Promise<ConfirmOutcome> {
      const sessionId = await findSession(roundId);
      if (sessionId === undefined) throw notFound();
      const ref: SessionRef = { eventId, sessionId };
      const sessionDoc = repos.sessions(eventId).ref(sessionId);
      const resultDoc = repos.result({ ...ref, roundId }).ref;
      const eventDoc = repos.events.ref(eventId);
      // Listed before the transaction. The transaction reads and writes the event doc, so two
      // confirms never run at once and cannot get the same round number.
      const resultRefs = await allResultRefs();

      return repos.db.runTransaction(async (tx): Promise<ConfirmOutcome> => {
        const [session, result, players, , allResults] = await Promise.all([
          tx.get(sessionDoc),
          tx.get(resultDoc),
          tx.get(repos.players(ref).collection),
          tx.get(eventDoc),
          resultRefs.length > 0 ? tx.getAll(...resultRefs) : Promise.resolve([]),
        ]);
        const phase = session.data()?.phase;
        const stored = result.data();
        if (!phase) throw notFound();

        const ranking = (stored?.ranking ?? []).map(({ slotNumber, label, bestScore }) => ({ slotNumber, label, bestScore }));
        const winner = stored?.ranking.find((entry) => entry.playerId === stored.winnerPlayerId);
        const view = (
          won: NonNullable<typeof winner>,
          roundNumber: number,
          confirmedAt: Date,
          changed: boolean,
          after: typeof phase,
        ): ConfirmOutcome => ({
          sessionId,
          changed,
          roundNumber,
          confirmedAt,
          phase: after,
          winner: { slotNumber: won.slotNumber, label: won.label, bestScore: won.bestScore },
          ranking,
          tieBreakExplanation: stored?.tieBreak ?? null,
        });

        // Safe to repeat: the second call returns the same result and changes nothing.
        if (stored?.confirmation === 'CONFIRMED' && stored.roundNumber != null && stored.confirmedAt != null && winner) {
          return view(winner, stored.roundNumber, stored.confirmedAt.toDate(), false, phase);
        }
        if (!sessionMachine.can(phase, 'CONFIRM_RESULT')) {
          throw invalidPhase('A result can only be confirmed while it is waiting for you.');
        }
        if (!stored || stored.confirmation !== 'PROVISIONAL') {
          throw invalidPhase('The result is not ready yet.');
        }
        if (stored.winnerPlayerId === null || !winner) {
          throw new AppError(409, 'NO_WINNER', 'Nobody scored, so there is no winner. Discard the round instead.');
        }

        const entranceRefs = players.docs.map((p) => repos.entranceIds(eventId).ref(p.data().entranceId));
        const entrances = entranceRefs.length > 0 ? await tx.getAll(...entranceRefs) : [];

        const confirmedCount = allResults.filter((doc) => (doc.data() as ResultDoc | undefined)?.confirmation === 'CONFIRMED').length;
        const roundNumber = confirmedCount + 1;
        const at = Timestamp.fromDate(command.at);

        tx.update(resultDoc, { confirmation: 'CONFIRMED', roundNumber, confirmedAt: at });
        tx.update(sessionDoc, { phase: sessionMachine.transition(phase, 'CONFIRM_RESULT') });
        for (const player of players.docs) {
          const state = player.data().state;
          if (playerMachine.can(state, 'RESULT_CONFIRMED')) {
            tx.update(player.ref, { state: playerMachine.transition(state, 'RESULT_CONFIRMED') });
          }
        }
        // Only this session's reservations: an ID can belong to one player only.
        for (const entrance of entrances) {
          if (entrance.exists && entrance.get('sessionId') === sessionId) tx.update(entrance.ref, { status: 'USED' });
        }
        // A new winner means the last CSV export is out of date (BE-28, D44).
        tx.update(eventDoc, { csvUpToDate: false });
        tx.create(
          repos.auditEvents(eventId).collection.doc(),
          audit(command, 'RESULT_CONFIRMED', `Winner confirmed - Round ${roundNumber} - ${winner.label}`, null),
        );
        return view(winner, roundNumber, command.at, true, 'RESULTS');
      });
    },

    async discard(roundId, command) {
      const sessionId = await findSession(roundId);
      if (sessionId === undefined) throw notFound();
      const ref: SessionRef = { eventId, sessionId };
      const sessionDoc = repos.sessions(eventId).ref(sessionId);
      const resultDoc = repos.result({ ...ref, roundId }).ref;

      return repos.db.runTransaction(async (tx) => {
        const [session, result, players] = await Promise.all([
          tx.get(sessionDoc),
          tx.get(resultDoc),
          tx.get(repos.players(ref).collection),
        ]);
        const phase = session.data()?.phase;
        if (!phase) throw notFound();
        if (!sessionMachine.can(phase, 'DISCARD_RESULT')) {
          throw invalidPhase('A round can only be discarded while its result is waiting for you.');
        }
        const entranceRefs = players.docs.map((p) => repos.entranceIds(eventId).ref(p.data().entranceId));
        const entrances = entranceRefs.length > 0 ? await tx.getAll(...entranceRefs) : [];

        const at = Timestamp.fromDate(command.at);
        tx.update(sessionDoc, { phase: sessionMachine.transition(phase, 'DISCARD_RESULT'), endedAt: at });
        if (result.exists) {
          tx.update(resultDoc, { confirmation: 'DISCARDED' });
        } else {
          // Not calculated yet: store an empty DISCARDED result, so BE-24 never publishes one later.
          const empty: ResultDoc = {
            roundId,
            ranking: [],
            winnerPlayerId: null,
            bestScore: null,
            decidingPromptId: null,
            tieBreak: null,
            confirmation: 'DISCARDED',
          };
          tx.create(resultDoc, empty);
        }
        // Released: the same people can join a new session with new codes.
        for (const entrance of entrances) {
          if (entrance.exists && entrance.get('sessionId') === sessionId) tx.delete(entrance.ref);
        }
        // Player tokens stop working. Player states do not change on discard.
        for (const player of players.docs) tx.update(player.ref, { activeTokenId: null });
        tx.create(repos.auditEvents(eventId).collection.doc(), audit(command, 'ROUND_DISCARDED', 'Round discarded', command.reason));
        return { sessionId };
      });
    },
  };
}
