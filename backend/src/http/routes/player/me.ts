import { Router, type RequestHandler } from 'express';
import { AppError } from '../../../core/errors.js';
import type { StateService } from '../../../services/state.js';
import type { AuthLocals } from '../../middleware/auth.js';

/** API 23 · `GET /api/player/me` (BE-13). The player comes from the token only. */
export function meRouter(state: StateService, requirePlayer: RequestHandler): Router {
  const router = Router();
  router.get('/me', requirePlayer, async (_req, res) => {
    const { player } = res.locals as AuthLocals;
    if (!player) throw new AppError(401, 'UNAUTHENTICATED', 'Please join again.');
    res.json(await state.playerMe(player));
  });
  return router;
}
