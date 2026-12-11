import { createServer } from 'node:http';
import { createFakeAgents } from './agents/fakes/index.js';
import { AgentHealthService } from './agents/health.js';
import { createApp } from './app.js';
import { TokenService } from './auth/tokens.js';
import { corsOrigins, loadEnv } from './config/env.js';
import { systemClock } from './core/clock.js';
import { createLogger } from './core/logger.js';
import { createFirestore } from './data/firestore.js';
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
import { MemoryImageStore, TreasureImageService } from './services/treasure-image.js';
import { TreasureService } from './services/treasure-review.js';

const env = loadEnv();
const logger = createLogger(env.LOG_LEVEL);
const origins = corsOrigins(env);

if (env.JWT_SECRET === undefined) {
  throw new Error('JWT_SECRET is not set. See .env.example.');
}
const repos = createRepositories(createFirestore(env), systemClock);
const tokens = new TokenService(env.JWT_SECRET, systemClock);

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

// The real Gemini agents need the GCP environment (BE-38), which is on hold. Until then the
// server runs on the deterministic fakes (BE-14).
const agents = createFakeAgents();
const agentHealth = new AgentHealthService(agents, systemClock);

// Treasure review (BE-19). Images stay in memory until the private bucket exists (BE-38),
// so their URLs only work inside this process.
const treasure = new TreasureService({
  store: firestoreTreasureStore(repos),
  agents,
  images: new TreasureImageService({ images: agents.image, filter: agents.filter, store: new MemoryImageStore(systemClock) }),
  clock: systemClock,
  logger,
  emit: {
    toController: (event, payload) => realtime.emit.toController(event, payload),
    toAll: (sessionId, event, payload) => realtime.emit.toAll(sessionId, event, payload),
  },
});

// `realtime` is created further down; the emitter is only used on requests, after listen().
const sessions = new SessionService({
  store: firestoreSessionStore(repos),
  clock: systemClock,
  logger,
  emit: {
    toController: (event, payload) => realtime.emit.toController(event, payload),
    toDisplay: (event, payload) => realtime.emit.toDisplay(event, payload),
    toAll: (sessionId, event, payload) => realtime.emit.toAll(sessionId, event, payload),
    disconnectSession: (sessionId) => realtime.emit.disconnectSession(sessionId),
  },
  treasure,
});

// Controller name review (BE-39). Like the hooks above, `realtime` is only used on requests.
const nameReview = new NameReviewService({
  store: firestoreNameReviewStore(repos),
  clock: systemClock,
  logger,
  emit: {
    toDisplay: (event, payload) => realtime.emit.toDisplay(event, payload),
    toPlayers: (sessionId, event, payload) => realtime.emit.toPlayers(sessionId, event, payload),
  },
});

// Hydrate calls (BE-13). No treasure image signing until the GCP environment (BE-38) is on,
// so `treasure` stays null until then.
const state = new StateService({
  store: firestoreStateStore(repos),
  clock: systemClock,
  logger,
  joinUrl: env.JOIN_URL ?? env.APP_DOMAIN ?? '',
});

const app = createApp({
  clock: systemClock,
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
});
const httpServer = createServer(app);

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
  clock: systemClock,
  logger,
});

httpServer.listen(env.PORT, () => {
  logger.info({ port: env.PORT }, 'Prompt Heist backend listening');
});

let shuttingDown = false;
function shutdown(signal: string): void {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info({ signal }, 'Shutting down');
  // Stops timers and closes Socket.IO and the HTTP server.
  void realtime.close().finally(() => {
    process.exit(0);
  });
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
