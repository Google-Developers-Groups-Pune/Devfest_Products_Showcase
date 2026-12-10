import { randomUUID } from 'node:crypto';
import { Timestamp, type Transaction } from 'firebase-admin/firestore';
import { AppError } from '../core/errors.js';
import { DEFAULT_ROUND_DURATION_SECONDS } from '../domain/sessions/join-codes.js';
import { sessionMachine } from '../domain/state-machines/index.js';
import {
  TREASURE_REQUESTED_SUMMARY,
  treasureDecidedSummary,
  type ActionMeta,
  type CandidateRef,
  type ReadyCandidate,
  type TreasureStore,
} from '../services/treasure-review.js';
import type { SessionRef } from './paths.js';
import type { Repositories } from './repositories/index.js';
import type { CandidateDoc, CandidateStatus } from './types.js';

/** The repositories this store uses. A narrow type, so tests can see what it touches. */
export type TreasureStoreRepos = Pick<
  Repositories,
  'db' | 'eventStatus' | 'events' | 'sessions' | 'players' | 'candidates' | 'rounds' | 'auditEvents'
>;

const text = (value: unknown): string => (typeof value === 'string' ? value : '');

/** Documents written before BE-19 have no status: they were only ever stored once ready. */
export function candidateStatus(doc: CandidateDoc): CandidateStatus {
  if (doc.status) return doc.status;
  if (doc.approval === 'APPROVED') return 'APPROVED';
  if (doc.approval === 'REJECTED') return 'REJECTED';
  return 'READY';
}

/** The stored content of a READY or APPROVED candidate, or null if it has none. */
export function readyContent(doc: CandidateDoc): ReadyCandidate | null {
  const rubric = doc.rubric as { version?: unknown; scoringCriteria?: unknown };
  const criteria = Array.isArray(rubric.scoringCriteria) ? rubric.scoringCriteria.filter((c) => typeof c === 'string') : [];
  if (!doc.imagePath || doc.contentCheck !== 'ALLOWED') return null;
  return {
    title: text(doc.visible.title),
    visibleBackstory: text(doc.visible.visibleBackstory),
    visibleLockObjective: text(doc.visible.visibleLockObjective),
    rubric: { version: text(rubric.version), scoringCriteria: criteria },
    model: doc.model,
    imagePath: doc.imagePath,
    imageModel: doc.imageModel ?? '',
  };
}

function newCandidate(at: Timestamp): CandidateDoc {
  return {
    visible: {},
    rubric: {},
    // Fails closed: nothing is ALLOWED until text and image both passed.
    contentCheck: 'BLOCKED',
    approval: 'PENDING',
    model: '',
    createdAt: at,
    status: 'GENERATING',
    imagePath: null,
    imageModel: null,
    failure: null,
    readyAt: null,
    decidedAt: null,
  };
}

/** Firestore-backed `TreasureStore` (BE-19). Finds the current event day itself, like BE-08. */
export function firestoreTreasureStore(repos: TreasureStoreRepos): TreasureStore {
  /** The current event day: the newest OPEN one. */
  async function currentEventId(): Promise<string | undefined> {
    const events = await repos.events.list();
    return events
      .filter(({ data }) => data.status === 'OPEN')
      .sort((a, b) => b.data.createdAt.toMillis() - a.data.createdAt.toMillis())[0]?.id;
  }

  /** The session of the current event day holding this candidate. 404 if there is none. */
  async function findCandidate(candidateId: string): Promise<SessionRef> {
    const eventId = await currentEventId();
    if (eventId) {
      const sessions = await repos.sessions(eventId).list();
      for (const { id: sessionId } of sessions) {
        const ref = { eventId, sessionId };
        if (await repos.candidates(ref).get(candidateId)) return ref;
      }
    }
    throw new AppError(404, 'NOT_FOUND', 'Treasure not found.');
  }

  function audit(tx: Transaction, eventId: string, action: string, summary: string, meta: ActionMeta): void {
    tx.create(repos.auditEvents(eventId).collection.doc(), {
      at: Timestamp.fromDate(meta.at),
      actor: 'CONTROLLER',
      controllerId: meta.controllerId,
      action,
      summary,
      reason: null,
      correlationId: meta.correlationId,
    });
  }

  /** Runs `write` only if the candidate is still GENERATING and its session in TREASURE_REVIEW. */
  async function whileGenerating(ref: CandidateRef, write: (tx: Transaction) => void): Promise<boolean> {
    const session = { eventId: ref.eventId, sessionId: ref.sessionId };
    return repos.db.runTransaction(async (tx) => {
      const [sessionSnap, candidateSnap] = await Promise.all([
        tx.get(repos.sessions(ref.eventId).ref(ref.sessionId)),
        tx.get(repos.candidates(session).ref(ref.candidateId)),
      ]);
      const candidate = candidateSnap.data();
      if (sessionSnap.data()?.phase !== 'TREASURE_REVIEW' || !candidate || candidateStatus(candidate) !== 'GENERATING') {
        return false;
      }
      write(tx);
      return true;
    });
  }

  return {
    async eventStatus() {
      return (await repos.eventStatus.get())?.status;
    },

    async startGeneration(command) {
      const eventId = await currentEventId();
      if (!eventId) throw new AppError(404, 'NOT_FOUND', 'Session not found.');
      const ref = { eventId, sessionId: command.sessionId };
      const sessionDoc = repos.sessions(eventId).ref(command.sessionId);

      return repos.db.runTransaction(async (tx) => {
        const [sessionSnap, players, candidates] = await Promise.all([
          tx.get(sessionDoc),
          tx.get(repos.players(ref).collection),
          tx.get(repos.candidates(ref).collection),
        ]);
        const session = sessionSnap.data();
        if (!session) throw new AppError(404, 'NOT_FOUND', 'Session not found.');
        const phase = session.phase;
        if (phase !== 'JOINING' && phase !== 'TREASURE_REVIEW') {
          throw new AppError(409, 'INVALID_PHASE', 'A treasure can only be generated before it is approved.');
        }
        if (players.size < session.capacity) {
          throw new AppError(409, 'PLAYERS_NOT_JOINED', 'Every player must join before the treasure is generated.');
        }
        const stale: typeof candidates.docs = [];
        for (const doc of candidates.docs) {
          const status = candidateStatus(doc.data());
          if (status === 'GENERATING') {
            if (doc.data().createdAt.toMillis() >= command.staleBefore.getTime()) {
              throw new AppError(409, 'GENERATION_IN_PROGRESS', 'A treasure is already being generated.');
            }
            stale.push(doc);
          }
          if (status === 'READY' || status === 'APPROVED') {
            throw new AppError(409, 'INVALID_PHASE', 'Approve or reject the treasure on screen first.');
          }
        }

        const at = Timestamp.fromDate(command.at);
        for (const doc of stale) {
          tx.update(doc.ref, { status: 'FAILED', failure: { stage: 'TEXT', retryable: true } });
        }
        tx.create(repos.candidates(ref).ref(command.candidateId), newCandidate(at));
        const next = phase === 'JOINING' ? sessionMachine.transition(phase, 'REQUEST_TREASURE') : phase;
        if (next !== phase) tx.update(sessionDoc, { phase: next });
        audit(tx, eventId, 'TREASURE_REQUESTED', TREASURE_REQUESTED_SUMMARY, command);
        return {
          eventId,
          previousPhase: phase,
          phase: next,
          roundDurationSeconds: session.roundDurationSeconds ?? DEFAULT_ROUND_DURATION_SECONDS,
        };
      });
    },

    async usedTitles(eventId) {
      const sessions = await repos.sessions(eventId).list();
      const perSession = await Promise.all(
        sessions.map(async ({ id: sessionId }) => (await repos.candidates({ eventId, sessionId }).list()).map(({ data }) => text(data.visible.title))),
      );
      return perSession.flat().filter((title) => title !== '');
    },

    async isGenerating(ref) {
      const [session, candidate] = await Promise.all([
        repos.sessions(ref.eventId).get(ref.sessionId),
        repos.candidates(ref).get(ref.candidateId),
      ]);
      return session?.phase === 'TREASURE_REVIEW' && candidate !== undefined && candidateStatus(candidate) === 'GENERATING';
    },

    finishReady(ref, ready, at) {
      return whileGenerating(ref, (tx) => {
        tx.update(repos.candidates(ref).ref(ref.candidateId), {
          visible: {
            title: ready.title,
            visibleBackstory: ready.visibleBackstory,
            visibleLockObjective: ready.visibleLockObjective,
          },
          rubric: { version: ready.rubric.version, scoringCriteria: [...ready.rubric.scoringCriteria] },
          model: ready.model,
          imagePath: ready.imagePath,
          imageModel: ready.imageModel,
          contentCheck: 'ALLOWED',
          status: 'READY',
          readyAt: Timestamp.fromDate(at),
        });
      });
    },

    finishFailed(ref, failure) {
      return whileGenerating(ref, (tx) => {
        tx.update(repos.candidates(ref).ref(ref.candidateId), { status: 'FAILED', failure });
      });
    },

    async approve(command) {
      const ref = await findCandidate(command.candidateId);
      const sessionDoc = repos.sessions(ref.eventId).ref(ref.sessionId);
      const candidateDoc = repos.candidates(ref).ref(command.candidateId);

      return repos.db.runTransaction(async (tx) => {
        const [sessionSnap, candidateSnap, rounds] = await Promise.all([
          tx.get(sessionDoc),
          tx.get(candidateDoc),
          tx.get(repos.rounds(ref).collection),
        ]);
        const session = sessionSnap.data();
        const candidate = candidateSnap.data();
        if (!session || !candidate) throw new AppError(404, 'NOT_FOUND', 'Treasure not found.');
        const status = candidateStatus(candidate);
        if (session.phase !== 'TREASURE_REVIEW' || status === 'APPROVED' || status === 'REJECTED' || !rounds.empty) {
          throw new AppError(409, 'INVALID_PHASE', 'This treasure can no longer be approved.');
        }
        const content = status === 'READY' ? readyContent(candidate) : null;
        if (!content) {
          throw new AppError(409, 'CANDIDATE_NOT_READY', 'The treasure is not ready yet.');
        }

        const at = Timestamp.fromDate(command.at);
        tx.update(candidateDoc, { status: 'APPROVED', approval: 'APPROVED', decidedAt: at });
        // One round per session (D5). BE-20 starts it; BE-09 may still change its length.
        tx.create(repos.rounds(ref).ref(`rnd_${randomUUID()}`), {
          sessionId: ref.sessionId,
          candidateId: command.candidateId,
          roundDurationSeconds: session.roundDurationSeconds ?? DEFAULT_ROUND_DURATION_SECONDS,
          roundStartedAt: null,
          roundEndAt: null,
          replacesRoundId: null,
          promptCounter: 0,
          rubricVersion: content.rubric.version,
          imagePath: content.imagePath,
        });
        tx.update(sessionDoc, { phase: sessionMachine.transition(session.phase, 'APPROVE_TREASURE') });
        audit(tx, ref.eventId, 'TREASURE_APPROVED', treasureDecidedSummary('approved', content.title), command);
        return { eventId: ref.eventId, sessionId: ref.sessionId, title: content.title };
      });
    },

    async reject(command) {
      const ref = await findCandidate(command.candidateId);
      const sessionDoc = repos.sessions(ref.eventId).ref(ref.sessionId);
      const candidateDoc = repos.candidates(ref).ref(command.candidateId);

      return repos.db.runTransaction(async (tx) => {
        const [sessionSnap, candidateSnap] = await Promise.all([tx.get(sessionDoc), tx.get(candidateDoc)]);
        const session = sessionSnap.data();
        const candidate = candidateSnap.data();
        if (!session || !candidate) throw new AppError(404, 'NOT_FOUND', 'Treasure not found.');
        const status = candidateStatus(candidate);
        if (session.phase !== 'TREASURE_REVIEW' || (status !== 'READY' && status !== 'FAILED')) {
          throw new AppError(409, 'INVALID_PHASE', 'This treasure can no longer be rejected.');
        }

        const at = Timestamp.fromDate(command.at);
        tx.update(candidateDoc, { status: 'REJECTED', approval: 'REJECTED', decidedAt: at });
        tx.create(repos.candidates(ref).ref(command.newCandidateId), newCandidate(at));
        audit(tx, ref.eventId, 'TREASURE_REJECTED', treasureDecidedSummary('rejected', text(candidate.visible.title)), command);
        return {
          eventId: ref.eventId,
          sessionId: ref.sessionId,
          roundDurationSeconds: session.roundDurationSeconds ?? DEFAULT_ROUND_DURATION_SECONDS,
        };
      });
    },

    async latest(sessionId) {
      const eventId = await currentEventId();
      if (!eventId) return undefined;
      const candidates = await repos.candidates({ eventId, sessionId }).list();
      const newest = candidates.sort((a, b) => b.data.createdAt.toMillis() - a.data.createdAt.toMillis() || (a.id < b.id ? 1 : -1))[0];
      if (!newest) return undefined;
      return {
        ref: { eventId, sessionId, candidateId: newest.id },
        status: candidateStatus(newest.data),
        content: readyContent(newest.data),
      };
    },
  };
}
