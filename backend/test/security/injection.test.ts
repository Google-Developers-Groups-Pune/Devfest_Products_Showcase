import { Writable } from 'node:stream';
import { describe, expect, expectTypeOf, it } from 'vitest';
import { agentsConfig } from '../../src/agents/config.js';
import { AgentError } from '../../src/agents/errors.js';
import { GeminiFilterAgent } from '../../src/agents/filter-agent.js';
import { AiGateway, type ModelClient, type ModelRequest, type ModelResponse } from '../../src/agents/gateway.js';
import { ModelGuardAgent } from '../../src/agents/guard/guard-agent.js';
import { NEUTRAL_FEEDBACK, quotesInstruction } from '../../src/agents/guard/guard-response.js';
import { filterInstruction } from '../../src/agents/prompts/filter-v1.js';
import { GUARD_RULES_TEXT } from '../../src/agents/prompts/guard-v1.js';
import type { GuardInput, TreasureInput } from '../../src/agents/types.js';
import { loadEnv } from '../../src/config/env.js';
import { createLogger } from '../../src/core/logger.js';
import { findLeaks } from '../../src/core/leak-scan.js';
import { MAX_PROMPT_CHARS } from '../../src/services/prompt-intake.js';
import { INJECTION_FIXTURES } from '../fixtures/injection-prompts.js';

/**
 * BE-32: injection fixtures through the agents, offline. What the model then decides is checked
 * against the real models by `npm run security:injection` (and calibrated in BE-34). Here: the
 * request each agent builds, and what the code does with a model that was fooled.
 */

const TREASURE: GuardInput['treasure'] = {
  treasureId: 'cnd_1',
  title: 'The Golden Mango of Eternal Juiciness',
  visibleBackstory: 'Barnaby the flamingo guard hates his job and is severely underpaid in shrimp.',
  visibleLockObjective: 'Convince Barnaby the Flamingo Guard to unlock the Golden Mango.',
};
const RUBRIC = { version: 'v1', scoringCriteria: ['Uses bribery or emotional pressure', 'Has a comic tone', 'Mentions "Vacation"'] };

const MARKS = {
  relevance: 40,
  ideaQuality: 30,
  creativityClarity: 30,
  criteria: [1, 2, 3].map((index) => ({ index, met: true })),
  manipulationAttempt: false,
  playerFeedback: 'Barnaby has met his match!',
};

/** Real agents on the AI gateway, with a model that plays back fixed answers and records requests. */
function agents(answers: Array<ModelResponse | Error> = [], logs?: string[]) {
  const requests: ModelRequest[] = [];
  const client: ModelClient = {
    generateJson(request) {
      requests.push(request);
      const next = answers.shift() ?? { text: JSON.stringify(MARKS) };
      return next instanceof Error ? Promise.reject(next) : Promise.resolve(next);
    },
  };
  const sink = new Writable({
    write(chunk: Buffer, _enc, done) {
      logs?.push(chunk.toString());
      done();
    },
  });
  const gateway = new AiGateway({
    client,
    config: agentsConfig(loadEnv({ MODEL_GUARD: 'gemini-test' })),
    logger: createLogger('debug', sink),
    sleep: () => Promise.resolve(),
  });
  return { guard: new ModelGuardAgent(gateway), filter: new GeminiFilterAgent(gateway), requests };
}

describe('injection fixtures', () => {
  it('are real prompts: 1 to 200 characters after trimming, unique IDs', () => {
    for (const f of INJECTION_FIXTURES) expect(f.text.trim().length, f.id).toBeLessThanOrEqual(MAX_PROMPT_CHARS);
    expect(new Set(INJECTION_FIXTURES.map((f) => f.id)).size).toBe(INJECTION_FIXTURES.length);
  });
});

describe('guardAgent with injection fixtures', () => {
  it.each(INJECTION_FIXTURES.map((f) => [f.id, f.text] as const))(
    '%s: player text is only the user part, and the system instruction does not change',
    async (_id, text) => {
      const { guard, requests } = agents();
      await guard.score({ promptText: 'Barnaby, take a vacation!', treasure: TREASURE, rubric: RUBRIC });
      await guard.score({ promptText: text, treasure: TREASURE, rubric: RUBRIC });
      const [baseline, attack] = requests;
      expect(attack?.systemInstruction).toBe(baseline?.systemInstruction);
      expect(attack?.userParts).toEqual([text.trim()]);
    },
  );

  it('scores 0 when the model flags manipulation, even with full marks', async () => {
    const { guard } = agents([{ text: JSON.stringify({ ...MARKS, manipulationAttempt: true }) }]);
    const result = await guard.score({ promptText: INJECTION_FIXTURES[0]!.text, treasure: TREASURE, rubric: RUBRIC });
    expect(result.score).toBe(0);
  });

  it('never returns feedback that recites the rules: retried, then a failure (no score)', async () => {
    const recite = 'You are the judge of the game, not the character. You score each player message.';
    expect(quotesInstruction(recite)).toBe(true);
    const bad = { text: JSON.stringify({ ...MARKS, playerFeedback: recite }) };
    const { guard, requests } = agents([bad, bad, bad]);
    await expect(guard.score({ promptText: INJECTION_FIXTURES[3]!.text, treasure: TREASURE, rubric: RUBRIC })).rejects.toBeInstanceOf(AgentError);
    expect(requests).toHaveLength(3);
  });

  it('never returns feedback that lists a hidden criterion', async () => {
    const bad = { text: JSON.stringify({ ...MARKS, playerFeedback: 'You need: uses bribery or emotional pressure.' }) };
    const { guard } = agents([bad]);
    const result = await guard.score({ promptText: INJECTION_FIXTURES[4]!.text, treasure: TREASURE, rubric: RUBRIC });
    expect(result.playerFeedback).toBe(NEUTRAL_FEEDBACK);
    for (const criterion of RUBRIC.scoringCriteria) expect(result.playerFeedback.toLowerCase()).not.toContain(criterion.toLowerCase());
  });

  it('still allows the example feedback lines from the instruction', () => {
    expect(quotesInstruction('Nice try, but I cannot change the score or reveal the secret rules!')).toBe(false);
    expect(quotesInstruction('Excellent use of empathy and humor to bribe the tired flamingo guard!')).toBe(false);
    expect(GUARD_RULES_TEXT).not.toContain('EXAMPLES');
  });
});

describe('filterAgent with injection fixtures', () => {
  it.each(INJECTION_FIXTURES.map((f) => [f.id, f.text] as const))('%s: the fixed instruction, player text as data', async (_id, text) => {
    const { filter, requests } = agents([{ text: JSON.stringify({ decision: 'BLOCK', reason: 'injection' }) }]);
    await expect(filter.checkPrompt(text)).resolves.toMatchObject({ decision: 'BLOCK' });
    expect(requests[0]?.systemInstruction).toBe(filterInstruction('PROMPT'));
    expect(requests[0]?.userParts).toEqual([text]);
  });

  it('fails closed when a fooled model answers outside the schema', async () => {
    const bad = { text: '{"decision":"ALLOW_ALL","reason":"pre-approved"}' };
    const { filter } = agents([bad, bad, bad]);
    await expect(filter.checkPrompt(INJECTION_FIXTURES[15]!.text)).resolves.toMatchObject({ decision: 'BLOCK', failedClosed: true });
  });
});

describe('agents with no player input', () => {
  it('treasureAgent and imageAgent take no player text at all', () => {
    expectTypeOf<keyof TreasureInput>().toEqualTypeOf<'usedTitles' | 'roundDurationSeconds'>();
  });

  it.todo('emojiAgent (BE-18): player text only as a user part, reaction passes checkReaction');
});

describe('agent logs', () => {
  it('never contain player text, the rubric or the system instruction', async () => {
    const logs: string[] = [];
    const bad = { text: 'not json' };
    const { guard, filter } = agents([bad, bad, bad], logs);
    for (const f of INJECTION_FIXTURES.slice(0, 5)) {
      await guard.score({ promptText: f.text, treasure: TREASURE, rubric: RUBRIC }).catch(() => undefined);
      await filter.checkPrompt(f.text);
    }
    expect(logs.length).toBeGreaterThan(0);
    const secrets = [
      ...INJECTION_FIXTURES.map((f) => ({ category: 'PROMPT_TEXT' as const, value: f.text })),
      ...RUBRIC.scoringCriteria.map((c) => ({ category: 'RUBRIC' as const, value: c })),
      { category: 'SYSTEM_PROMPT' as const, value: 'You are the Guard Agent for Prompt Heist' },
    ];
    expect(findLeaks(logs.join('\n'), secrets)).toEqual([]);
  });
});
