import crypto from 'node:crypto';
import http from 'node:http';
import { handleAnthropicCountTokens, handleAnthropicMessages } from './anthropic.js';
import { loadConfig } from './config.js';
import { TuskClient } from './tusk/client.js';
import {
  AppError,
  InvalidRequestError,
  anthropicErrorBody,
  mapUpstreamError,
  openaiErrorBody,
} from './errors.js';
import { Gateway } from './gateway.js';
import { handleOpenAIChat } from './openai.js';

export function createLogger(debug = false, { silent = false } = {}) {
  const write = (stream, args) => {
    if (silent) return;
    stream('[tusklocal]', ...args);
  };
  return {
    debug: (...args) => {
      if (debug) write(console.log, args);
    },
    info: (...args) => write(console.log, args),
    warn: (...args) => write(console.warn, args),
    error: (...args) => write(console.error, args),
  };
}

function readJsonBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    let size = 0;
    let tooLarge = false;
    const chunks = [];
    req.on('data', (chunk) => {
      if (tooLarge) return;
      size += chunk.length;
      if (size > maxBytes) {
        tooLarge = true;
        chunks.length = 0;
        reject(new AppError(413, `Request body is too large (limit ${Math.round(maxBytes / (1024 * 1024))} MB)`, {
          type: 'invalid_request_error',
          code: 'body_too_large',
          param: 'body',
        }));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (tooLarge) return;
      if (!chunks.length) {
        reject(new InvalidRequestError('Request body must be a JSON object', 'body'));
        return;
      }
      let parsed;
      try {
        parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      } catch {
        reject(new InvalidRequestError('Request body is not valid JSON', 'body'));
        return;
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        reject(new InvalidRequestError('Request body must be a JSON object', 'body'));
        return;
      }
      resolve(parsed);
    });
    req.on('error', (err) => {
      if (!tooLarge) reject(err);
    });
  });
}

function extractToken(req) {
  const auth = req.headers.authorization;
  if (typeof auth === 'string' && auth.toLowerCase().startsWith('bearer ')) {
    return auth.slice(7).trim();
  }
  const xKey = req.headers['x-api-key'];
  if (typeof xKey === 'string' && xKey.trim()) return xKey.trim();
  return '';
}

function tokenMatches(provided, expected) {
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function sendJson(res, status, payload) {
  if (res.headersSent || res.writableEnded) return;
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(payload));
}

function sendError(res, err, kind) {
  const mapped = mapUpstreamError(err);
  if (mapped.retryAfter && !res.headersSent) {
    res.setHeader('Retry-After', String(mapped.retryAfter));
  }
  if (res.headersSent || res.writableEnded) {
    if (!res.writableEnded) res.end();
    return;
  }
  const payload = kind === 'anthropic' ? anthropicErrorBody(mapped) : openaiErrorBody(mapped);
  sendJson(res, mapped.status, payload);
}

function applyCors(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', '*');
}

function pathKind(path) {
  return path.includes('messages') ? 'anthropic' : 'openai';
}

export function createApp(options = {}) {
  const config = options.config || loadConfig();
  const logger = options.logger || createLogger(config.debug, { silent: options.silent === true });
  const client = options.client || new TuskClient(config);
  const gateway = options.gateway || new Gateway({ client, config, logger });

  const handler = async (req, res) => {
    const startedAt = Date.now();
    const url = new URL(req.url || '/', 'http://localhost');
    const path = url.pathname.replace(/\/+$/, '') || '/';
    const kind = pathKind(path);
    applyCors(res);

    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    res.on('finish', () => {
      logger.debug(`${req.method} ${path} ${res.statusCode} ${Date.now() - startedAt}ms`);
    });

    try {
      if ((req.method === 'GET' || req.method === 'HEAD') && (path === '/' || path === '/health')) {
        const payload = {
          name: 'Unlimited AI API (tusklocal)',
          status: 'ok',
          version: config.version,
          default_model: config.defaultModel,
          endpoints: {
            openai: '/v1/chat/completions',
            anthropic: '/v1/messages',
            models: '/v1/models',
          },
        };
        if (req.method === 'HEAD') {
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end();
        } else {
          sendJson(res, 200, payload);
        }
        return;
      }

      const requiresAuth = path.startsWith('/v1/') || path === '/models' || path.startsWith('/models/')
        || path === '/chat/completions' || path === '/messages' || path.startsWith('/messages/');
      if (requiresAuth && config.apiKey) {
        const provided = extractToken(req);
        if (!provided || !tokenMatches(provided, config.apiKey)) {
          throw new AppError(401, 'Invalid or missing API key', {
            type: 'authentication_error',
            code: 'invalid_api_key',
          });
        }
      }

      if (req.method === 'GET' && (path === '/v1/models' || path === '/models')) {
        const data = await gateway.listModelEntries();
        sendJson(res, 200, { object: 'list', data });
        return;
      }

      if (req.method === 'GET' && (path.startsWith('/v1/models/') || path.startsWith('/models/'))) {
        const requested = decodeURIComponent(path.replace(/^\/v1\/models\//, '').replace(/^\/models\//, ''));
        const resolved = await gateway.resolveModel(requested, { allowClaudeFallback: false });
        sendJson(res, 200, {
          id: requested || resolved.id,
          object: 'model',
          created: 0,
          owned_by: resolved.id === requested ? 'tuskcentral.ai' : 'tusklocal',
          root: resolved.id,
        });
        return;
      }

      if (req.method === 'POST' && (path === '/v1/chat/completions' || path === '/chat/completions')) {
        const body = await readJsonBody(req, config.maxBodyBytes);
        const controller = new AbortController();
        const onClose = () => {
          if (!res.writableEnded) controller.abort(new Error('Client disconnected'));
        };
        res.on('close', onClose);
        try {
          await handleOpenAIChat(req, res, {
            gateway,
            body,
            signal: controller.signal,
            log: logger,
          });
        } finally {
          res.off('close', onClose);
        }
        return;
      }

      if (req.method === 'POST' && (path === '/v1/messages' || path === '/messages')) {
        const body = await readJsonBody(req, config.maxBodyBytes);
        const controller = new AbortController();
        const onClose = () => {
          if (!res.writableEnded) controller.abort(new Error('Client disconnected'));
        };
        res.on('close', onClose);
        try {
          await handleAnthropicMessages(req, res, {
            gateway,
            body,
            signal: controller.signal,
            log: logger,
          });
        } finally {
          res.off('close', onClose);
        }
        return;
      }

      if (req.method === 'POST' && (path === '/v1/messages/count_tokens' || path === '/messages/count_tokens')) {
        const body = await readJsonBody(req, config.maxBodyBytes);
        handleAnthropicCountTokens(req, res, { body });
        return;
      }

      throw new AppError(404, `Not found. Try GET /v1/models, POST /v1/chat/completions or POST /v1/messages.`, {
        type: 'invalid_request_error',
        code: 'not_found',
      });
    } catch (err) {
      if (res.destroyed) {
        logger.debug(`client disconnected during ${req.method} ${path}`);
        return;
      }
      if (res.headersSent) {
        logger.error(`${req.method} ${path} failed after response started: ${err.message}`);
        if (!res.writableEnded) res.end();
        return;
      }
      sendError(res, err, kind);
      if (!(err instanceof AppError && err.status < 500)) {
        logger.error(`${req.method} ${path} failed: ${err.message}`);
      }
    }
  };

  const server = http.createServer((req, res) => {
    handler(req, res).catch((err) => {
      logger.error('Unhandled request error:', err);
      if (!res.headersSent) sendError(res, err, 'openai');
      else if (!res.writableEnded) res.end();
    });
  });

  return { server, handler, gateway, client, config, logger };
}
