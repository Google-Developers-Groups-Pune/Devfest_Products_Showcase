import cors from 'cors';
import express, { type Express } from 'express';
import type { Logger } from 'pino';
import type { AgentHealthService } from './agents/health.js';
import type { AuditLogService } from './services/audit-log.js';
import type { EventCloseService } from './services/event-close.js';
import type { RoundMonitorService } from './services/round-monitor.js';
import type { RoundResultService } from './services/round-result.js';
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

export interface AppDeps {
  clock: Clock;
  logger: Logger;
  /** Browser origins allowed to call the API (the Flutter app's origin). Empty = none. */
  corsOrigins: string[];
  /** Agent health probes for API 18 (BE-14). */
  agentHealth: AgentHealthService;
  /** Winners CSV, API 15 (BE-28). Optional until the server connects to Firestore. */
  winners?: WinnersExportService;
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
  /** Prompt intake, API 24 (BE-21). Optional until the server connects to Firestore and BE-05 lands. */
  prompts?: Omit<PromptsRouterDeps, 'clock' | 'throttle'>;
  /** Prompt throttle (BE-30). Built from `clock` when not given; pass one to read its counts. */
  promptThrottle?: SlidingWindowThrottle;
}

export function createApp(deps: AppDeps): Express {
  const app = express();
  app.disable('x-powered-by');
  // Lets req.ip use X-Forwarded-For from one proxy hop. Before relying on req.ip
  // for per-IP rate limits (BE-12), confirm the hop count on Cloud Run (BE-38).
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
  app.use(
    '/api/controller',
    controllerRouter({
      agentHealth: deps.agentHealth,
      winners: deps.winners,
      monitor: deps.monitor,
      audit: deps.audit,
      events: deps.events,
      rounds: deps.rounds,
      results: deps.results,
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
    }),
  );
  app.use('/api/display', displayRouter());

  app.use(notFound());
  app.use(errorHandler(deps.logger));
  return app;
}
