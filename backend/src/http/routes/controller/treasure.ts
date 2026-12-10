import { Router, type Request } from 'express';
import { AppError } from '../../../core/errors.js';
import type { TreasureService } from '../../../services/treasure-review.js';
import type { AuthLocals } from '../../middleware/auth.js';

function controllerIdOf(locals: unknown): string {
  const id = (locals as AuthLocals).controller?.controllerId;
  if (!id) throw new AppError(401, 'UNAUTHENTICATED', 'Please sign in again.');
  return id;
}

/**
 * API 7 · POST /sessions/:id/treasure, API 8 · POST /treasure/:id/approve and
 * API 9 · POST /treasure/:id/reject (BE-19). No request bodies. Behind requireController.
 * EVENT_CLOSING_FAILED is checked by the service, like BE-08.
 */
export function treasureRouter(treasure: TreasureService): Router {
  const router = Router();

  router.post('/sessions/:id/treasure', async (req: Request<{ id: string }>, res) => {
    res.status(202).json(await treasure.generate(req.params.id, controllerIdOf(res.locals)));
  });

  router.post('/treasure/:id/approve', async (req: Request<{ id: string }>, res) => {
    res.json(await treasure.approve(req.params.id, controllerIdOf(res.locals)));
  });

  router.post('/treasure/:id/reject', async (req: Request<{ id: string }>, res) => {
    res.status(202).json(await treasure.reject(req.params.id, controllerIdOf(res.locals)));
  });

  return router;
}
