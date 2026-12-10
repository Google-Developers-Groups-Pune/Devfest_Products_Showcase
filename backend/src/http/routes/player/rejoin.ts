import { Router } from 'express';
import { rateLimit } from 'express-rate-limit';
import { AppError } from '../../../core/errors.js';
import { REJOIN_ATTEMPTS_PER_MINUTE, type RejoinService } from '../../../services/rejoin.js';

/**
 * API 22 · `POST /api/player/rejoin` (BE-12). No token: the entrance ID is the only
 * credential, so tries are limited to 10 per IP address per minute.
 */
export function rejoinRouter(rejoin: RejoinService): Router {
  const router = Router();
  const limit = rateLimit({
    windowMs: 60_000,
    limit: REJOIN_ATTEMPTS_PER_MINUTE,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    handler: (_req, _res, next) => {
      next(new AppError(429, 'TOO_MANY_ATTEMPTS', 'Too many tries. Please wait a minute and try again.'));
    },
  });
  router.post('/rejoin', limit, async (req, res) => {
    const body = req.body as { entranceId?: unknown } | undefined;
    res.json(await rejoin.rejoin(body?.entranceId));
  });
  return router;
}
