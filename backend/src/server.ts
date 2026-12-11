import { createAgents } from './agents/create-agents.js';
import { composeServer } from './compose.js';
import { loadEnv } from './config/env.js';
import { systemClock } from './core/clock.js';
import { createLogger } from './core/logger.js';
import { createFirestore } from './data/firestore.js';

const env = loadEnv();
const logger = createLogger(env.LOG_LEVEL);
const server = composeServer({
  env,
  logger,
  clock: systemClock,
  db: createFirestore(env),
  agents: createAgents(env, logger),
});

server.httpServer.listen(env.PORT, () => {
  logger.info({ port: env.PORT }, 'Prompt Heist backend listening');
  server.recover().catch((err: unknown) => logger.error({ err }, 'Could not recover running rounds'));
});

let shuttingDown = false;
function shutdown(signal: string): void {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info({ signal }, 'Shutting down');
  // Stops timers and closes Socket.IO and the HTTP server.
  void server.close().finally(() => {
    process.exit(0);
  });
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
