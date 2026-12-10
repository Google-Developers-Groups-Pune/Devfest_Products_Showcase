import { Router, type RequestHandler } from 'express';
import { AppError } from '../../../core/errors.js';
import type { StateService } from '../../../services/state.js';
import type { AuthLocals } from '../../middleware/auth.js';

const claimsOf = (locals: unknown) => {
  const { player } = locals as AuthLocals;
  if (!player) throw new AppError(401, 'UNAUTHENTICATED', 'Please join again.');
  return player;
};

/**
 * The phone's reads. The player always comes from the token, never the request.
 * API 23 · `GET /api/player/me` (BE-13), API 25 · `GET /api/player/prompts/:id` and
 * API 26 · `GET /api/player/result` (BE-23).
 */
export function meRouter(state: StateService, requirePlayer: RequestHandler): Router {
  const router = Router();
  router.get('/me', requirePlayer, async (_req, res) => {
    res.json(await state.playerMe(claimsOf(res.locals)));
  });
  router.get('/prompts/:id', requirePlayer, async (req, res) => {
    res.json(await state.promptStatus(claimsOf(res.locals), String(req.params.id ?? '')));
  });
  router.get('/result', requirePlayer, async (_req, res) => {
    res.json(await state.playerResult(claimsOf(res.locals)));
  });
  return router;
}
