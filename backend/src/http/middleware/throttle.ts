import type { RequestHandler } from 'express';
import type { Logger } from 'pino';
import type { Clock } from '../../core/clock.js';
import { AppError } from '../../core/errors.js';

/**
 * Abuse throttling (BE-30): at most 5 prompts per second per player. A person typing never
 * gets near this; a script flooding API 24 does, and every prompt it floods would cost a
 * filter and a Guard call.
 */
export const PROMPT_THROTTLE = { max: 5, windowMs: 1_000 } as const;

export interface ThrottleOptions {
  max: number;
  windowMs: number;
}

export type ThrottleDecision = { allowed: true } | { allowed: false; retryAfterMs: number };

/**
 * Sliding window per key: a request is allowed if fewer than `max` allowed requests landed in
 * the last `windowMs`. Refused requests do not count, so a client that slows down gets through
 * again straight away.
 *
 * In memory, per instance. The service runs as one Cloud Run instance on event day (BE-38);
 * with more instances each would apply its own limit.
 */
export class SlidingWindowThrottle {
  private readonly hits = new Map<string, number[]>();
  private readonly refusedByKey = new Map<string, number>();
  private refusedTotal = 0;
  private lastSweep = 0;

  constructor(
    private readonly clock: Clock,
    private readonly options: ThrottleOptions = PROMPT_THROTTLE,
  ) {}

  check(key: string): ThrottleDecision {
    const now = this.clock.now().getTime();
    this.sweep(now);
    const windowStart = now - this.options.windowMs;
    const recent = (this.hits.get(key) ?? []).filter((at) => at > windowStart);
    if (recent.length >= this.options.max) {
      this.hits.set(key, recent);
      this.refusedTotal += 1;
      this.refusedByKey.set(key, (this.refusedByKey.get(key) ?? 0) + 1);
      // The oldest hit in the window is the next one to drop out.
      return { allowed: false, retryAfterMs: (recent[0] ?? now) + this.options.windowMs - now };
    }
    recent.push(now);
    this.hits.set(key, recent);
    return { allowed: true };
  }

  /** Refused requests so far, in total and for one key (PRD 13.1, and for BE-33 later). */
  refused(key?: string): number {
    return key === undefined ? this.refusedTotal : (this.refusedByKey.get(key) ?? 0);
  }

  /** Drops keys with no hit in the window, at most once a minute, so memory stays small. */
  private sweep(now: number): void {
    if (now - this.lastSweep < 60_000) return;
    this.lastSweep = now;
    const windowStart = now - this.options.windowMs;
    for (const [key, times] of this.hits) {
      if (times.every((at) => at <= windowStart)) this.hits.delete(key);
    }
  }
}

/**
 * API 24 middleware. Runs after BE-05 `requirePlayer`, so the key is the player from the
 * token. Refuses with `429 TOO_MANY_ATTEMPTS` and `Retry-After`, and logs every refusal with
 * the counts. The prompt text is never logged.
 */
export function throttlePrompts(throttle: SlidingWindowThrottle, logger: Logger): RequestHandler {
  return (_req, res, next) => {
    const player = (res.locals as { player?: { playerId: string; sessionId: string } }).player;
    if (!player) {
      next(new AppError(401, 'UNAUTHENTICATED', 'Please join again.'));
      return;
    }
    const decision = throttle.check(player.playerId);
    if (decision.allowed) {
      next();
      return;
    }
    logger.warn(
      {
        playerId: player.playerId,
        sessionId: player.sessionId,
        refusedForPlayer: throttle.refused(player.playerId),
        refusedTotal: throttle.refused(),
      },
      'Prompt throttled',
    );
    res.set('Retry-After', String(Math.max(1, Math.ceil(decision.retryAfterMs / 1000))));
    next(new AppError(429, 'TOO_MANY_ATTEMPTS', 'You are sending very fast. Wait a moment, then send again.'));
  };
}
