import { Router, type RequestHandler } from 'express';
import { AppError } from '../../../core/errors.js';
import type { JoinService } from '../../../services/join.js';
import type { AuthLocals } from '../../middleware/auth.js';

/**
 * API 20 · `POST /api/player/join/code` (BE-10). No token: this is how a phone gets one.
 * API 21 · `POST /api/player/join` (BE-11). Mounted only when `requireJoinToken` (BE-05) is given.
 */
export function joinRouter(join: JoinService, requireJoinToken?: RequestHandler): Router {
  const router = Router();
  router.post('/join/code', async (req, res) => {
    const body = req.body as { code?: unknown } | undefined;
    res.json(await join.checkCode(body?.code));
  });
  if (requireJoinToken) {
    router.post('/join', requireJoinToken, async (req, res) => {
      const claims = (res.locals as AuthLocals).join;
      if (!claims) throw new AppError(401, 'JOIN_TOKEN_EXPIRED', 'Your code has expired. Please enter it again.');
      const body = (req.body ?? {}) as { fullName?: unknown; entranceId?: unknown };
      res.status(201).json(await join.join(claims, { fullName: body.fullName, entranceId: body.entranceId }));
    });
  }
  return router;
}
