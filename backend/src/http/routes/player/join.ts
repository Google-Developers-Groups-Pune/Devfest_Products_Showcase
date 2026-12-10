import { Router } from 'express';
import type { JoinService } from '../../../services/join.js';

/** API 20 · `POST /api/player/join/code` (BE-10). No token: this is how a phone gets one. */
export function joinRouter(join: JoinService): Router {
  const router = Router();
  router.post('/join/code', async (req, res) => {
    const body = req.body as { code?: unknown } | undefined;
    res.json(await join.checkCode(body?.code));
  });
  return router;
}
