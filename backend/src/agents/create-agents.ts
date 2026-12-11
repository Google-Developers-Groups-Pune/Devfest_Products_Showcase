import type { Logger } from 'pino';
import type { Env } from '../config/env.js';
import { agentsConfig } from './config.js';
import { GeminiEmojiAgent } from './emoji-agent.js';
import { createFakeAgents } from './fakes/index.js';
import { GeminiFilterAgent } from './filter-agent.js';
import { AiGateway } from './gateway.js';
import { createGenAiClient } from './genai-client.js';
import { createGenAiImageClient } from './genai-image-client.js';
import { ModelGuardAgent } from './guard/guard-agent.js';
import { GeminiImageAgent, imageAgentSettings } from './image-agent.js';
import { GeminiTreasureAgent } from './treasure-agent.js';
import type { Agents } from './types.js';

const REQUIRED = ['GCP_PROJECT_ID', 'VERTEX_LOCATION', 'MODEL_TEXT', 'MODEL_GUARD', 'IMAGE_MODEL'] as const;

/**
 * Gemini on Vertex AI when `VERTEX_LOCATION` is set (BE-38), otherwise the deterministic fakes.
 * A half-filled configuration stops the start-up rather than quietly using fakes.
 */
export function createAgents(env: Env, logger: Logger): Agents {
  if (env.VERTEX_LOCATION === undefined) {
    logger.warn('VERTEX_LOCATION is not set: using FAKE AI agents. Scores and treasures are not real.');
    return createFakeAgents();
  }
  const missing = REQUIRED.filter((name) => env[name] === undefined);
  if (missing.length > 0) throw new Error(`Real agents also need: ${missing.join(', ')}. See .env.example.`);

  const client = { project: env.GCP_PROJECT_ID!, location: env.VERTEX_LOCATION };
  const config = agentsConfig(env);
  const gateway = new AiGateway({ client: createGenAiClient(client), config, logger });
  return {
    treasure: new GeminiTreasureAgent(gateway),
    filter: new GeminiFilterAgent(gateway),
    guard: new ModelGuardAgent(gateway),
    emoji: new GeminiEmojiAgent(gateway),
    image: new GeminiImageAgent({
      client: createGenAiImageClient(client),
      ...imageAgentSettings(env),
      timeoutMs: config.image.timeoutMs,
      retries: config.image.maxRetries,
      logger,
    }),
  };
}
