import assert from 'node:assert/strict';
import test from 'node:test';
import { TuskClient, parseTuskChunk, serializeMessages } from '../src/tusk/client.js';

function bootstrapJs(header, key) {
  const encode = (s) => [...s].map((c) => c.charCodeAt(0));
  return `var x=[[${encode('tuskheader')}],[${encode('tuskkey')}],[${encode('pfx')}],[${encode(header)}],[${encode(key)}],[${encode('x-sid-')}]]`;
}

test('serializeMessages keeps roles and turns images into placeholders', () => {
  const text = serializeMessages([
    { role: 'user', blocks: [{ type: 'text', text: 'Hello' }] },
    { role: 'assistant', content: 'Hi' },
    { role: 'user', blocks: [{ type: 'text', text: '' }, { type: 'image', mimeType: 'image/png' }] },
  ]);
  assert.match(text, /^User: Hello/);
  assert.match(text, /Assistant: Hi/);
  assert.match(text, /\[image attached\]/);
});

test('parseTuskChunk reads deltas, completion and usage', () => {
  const first = parseTuskChunk(JSON.stringify({
    role: 'assistant',
    content: JSON.stringify({ isComplete: false, model: 'qwen/qwen4-35b-a3b', content: 'PONG' }),
  }));
  assert.equal(first.text, 'PONG');
  assert.equal(first.complete, false);
  assert.equal(first.model, 'qwen/qwen4-35b-a3b');

  const final = parseTuskChunk(JSON.stringify({
    role: 'assistant',
    content: JSON.stringify({ isComplete: true, promptTokens: 10, completionTokens: 2, content: '' }),
  }));
  assert.equal(final.complete, true);
  assert.deepEqual(final.usage, { prompt_tokens: 10, completion_tokens: 2 });
});

test('TuskClient rotates the guest header between conversation and chat', async () => {
  const bootHeader = 'x-sid-boot';
  const bootKey = 'boot-key';
  const rotatedHeader = 'x-sid-next';
  const rotatedKey = 'next-key';
  const seen = [];
  const oldFetch = globalThis.fetch;
  globalThis.fetch = async (url, options) => {
    const asString = String(url);
    if (asString.includes('/static/session/bootstrap.js')) {
      seen.push(['bootstrap', options.headers?.[bootHeader]]);
      return new Response(bootstrapJs(bootHeader, bootKey), { status: 200 });
    }
    if (asString.endsWith('/api/v2/chat/conversations')) {
      seen.push(['conversation', options.headers?.[bootHeader], options.headers?.[rotatedHeader]]);
      const headers = new Headers({ [rotatedHeader]: rotatedKey });
      return new Response(JSON.stringify({ chatId: 'chat-1', sessionId: 'session-1' }), { status: 200, headers });
    }
    if (asString.endsWith('/api/V2/Chat')) {
      seen.push(['chat', options.headers?.[bootHeader], options.headers?.[rotatedHeader]]);
      const body = [
        JSON.stringify({ content: JSON.stringify({ isComplete: false, content: 'PO' }) }),
        JSON.stringify({ content: JSON.stringify({ isComplete: false, content: 'NG' }) }),
        JSON.stringify({ content: JSON.stringify({ isComplete: true, promptTokens: 5, completionTokens: 1 }) }),
      ].join('\n');
      return new Response(body, { status: 200, headers: { 'Content-Type': 'application/x-ndjson' } });
    }
    throw new Error(`Unexpected URL ${asString}`);
  };
  try {
    const client = new TuskClient({ baseUrl: 'https://example.test', userAgent: 'test', timeoutMs: 5000, maxRetries: 0 });
    const deltas = [];
    const result = await client.chat({
      model: 'brainiac',
      messages: [{ role: 'user', blocks: [{ type: 'text', text: 'Say PONG' }] }],
      onDelta: (d) => deltas.push(d),
    });
    assert.equal(result.text, 'PONG');
    assert.equal(result.complete, true);
    assert.deepEqual(deltas, ['PO', 'NG']);
    assert.deepEqual(seen, [
      ['bootstrap', undefined],
      ['conversation', bootKey, undefined],
      ['chat', undefined, rotatedKey],
    ]);
  } finally {
    globalThis.fetch = oldFetch;
  }
});
