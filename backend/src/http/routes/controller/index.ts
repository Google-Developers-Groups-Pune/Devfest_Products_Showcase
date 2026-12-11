import { Router } from 'express';
import type { AgentHealthService } from '../../../agents/health.js';
import type { ControllerAuth } from '../../../services/controller-auth.js';
import { requireController } from '../../middleware/auth.js';
import { controllerAuthRouter } from './auth.js';
import type { AuditLogService } from '../../../services/audit-log.js';
import type { EventCloseService } from '../../../services/event-close.js';
import type { NameReviewService } from '../../../services/name-review.js';
import type { RoundDecisionService } from '../../../services/round-decision.js';
import type { RoundMonitorService } from '../../../services/round-monitor.js';
import type { RoundResultService } from '../../../services/round-result.js';
import type { SessionService } from '../../../services/sessions.js';
import type { StartRoundService } from '../../../services/start-round.js';
import type { TreasureService } from '../../../services/treasure-review.js';
import type { WinnersExportService } from '../../../services/winners-export.js';
import { agentHealthRouter } from './agent-health.js';
import { eventRouter } from './event.js';
import { auditLogRouter, roundMonitorRouter } from './monitor.js';
import { nameReviewRouter } from './name-review.js';
import { roundDecisionRouter } from './round-decision.js';
import { roundResultRouter } from './round-result.js';
import { sessionsRouter } from './sessions.js';
import { startRoundRouter } from './start-round.js';
import { treasureRouter } from './treasure.js';
import { winnersRouter } from './winners.js';

export interface ControllerRouterDeps {
  /** BE-05: login, logout and the token check in front of every other route. */
  auth: ControllerAuth;
  agentHealth: AgentHealthService;
  /** API 15 (BE-28). Mounted only when given: the server does not connect to Firestore yet. */
  winners?: WinnersExportService | undefined;
  /** APIs 13 and 14 (BE-25). Mounted only when given, like `winners`. */
  decisions?: RoundDecisionService | undefined;
  /** API 11 (BE-26). Mounted only when given, like `winners`. */
  monitor?: RoundMonitorService | undefined;
  /** API 19 (BE-26). Mounted only when given, like `winners`. */
  audit?: AuditLogService | undefined;
  /** APIs 16 and 17 (BE-29). Mounted only when given, like `winners`. */
  events?: EventCloseService | undefined;
  /** API 10 (BE-20). Mounted only when given, like `winners`. */
  rounds?: StartRoundService | undefined;
  /** API 12 (BE-24). Mounted only when given, like `winners`. */
  results?: RoundResultService | undefined;
  /** APIs 4 and 5 (BE-08). Mounted only when given, like `winners`. */
  sessions?: SessionService | undefined;
  /** APIs 7, 8 and 9 (BE-19). Mounted only when given, like `winners`. */
  treasure?: TreasureService | undefined;
  /** API 30 (BE-39). Mounted only when given, like `winners`. */
  nameReview?: NameReviewService | undefined;
}

/**
 * /api/controller — Controller dashboard APIs 1–19 and 28–30.
 * Every route except POST /auth/login requires a Controller token (BE-05).
 */
export function controllerRouter(deps: ControllerRouterDeps): Router {
  const router = Router();
  router.use(controllerAuthRouter(deps.auth));
  // Everything below needs a Controller token, including unknown paths, so a caller
  // without one learns nothing about which routes exist.
  router.use(requireController(deps.auth));
  router.use(agentHealthRouter(deps.agentHealth));
  if (deps.sessions) router.use(sessionsRouter(deps.sessions));
  if (deps.treasure) router.use(treasureRouter(deps.treasure));
  if (deps.nameReview) router.use(nameReviewRouter(deps.nameReview));
  if (deps.winners) router.use(winnersRouter(deps.winners));
  if (deps.monitor) router.use(roundMonitorRouter(deps.monitor));
  if (deps.audit) router.use(auditLogRouter(deps.audit));
  if (deps.events) router.use(eventRouter(deps.events));
  if (deps.rounds) router.use(startRoundRouter(deps.rounds, deps.events));
  if (deps.results) router.use(roundResultRouter(deps.results));
  if (deps.decisions) router.use(roundDecisionRouter(deps.decisions, deps.events));
  return router;
}
