import { createServer } from 'node:http';
import type { Express } from 'express';
import type { Firestore } from 'firebase-admin/firestore';
import type { Logger } from 'pino';
import { AgentHealthService } from './agents/health.js';
import type { Agents } from './agents/types.js';
import { createApp } from './app.js';
import { TokenService } from './auth/tokens.js';
import { corsOrigins, type Env } from './config/env.js';
import type { Clock } from './core/clock.js';
import { firestoreAuditStore } from './data/audit-store.js';
import { forCurrentEvent, NO_EVENT } from './data/current-event.js';
import { firestoreEventDataStore, firestoreEventStatusStore } from './data/event-close-store.js';
import { firestoreMonitorStore } from './data/monitor-store.js';
import { firestorePromptIntakeStore } from './data/prompt-intake-store.js';
import { firestoreRoundDecisionStore } from './data/round-decision-store.js';
import { firestoreRoundResultStore } from './data/round-result-store.js';
import { firestoreScoringStore } from './data/scoring-store.js';
import { firestoreRoundStore } from './data/start-round-store.js';
import { storageImageStore } from './data/storage-image-store.js';
import { firestoreWinnersStore } from './data/winners-store.js';
import { createRepositories } from './data/repositories/index.js';
import { requireJoinToken, requirePlayer } from './http/middleware/auth.js';
import { createRealtimeGateway } from './realtime/gateway.js';
import type { PlayerConnectionStore, SocketAuthenticator } from './realtime/ports.js';
import { firestoreControllerAuthStore, firestorePlayerAuthStore } from './services/auth-stores.js';
import { ControllerAuthService } from './services/controller-auth.js';
import { PlayerAuthService } from './services/player-auth.js';
import { firestoreJoinStore } from './data/join-store.js';
import { firestoreNameReviewStore } from './data/name-review-store.js';
import { firestorePlayerConnectionStore } from './data/player-connection-store.js';
import { firestoreRejoinStore } from './data/rejoin-store.js';
import { firestoreSessionStore } from './data/session-store.js';
import { firestoreStateStore } from './data/state-store.js';
import { firestoreTreasureStore } from './data/treasure-store.js';
import { JoinService } from './services/join.js';
import { NameReviewService } from './services/name-review.js';
import { RejoinService } from './services/rejoin.js';
import { SessionService } from './services/sessions.js';
import { StateService } from './services/state.js';
import { treasureImagePath, TreasureImageService } from './services/treasure-image.js';
import { AuditLogService } from './services/audit-log.js';
import { EventCloseService } from './services/event-close.js';
import { LocalImageStore } from './services/local-image-store.js';
import { PromptIntakeService } from './services/prompt-intake.js';
import { RoundDecisionService } from './services/round-decision.js';
import { RoundMonitorService } from './services/round-monitor.js';
import { RoundResultService } from './services/round-result.js';
import { ScoringPipeline } from './services/scoring-pipeline.js';
import { StartRoundService, type TreasureImageUrls } from './services/start-round.js';
import { WinnersExportService } from './services/winners-export.js';
import { TreasureService } from './services/treasure-review.js';

export interface ComposeDeps {
  env: Env;
  logger: Logger;
  clock: Clock;
  db: Firestore;
  agents: Agents;
}

/** The whole backend, wired: every story's routes, the sockets and the background jobs. */
export function composeServer({ env, logger, clock, db, agents }: ComposeDeps) {
  const origins = corsOrigins(env);
  if (env.JWT_SECRET === undefined) {
    throw new Error('JWT_SECRET is not set. See .env.example.');
  }
  const repos = createRepositories(db, clock);
  const tokens = new TokenService(env.JWT_SECRET, clock);

  // The socket gateway wraps the HTTP server's request listeners when it attaches, so the
  // listener goes on first and hands over to the app, which is built last.
  // eslint-disable-next-line prefer-const -- read by the listener above its assignment
  let app: Express | undefined;
  const httpServer = createServer((req, res) => app!(req, res));

  // These hooks use `realtime`, created further down. They only run on a login or logout
  // request, which can only arrive after the server is listening.
  const controllerAuth = new ControllerAuthService(firestoreControllerAuthStore(repos), tokens, {
    signedInElsewhere: (oldTokenId) =>
      realtime.emit.kickController(oldTokenId, 'controller:kicked', { reason: 'SIGNED_IN_ELSEWHERE' }),
    loggedOut: (tokenId) => realtime.emit.disconnectController(tokenId),
  });
  const playerAuth = new PlayerAuthService(firestorePlayerAuthStore(repos), tokens);
  // The emitter is only used on a join request, after listen(), like the hooks above.
  const join = new JoinService({
    store: firestoreJoinStore(repos),
    tokens,
    logger,
    emit: {
      toController: (event, payload) => realtime.emit.toController(event, payload),
      toDisplay: (event, payload) => realtime.emit.toDisplay(event, payload),
      toPlayers: (sessionId, event, payload) => realtime.emit.toPlayers(sessionId, event, payload),
    },
  });
  // Kicks the old device on a rejoin. Like the hooks above, only used on requests after listen().
  const rejoin = new RejoinService({
    store: firestoreRejoinStore(repos),
    tokens,
    logger,
    emit: { kickPlayer: (tokenId, event, payload) => realtime.emit.kickPlayer(tokenId, event, payload) },
  });

  const authenticator: SocketAuthenticator = {
    authenticateController: async (token) => {
      const { controllerId, tokenId, expiresAt } = await controllerAuth.authenticate(token);
      return { controllerId, tokenId, expiresAt };
    },
    authenticatePlayer: async (token) => {
      const { playerId, sessionId, tokenId, eventId } = await playerAuth.authenticate(token);
      return { playerId, sessionId, tokenId, eventId };
    },
  };
  const connectionStore: PlayerConnectionStore = firestorePlayerConnectionStore(repos);
  const realtime = createRealtimeGateway(httpServer, {
    corsOrigins: origins,
    authenticator,
    connectionStore,
    clock,
    logger,
  });

  const agentHealth = new AgentHealthService(agents, clock);

  // The event day only exists once the first session is opened, so look it up on each call.
  const eventData = firestoreEventDataStore(db, repos);
  const currentEventId = () => eventData.currentEventId();
  const perEvent = <T extends object>(make: (eventId: string) => T) => forCurrentEvent(make, currentEventId);

  // Treasure images: the private bucket if there is one, otherwise served by this process.
  const localImages =
    env.STORAGE_BUCKET === undefined ? new LocalImageStore(clock, `http://localhost:${env.PORT}`) : undefined;
  if (localImages && env.NODE_ENV === 'production') throw new Error('STORAGE_BUCKET is required in production.');
  const files = localImages ?? storageImageStore(env.STORAGE_BUCKET!);
  const images = new TreasureImageService({ images: agents.image, filter: agents.filter, store: files });
  const imageUrls: TreasureImageUrls = {
    signedUrl: async (_sessionId, candidateId, ttlSeconds) =>
      images.signImageUrl(treasureImagePath((await currentEventId()) ?? NO_EVENT, candidateId), ttlSeconds),
  };

  const treasure = new TreasureService({
    store: firestoreTreasureStore(repos),
    agents,
    images,
    clock,
    logger,
    emit: {
      toController: (event, payload) => realtime.emit.toController(event, payload),
      toAll: (sessionId, event, payload) => realtime.emit.toAll(sessionId, event, payload),
    },
  });

  const sessions = new SessionService({
    store: firestoreSessionStore(repos),
    clock,
    logger,
    emit: {
      toController: (event, payload) => realtime.emit.toController(event, payload),
      toDisplay: (event, payload) => realtime.emit.toDisplay(event, payload),
      toAll: (sessionId, event, payload) => realtime.emit.toAll(sessionId, event, payload),
      disconnectSession: (sessionId) => realtime.emit.disconnectSession(sessionId),
    },
    treasure,
  });

  // Controller name review (BE-39).
  const nameReview = new NameReviewService({
    store: firestoreNameReviewStore(repos),
    clock,
    logger,
    emit: {
      toDisplay: (event, payload) => realtime.emit.toDisplay(event, payload),
      toPlayers: (sessionId, event, payload) => realtime.emit.toPlayers(sessionId, event, payload),
    },
  });

  // Round, scoring and result (BE-20 to BE-26).
  const monitor = new RoundMonitorService(
    perEvent((id) => firestoreMonitorStore(repos, id)),
    clock,
    realtime.emit,
  );
  const pipeline = new ScoringPipeline({
    store: perEvent((id) => firestoreScoringStore(repos, id)),
    agents,
    emit: realtime.emit,
    monitor,
    clock,
    logger,
  });
  const results = new RoundResultService({
    store: perEvent((id) => firestoreRoundResultStore(repos, id)),
    emit: realtime.emit,
    clock,
    logger,
  });
  const rounds = new StartRoundService({
    store: perEvent((id) => firestoreRoundStore(repos, id)),
    images: imageUrls,
    agentHealth,
    isPlayerConnected: (playerId) => realtime.isPlayerConnected(playerId),
    emit: realtime.emit,
    timerSync: realtime.timerSync,
    clock,
    logger,
    onRoundEnded: (round) => results.onRoundEnded(round),
  });
  const decisions = new RoundDecisionService({
    store: perEvent((id) => firestoreRoundDecisionStore(repos, id)),
    emit: realtime.emit,
    clock,
    logger,
  });
  const prompts = {
    intake: new PromptIntakeService(firestorePromptIntakeStore(repos), pipeline),
    requirePlayer: requirePlayer(playerAuth),
  };

  // Winners, audit log and event close (BE-26, BE-28, BE-29).
  const winners = new WinnersExportService(
    perEvent((id) =>
      id === NO_EVENT
        ? // Nothing has been played: the CSV is the header row only (D44).
          { eventStatus: async () => 'OPEN' as const, listConfirmedWinners: async () => [], markExported: async () => {} }
        : firestoreWinnersStore(repos, id),
    ),
    clock,
  );
  const audit = new AuditLogService(perEvent((id) => firestoreAuditStore(repos, id)));
  const stopTimers = () => {
    rounds.stop();
    realtime.timerSync.stopAll();
    results.stop();
  };
  const events = new EventCloseService({
    statusStore: firestoreEventStatusStore(repos),
    data: eventData,
    files,
    rounds: {
      stopLiveRound: async () => {
        stopTimers();
        pipeline.clear();
      },
    },
    realtime: realtime.emit,
    clock,
    logger,
  });

  // Hydrate calls (BE-13).
  const state = new StateService({
    store: firestoreStateStore(repos),
    clock,
    logger,
    joinUrl: env.JOIN_URL ?? env.APP_DOMAIN ?? '',
    images: imageUrls,
  });

  app = createApp({
    clock,
    logger,
    corsOrigins: origins,
    agentHealth,
    controllerAuth,
    sessions,
    treasure,
    nameReview,
    join,
    requireJoinToken: requireJoinToken(playerAuth),
    rejoin,
    state,
    requirePlayer: requirePlayer(playerAuth),
    prompts,
    rounds,
    results,
    decisions,
    monitor,
    audit,
    winners,
    events,
    localImages: localImages?.router(),
  });

  return {
    httpServer,
    /** After listening: re-arms round timers and finishes results and scoring left by a restart. */
    async recover() {
      await rounds.recoverTimers();
      await results.recover();
      await pipeline.recover();
    },
    async close() {
      stopTimers();
      await realtime.close();
    },
  };
}
