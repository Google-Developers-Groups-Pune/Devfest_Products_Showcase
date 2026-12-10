import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { pino } from 'pino';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { createFakeAgents } from '../../src/agents/fakes/index.js';
import { AgentHealthService } from '../../src/agents/health.js';
import { createApp, type AppDeps } from '../../src/app.js';
import { FakeClock } from '../../src/core/clock.js';
import { AppError } from '../../src/core/errors.js';

/**
 * BE-32 authorisation matrix, driven by openapi.yaml: every operation that needs a token is
 * called with no token and with a player token, and must refuse both before any handler runs.
 *
 * Services are stand-ins that answer 418 REACHED_HANDLER, so a route is either
 *   PROTECTED   refused with 401/403 before the handler,
 *   NOT_MOUNTED 404 from the app (not built yet, or not wired), or
 *   OPEN        the handler ran without a valid token.
 *
 * Until BE-05 (Controller auth, Asmita) is merged, the Controller routes have no token check.
 * They are listed in OPEN_UNTIL_BE05, and this test fails if a route is open and not listed, or
 * listed and no longer open, so the list can only shrink. It must be empty before the event.
 */
const OPEN_UNTIL_BE05: readonly string[] = [
  'GET /api/controller/rounds/{id}/monitor',
  'GET /api/controller/rounds/{id}/result',
  'GET /api/controller/winners/export',
  'POST /api/controller/event/close',
  'GET /api/controller/event/status',
  'GET /api/controller/health/agents',
  'GET /api/controller/audit-logs',
  'POST /api/controller/sessions/{id}/start',
];

interface Operation {
  method: string;
  path: string;
  schemes: string[];
}

const file = fileURLToPath(new URL('../../../contract/openapi/openapi.yaml', import.meta.url));
const spec = parse(readFileSync(file, 'utf8')) as {
  security?: Array<Record<string, unknown>>;
  paths: Record<string, Record<string, { operationId?: string; security?: Array<Record<string, unknown>> }>>;
};

const operations: Operation[] = Object.entries(spec.paths).flatMap(([path, ops]) =>
  Object.entries(ops)
    .filter(([, op]) => typeof op === 'object' && op.operationId)
    .map(([method, op]) => ({
      method: method.toUpperCase(),
      path,
      schemes: (op.security ?? spec.security ?? []).flatMap((s) => Object.keys(s)),
    })),
);
const secured = operations.filter((op) => op.schemes.length > 0);

/** Every method of every service answers 418, so reaching a handler is visible. */
const reached = <T,>(): T =>
  new Proxy(
    {},
    {
      get: (_t, prop) =>
        prop === 'then' ? undefined : () => Promise.reject(new AppError(418, 'REACHED_HANDLER', 'Handler reached')),
    },
  ) as T;

function app() {
  const clock = new FakeClock();
  const deps: AppDeps = {
    clock,
    logger: pino({ level: 'silent' }),
    corsOrigins: [],
    agentHealth: new AgentHealthService(createFakeAgents(), clock),
    winners: reached(),
    monitor: reached(),
    audit: reached(),
    events: reached(),
    rounds: reached(),
    results: reached(),
    // A permissive stand-in for BE-05 requirePlayer: API 24 must still refuse, because its
    // handler checks that a player was set before doing anything.
    prompts: { intake: reached(), requirePlayer: (_req, _res, next) => next() },
  };
  return createApp(deps);
}

type Verdict = 'PROTECTED' | 'NOT_MOUNTED' | 'OPEN';

async function call(op: Operation, token?: string): Promise<Verdict> {
  const url = op.path.replace(/\{[^}]+\}/g, 'x1');
  let req = request(app())[op.method.toLowerCase() as 'get'](url);
  if (token) req = req.set('Authorization', `Bearer ${token}`);
  if (op.method !== 'GET') req = req.set('Idempotency-Key', 'k1').send({});
  const res = await req;
  if (res.status === 401 || res.status === 403) return 'PROTECTED';
  if (res.status === 404 && res.body?.error?.code === 'NOT_FOUND') return 'NOT_MOUNTED';
  return 'OPEN';
}

describe('authorisation matrix (BE-32)', () => {
  it('covers every secured operation in the contract', () => {
    expect(secured.length).toBe(26);
  });

  it('no secured route is open without a token, except the BE-05 list', async () => {
    const open: string[] = [];
    for (const op of secured) if ((await call(op)) === 'OPEN') open.push(`${op.method} ${op.path}`);
    expect(open.sort()).toEqual([...OPEN_UNTIL_BE05].sort());
  });

  it('a player token never opens a Controller route, except the BE-05 list', async () => {
    const open: string[] = [];
    for (const op of secured.filter((o) => o.schemes.includes('controllerToken'))) {
      if ((await call(op, 'a-player-token')) === 'OPEN') open.push(`${op.method} ${op.path}`);
    }
    expect(open.sort()).toEqual(OPEN_UNTIL_BE05.filter((r) => r.includes('/api/controller/')).sort());
  });

  // Need BE-05 tokens and the player read APIs (BE-13, BE-23) to be merged.
  it.todo('player A cannot read player B prompt status (API 25) or result');
  it.todo('a Controller token is refused on player routes');
  it.todo('a superseded player token is refused (401 TOKEN_SUPERSEDED)');
});
