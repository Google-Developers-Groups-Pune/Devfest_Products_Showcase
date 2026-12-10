import { Router } from 'express';
import type { StateService } from '../../../services/state.js';

/**
 * /api/display — public big-screen API 27. No login.
 * Responses are allow-listed projections only (BE-13).
 */
export function displayRouter(state?: StateService): Router {
  const router = Router();
  if (state) {
    router.get('/state', async (_req, res) => {
      res.json(await state.displayState());
    });
  }
  return router;
}
