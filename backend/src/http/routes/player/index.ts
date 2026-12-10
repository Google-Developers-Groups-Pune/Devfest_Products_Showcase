import { Router, type RequestHandler } from 'express';
import type { JoinService } from '../../../services/join.js';
import type { RejoinService } from '../../../services/rejoin.js';
import type { StateService } from '../../../services/state.js';
import { joinRouter } from './join.js';
import { meRouter } from './me.js';
import { rejoinRouter } from './rejoin.js';
import { promptsRouter, type PromptsRouterDeps } from './prompts.js';

export interface PlayerRouterDeps {
  /** API 24 (BE-21). Mounted only when given: it needs Firestore and the BE-05 token check. */
  prompts?: PromptsRouterDeps | undefined;
  /** API 20 (BE-10). Mounted only when given. */
  join?: JoinService | undefined;
  /** BE-05 `requireJoinToken`. With `join`, mounts API 21 (BE-11). */
  requireJoinToken?: RequestHandler | undefined;
  /** API 22 (BE-12). Mounted only when given. */
  rejoin?: RejoinService | undefined;
  /** APIs 23 (BE-13), 25 and 26 (BE-23). Mounted only when given, with BE-05 `requirePlayer`. */
  me?: { state: StateService; requirePlayer: RequestHandler } | undefined;
}

/**
 * /api/player — player phone APIs 20–26.
 * The player is always identified from the token, never from the request body.
 */
export function playerRouter(deps: PlayerRouterDeps = {}): Router {
  const router = Router();
  if (deps.join) router.use(joinRouter(deps.join, deps.requireJoinToken));
  if (deps.rejoin) router.use(rejoinRouter(deps.rejoin));
  if (deps.me) router.use(meRouter(deps.me.state, deps.me.requirePlayer));
  if (deps.prompts) router.use(promptsRouter(deps.prompts));
  return router;
}
