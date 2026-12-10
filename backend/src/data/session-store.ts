import { randomUUID } from 'node:crypto';
import { Timestamp, type DocumentReference, type Transaction } from 'firebase-admin/firestore';
import { AppError } from '../core/errors.js';
import { DEFAULT_ROUND_DURATION_SECONDS, generateJoinCodes, shapeForSlot } from '../domain/sessions/join-codes.js';
import { sessionMachine } from '../domain/state-machines/index.js';
import {
  ABANDON_PHASES,
  DURATION_CHANGE_PHASES,
  SESSION_CLOSED_SUMMARY,
  durationChangedSummary,
  sessionOpenedSummary,
  type ControllerSlotView,
  type DashboardView,
  type OpenedSession,
  type SessionStore,
  type SlotState,
} from '../services/sessions.js';
import type { SessionRef } from './paths.js';
import type { Repositories } from './repositories/index.js';
import type { EventDoc, PlayerDoc, RoundDoc, SessionDoc, SlotDoc } from './types.js';

/** The repositories this store uses. A narrow type, so tests can see what it touches. */
export type SessionStoreRepos = Pick<
  Repositories,
  'db' | 'eventStatus' | 'events' | 'sessions' | 'slots' | 'players' | 'rounds' | 'scores' | 'result' | 'auditEvents' | 'entranceIds'
>;

/** A session that has ended. A new one may open after it (D34 for DISCARDED). */
const ENDED: readonly SessionPhase[] = ['CLOSED', 'DISCARDED'];
type SessionPhase = SessionDoc['phase'];

/** How many audit lines the dashboard shows. API 19 pages through the rest (BE-26). */
export const DASHBOARD_AUDIT_LINES = 20;

const iso = (value: Timestamp | null | undefined): string | null => value?.toDate().toISOString() ?? null;

/** The event day: the newest `events/{eventId}`, as BE-29 finds it. */
function latest<T extends { data: { createdAt: Timestamp } }>(items: T[]): T | undefined {
  return [...items].sort((a, b) => b.data.createdAt.toMillis() - a.data.createdAt.toMillis())[0];
}

function slotState(player: PlayerDoc | undefined): SlotState {
  if (!player) return 'UNJOINED';
  if (player.connection === 'DISCONNECTED' && player.state !== 'COMPLETE') return 'DISCONNECTED';
  return player.state;
}

interface NewSessionAudit {
  controllerId: string;
  correlationId: string;
  at: Date;
}

/** The view of a session that was just opened (APIs 4 and 29). */
function openedView(
  sessionId: string,
  settings: { capacity: number; roundDurationSeconds: number },
  codes: string[],
  at: Date,
): OpenedSession {
  return {
    session: {
      id: sessionId,
      phase: 'JOINING',
      capacity: settings.capacity,
      roundDurationSeconds: settings.roundDurationSeconds,
      joinedCount: 0,
      createdAt: at.toISOString(),
    },
    slots: codes.map((code, index) => ({
      slotNumber: index + 1,
      code,
      shape: shapeForSlot(index + 1),
      slotState: 'UNJOINED',
      player: null,
    })),
  };
}

/** Firestore-backed `SessionStore` (BE-08). Finds the current event day itself. */
export function firestoreSessionStore(repos: SessionStoreRepos): SessionStore {
  /** Writes a new JOINING session, its slots and the "Session opened" audit line (BE-08, BE-36). */
  function writeNewSession(
    tx: Transaction,
    ref: SessionRef,
    settings: { capacity: number; roundDurationSeconds: number },
    codes: string[],
    command: NewSessionAudit,
  ): void {
    const at = Timestamp.fromDate(command.at);
    tx.create(repos.sessions(ref.eventId).ref(ref.sessionId), {
      capacity: settings.capacity,
      phase: sessionMachine.transition('SETUP', 'OPEN_SESSION'),
      roundDurationSeconds: settings.roundDurationSeconds,
      createdAt: at,
      startedAt: null,
      endedAt: null,
      controllerId: command.controllerId,
    });
    codes.forEach((code, index) => {
      const slotNumber = index + 1;
      tx.create(repos.slots(ref).ref(slotNumber), { slotNumber, code, shape: shapeForSlot(slotNumber), claimed: false, playerId: null });
    });
    tx.create(repos.auditEvents(ref.eventId).collection.doc(), {
      at,
      actor: 'CONTROLLER',
      controllerId: command.controllerId,
      action: 'SESSION_OPENED',
      summary: sessionOpenedSummary(settings),
      reason: null,
      correlationId: command.correlationId,
    });
  }

  /** A session as it is now, in the API 4 shape. For a repeated Next group call. */
  async function sessionView(eventId: string, sessionId: string): Promise<OpenedSession> {
    const doc = await repos.sessions(eventId).get(sessionId);
    if (!doc) throw new AppError(404, 'NOT_FOUND', 'Session not found.');
    const { session, slots } = await activeSession(repos, eventId, sessionId, doc, 0);
    return { session: { ...session, createdAt: doc.createdAt.toDate().toISOString() }, slots };
  }

  /** The current event day: the newest OPEN one. */
  async function currentEventId(): Promise<string | undefined> {
    const events = await repos.events.list();
    return latest(events.filter(({ data }) => data.status === 'OPEN'))?.id;
  }

  /** Closes a session inside `tx`: phase CLOSED, end time, tokens revoked, audit line. Reads first. */
  function writeClose(
    tx: Transaction,
    ref: SessionRef,
    phase: SessionPhase,
    players: Array<{ ref: DocumentReference }>,
    command: { controllerId: string; correlationId: string; at: Date; reason: string | null },
    extra: Partial<SessionDoc> = {},
  ): void {
    const at = Timestamp.fromDate(command.at);
    const event = ABANDON_PHASES.includes(phase) ? 'ABANDON_SESSION' : 'CLOSE_SESSION';
    tx.update(repos.sessions(ref.eventId).ref(ref.sessionId), { phase: sessionMachine.transition(phase, event), endedAt: at, ...extra });
    // Player tokens stop working (BE-05 also refuses any token of a CLOSED session).
    for (const player of players) tx.update(player.ref, { activeTokenId: null });
    tx.create(repos.auditEvents(ref.eventId).collection.doc(), {
      at,
      actor: 'CONTROLLER',
      controllerId: command.controllerId,
      action: 'SESSION_CLOSED',
      summary: SESSION_CLOSED_SUMMARY,
      reason: command.reason,
      correlationId: command.correlationId,
    });
  }

  return {
    async eventStatus() {
      return (await repos.eventStatus.get())?.status;
    },

    async openSession(command) {
      const at = Timestamp.fromDate(command.at);
      const settings = { capacity: command.capacity, roundDurationSeconds: command.roundDurationSeconds };
      const sessionId = `ses_${randomUUID()}`;
      const codes = generateJoinCodes(command.capacity);

      await repos.db.runTransaction(async (tx) => {
        const events = (await tx.get(repos.events.collection)).docs.map((doc) => ({ id: doc.id, data: doc.data() }));
        const current = latest(events.filter(({ data }) => data.status === 'OPEN'));
        const id = current?.id ?? `evt_${randomUUID()}`;

        if (current) {
          const sessions = await tx.get(repos.sessions(id).collection);
          if (sessions.docs.some((doc) => !ENDED.includes(doc.data().phase))) {
            throw new AppError(409, 'SESSION_ALREADY_ACTIVE', 'A session is already open. End it first.');
          }
          tx.update(repos.events.ref(id), { lastSettings: settings });
        } else {
          const event: EventDoc = {
            status: 'OPEN',
            createdAt: at,
            closedAt: null,
            controllerId: command.controllerId,
            csvExportedAt: null,
            csvUpToDate: false,
            lastSettings: settings,
          };
          tx.create(repos.events.ref(id), event);
        }

        writeNewSession(tx, { eventId: id, sessionId }, settings, codes, command);
      });

      return openedView(sessionId, settings, codes, command.at);
    },

    async changeDuration(command) {
      const eventId = await currentEventId();
      if (eventId === undefined) throw new AppError(404, 'NOT_FOUND', 'Session not found.');
      const ref: SessionRef = { eventId, sessionId: command.sessionId };
      const sessionDoc = repos.sessions(eventId).ref(command.sessionId);

      await repos.db.runTransaction(async (tx) => {
        const [session, rounds] = await Promise.all([tx.get(sessionDoc), tx.get(repos.rounds(ref).collection)]);
        const phase = session.data()?.phase;
        if (!phase) throw new AppError(404, 'NOT_FOUND', 'Session not found.');
        if (!DURATION_CHANGE_PHASES.includes(phase)) {
          throw new AppError(409, 'INVALID_PHASE', 'The round length is locked once the round starts.');
        }
        tx.update(sessionDoc, { roundDurationSeconds: command.roundDurationSeconds });
        // The round, once BE-19 has created it, holds the length BE-20 starts with.
        for (const round of rounds.docs) {
          if (round.data().roundStartedAt === null) tx.update(round.ref, { roundDurationSeconds: command.roundDurationSeconds });
        }
        tx.create(repos.auditEvents(eventId).collection.doc(), {
          at: Timestamp.fromDate(command.at),
          actor: 'CONTROLLER',
          controllerId: command.controllerId,
          action: 'DURATION_CHANGED',
          summary: durationChangedSummary(command.roundDurationSeconds),
          reason: null,
          correlationId: command.correlationId,
        });
      });
      return { session: { id: command.sessionId, roundDurationSeconds: command.roundDurationSeconds } };
    },

    async closeSession(command) {
      const eventId = await currentEventId();
      if (eventId === undefined) throw new AppError(404, 'NOT_FOUND', 'Session not found.');
      const ref: SessionRef = { eventId, sessionId: command.sessionId };

      await repos.db.runTransaction(async (tx) => {
        const [session, players] = await Promise.all([
          tx.get(repos.sessions(eventId).ref(command.sessionId)),
          tx.get(repos.players(ref).collection),
        ]);
        const phase = session.data()?.phase;
        if (!phase) throw new AppError(404, 'NOT_FOUND', 'Session not found.');
        const abandon = ABANDON_PHASES.includes(phase);
        if (!abandon && phase !== 'RESULTS') {
          throw new AppError(409, 'INVALID_PHASE', 'A session can be closed before its round starts, or after its result is confirmed.');
        }
        if (abandon && command.reason === null) {
          throw new AppError(422, 'REASON_REQUIRED', 'Please give a reason for abandoning this session.');
        }
        // Abandoned: free the RESERVED entrance IDs so those people can join a later session.
        // After RESULTS they are USED and stay used (BE-25).
        const entrances = abandon && players.docs.length > 0
          ? await tx.getAll(...players.docs.map((p) => repos.entranceIds(eventId).ref(p.data().entranceId)))
          : [];
        for (const entrance of entrances) {
          if (entrance.exists && entrance.get('sessionId') === command.sessionId && entrance.get('status') === 'RESERVED') {
            tx.delete(entrance.ref);
          }
        }
        writeClose(tx, ref, phase, players.docs, command);
      });
    },

    async nextGroup(command) {
      const eventId = await currentEventId();
      if (eventId === undefined) throw new AppError(404, 'NOT_FOUND', 'Session not found.');
      const ref: SessionRef = { eventId, sessionId: command.sessionId };
      const codes = generateJoinCodes(5);

      const outcome = await repos.db.runTransaction(async (tx) => {
        const [session, players] = await Promise.all([
          tx.get(repos.sessions(eventId).ref(command.sessionId)),
          tx.get(repos.players(ref).collection),
        ]);
        const data = session.data();
        if (!data) throw new AppError(404, 'NOT_FOUND', 'Session not found.');
        // A repeated click: return the session this key already opened.
        if (data.nextGroup?.idempotencyKey === command.idempotencyKey) {
          return { replayed: true as const, sessionId: data.nextGroup.sessionId };
        }
        if (data.phase !== 'RESULTS') {
          throw new AppError(409, 'INVALID_PHASE', 'Next group is only possible once the result is confirmed.');
        }
        const settings = {
          capacity: data.capacity,
          roundDurationSeconds: data.roundDurationSeconds ?? DEFAULT_ROUND_DURATION_SECONDS,
        };
        const sessionId = `ses_${randomUUID()}`;
        writeClose(tx, ref, data.phase, players.docs, { ...command, reason: null }, {
          nextGroup: { idempotencyKey: command.idempotencyKey, sessionId },
        });
        writeNewSession(tx, { eventId, sessionId }, settings, codes.slice(0, settings.capacity), command);
        return { replayed: false as const, sessionId, settings };
      });

      if (!outcome.replayed) {
        return {
          closedSessionId: command.sessionId,
          replayed: false,
          ...openedView(outcome.sessionId, outcome.settings, codes.slice(0, outcome.settings.capacity), command.at),
        };
      }
      return { closedSessionId: command.sessionId, replayed: true, ...(await sessionView(eventId, outcome.sessionId)) };
    },

    async dashboard() {
      const [statusDoc, events] = await Promise.all([repos.eventStatus.get(), repos.events.list()]);
      const current = latest(events.filter(({ data }) => data.status === 'OPEN'));
      const status = statusDoc?.status ?? current?.data.status ?? 'OPEN';

      if (!current) {
        return {
          eventDay: {
            id: null,
            status,
            confirmedCount: 0,
            csvExportedAt: null,
            csvUpToDate: false,
            lastSettings: null,
            winners: [],
          },
          session: null,
          slots: [],
          treasure: null,
          round: null,
          audit: [],
        };
      }

      const eventId = current.id;
      const [sessions, audit] = await Promise.all([repos.sessions(eventId).list(), repos.auditEvents(eventId).list()]);

      // Winners: confirmed results of the whole day, in round order (D35).
      const perSession = await Promise.all(
        sessions.map(async ({ id: sessionId }) => {
          const ref = { eventId, sessionId };
          const rounds = await repos.rounds(ref).list();
          return Promise.all(
            rounds.map(async ({ id: roundId }) => {
              const result = await repos.result({ ...ref, roundId }).get();
              if (result?.confirmation !== 'CONFIRMED') return null;
              const winner = result.winnerPlayerId ? await repos.players(ref).get(result.winnerPlayerId) : undefined;
              return { roundNumber: result.roundNumber ?? 0, fullName: winner?.fullName ?? '', score: result.bestScore ?? 0 };
            }),
          );
        }),
      );
      const winners = perSession
        .flat()
        .filter((row): row is DashboardView['eventDay']['winners'][number] => row !== null)
        .sort((a, b) => a.roundNumber - b.roundNumber);

      const active = latest(sessions.filter(({ data }) => data.phase !== 'CLOSED'));
      const view = active ? await activeSession(repos, eventId, active.id, active.data, winners.length) : undefined;

      return {
        eventDay: {
          id: eventId,
          status,
          confirmedCount: winners.length,
          csvExportedAt: iso(current.data.csvExportedAt),
          csvUpToDate: current.data.csvUpToDate === true,
          lastSettings: current.data.lastSettings ?? null,
          winners,
        },
        session: view?.session ?? null,
        slots: view?.slots ?? [],
        treasure: null,
        round: view?.round ?? null,
        audit: audit
          .sort((a, b) => b.data.at.toMillis() - a.data.at.toMillis() || (a.id < b.id ? 1 : -1))
          .slice(0, DASHBOARD_AUDIT_LINES)
          .map(({ data }) => ({ at: data.at.toDate().toISOString(), summary: data.summary ?? data.action })),
      };
    },
  };
}

async function activeSession(
  repos: SessionStoreRepos,
  eventId: string,
  sessionId: string,
  session: SessionDoc,
  confirmedCount: number,
) {
  const ref = { eventId, sessionId };
  const [slots, players, rounds] = await Promise.all([
    repos.slots(ref).list(),
    repos.players(ref).list(),
    repos.rounds(ref).list(),
  ]);

  // One round per session (D5). Prefer the started one if there were ever two.
  const round = pickRound(rounds);
  const best = new Map<string, number>();
  if (round) {
    for (const { data } of await repos.scores({ ...ref, roundId: round.id }).list()) {
      best.set(data.playerId, Math.max(best.get(data.playerId) ?? 0, data.score));
    }
  }
  const result = round ? await repos.result({ ...ref, roundId: round.id }).get() : undefined;
  const byId = new Map(players.map(({ id, data }) => [id, data]));

  const slotViews: ControllerSlotView[] = slots
    .map(({ data }) => data)
    .sort((a, b) => a.slotNumber - b.slotNumber)
    .map((slot: SlotDoc) => {
      const player = slot.playerId ? byId.get(slot.playerId) : undefined;
      return {
        slotNumber: slot.slotNumber,
        code: slot.code,
        shape: slot.shape,
        slotState: slotState(player),
        player:
          player && slot.playerId
            ? {
                id: slot.playerId,
                label: player.firstName,
                fullName: player.fullName,
                entranceId: player.entranceId,
                connection: player.connection,
                bestScore: best.get(slot.playerId) ?? null,
                nameReview: player.nameReview ?? 'PENDING',
              }
            : null,
      };
    });

  return {
    session: {
      id: sessionId,
      phase: session.phase,
      capacity: session.capacity,
      roundDurationSeconds: round?.data.roundDurationSeconds ?? session.roundDurationSeconds ?? 0,
      joinedCount: players.length,
    },
    slots: slotViews,
    round: round
      ? {
          roundId: round.id,
          roundNumber: result?.roundNumber ?? confirmedCount + 1,
          durationSeconds: round.data.roundDurationSeconds,
          startedAt: iso(round.data.roundStartedAt),
          roundEndAt: iso(round.data.roundEndAt),
        }
      : null,
  };
}

function pickRound<T extends { data: RoundDoc }>(rounds: T[]): T | undefined {
  const started = rounds
    .filter(({ data }) => data.roundStartedAt !== null)
    .sort((a, b) => b.data.roundStartedAt!.toMillis() - a.data.roundStartedAt!.toMillis());
  return started[0] ?? rounds[0];
}
