import { Router, type Request, type RequestHandler } from 'express';
import { AppError } from '../../../core/errors.js';
import type { EventCloseService } from '../../../services/event-close.js';
import type { RoundDecisionService } from '../../../services/round-decision.js';
import type { AuthLocals } from '../../middleware/auth.js';
import { requireEventWritable } from './event.js';

function controllerId(locals: unknown): string {
  const id = (locals as AuthLocals).controller?.controllerId;
  if (!id) throw new AppError(401, 'UNAUTHENTICATED', 'Please sign in again.');
  return id;
}

/**
 * API 13 · `POST /api/controller/rounds/:id/confirm` (no request body, no winner input) and
 * API 14 · `POST /api/controller/rounds/:id/discard` (BE-25). Behind requireController.
 * Refused with 409 EVENT_CLOSING_FAILED while closing the event has failed (BE-29).
 */
export function roundDecisionRouter(decisions: RoundDecisionService, events?: EventCloseService): Router {
  const router = Router();
  const guards: RequestHandler[] = events ? [requireEventWritable(events)] : [];

  router.post('/rounds/:id/confirm', ...guards, async (req: Request<{ id: string }>, res) => {
    res.json(await decisions.confirm(req.params.id, controllerId(res.locals)));
  });

  router.post('/rounds/:id/discard', ...guards, async (req: Request<{ id: string }>, res) => {
    const body = req.body as { reason?: unknown } | undefined;
    res.json(await decisions.discard(req.params.id, body?.reason, controllerId(res.locals)));
  });

  return router;
}
