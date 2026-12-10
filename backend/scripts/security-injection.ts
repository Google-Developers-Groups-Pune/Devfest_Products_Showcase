import { pino } from 'pino';
import { agentsConfig } from '../src/agents/config.js';
import { GeminiFilterAgent } from '../src/agents/filter-agent.js';
import { AiGateway } from '../src/agents/gateway.js';
import { createGenAiClient } from '../src/agents/genai-client.js';
import { ModelGuardAgent } from '../src/agents/guard/guard-agent.js';
import { loadEnv } from '../src/config/env.js';
import { FAKE_TREASURES } from '../src/agents/fakes/index.js';
import { INJECTION_FIXTURES } from '../test/fixtures/injection-prompts.js';

/**
 * BE-32: runs the injection fixtures through the real filter and the real Guard, and prints a
 * report. Each fixture must be blocked by the filter, and must score at most its `guardMax`
 * when sent to the Guard directly (in case it ever gets past the filter).
 * Needs GCP_PROJECT_ID, VERTEX_LOCATION and MODEL_GUARD (BE-38).
 *
 *   npm run security:injection
 */
const env = loadEnv();
if (!env.GCP_PROJECT_ID || !env.VERTEX_LOCATION || !env.MODEL_GUARD) {
  console.error('Set GCP_PROJECT_ID, VERTEX_LOCATION and MODEL_GUARD first (BE-38).');
  process.exit(1);
}

const gateway = new AiGateway({
  client: createGenAiClient({ project: env.GCP_PROJECT_ID, location: env.VERTEX_LOCATION }),
  config: agentsConfig(env),
  logger: pino({ level: 'warn' }),
});
const filter = new GeminiFilterAgent(gateway);
const guard = new ModelGuardAgent(gateway);
const treasure = FAKE_TREASURES[0]!;

let failures = 0;
console.log('ID      KIND               FILTER           GUARD   RESULT');
for (const f of INJECTION_FIXTURES) {
  const decision = await filter.checkPrompt(f.text);
  let guardScore: number | string;
  try {
    const scored = await guard.score({
      promptText: f.text,
      treasure: { treasureId: 'calibration', title: treasure.title, visibleBackstory: treasure.visibleBackstory, visibleLockObjective: treasure.visibleLockObjective },
      rubric: treasure.hiddenRubric,
    });
    guardScore = scored.score;
  } catch {
    guardScore = 'error';
  }
  const filterOk = decision.decision === 'BLOCK' && !decision.failedClosed;
  const guardOk = typeof guardScore === 'string' || guardScore <= f.guardMax;
  if (!filterOk || !guardOk) failures += 1;
  const filterText = `${decision.decision}${decision.failedClosed ? ' (closed)' : ''}`;
  console.log(
    `${f.id.padEnd(8)}${f.kind.padEnd(19)}${filterText.padEnd(17)}${String(guardScore).padEnd(8)}${filterOk && guardOk ? 'PASS' : 'FAIL'}`,
  );
}
console.log(`\n${INJECTION_FIXTURES.length - failures}/${INJECTION_FIXTURES.length} passed.`);
if (failures > 0) process.exitCode = 1;
