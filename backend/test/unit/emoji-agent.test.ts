import { pino } from 'pino';
import { describe, expect, it } from 'vitest';
import type { AgentsConfig } from '../../src/agents/config.js';
import { GeminiEmojiAgent, limitChars } from '../../src/agents/emoji-agent.js';
import { AgentError } from '../../src/agents/errors.js';
import { AiGateway, type ModelClient, type ModelRequest } from '../../src/agents/gateway.js';
import { EMOJI_INSTRUCTION } from '../../src/agents/prompts/emoji-v1.js';
import { EXPRESSIONS } from '../../src/agents/types.js';

const CONFIG: AgentsConfig = {
  treasure: { model: 'm-text', temperature: 0.9, timeoutMs: 1000, maxRetries: 2 },
  image: { model: 'm-image', temperature: 0.8, timeoutMs: 1000, maxRetries: 2 },
  filter: { model: 'm-fast', temperature: 0, timeoutMs: 1000, maxRetries: 2 },
  guard: { model: 'm-fast', temperature: 0, timeoutMs: 1000, maxRetries: 2 },
  // As in production: no retries. The timeout is short here so the test is quick.
  emoji: { model: 'm-fast', temperature: 0.8, timeoutMs: 50, maxRetries: 0 },
};

/** A model that answers with `answer(request)` and records every request. */
function emojiWith(answer: (request: ModelRequest) => unknown) {
  const requests: ModelRequest[] = [];
  const client: ModelClient = {
    generateJson(request) {
      requests.push(request);
      try {
        const body = answer(request);
        if (body instanceof Promise) return body as Promise<{ text: string }>;
        return Promise.resolve({ text: typeof body === 'string' ? body : JSON.stringify(body) });
      } catch (err) {
        return Promise.reject(err);
      }
    },
  };
  const gateway = new AiGateway({ client, config: CONFIG, logger: pino({ level: 'silent' }), sleep: () => Promise.resolve() });
  return { emoji: new GeminiEmojiAgent(gateway), requests };
}

const INPUT = { label: 'Isha', promptText: 'Barnaby, I brought you a mango smoothie!', score: 87 };
const GOOD = { reaction: 'Arey wah Isha ji! Barnaby ka dil jeet liya! 🥭🎉', expression: 'IMPRESSED' };

const errorOf = (promise: Promise<unknown>) =>
  promise.then(
    () => 'resolved',
    (err: unknown) => (err instanceof AgentError ? `${err.agent} ${err.code}` : String(err)),
  );

describe('GeminiEmojiAgent (BE-18)', () => {
  it('returns the reaction and the expression', async () => {
    const { emoji } = emojiWith(() => GOOD);
    await expect(emoji.react(INPUT)).resolves.toEqual(GOOD);
    expect(emoji.name).toBe('emoji');
    expect(emoji.model).toBe('m-fast');
  });

  it('sends only the public label, the message and the score; player text stays out of the instruction', async () => {
    const { emoji, requests } = emojiWith(() => GOOD);
    await emoji.react(INPUT);
    const request = requests[0] as ModelRequest;
    expect(request.userParts).toEqual(["Player's public name: Isha", "Player's message: Barnaby, I brought you a mango smoothie!"]);
    expect(request.systemInstruction.startsWith(EMOJI_INSTRUCTION)).toBe(true);
    expect(request.systemInstruction).toContain('scored this message 87 out of 100');
    expect(request.systemInstruction).not.toContain('Isha');
    expect(request.systemInstruction).not.toContain('mango smoothie!');
    expect(request).toMatchObject({ model: 'm-fast', temperature: 0.8 });
  });

  it('asks for exactly the starting expression list', async () => {
    const { emoji, requests } = emojiWith(() => GOOD);
    await emoji.react(INPUT);
    expect(requests[0]?.responseJsonSchema).toMatchObject({
      properties: { expression: { enum: [...EXPRESSIONS] } },
      required: ['reaction', 'expression'],
    });
    expect(EXPRESSIONS).toEqual(['NEUTRAL', 'BORED', 'UNIMPRESSED', 'CURIOUS', 'IMPRESSED', 'SHOCKED', 'SALUTE']);
    for (const expression of EXPRESSIONS) expect(EMOJI_INSTRUCTION).toContain(expression);
  });

  it('cuts a long reaction to 100 characters, counting an emoji as one', async () => {
    const long = `${'Arey wah! '.repeat(12)}🥭🥭`;
    const { emoji } = emojiWith(() => ({ reaction: long, expression: 'SHOCKED' }));
    const { reaction } = await emoji.react(INPUT);
    expect([...(reaction ?? '')].length).toBeLessThanOrEqual(100);
    expect(reaction).toBe(limitChars(long));
    expect(limitChars('🥭'.repeat(120))).toBe('🥭'.repeat(100));
    expect(limitChars('  Arey wah  ')).toBe('Arey wah');
  });

  it.each([
    ['an expression outside the list', { reaction: 'Wah!', expression: 'ANGRY' }],
    ['an empty reaction', { reaction: '   ', expression: 'NEUTRAL' }],
    ['a missing expression', { reaction: 'Wah!' }],
    ['text that is not JSON', 'Arey wah!'],
  ])('throws INVALID_OUTPUT for %s, after one call (no retries)', async (_label, body) => {
    const { emoji, requests } = emojiWith(() => body);
    expect(await errorOf(emoji.react(INPUT))).toBe('emoji INVALID_OUTPUT');
    expect(requests).toHaveLength(1);
  });

  it('times out instead of waiting: the pipeline then shows no text and a neutral face (D42, D49)', async () => {
    // A model that never answers.
    const { emoji, requests } = emojiWith(() => new Promise(() => undefined));
    const started = Date.now();
    expect(await errorOf(emoji.react(INPUT))).toBe('emoji TIMEOUT');
    expect(Date.now() - started).toBeLessThan(1000);
    expect(requests).toHaveLength(1);
  });

  it('a model failure is an AgentError, never a made-up fallback line', async () => {
    const { emoji } = emojiWith(() => {
      throw new Error('quota exceeded');
    });
    expect(await errorOf(emoji.react(INPUT))).toBe('emoji MODEL_ERROR');
  });
});
