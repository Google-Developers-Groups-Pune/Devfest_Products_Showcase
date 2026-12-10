import { Writable } from 'node:stream';
import type { RequestHandler } from 'express';
import { pino } from 'pino';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { createFakeAgents } from '../../src/agents/fakes/index.js';
import { AgentHealthService } from '../../src/agents/health.js';
import { createApp } from '../../src/app.js';
import { FakeClock } from '../../src/core/clock.js';
import { createLogger } from '../../src/core/logger.js';
import { PROMPT_THROTTLE, SlidingWindowThrottle } from '../../src/http/middleware/throttle.js';
import type { PromptIntakeService } from '../../src/services/prompt-intake.js';
import { signedInControllerAuth } from '../fixtures/auth.js';

describe('SlidingWindowThrottle', () => {
  it('allows 5 in a second and refuses the 6th, with time until a slot frees up', () => {
    const clock = new FakeClock();
    const throttle = new SlidingWindowThrottle(clock);
    for (let i = 0; i < 5; i += 1) {
      expect(throttle.check('ply_1')).toEqual({ allowed: true });
      clock.advance(100);
    }
    // First hit was 500 ms ago, so a slot frees up in 500 ms.
    expect(throttle.check('ply_1')).toEqual({ allowed: false, retryAfterMs: 500 });
    clock.advance(500);
    expect(throttle.check('ply_1')).toEqual({ allowed: true });
  });

  it('counts each player on their own', () => {
    const throttle = new SlidingWindowThrottle(new FakeClock());
    for (let i = 0; i < 5; i += 1) throttle.check('ply_1');
    expect(throttle.check('ply_1').allowed).toBe(false);
    expect(throttle.check('ply_2').allowed).toBe(true);
  });

  it('a flood of 20 per second gets exactly 5 through each second, and refusals are counted', () => {
    const clock = new FakeClock();
    const throttle = new SlidingWindowThrottle(clock);
    let allowed = 0;
    for (let i = 0; i < 60; i += 1) {
      if (throttle.check('ply_bot').allowed) allowed += 1;
      clock.advance(50);
    }
    expect(allowed).toBe(15);
    expect(throttle.refused('ply_bot')).toBe(45);
    expect(throttle.refused()).toBe(45);
    expect(throttle.refused('ply_other')).toBe(0);
  });

  it('never throttles fast human typing: a prompt every 300 ms for two minutes', () => {
    const clock = new FakeClock();
    const throttle = new SlidingWindowThrottle(clock);
    for (let i = 0; i < 400; i += 1) {
      expect(throttle.check('ply_1').allowed).toBe(true);
      clock.advance(300);
    }
    expect(throttle.refused()).toBe(0);
  });

  it('allows exactly 5 at the boundary: a hit exactly one window old has dropped out', () => {
    const clock = new FakeClock();
    const throttle = new SlidingWindowThrottle(clock, { max: 1, windowMs: 1000 });
    expect(throttle.check('k').allowed).toBe(true);
    clock.advance(999);
    expect(throttle.check('k').allowed).toBe(false);
    clock.advance(1);
    expect(throttle.check('k').allowed).toBe(true);
  });

  it('forgets idle players so memory stays small', () => {
    const clock = new FakeClock();
    const throttle = new SlidingWindowThrottle(clock);
    throttle.check('ply_old');
    clock.advance(61_000);
    throttle.check('ply_new');
    const hits = (throttle as unknown as { hits: Map<string, number[]> }).hits;
    expect([...hits.keys()]).toEqual(['ply_new']);
  });

  it('uses 5 per second by default', () => {
    expect(PROMPT_THROTTLE).toEqual({ max: 5, windowMs: 1000 });
  });
});

describe('POST /api/player/prompts throttling (BE-30)', () => {
  const PLAYER = { eventId: 'evt_1', sessionId: 'ses_1', playerId: 'ply_1', tokenId: 'tok_1' };

  /** Stands in for BE-05 requirePlayer: the player comes from the token. */
  const requirePlayer: RequestHandler = (req, res, next) => {
    const playerId = req.get('Authorization')?.replace('Bearer ', '') ?? 'ply_1';
    res.locals.player = { ...PLAYER, playerId };
    next();
  };

  function setup() {
    const clock = new FakeClock();
    const lines: string[] = [];
    const logStream = new Writable({
      write(chunk, _enc, done) {
        lines.push(chunk.toString());
        done();
      },
    });
    let submitted = 0;
    const intake = {
      submit: (_player: unknown, input: { idempotencyKey?: string }) => {
        submitted += 1;
        return Promise.resolve({
          created: true,
          roundId: 'rnd_1',
          receipt: { promptId: `p_${input.idempotencyKey}`, status: 'RECEIVED', sequence: submitted, receivedAt: clock.now().toISOString() },
        });
      },
    } as unknown as PromptIntakeService;
    const promptThrottle = new SlidingWindowThrottle(clock);
    const app = createApp({
      clock,
      logger: createLogger('info', logStream),
      corsOrigins: [],
      agentHealth: new AgentHealthService(createFakeAgents(), clock),
      controllerAuth: signedInControllerAuth(),
      prompts: { intake, requirePlayer },
      promptThrottle,
    });
    const send = (key: string, player = 'ply_1') =>
      request(app)
        .post('/api/player/prompts')
        .set('Authorization', `Bearer ${player}`)
        .set('Idempotency-Key', key)
        .send({ text: 'a very secret flamingo plan' });
    return { clock, send, lines, promptThrottle, submitted: () => submitted };
  }

  it('the 6th prompt in a second gets 429 TOO_MANY_ATTEMPTS with Retry-After, and is never submitted', async () => {
    const { send, submitted } = setup();
    for (let i = 1; i <= 5; i += 1) expect((await send(`k${i}`)).status).toBe(202);
    const res = await send('k6');
    expect(res.status).toBe(429);
    expect(res.headers['retry-after']).toBe('1');
    expect(res.body.error).toMatchObject({ code: 'TOO_MANY_ATTEMPTS' });
    expect(res.body.error.correlationId).toBeTruthy();
    expect(submitted()).toBe(5);
  });

  it('another player is not affected, and the player gets through again after a second', async () => {
    const { send, clock } = setup();
    for (let i = 1; i <= 5; i += 1) await send(`k${i}`);
    expect((await send('k6')).status).toBe(429);
    expect((await send('x1', 'ply_2')).status).toBe(202);
    clock.advance(1000);
    expect((await send('k6')).status).toBe(202);
  });

  it('logs each refusal with player and counts, never the prompt text', async () => {
    const { send, lines, promptThrottle } = setup();
    for (let i = 1; i <= 7; i += 1) await send(`k${i}`);
    const throttled = lines.filter((line) => line.includes('Prompt throttled')).map((line) => JSON.parse(line));
    expect(throttled).toHaveLength(2);
    expect(throttled[1]).toMatchObject({ severity: 'WARN', playerId: 'ply_1', refusedForPlayer: 2, refusedTotal: 2 });
    expect(promptThrottle.refused()).toBe(2);
    expect(lines.join('')).not.toContain('flamingo');
  });

  it('builds its own throttle when the app is not given one', async () => {
    const clock = new FakeClock();
    const intake = {
      submit: () =>
        Promise.resolve({ created: true, roundId: 'r', receipt: { promptId: 'p', status: 'RECEIVED', sequence: 1, receivedAt: '' } }),
    } as unknown as PromptIntakeService;
    const app = createApp({
      clock,
      logger: pino({ level: 'silent' }),
      corsOrigins: [],
      agentHealth: new AgentHealthService(createFakeAgents(), clock),
      controllerAuth: signedInControllerAuth(),
      prompts: { intake, requirePlayer },
    });
    const statuses: number[] = [];
    for (let i = 0; i < 6; i += 1) {
      statuses.push((await request(app).post('/api/player/prompts').set('Idempotency-Key', `k${i}`).send({ text: 'hi' })).status);
    }
    expect(statuses).toEqual([202, 202, 202, 202, 202, 429]);
  });
});
