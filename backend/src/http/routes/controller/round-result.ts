import { Router, type Request } from 'express';
import type { RoundResultService } from '../../../services/round-result.js';

/** API 12 · `GET /api/controller/rounds/:id/result` (BE-24). 409 RESULT_NOT_READY until it is calculated. */
export function roundResultRouter(results: Pick<RoundResultService, 'view'>): Router {
  const router = Router();
  router.get('/rounds/:id/result', async (req: Request<{ id: string }>, res) => {
    res.json(await results.view(req.params.id));
  });
  return router;
}
