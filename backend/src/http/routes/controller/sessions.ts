import { Router, type Request } from 'express';
import { z } from 'zod';
import { AppError } from '../../../core/errors.js';
import { CAPACITIES, DEFAULT_ROUND_DURATION_SECONDS } from '../../../domain/sessions/join-codes.js';
import type { SessionService } from '../../../services/sessions.js';
import type { AuthLocals } from '../../middleware/auth.js';

const OpenSessionBody = z.object({
  capacity: z.union(CAPACITIES.map((n) => z.literal(n)) as [z.ZodLiteral<4>, z.ZodLiteral<5>]),
  // A positive whole number with no maximum (API 4).
  roundDurationSeconds: z.number().int().positive().default(DEFAULT_ROUND_DURATION_SECONDS),
});

// Positive whole seconds, with no maximum (API 6).
const ChangeDurationBody = z.object({ roundDurationSeconds: z.number().int().positive() });

/**
 * API 4 · POST /sessions and API 5 · GET /sessions/active (BE-08), and
 * API 6 · PATCH /sessions/:id/duration (BE-09). Behind requireController.
 */
export function sessionsRouter(sessions: SessionService): Router {
  const router = Router();

  router.post('/sessions', async (req, res) => {
    const body = OpenSessionBody.safeParse(req.body ?? {});
    if (!body.success) {
      throw new AppError(422, 'VALIDATION_FAILED', 'Players must be 4 or 5, and the round length a positive number of seconds.');
    }
    const controllerId = (res.locals as AuthLocals).controller?.controllerId;
    if (!controllerId) throw new AppError(401, 'UNAUTHENTICATED', 'Please sign in again.');
    res.status(201).json(await sessions.open(body.data, controllerId));
  });

  router.patch('/sessions/:id/duration', async (req: Request<{ id: string }>, res) => {
    const body = ChangeDurationBody.safeParse(req.body ?? {});
    if (!body.success) {
      throw new AppError(422, 'VALIDATION_FAILED', 'The round length must be a positive whole number of seconds.');
    }
    const controllerId = (res.locals as AuthLocals).controller?.controllerId;
    if (!controllerId) throw new AppError(401, 'UNAUTHENTICATED', 'Please sign in again.');
    res.json(await sessions.changeDuration(req.params.id, body.data.roundDurationSeconds, controllerId));
  });

  router.get('/sessions/active', async (_req, res) => {
    res.json(await sessions.dashboard());
  });

  return router;
}
