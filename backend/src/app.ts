import cors from 'cors';
import express, { type Express, type RequestHandler, type Router } from 'express';
import type { Logger } from 'pino';
import type { AgentHealthService } from './agents/health.js';
import type { AuditLogService } from './services/audit-log.js';
import type { EventCloseService } from './services/event-close.js';
import type { JoinService } from './services/join.js';
import type { NameReviewService } from './services/name-review.js';
import type { RejoinService } from './services/rejoin.js';
import type { RoundDecisionService } from './services/round-decision.js';
import type { RoundMonitorService } from './services/round-monitor.js';
import type { RoundResultService } from './services/round-result.js';
import type { SessionService } from './services/sessions.js';
import type { StateService } from './services/state.js';
import type { TreasureService } from './services/treasure-review.js';
import type { StartRoundService } from './services/start-round.js';
import type { WinnersExportService } from './services/winners-export.js';
import type { Clock } from './core/clock.js';
import { CORRELATION_HEADER, correlationId } from './http/middleware/correlation-id.js';
import { errorHandler, notFound } from './http/middleware/error-handler.js';
import { SlidingWindowThrottle, throttlePrompts } from './http/middleware/throttle.js';
import { controllerRouter } from './http/routes/controller/index.js';
import { displayRouter } from './http/routes/display/index.js';
import { healthRouter } from './http/routes/health.js';
import { playerRouter } from './http/routes/player/index.js';
import type { PromptsRouterDeps } from './http/routes/player/prompts.js';
import type { ControllerAuth } from './services/controller-auth.js';

export interface AppDeps {
  clock: Clock;
  logger: Logger;
  /** Browser origins allowed to call the API (the Flutter app's origin). Empty = none. */
  corsOrigins: string[];
  /** Agent health probes for API 18 (BE-14). */
  agentHealth: AgentHealthService;
  /** Winners CSV, API 15 (BE-28). Optional until the server connects to Firestore. */
  winners?: WinnersExportService;
  /** Confirm and discard, APIs 13 and 14 (BE-25). Optional until the server connects to Firestore. */
  decisions?: RoundDecisionService;
  /** Live monitor, API 11 (BE-26). Optional until the server connects to Firestore. */
  monitor?: RoundMonitorService;
  /** Audit log, API 19 (BE-26). Optional until the server connects to Firestore. */
  audit?: AuditLogService;
  /** Close event and its status, APIs 16 and 17 (BE-29). Optional until the server connects to Firestore. */
  events?: EventCloseService;
  /** Start round and the round timer, API 10 (BE-20). Optional until the server connects to Firestore. */
  rounds?: StartRoundService;
  /** Round result, API 12 (BE-24). Optional until the server connects to Firestore. */
  results?: RoundResultService;
  /** Open session and dashboard hydrate, APIs 4 and 5 (BE-08). */
  sessions?: SessionService;
  /** Treasure review, APIs 7 to 9 (BE-19). Optional until the server wires it. */
  treasure?: TreasureService;
  /** Controller name review, API 30 (BE-39). */
  nameReview?: NameReviewService;
  /** Prompt intake, API 24 (BE-21). Optional until the server connects to Firestore and BE-05 lands. */
  prompts?: Omit<PromptsRouterDeps, 'clock' | 'throttle'>;
  /** Prompt throttle (BE-30). Built from `clock` when not given; pass one to read its counts. */
  promptThrottle?: SlidingWindowThrottle;
  /** Join code check, API 20 (BE-10). */
  join?: JoinService;
  /** BE-05 join token check for API 21 (BE-11). With `join`, mounts `POST /api/player/join`. */
  requireJoinToken?: RequestHandler;
  /** Rejoin, API 22 (BE-12). */
  rejoin?: RejoinService;
  /** Hydrate calls, APIs 23 and 27 (BE-13), and the phone reads, APIs 25 and 26 (BE-23). The player APIs also need `requirePlayer`. */
  state?: StateService;
  /** BE-05 player token check, for API 23. */
  requirePlayer?: RequestHandler;
  /** Controller login and the token check in front of every Controller route but login (BE-05). */
  controllerAuth: ControllerAuth;
  /** Development only: serves treasure images when there is no bucket. */
  localImages?: Router | undefined;
}

export function createApp(deps: AppDeps): Express {
  const app = express();
  app.disable('x-powered-by');
  // Lets req.ip use X-Forwarded-For from one proxy hop. The login limit (BE-05) and
  // rejoin limit (BE-12) are per IP: confirm the hop count on Cloud Run (BE-38).
  app.set('trust proxy', 1);

  app.use(correlationId());
  // The Flutter app is served from a different origin than the API.
  app.use(
    cors({
      origin: deps.corsOrigins.length > 0 ? deps.corsOrigins : false,
      allowedHeaders: ['Authorization', 'Content-Type', 'Idempotency-Key', CORRELATION_HEADER],
      exposedHeaders: [CORRELATION_HEADER, 'Content-Disposition'],
      maxAge: 600,
    }),
  );
  app.use(express.json({ limit: '32kb' }));

  app.use(healthRouter());
  if (deps.localImages) app.use(deps.localImages);
  app.use(
    '/api/controller',
    controllerRouter({
      auth: deps.controllerAuth,
      agentHealth: deps.agentHealth,
      winners: deps.winners,
      decisions: deps.decisions,
      monitor: deps.monitor,
      audit: deps.audit,
      events: deps.events,
      rounds: deps.rounds,
      results: deps.results,
      sessions: deps.sessions,
      treasure: deps.treasure,
      nameReview: deps.nameReview,
    }),
  );
  const promptThrottle = deps.promptThrottle ?? new SlidingWindowThrottle(deps.clock);
  app.use(
    '/api/player',
    playerRouter({
      prompts: deps.prompts && {
        ...deps.prompts,
        clock: deps.clock,
        throttle: throttlePrompts(promptThrottle, deps.logger),
      },
      join: deps.join,
      requireJoinToken: deps.requireJoinToken,
      rejoin: deps.rejoin,
      me: deps.state && deps.requirePlayer && { state: deps.state, requirePlayer: deps.requirePlayer },
    }),
  );
  app.use('/api/display', displayRouter(deps.state));

  app.use(notFound());
  app.use(errorHandler(deps.logger));
  return app;
}
