import { Router, type Request } from 'express';
import { AppError } from '../../../core/errors.js';
import type { NameReviewService } from '../../../services/name-review.js';
import type { AuthLocals } from '../../middleware/auth.js';

/**
 * API 30 · `POST /api/controller/players/:id/name-review` (BE-39). Behind requireController.
 * EVENT_CLOSING_FAILED is checked by the service, like BE-08.
 */
export function nameReviewRouter(names: NameReviewService): Router {
  const router = Router();
  router.post('/players/:id/name-review', async (req: Request<{ id: string }>, res) => {
    const controllerId = (res.locals as AuthLocals).controller?.controllerId;
    if (!controllerId) throw new AppError(401, 'UNAUTHENTICATED', 'Please sign in again.');
    res.json(await names.review(req.params.id, req.body, controllerId));
  });
  return router;
}
