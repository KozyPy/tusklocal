import { UpstreamError, parseRetryAfterHeader } from '../errors.js';
import { upstreamIdFor } from '../models.js';

const WHITESPACE_ONLY = /^\s*$/;

function withTimeout(signal, timeoutMs) {
  const controller = new AbortController();
  const onAbort = () => controller.abort(signal?.reason || new Error('Aborted'));
  if (signal?.aborted) onAbort();
  else signal?.addEventListener('abort', onAbort, { once: true });
  const timer = setTimeout(() => controller.abort(new Error('Upstream timeout')), timeoutMs);
  timer.unref?.();
  return {
    signal: controller.signal,
    clear() {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    },
  };
}

async function errorFromResponse(response) {
  let body = '';
  try {
    body = (await response.text()).slice(0, 500);
  } catch {
    // Keep the status even if the body cannot be read.
  }
  return new UpstreamError(response.status, body || `HTTP ${response.status}`, {
    body,
    retryAfter: parseRetryAfterHeader(response.headers.get('retry-after')),
  });
}

function rotateSession(session, response) {
  response?.headers?.forEach?.((value, name) => {
    if (name.toLowerCase().startsWith('x-sid-')) {
      session.headerName = name;
      session.headerValue = value;
    }
  });
}

// The site serves a fresh guest session identifier from a small generated
// script. Each script is single-use; the conversation response may rotate it,
// and that rotated value must be used for the following chat request.
async function fetchSession(baseUrl, headers, signal) {
  const url = `${baseUrl}/static/session/bootstrap.js?t=${Date.now()}`;
  const response = await fetch(url, { headers, signal });
  if (!response.ok) throw await errorFromResponse(response);
  const js = await response.text();
  const arrays = [...js.matchAll(/\[([0-9,]+)\]/g)]
    .map((match) => match[1].split(',').map(Number))
    .filter((array) => array.length && array.every(Number.isFinite));
  const half = Math.floor(arrays.length / 2);
  const values = {};
  for (let i = 0; i < half; i++) {
    const key = arrays[i].map((code) => String.fromCharCode(code)).join('');
    values[key] = arrays[half + i].map((code) => String.fromCharCode(code)).join('');
  }
  if (!values.tuskheader || !values.tuskkey) {
    throw new UpstreamError(502, 'Could not read the Tusk guest session from bootstrap.js', { network: true });
  }
  return { headerName: values.tuskheader, headerValue: values.tuskkey };
}

function authHeaders(session, config, { accept = 'application/json, text/plain, */*' } = {}) {
  return {
    'User-Agent': config.userAgent,
    [session.headerName]: session.headerValue,
    'Content-Type': 'application/json',
    'Origin': config.baseUrl,
    'Referer': `${config.baseUrl}/ai`,
    'Accept': accept,
    'Accept-Language': 'en-US,en;q=0.9',
    'Sec-Fetch-Site': 'same-origin',
    'Sec-Fetch-Mode': 'cors',
    'Sec-Fetch-Dest': 'empty',
  };
}

// Tusk's chat endpoint takes a single user message. Full OpenAI/Anthropic
// history is serialized into that message so clients keep their own context.
export function serializeMessages(messages) {
  const lines = [];
  for (const message of messages || []) {
    const role = message?.role === 'assistant' ? 'Assistant' : 'User';
    const parts = [];
    if (Array.isArray(message?.blocks)) {
      for (const block of message.blocks) {
        if (!block) continue;
        if (block.type === 'image') {
          parts.push('[image attached]');
          continue;
        }
        if (block.type !== 'text') continue;
        if (!WHITESPACE_ONLY.test(String(block.text ?? ''))) parts.push(String(block.text));
      }
    } else if (!WHITESPACE_ONLY.test(String(message?.content ?? ''))) {
      parts.push(String(message.content));
    }
    if (parts.length) lines.push(`${role}: ${parts.join('\n')}`);
  }
  return lines.join('\n\n');
}

export function parseTuskChunk(line) {
  const outer = JSON.parse(line);
  const events = [];
  let complete = false;
  let usage = null;
  let model = null;
  const add = (value) => {
    if (value == null) return;
    if (typeof value === 'string') events.push(value);
    else if (typeof value === 'object') events.push(value);
  };
  if (typeof outer.content === 'string') {
    const trimmed = outer.content.trim();
    if (trimmed) {
      try {
        const parsed = JSON.parse(trimmed);
        if (Array.isArray(parsed)) parsed.forEach(add);
        else add(parsed);
      } catch {
        events.push(outer.content);
      }
    }
  } else if (Array.isArray(outer.content)) {
    outer.content.forEach(add);
  }
  let text = '';
  for (const event of events) {
    if (typeof event === 'string') {
      text += event;
      continue;
    }
    if (typeof event.content === 'string') text += event.content;
    if (event.isComplete === true) complete = true;
    if (event.model || event.modelName) model = event.model || event.modelName;
    if (Number.isFinite(event.promptTokens) || Number.isFinite(event.completionTokens)) {
      usage = {
        prompt_tokens: Number(event.promptTokens || 0),
        completion_tokens: Number(event.completionTokens || 0),
      };
    }
  }
  return { outer, events, text, complete, usage, model };
}

export class TuskClient {
  constructor(config) {
    this.config = config;
  }

  async getModels(signal) {
    const timed = withTimeout(signal, this.config.timeoutMs);
    try {
      const session = await fetchSession(this.config.baseUrl, {
        'User-Agent': this.config.userAgent,
        'Accept': '*/*',
        'Sec-Fetch-Dest': 'script',
        'Sec-Fetch-Mode': 'no-cors',
        'Sec-Fetch-Site': 'same-origin',
        'Referer': `${this.config.baseUrl}/ai`,
      }, timed.signal);
      const response = await fetch(`${this.config.baseUrl}/api/v2/chat/providers`, {
        headers: authHeaders(session, this.config, { accept: 'application/json' }),
        signal: timed.signal,
      });
      if (!response.ok) throw await errorFromResponse(response);
      return await response.json();
    } finally {
      timed.clear();
    }
  }

  async chat(options) {
    const maxAttempts = Math.max(1, this.config.maxRetries + 1);
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      let started = false;
      const wrapped = {
        ...options,
        onDelta: (delta) => {
          started = true;
          options.onDelta?.(delta);
        },
      };
      try {
        return await this.chatOnce(wrapped);
      } catch (err) {
        const retryable = !started
          && err instanceof UpstreamError
          && (err.upstreamStatus === 417 || err.timeout || err.network);
        if (attempt + 1 >= maxAttempts || !retryable) throw err;
      }
    }
    throw new UpstreamError(502, 'Tusk chat failed after retrying', { network: true });
  }

  async chatOnce(options) {
    const timed = withTimeout(options.signal, this.config.timeoutMs);
    const session = await fetchSession(this.config.baseUrl, {
      'User-Agent': this.config.userAgent,
      'Accept': '*/*',
      'Sec-Fetch-Dest': 'script',
      'Sec-Fetch-Mode': 'no-cors',
      'Sec-Fetch-Site': 'same-origin',
      'Referer': `${this.config.baseUrl}/ai`,
    }, timed.signal);
    try {
      const content = serializeMessages(options.messages || []);
      const aiModelId = upstreamIdFor(options.model || 'brainiac');
      const conversationResponse = await fetch(`${this.config.baseUrl}/api/v2/chat/conversations`, {
        method: 'POST',
        headers: authHeaders(session, this.config),
        signal: timed.signal,
        body: JSON.stringify({
          role: 'user',
          content,
          aiModelId,
          chatAiModelType: 'text',
          projectId: null,
        }),
      });
      if (!conversationResponse.ok) throw await errorFromResponse(conversationResponse);
      const conversation = await conversationResponse.json();
      rotateSession(session, conversationResponse);

      const chatResponse = await fetch(`${this.config.baseUrl}/api/V2/Chat`, {
        method: 'POST',
        headers: authHeaders(session, this.config),
        signal: timed.signal,
        body: JSON.stringify({
          sessionId: conversation.sessionId,
          chatId: conversation.chatId,
          role: 'user',
          content,
          aiModelId,
          grokproOptions: null,
          voiceAndTone: null,
          askClarifyingQuestion: false,
          isWebSearchEnabled: false,
          isLocationEnabled: true,
          location: null,
          inputMode: 'text',
        }),
      });
      if (!chatResponse.ok) throw await errorFromResponse(chatResponse);
      rotateSession(session, chatResponse);

      const reader = chatResponse.body?.getReader?.();
      const decoder = new TextDecoder();
      let buffer = '';
      let text = '';
      let usage = null;
      let model = null;
      let complete = false;

      const handleLine = (rawLine) => {
        const line = rawLine.trim();
        if (!line) return;
        const parsed = parseTuskChunk(line);
        if (parsed.text) {
          text += parsed.text;
          options.onDelta?.(parsed.text);
        }
        if (parsed.usage) usage = parsed.usage;
        if (parsed.model) model = parsed.model;
        if (parsed.complete) complete = true;
      };

      if (reader) {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          let index;
          while ((index = buffer.indexOf('\n')) >= 0) {
            const line = buffer.slice(0, index);
            buffer = buffer.slice(index + 1);
            handleLine(line);
          }
        }
        buffer += decoder.decode();
      } else {
        const raw = await chatResponse.text();
        for (const line of raw.split('\n')) handleLine(line);
      }
      if (buffer.trim()) handleLine(buffer);

      return {
        text,
        images: [],
        citations: [],
        builtins: [],
        complete,
        model,
        usage,
      };
    } catch (err) {
      if (err?.name === 'AbortError' && timed.signal.aborted && !options.signal?.aborted) {
        throw new UpstreamError(0, 'Upstream timeout', { timeout: true });
      }
      throw err;
    } finally {
      timed.clear();
    }
  }
}
