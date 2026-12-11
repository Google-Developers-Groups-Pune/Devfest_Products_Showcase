import { type AddressInfo } from 'node:net';
import { io, type Socket } from 'socket.io-client';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { createFakeAgents } from '../../src/agents/fakes/index.js';
import { hashPassword } from '../../src/auth/passwords.js';
import { composeServer } from '../../src/compose.js';
import { loadEnv } from '../../src/config/env.js';
import { systemClock } from '../../src/core/clock.js';
import { createLogger } from '../../src/core/logger.js';
import { createRepositories } from '../../src/data/repositories/index.js';
import { describeWithEmulator, isolatedFirestore } from '../fixtures/firestore.js';

/**
 * A whole game against the server exactly as `server.ts` runs it, with only the AI faked:
 * HTTP, sockets, the real round timer and the Firestore emulator. Catches anything built but
 * not connected.
 */
describeWithEmulator('the composed server plays a full game (emulator)', { timeout: 90_000 }, () => {
  const store = isolatedFirestore();
  const logger = createLogger('silent');
  const env = loadEnv({ JWT_SECRET: 'x'.repeat(48), PORT: '8080' });
  const server = composeServer({ env, logger, clock: systemClock, db: store.db, agents: createFakeAgents() });
  const sockets: Socket[] = [];
  const seen: string[] = [];
  let base = '';
  let token = '';

  beforeAll(async () => {
    const repos = createRepositories(store.db, systemClock);
    await repos.controllers.set('ctl_1', { username: 'controller', passwordHash: await hashPassword('a-long-password'), activeTokenId: null });
    await new Promise<void>((resolve) => server.httpServer.listen(0, resolve));
    base = `http://localhost:${(server.httpServer.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    for (const socket of sockets) socket.close();
    await server.close();
    await store.close();
  });

  async function call(method: string, path: string, options: { token?: string; body?: unknown; key?: string } = {}) {
    const res = await fetch(base + path, {
      method,
      headers: {
        'Content-Type': 'application/json',
        ...(options.token ? { Authorization: `Bearer ${options.token}` } : {}),
        ...(options.key ? { 'Idempotency-Key': options.key } : {}),
      },
      ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
    });
    const text = await res.text();
    const json = res.headers.get('content-type')?.includes('json') ? JSON.parse(text) : undefined;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test reads many shapes
    return { status: res.status, body: json as any, text };
  }
  const asController = (method: string, path: string, body?: unknown, key?: string) =>
    call(method, `/api/controller${path}`, { token, body, ...(key ? { key } : {}) });

  function connect(namespace: string, auth?: string): Promise<Socket> {
    const socket = io(base + namespace, { transports: ['websocket'], auth: auth ? { token: auth } : {}, forceNew: true });
    sockets.push(socket);
    socket.onAny((event: string) => seen.push(`${namespace} ${event}`));
    return new Promise((resolve, reject) => {
      socket.on('connect', () => resolve(socket));
      socket.on('connect_error', (err) => reject(new Error(`${namespace}: ${err.message}`)));
    });
  }

  async function eventually(check: () => Promise<boolean> | boolean, ms = 10_000): Promise<void> {
    const end = Date.now() + ms;
    while (!(await check())) {
      if (Date.now() > end) throw new Error('Timed out');
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }

  it('from login to a closed event day', async () => {
    const login = await call('POST', '/api/controller/auth/login', { body: { username: 'controller', password: 'a-long-password' } });
    token = login.body.token;
    expect((await asController('GET', '/winners/export')).status).toBe(200);
    expect((await asController('GET', '/audit-logs')).status).toBe(200);
    await connect('/controller', token);
    await connect('/display');

    const opened = await asController('POST', '/sessions', { capacity: 4, roundDurationSeconds: 20 });
    expect(opened.status).toBe(201);
    const sessionId: string = opened.body.session.id;

    const players: string[] = [];
    for (const [i, slot] of (opened.body.slots as Array<{ code: string }>).entries()) {
      const checked = await call('POST', '/api/player/join/code', { body: { code: slot.code } });
      expect(checked.status).toBe(200);
      const joined = await call('POST', '/api/player/join', {
        token: checked.body.joinToken,
        body: { fullName: `Player Number${i}`, entranceId: `DF-${i}` },
      });
      expect(joined.status).toBe(201);
      players.push(joined.body.playerToken);
      await connect('/player', joined.body.playerToken);
    }

    expect((await asController('POST', `/sessions/${sessionId}/treasure`)).status).toBe(202);
    let dashboard = await asController('GET', '/sessions/active');
    await eventually(async () => {
      dashboard = await asController('GET', '/sessions/active');
      return dashboard.body.treasure?.status === 'READY';
    });
    const { treasure } = dashboard.body;
    // The image is really served, from the URL the Controller was given.
    const image = await fetch((treasure.imageUrl as string).replace('http://localhost:8080', base));
    expect(image.status).toBe(200);
    expect(image.headers.get('content-type')).toContain('image/jpeg');
    expect((await fetch(`${base}/local-images/events/x/treasures/y.jpg?expires=9999999999999&sig=bad`)).status).toBe(404);
    expect((await asController('POST', `/treasure/${treasure.candidateId}/approve`)).status).toBe(200);

    expect((await asController('POST', `/sessions/${sessionId}/start`)).body.error.code).toBe('NAMES_NOT_REVIEWED');
    for (const slot of (await asController('GET', '/sessions/active')).body.slots as Array<{ player: { id: string } }>) {
      const id = slot.player.id;
      expect((await asController('POST', `/players/${id}/name-review`, { decision: 'APPROVED' })).status).toBe(200);
    }

    const started = await asController('POST', `/sessions/${sessionId}/start`);
    expect(started.status).toBe(200);
    const { roundId } = started.body.round;
    expect((await call('GET', '/api/display/state')).body.treasure.imageUrl).toContain('/local-images/');

    const texts = ['Open sesame please [unlock]', 'A kind story about the moon', 'Hello guard', 'Let me in'];
    for (const [i, text] of texts.entries()) {
      const sent = await call('POST', '/api/player/prompts', { token: players[i]!, body: { text }, key: `key-${i}` });
      expect(sent.status).toBe(202);
    }
    await eventually(async () => (await asController('GET', `/rounds/${roundId}/monitor`)).body.stats.promptsScored === 4);

    // The 20 second timer ends the round and the result is settled.
    await eventually(async () => (await asController('GET', `/rounds/${roundId}/result`)).status === 200, 30_000);
    expect((await asController('POST', `/rounds/${roundId}/confirm`)).status).toBe(200);
    expect((await call('GET', '/api/player/result', { token: players[0]! })).status).toBe(200);
    expect((await asController('GET', '/winners/export')).text).toContain('Player Number0');
    expect((await asController('GET', '/audit-logs')).body.items.length).toBeGreaterThan(0);

    for (const event of ['/display round:started', '/player prompt:scored', '/display round:ended', '/controller result:provisional']) {
      expect(seen, event).toContain(event);
    }

    const next = await asController('POST', `/sessions/${sessionId}/next-group`, undefined, 'next-1');
    expect(next.status).toBe(201);

    // Closing needs a CSV that covers every winner, then removes everything.
    await asController('GET', '/winners/export');
    expect((await asController('POST', '/event/close', { confirmation: 'CLOSE EVENT' })).status).toBe(202);
    await eventually(async () => (await asController('GET', '/event/status')).body.status === 'CLOSED');
  });
});
