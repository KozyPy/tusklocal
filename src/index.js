#!/usr/bin/env node
import { fileURLToPath } from 'node:url';
import { loadConfig } from './config.js';
import { createApp } from './server.js';

// Load a local .env file if present (Node >= 20.12). Existing environment
// variables take precedence over the file.
try {
  process.loadEnvFile?.(fileURLToPath(new URL('../.env', import.meta.url)));
} catch {
  // No .env file, or the runtime does not support loadEnvFile: ignore.
}

const config = loadConfig();
const { server, logger } = createApp({ config });

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    logger.error(`Port ${config.port} is already in use. Set PORT or TUSKLOCAL_PORT to another port.`);
  } else {
    logger.error(`Server error: ${err.message}`);
  }
  process.exitCode = 1;
});

server.listen(config.port, config.host, () => {
  const base = `http://${config.host}:${config.port}`;
  logger.info(`Unlimited AI API (tusklocal) v${config.version}`);
  logger.info(`Listening on ${base}`);
  logger.info(`OpenAI-compatible base URL:    ${base}/v1`);
  logger.info(`Anthropic-compatible base URL: ${base}`);
  logger.info(`Default Tusk guest model:         ${config.defaultModel}`);
  logger.info(`API key:                       ${config.apiKey ? 'required' : 'not required'}`);
});

let closing = false;
function shutdown(signal) {
  if (closing) return;
  closing = true;
  logger.info(`Received ${signal}, shutting down...`);
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 3000).unref();
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
