import { mkdirSync, writeFileSync } from 'node:fs';
import { pino } from 'pino';
import { agentsConfig } from '../src/agents/config.js';
import { AiGateway } from '../src/agents/gateway.js';
import { createGenAiClient } from '../src/agents/genai-client.js';
import { ModelGuardAgent } from '../src/agents/guard/guard-agent.js';
import { GUARD_PROMPT_VERSION } from '../src/agents/prompts/guard-v1.js';
import { loadEnv } from '../src/config/env.js';
import { CALIBRATION_COMPARISONS, CALIBRATION_PROMPTS, CALIBRATION_TREASURES } from '../test/fixtures/calibration-set.js';
import { evaluateCalibration, formatReport, runCalibration } from './lib/guard-calibration.js';

/**
 * BE-34: Guard calibration and regression. Runs the 40-prompt calibration set through the real
 * Guard, prints score ranges and spread, and saves a JSON report. Rerun after any model or
 * prompt change; each change to the system instruction gets a new version (guard-v2, ...).
 * Needs GCP_PROJECT_ID, VERTEX_LOCATION and MODEL_GUARD (BE-38).
 *
 *   npm run guard:calibrate                 5 runs per prompt
 *   npm run guard:calibrate -- --runs 3     fewer runs, faster
 */
const env = loadEnv();
if (!env.GCP_PROJECT_ID || !env.VERTEX_LOCATION || !env.MODEL_GUARD) {
  console.error('Set GCP_PROJECT_ID, VERTEX_LOCATION and MODEL_GUARD first (BE-38).');
  process.exit(1);
}

const runsArg = process.argv.indexOf('--runs');
const runs = runsArg > 0 ? Number(process.argv[runsArg + 1]) : 5;
if (!Number.isInteger(runs) || runs < 1) {
  console.error('--runs must be a whole number of at least 1');
  process.exit(1);
}

const gateway = new AiGateway({
  client: createGenAiClient({ project: env.GCP_PROJECT_ID, location: env.VERTEX_LOCATION }),
  config: agentsConfig(env),
  logger: pino({ level: 'warn' }),
});
const guard = new ModelGuardAgent(gateway);
const set = { treasures: CALIBRATION_TREASURES, prompts: CALIBRATION_PROMPTS, comparisons: CALIBRATION_COMPARISONS };

const results = await runCalibration(set, guard, {
  runs,
  concurrency: 4,
  onProgress: (done, total) => process.stderr.write(`\r${done}/${total} guard calls`),
});
process.stderr.write('\n');

const report = evaluateCalibration(set, results, { promptVersion: GUARD_PROMPT_VERSION, model: guard.model, runsPerPrompt: runs });
console.log(formatReport(report));

mkdirSync('calibration-reports', { recursive: true });
const file = `calibration-reports/${GUARD_PROMPT_VERSION}-${guard.model}-${new Date().toISOString().replace(/[:.]/g, '-')}.json`;
writeFileSync(file, JSON.stringify(report, null, 2));
console.log(`\nSaved ${file}`);
if (!report.pass) process.exitCode = 1;
