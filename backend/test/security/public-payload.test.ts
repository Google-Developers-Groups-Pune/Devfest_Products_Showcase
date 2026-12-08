import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { Namespace } from 'socket.io';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { findLeaks, summarise, type Secret } from '../../src/core/leak-scan.js';
import { RealtimeEmitter } from '../../src/realtime/emitter.js';
import { assertPublicPayload, PublicPayloadError } from '../../src/realtime/public-payload.js';

/** BE-32: the runtime guard on phone and display payloads, and the leak scanner. */

interface AsyncApi {
  channels: Record<string, { messages: Record<string, { $ref: string }> }>;
  components: { messages: Record<string, { name: string; examples?: Array<{ payload?: unknown }> }> };
}

const file = fileURLToPath(new URL('../../../contract/openapi/asyncapi.yaml', import.meta.url));
const spec = parse(readFileSync(file, 'utf8')) as AsyncApi;

/** Every documented example payload for the channels that reach phones or the display. */
function publicExamples(): Array<[string, string, unknown]> {
  const out: Array<[string, string, unknown]> = [];
  for (const channel of ['player', 'playerPrivate', 'playerOldSocket', 'display']) {
    for (const { $ref } of Object.values(spec.channels[channel]?.messages ?? {})) {
      const message = spec.components.messages[$ref.split('/').pop() ?? ''];
      for (const example of message?.examples ?? []) out.push([channel, message!.name, example.payload]);
    }
  }
  return out;
}

describe('assertPublicPayload', () => {
  it('has contract examples to check', () => {
    expect(publicExamples().length).toBeGreaterThan(10);
  });

  it.each(publicExamples())('accepts the documented %s example of %s', (_channel, event, payload) => {
    expect(() => assertPublicPayload(event, payload)).not.toThrow();
  });

  it.each([
    ['fullName', { players: [{ slotNumber: 1, fullName: 'Isha Kulkarni' }] }, '$.players[0].fullName'],
    ['entranceId', { entranceId: 'DF-2026-0007' }, '$.entranceId'],
    ['rubric', { treasure: { title: 'x', rubric: {} } }, '$.treasure.rubric'],
    ['scoringCriteria', { scoringCriteria: [] }, '$.scoringCriteria'],
    ['rawText', { prompt: { rawText: 'blocked words' } }, '$.prompt.rawText'],
    ['a token', { playerToken: 'abc' }, '$.playerToken'],
    ['systemInstruction', { systemInstruction: 'You are the Guard' }, '$.systemInstruction'],
  ])('refuses a payload with %s, naming the path', (_name, payload, path) => {
    expect(() => assertPublicPayload('feed:update', payload)).toThrow(new PublicPayloadError('feed:update', path));
  });

  it('matches keys in any case', () => {
    expect(() => assertPublicPayload('x', { FULLNAME: 'a' })).toThrow(PublicPayloadError);
  });
});

describe('RealtimeEmitter refuses private fields before anything is sent', () => {
  const sent: string[] = [];
  const target = (name: string) => ({
    emit: (event: string) => sent.push(`${name} ${event}`),
    disconnectSockets: () => undefined,
  });
  const ns = (name: string) => ({ ...target(name), to: () => target(name) }) as unknown as Namespace;
  const emit = new RealtimeEmitter({ controller: ns('controller'), player: ns('player'), display: ns('display') });
  const leaky = { players: [{ fullName: 'Isha Kulkarni' }] } as never;

  it.each([
    ['toAll', () => emit.toAll('ses_1', 'players:revealed' as never, leaky)],
    ['toDisplay', () => emit.toDisplay('players:revealed', leaky)],
    ['toPlayers', () => emit.toPlayers('ses_1', 'players:revealed', leaky)],
    ['toPlayer', () => emit.toPlayer('ply_1', 'prompt:scored', leaky)],
    ['kickPlayer', () => emit.kickPlayer('tok', 'player:kicked', leaky)],
  ])('%s', (_name, send) => {
    sent.length = 0;
    expect(send).toThrow(PublicPayloadError);
    expect(sent).toEqual([]);
  });

  it('the Controller may still receive names (player:joined)', () => {
    sent.length = 0;
    emit.toController('player:joined', {
      joinedCount: 1,
      capacity: 5,
      players: [
        { slotNumber: 1, label: 'Isha', shape: 'BLUE_CIRCLE', connection: 'CONNECTED', state: 'LOBBY', fullName: 'Isha K', entranceId: 'DF-1' },
      ],
    });
    expect(sent).toEqual(['controller player:joined']);
  });
});

describe('findLeaks', () => {
  const secrets: Secret[] = [
    { category: 'FULL_NAME', value: 'Isha Kulkarni' },
    { category: 'ENTRANCE_ID', value: 'DF-2026-0007' },
    { category: 'RUBRIC', value: 'Mentions the word "Flamingo"' },
    { category: 'FULL_NAME', value: 'Al' }, // too short to scan
  ];

  it('finds values ignoring case and spacing, inside JSON', () => {
    const payload = JSON.stringify({ a: 'hello isha   KULKARNI', b: 'df-2026-0007', c: 'Mentions the word "Flamingo"' });
    expect(findLeaks(payload, secrets)).toEqual([
      { category: 'FULL_NAME', secretIndex: 0 },
      { category: 'ENTRANCE_ID', secretIndex: 1 },
      { category: 'RUBRIC', secretIndex: 2 },
    ]);
  });

  it('ignores values too short to mean anything, and reports counts without values', () => {
    const leaks = findLeaks('Al was here. DF-2026-0007', secrets);
    expect(summarise(leaks)).toEqual({ ENTRANCE_ID: 1 });
    expect(JSON.stringify(summarise(leaks))).not.toContain('DF-');
  });
});
