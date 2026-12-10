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

function controllerIdOf(locals: unknown): string {
  const id = (locals as AuthLocals).controller?.controllerId;
  if (!id) throw new AppError(401, 'UNAUTHENTICATED', 'Please sign in again.');
  return id;
}

// Positive whole seconds, with no maximum (API 6).
const ChangeDurationBody = z.object({ roundDurationSeconds: z.number().int().positive() });

/**
 * API 4 · POST /sessions and API 5 · GET /sessions/active (BE-08), and
 * API 6 · PATCH /sessions/:id/duration (BE-09), and API 28 · POST /sessions/:id/close and
 * API 29 · POST /sessions/:id/next-group (BE-36). Behind requireController.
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

  router.post('/sessions/:id/close', async (req: Request<{ id: string }>, res) => {
    const body = req.body as { reason?: unknown } | undefined;
    res.json(await sessions.close(req.params.id, body?.reason, controllerIdOf(res.locals)));
  });

  // No body: the new session reuses the closed one's capacity and round length.
  router.post('/sessions/:id/next-group', async (req: Request<{ id: string }>, res) => {
    res.status(201).json(await sessions.nextGroup(req.params.id, req.get('Idempotency-Key'), controllerIdOf(res.locals)));
  });

  router.get('/sessions/active', async (_req, res) => {
    res.json(await sessions.dashboard());
  });

  return router;
}
