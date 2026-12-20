import fs from 'node:fs';

const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));

const DEFAULT_UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/145.0.0.0 Safari/537.36';

function intEnv(value, fallback) {
  const n = Number.parseInt(value ?? '', 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

export function loadConfig(env = process.env) {
  const port = intEnv(env.TUSKLOCAL_PORT ?? env.PORT, 8788);
  const timeoutMs = intEnv(env.TUSKLOCAL_TIMEOUT_MS, 180000);
  const maxBodyMb = intEnv(env.TUSKLOCAL_MAX_BODY_MB, 30);
  return {
    version: pkg.version,
    host: env.TUSKLOCAL_HOST || env.HOST || '127.0.0.1',
    port,
    apiKey: env.TUSKLOCAL_API_KEY || '',
    defaultModel: env.TUSKLOCAL_DEFAULT_MODEL || 'brainiac',
    userAgent: env.TUSKLOCAL_USER_AGENT || DEFAULT_UA,
    timeoutMs,
    maxBodyBytes: maxBodyMb * 1024 * 1024,
    maxBodyMb,
    debug: env.TUSKLOCAL_DEBUG === '1' || env.TUSKLOCAL_DEBUG === 'true',
    baseUrl: (env.TUSK_BASE_URL || 'https://new.tusksearch.com').replace(/\/+$/, ''),
    maxRetries: intEnv(env.TUSKLOCAL_MAX_RETRIES, 1),
  };
}
