import assert from 'node:assert/strict';
import test from 'node:test';
import { loadConfig } from '../src/config.js';
import { UpstreamError } from '../src/errors.js';
import { FALLBACK_MODELS } from '../src/models.js';
import { createApp } from '../src/server.js';

class FakeClient {
  constructor(handler) {
    this.handler = handler;
    this.calls = [];
    this.models = {
      models: FALLBACK_MODELS.map((m) => ({ ...m, entityHasAccess: true })),
    };
  }

  async getModels() {
    return this.models;
  }

  async chat(options) {
    this.calls.push(options);
    const out = await this.handler(options, this.calls.length - 1);
    return { text: '', images: [], citations: [], builtins: [], ...out };
  }
}

async function startHarness(t, handler, configOverrides = {}) {
  const config = {
    ...loadConfig({}),
    version: 'test',
    debug: false,
    apiKey: '',
    timeoutMs: 5000,
    ...configOverrides,
  };
  const client = new FakeClient(handler || (async () => ({ text: 'ok' })));
  const app = createApp({ config, client, silent: true });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await new Promise((resolve) => app.server.close(resolve));
  });
  const { port } = app.server.address();
  const base = `http://127.0.0.1:${port}`;
  return { base, client, app, config };
}

function jsonHeaders(extra = {}) {
  return { 'Content-Type': 'application/json', ...extra };
}

async function postJson(base, path, body, headers = {}) {
  return fetch(base + path, {
    method: 'POST',
    headers: jsonHeaders(headers),
    body: JSON.stringify(body),
  });
}

function parseOpenAiSse(text) {
  const out = [];
  for (const block of text.split('\n\n')) {
    const line = block.split('\n').find((l) => l.startsWith('data: '));
    if (!line) continue;
    const data = line.slice(6);
    if (data === '[DONE]') {
      out.push({ done: true });
      continue;
    }
    out.push(JSON.parse(data));
  }
  return out;
}

function parseAnthropicSse(text) {
  const out = [];
  for (const block of text.split('\n\n')) {
    const lines = block.split('\n');
    const eventLine = lines.find((l) => l.startsWith('event: '));
    const dataLine = lines.find((l) => l.startsWith('data: '));
    if (!eventLine || !dataLine) continue;
    out.push({ event: eventLine.slice(7), data: JSON.parse(dataLine.slice(6)) });
  }
  return out;
}

const WEATHER_TOOL = {
  type: 'function',
  function: {
    name: 'get_weather',
    description: 'Get the weather for a city',
    parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] },
  },
};
const WEATHER_CALL_TEXT = '{"tool_calls":[{"name":"get_weather","arguments":{"city":"Delhi"}}]}';

test('GET /health and /v1/models expose canonical models and aliases', async (t) => {
  const { base } = await startHarness(t);
  const health = await fetch(base + '/health');
  assert.equal(health.status, 200);
  const healthJson = await health.json();
  assert.equal(healthJson.status, 'ok');
  assert.equal(healthJson.endpoints.openai, '/v1/chat/completions');

  const resp = await fetch(base + '/v1/models');
  assert.equal(resp.status, 200);
  const json = await resp.json();
  assert.equal(json.object, 'list');
  const ids = json.data.map((m) => m.id);
  for (const id of ['brainiac', 'tusk', 'free', 'qwen/qwen4-35b-a3b']) {
    assert.ok(ids.includes(id), `missing alias ${id}`);
  }
  assert.equal(json.data[0].guest_access, true);

  const single = await fetch(base + '/v1/models/tusk');
  assert.equal(single.status, 200);
  const one = await single.json();
  assert.equal(one.id, 'tusk');
  assert.equal(one.root, 'brainiac');
});

test('OpenAI non-streaming folds system prompt and returns chat.completion', async (t) => {
  const { base, client } = await startHarness(t, async () => ({ text: 'pong' }));
  const resp = await postJson(base, '/v1/chat/completions', {
    model: 'gpt',
    messages: [
      { role: 'system', content: 'Be brief.' },
      { role: 'user', content: 'Ping?' },
    ],
  });
  assert.equal(resp.status, 200);
  const json = await resp.json();
  assert.equal(json.object, 'chat.completion');
  assert.match(json.id, /^chatcmpl/);
  assert.equal(json.model, 'gpt');
  assert.equal(json.choices[0].finish_reason, 'stop');
  assert.equal(json.choices[0].message.role, 'assistant');
  assert.equal(json.choices[0].message.content, 'pong');
  assert.ok(json.usage.prompt_tokens > 0);
  assert.ok(json.usage.completion_tokens > 0);
  assert.equal(json.usage.total_tokens, json.usage.prompt_tokens + json.usage.completion_tokens);

  assert.equal(client.calls.length, 1);
  const call = client.calls[0];
  assert.equal(call.model, 'brainiac');
  assert.equal(call.canUseTools, true);
  assert.equal(call.reasoningEffort, 'none');
  assert.equal(call.messages[0].role, 'user');
  assert.equal(call.messages[0].blocks[0].text, 'Be brief.\n\nPing?');
});

test('OpenAI streaming emits deltas, usage chunk, and [DONE]', async (t) => {
  const { base } = await startHarness(t, async (opts) => {
    opts.onDelta('Hel');
    opts.onDelta('lo');
    return { text: 'Hello' };
  });
  const resp = await postJson(base, '/v1/chat/completions', {
    model: 'gpt-6',
    stream: true,
    stream_options: { include_usage: true },
    messages: [{ role: 'user', content: 'Say hello' }],
  });
  assert.equal(resp.status, 200);
  assert.match(resp.headers.get('content-type'), /text\/event-stream/);
  const events = parseOpenAiSse(await resp.text());
  const chunks = events.filter((e) => !e.done);
  assert.equal(chunks[0].choices[0].delta.role, 'assistant');
  const text = chunks.map((c) => c.choices[0]?.delta?.content || '').join('');
  assert.equal(text, 'Hello');
  assert.equal(chunks.find((c) => c.choices[0]?.finish_reason === 'stop').choices[0].finish_reason, 'stop');
  const usageChunk = chunks.find((c) => c.usage);
  assert.ok(usageChunk);
  assert.equal(usageChunk.choices.length, 0);
  assert.equal(events[events.length - 1].done, true);
});

test('OpenAI tool calling: emulates contract, parses call, streams tool_calls', async (t) => {
  const { base, client } = await startHarness(t, async () => ({ text: WEATHER_CALL_TEXT }));
  const body = {
    model: 'brainiac',
    messages: [{ role: 'user', content: "What's the weather in Delhi?" }],
    tools: [WEATHER_TOOL],
    tool_choice: 'auto',
  };
  const resp = await postJson(base, '/v1/chat/completions', body);
  assert.equal(resp.status, 200);
  const json = await resp.json();
  assert.equal(json.choices[0].finish_reason, 'tool_calls');
  assert.equal(json.choices[0].message.content, null);
  const call = json.choices[0].message.tool_calls[0];
  assert.match(call.id, /^call_/);
  assert.equal(call.type, 'function');
  assert.equal(call.function.name, 'get_weather');
  assert.deepEqual(JSON.parse(call.function.arguments), { city: 'Delhi' });

  const upstreamCall = client.calls[0];
  assert.equal(upstreamCall.canUseTools, false);
  const firstText = upstreamCall.messages[0].blocks[0].text;
  assert.match(firstText, /Function-calling protocol/);
  assert.match(firstText, /get_weather: Get the weather for a city/);
  assert.match(firstText, /What's the weather in Delhi\?/);
  const lastBlocks = upstreamCall.messages[upstreamCall.messages.length - 1].blocks;
  assert.match(lastBlocks[lastBlocks.length - 1].text, /Function-calling protocol/);

  // Streaming tool call
  const streamResp = await postJson(base, '/v1/chat/completions', { ...body, stream: true });
  assert.equal(streamResp.status, 200);
  const events = parseOpenAiSse(await streamResp.text());
  const chunks = events.filter((e) => !e.done);
  const toolChunk = chunks.find((c) => c.choices[0]?.delta?.tool_calls);
  assert.ok(toolChunk);
  const tc = toolChunk.choices[0].delta.tool_calls[0];
  assert.equal(tc.index, 0);
  assert.equal(tc.function.name, 'get_weather');
  assert.deepEqual(JSON.parse(tc.function.arguments), { city: 'Delhi' });
  assert.equal(chunks.some((c) => c.choices[0]?.finish_reason === 'tool_calls'), true);
  assert.equal(events[events.length - 1].done, true);
});

test('OpenAI tool history conversion: assistant tool_calls and tool results', async (t) => {
  const { base, client } = await startHarness(t, async () => ({ text: 'It is sunny in Delhi.' }));
  const resp = await postJson(base, '/v1/chat/completions', {
    model: 'brainiac',
    messages: [
      { role: 'user', content: 'Weather in Delhi?' },
      {
        role: 'assistant',
        content: null,
        tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'get_weather', arguments: '{"city":"Delhi"}' } }],
      },
      { role: 'tool', tool_call_id: 'call_1', content: '31C sunny' },
    ],
    tools: [WEATHER_TOOL],
  });
  assert.equal(resp.status, 200);
  const json = await resp.json();
  assert.equal(json.choices[0].finish_reason, 'stop');
  assert.equal(json.choices[0].message.content, 'It is sunny in Delhi.');
  const msgs = client.calls[0].messages;
  const assistant = msgs.find((m) => m.role === 'assistant');
  assert.equal(assistant.content, '[Called tool get_weather with arguments {"city":"Delhi"}]');
  const toolMsg = msgs[msgs.length - 1];
  assert.equal(toolMsg.role, 'user');
  assert.ok(toolMsg.blocks[0].text.startsWith('Tool result for call call_1: 31C sunny\n\n[Function-calling protocol:'));
});

test('tool nudge retries on refusals and built-in tool hijacks', async (t) => {
  const { base, client } = await startHarness(t, async (opts, index) => {
    if (index === 0) return { text: "I can't access that information." };
    return { text: WEATHER_CALL_TEXT };
  });
  const resp = await postJson(base, '/v1/chat/completions', {
    model: 'brainiac',
    messages: [{ role: 'user', content: 'Weather in Delhi?' }],
    tools: [WEATHER_TOOL],
  });
  assert.equal(resp.status, 200);
  const json = await resp.json();
  assert.equal(json.choices[0].finish_reason, 'tool_calls');
  assert.equal(client.calls.length, 2);
  const retryBlocks = client.calls[1].messages.at(-1).blocks;
  assert.match(retryBlocks[retryBlocks.length - 1].text, /This is a function-calling protocol/);
  // Retry appends to the existing last user message rather than adding a second user turn.
  assert.equal(client.calls[1].messages.filter((m) => m.role === 'user').length, 1);

  const { base: base2, client: client2 } = await startHarness(t, async (opts, index) => {
    if (index === 0) {
      return {
        text: 'Searching <citation>x</citation>',
        citations: [{ url: 'https://example.com', title: 'Example' }],
        builtins: ['WebSearch'],
      };
    }
    return { text: WEATHER_CALL_TEXT };
  });
  const resp2 = await postJson(base2, '/v1/chat/completions', {
    model: 'brainiac',
    messages: [{ role: 'user', content: 'Weather in Delhi?' }],
    tools: [WEATHER_TOOL],
  });
  assert.equal(resp2.status, 200);
  const json2 = await resp2.json();
  assert.equal(json2.choices[0].finish_reason, 'tool_calls');
  assert.equal(client2.calls.length, 2);
});

test('tool_choice required retries three times then returns plain text', async (t) => {
  const { base, client } = await startHarness(t, async () => ({ text: 'No tool used.' }));
  const resp = await postJson(base, '/v1/chat/completions', {
    model: 'brainiac',
    messages: [{ role: 'user', content: 'Weather?' }],
    tools: [WEATHER_TOOL],
    tool_choice: 'required',
  });
  assert.equal(resp.status, 200);
  const json = await resp.json();
  assert.equal(client.calls.length, 3);
  assert.equal(json.choices[0].finish_reason, 'stop');
  assert.equal(json.choices[0].message.content, 'No tool used.');
});

test('OpenAI accepts data-URI images and rejects unsupported parts', async (t) => {
  const { base, client } = await startHarness(t, async () => ({ text: 'A cat.' }));
  const img = 'data:image/png;base64,iVBORw0KGgo=';
  const resp = await postJson(base, '/v1/chat/completions', {
    model: 'brainiac',
    messages: [{
      role: 'user',
      content: [{ type: 'text', text: 'What is this?' }, { type: 'image_url', image_url: { url: img } }],
    }],
  });
  assert.equal(resp.status, 200);
  const blocks = client.calls[0].messages[0].blocks;
  assert.deepEqual(blocks, [
    { type: 'text', text: 'What is this?' },
    { type: 'image', mimeType: 'image/png', image: img },
  ]);

  const bad = await postJson(base, '/v1/chat/completions', {
    model: 'brainiac',
    messages: [{ role: 'user', content: [{ type: 'input_audio', input_audio: {} }] }],
  });
  assert.equal(bad.status, 400);
  assert.match((await bad.json()).error.message, /Unsupported content part/);
});

test('Anthropic non-streaming maps Claude names, system, tools, and images', async (t) => {
  const { base, client } = await startHarness(t, async () => ({ text: 'Done.' }));
  const resp = await postJson(base, '/v1/messages', {
    model: 'brainiac',
    max_tokens: 256,
    system: 'You are helpful.',
    messages: [
      {
        role: 'user',
        content: [
          { type: 'text', text: 'Look' },
          { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'iVBORw0KGgo=' } },
        ],
      },
      {
        role: 'assistant',
        content: [
          { type: 'text', text: 'Calling tool.' },
          { type: 'tool_use', id: 'toolu_1', name: 'get_weather', input: { city: 'Delhi' } },
        ],
      },
      {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: '31C sunny' }],
      },
    ],
    tools: [{ name: 'get_weather', description: 'Weather', input_schema: { type: 'object', properties: { city: { type: 'string' } } } }],
  });
  assert.equal(resp.status, 200);
  const json = await resp.json();
  assert.match(json.id, /^msg_/);
  assert.equal(json.type, 'message');
  assert.equal(json.role, 'assistant');
  assert.equal(json.model, 'brainiac');
  assert.equal(json.content[0].type, 'text');
  assert.equal(json.content[0].text, 'Done.');
  assert.equal(json.stop_reason, 'end_turn');
  assert.ok(json.usage.input_tokens > 0);
  assert.ok(json.usage.output_tokens > 0);

  const call = client.calls[0];
  assert.equal(call.model, 'brainiac');
  assert.equal(call.canUseTools, false);
  assert.match(call.messages[0].blocks[0].text, /^You are helpful\.\n\nFunction-calling protocol/);
  assert.match(call.messages[0].blocks[0].text, /Look/);
  assert.deepEqual(call.messages[0].blocks[1], { type: 'image', mimeType: 'image/png', image: 'data:image/png;base64,iVBORw0KGgo=' });
  assert.match(call.messages[1].content, /Calling tool\.\n\[Called tool get_weather with arguments \{"city":"Delhi"\}\]/);
  assert.match(call.messages[2].blocks[0].text, /Tool result for call toolu_1: 31C sunny/);
});

test('Anthropic streaming text event sequence', async (t) => {
  const { base } = await startHarness(t, async (opts) => {
    opts.onDelta('Hi ');
    opts.onDelta('there');
    return { text: 'Hi there' };
  });
  const resp = await postJson(base, '/v1/messages', {
    model: 'brainiac',
    max_tokens: 100,
    stream: true,
    messages: [{ role: 'user', content: 'Say hi' }],
  });
  assert.equal(resp.status, 200);
  const events = parseAnthropicSse(await resp.text());
  assert.deepEqual(events.map((e) => e.event), [
    'message_start',
    'content_block_start',
    'content_block_delta',
    'content_block_delta',
    'content_block_stop',
    'message_delta',
    'message_stop',
  ]);
  assert.equal(events[0].data.message.role, 'assistant');
  assert.equal(events[0].data.message.model, 'brainiac');
  assert.equal(events[2].data.delta.text + events[3].data.delta.text, 'Hi there');
  assert.equal(events[5].data.delta.stop_reason, 'end_turn');
  assert.ok(events[5].data.usage.output_tokens > 0);
});

test('Anthropic tool_use non-streaming and streaming, and tool_result history', async (t) => {
  const { base, client } = await startHarness(t, async () => ({ text: WEATHER_CALL_TEXT }));
  const tool = { name: 'get_weather', description: 'Get weather', input_schema: { type: 'object', properties: { city: { type: 'string' } } } };
  const body = {
    model: 'brainiac',
    max_tokens: 200,
    messages: [{ role: 'user', content: 'Weather in Delhi?' }],
    tools: [tool],
  };

  const resp = await postJson(base, '/v1/messages', body);
  assert.equal(resp.status, 200);
  const json = await resp.json();
  assert.equal(json.stop_reason, 'tool_use');
  assert.equal(json.content[0].type, 'tool_use');
  assert.match(json.content[0].id, /^toolu_/);
  assert.equal(json.content[0].name, 'get_weather');
  assert.deepEqual(json.content[0].input, { city: 'Delhi' });

  const streamResp = await postJson(base, '/v1/messages', { ...body, stream: true });
  assert.equal(streamResp.status, 200);
  const events = parseAnthropicSse(await streamResp.text());
  const names = events.map((e) => e.event);
  assert.deepEqual(names, [
    'message_start',
    'content_block_start',
    'content_block_delta',
    'content_block_stop',
    'message_delta',
    'message_stop',
  ]);
  const startBlock = events[1].data.content_block;
  assert.equal(startBlock.type, 'tool_use');
  assert.equal(startBlock.name, 'get_weather');
  const partial = JSON.parse(events[2].data.delta.partial_json);
  assert.deepEqual(partial, { city: 'Delhi' });
  assert.equal(events[4].data.delta.stop_reason, 'tool_use');

  // Follow-up turn: Claude Code sends the tool_result back.
  const { base: base2, client: client2 } = await startHarness(t, async () => ({ text: 'Sunny, 31C.' }));
  const follow = await postJson(base2, '/v1/messages', {
    model: 'brainiac',
    max_tokens: 200,
    messages: [
      { role: 'user', content: 'Weather in Delhi?' },
      { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_abc', name: 'get_weather', input: { city: 'Delhi' } }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_abc', content: [{ type: 'text', text: '31C sunny' }] }] },
    ],
    tools: [tool],
  });
  assert.equal(follow.status, 200);
  const followJson = await follow.json();
  assert.equal(followJson.content[0].text, 'Sunny, 31C.');
  const msgs = client2.calls[0].messages;
  assert.match(msgs[1].content, /\[Called tool get_weather with arguments \{"city":"Delhi"\}\]/);
  assert.match(msgs[2].blocks[0].text, /Tool result for call toolu_abc: 31C sunny/);
  assert.ok(client.calls.length >= 2);
});

test('Anthropic count_tokens returns input_tokens', async (t) => {
  const { base } = await startHarness(t);
  const resp = await postJson(base, '/v1/messages/count_tokens?beta=true', {
    model: 'brainiac',
    system: 'Be concise.',
    messages: [{ role: 'user', content: 'Hello there, how are you doing today?' }],
    tools: [WEATHER_TOOL],
  });
  assert.equal(resp.status, 200);
  const json = await resp.json();
  assert.ok(Number.isInteger(json.input_tokens) && json.input_tokens > 0);
  assert.deepEqual(Object.keys(json), ['input_tokens']);
});

test('OpenAI error envelopes and upstream error mapping', async (t) => {
  const { base } = await startHarness(t, async (opts) => {
    const last = opts.messages.at(-1);
    const text = last?.blocks?.map((b) => b.text).join('') || '';
    if (text.includes('TRIGGER_429')) throw new UpstreamError(429, 'rate limited');
    if (text.includes('TRIGGER_418')) throw new UpstreamError(418, 'challenge failed');
    if (text.includes('TRIGGER_403')) throw new UpstreamError(403, 'Sign up for a free account to use this model.');
    if (text.includes('TRIGGER_NET')) throw new UpstreamError(0, 'Network error: ECONNRESET', { network: true });
    return { text: 'fine' };
  });

  const unknown = await postJson(base, '/v1/chat/completions', { model: 'nope', messages: [{ role: 'user', content: 'hi' }] });
  assert.equal(unknown.status, 400);
  const unknownJson = await unknown.json();
  assert.equal(unknownJson.error.type, 'invalid_request_error');
  assert.equal(unknownJson.error.code, 'model_not_found');
  assert.equal(unknownJson.error.param, 'model');

  const forbidden = await postJson(base, '/v1/chat/completions', { model: 'brainiac', messages: [{ role: 'user', content: 'TRIGGER_403' }] });
  assert.equal(forbidden.status, 403);
  assert.equal((await forbidden.json()).error.code, 'upstream_forbidden');

  const noMessages = await postJson(base, '/v1/chat/completions', { model: 'brainiac', messages: [] });
  assert.equal(noMessages.status, 400);

  const badTool = await postJson(base, '/v1/chat/completions', {
    model: 'brainiac',
    messages: [{ role: 'user', content: 'hi' }],
    tools: [{ type: 'function', function: { name: 'bad name' } }],
  });
  assert.equal(badTool.status, 400);

  const badJson = await fetch(base + '/v1/chat/completions', { method: 'POST', headers: jsonHeaders(), body: '{oops' });
  assert.equal(badJson.status, 400);
  assert.equal((await badJson.json()).error.code, null);

  const r429 = await postJson(base, '/v1/chat/completions', { model: 'brainiac', messages: [{ role: 'user', content: 'TRIGGER_429' }] });
  assert.equal(r429.status, 429);
  const retryAfter = Number(r429.headers.get('retry-after'));
  assert.ok(Number.isInteger(retryAfter) && retryAfter > 0);
  const j429 = await r429.json();
  assert.equal(j429.error.type, 'rate_limit_error');
  assert.equal(j429.error.code, 'rate_limit_exceeded');
  assert.match(j429.error.message, /rate limit/i);

  const r418 = await postJson(base, '/v1/chat/completions', { model: 'brainiac', messages: [{ role: 'user', content: 'TRIGGER_418' }] });
  assert.equal(r418.status, 502);
  assert.equal((await r418.json()).error.code, 'session_failed');

  const r417 = await postJson(base, '/v1/chat/completions', { model: 'brainiac', messages: [{ role: 'user', content: 'TRIGGER_418' }] });
  assert.equal(r417.status, 502);

  const rNet = await postJson(base, '/v1/chat/completions', { model: 'brainiac', messages: [{ role: 'user', content: 'TRIGGER_NET' }] });
  assert.equal(rNet.status, 502);
  assert.equal((await rNet.json()).error.code, 'upstream_unreachable');

  const notFound = await fetch(base + '/nope');
  assert.equal(notFound.status, 404);
  assert.equal((await notFound.json()).error.code, 'not_found');
});

test('Anthropic error envelopes for validation and upstream failures', async (t) => {
  const { base } = await startHarness(t, async (opts) => {
    const text = opts.messages.at(-1)?.blocks?.map((b) => b.text).join('') || '';
    if (text.includes('TRIGGER_429')) throw new UpstreamError(429, 'rate limited');
    if (text.includes('TRIGGER_400')) throw new UpstreamError(400, 'bad', { body: 'ERR_BAD_REQUEST' });
    return { text: 'ok' };
  });

  const noMessages = await postJson(base, '/v1/messages', { model: 'brainiac', max_tokens: 10, messages: [] });
  assert.equal(noMessages.status, 400);
  const body = await noMessages.json();
  assert.equal(body.type, 'error');
  assert.equal(body.error.type, 'invalid_request_error');
  assert.match(body.error.message, /non-empty array/);

  const badMax = await postJson(base, '/v1/messages', { model: 'brainiac', max_tokens: 0, messages: [{ role: 'user', content: 'hi' }] });
  assert.equal(badMax.status, 400);

  const r429 = await postJson(base, '/v1/messages', {
    model: 'brainiac',
    max_tokens: 10,
    messages: [{ role: 'user', content: 'TRIGGER_429' }],
  });
  assert.equal(r429.status, 429);
  assert.ok(Number(r429.headers.get('retry-after')) > 0);
  const j429 = await r429.json();
  assert.equal(j429.type, 'error');
  assert.equal(j429.error.type, 'rate_limit_error');

  const r400 = await postJson(base, '/v1/messages', {
    model: 'brainiac',
    max_tokens: 10,
    messages: [{ role: 'user', content: 'TRIGGER_400' }],
  });
  assert.equal(r400.status, 400);
  const j400 = await r400.json();
  assert.equal(j400.error.type, 'invalid_request_error');
  assert.match(j400.error.message, /ERR_BAD_REQUEST/);
});

test('Anthropic tool_choice any/forced validation and forced nudge', async (t) => {
  const { base, client } = await startHarness(t, async () => ({ text: WEATHER_CALL_TEXT }));
  const tool = { name: 'get_weather', description: 'Weather', input_schema: { type: 'object', properties: { city: { type: 'string' } } } };
  const forced = await postJson(base, '/v1/messages', {
    model: 'brainiac',
    max_tokens: 100,
    messages: [{ role: 'user', content: 'Weather?' }],
    tools: [tool],
    tool_choice: { type: 'tool', name: 'get_weather', disable_parallel_tool_use: true },
  });
  assert.equal(forced.status, 200);
  assert.equal((await forced.json()).stop_reason, 'tool_use');
  assert.match(client.calls[0].messages[0].blocks[0].text, /MUST call the tool named "get_weather"/);

  const unknownTool = await postJson(base, '/v1/messages', {
    model: 'brainiac',
    max_tokens: 100,
    messages: [{ role: 'user', content: 'Weather?' }],
    tools: [tool],
    tool_choice: { type: 'tool', name: 'nope' },
  });
  assert.equal(unknownTool.status, 400);

  const anyNoTools = await postJson(base, '/v1/messages', {
    model: 'brainiac',
    max_tokens: 100,
    messages: [{ role: 'user', content: 'Weather?' }],
    tool_choice: { type: 'any' },
  });
  assert.equal(anyNoTools.status, 400);
});

test('optional API key protects /v1 endpoints but not /health', async (t) => {
  const { base } = await startHarness(t, async () => ({ text: 'secret ok' }), { apiKey: 'test-key-123' });

  const health = await fetch(base + '/health');
  assert.equal(health.status, 200);

  const noKey = await fetch(base + '/v1/models');
  assert.equal(noKey.status, 401);
  const noKeyJson = await noKey.json();
  assert.equal(noKeyJson.error.type, 'authentication_error');

  const wrong = await fetch(base + '/v1/models', { headers: { Authorization: 'Bearer wrong' } });
  assert.equal(wrong.status, 401);

  const ok = await fetch(base + '/v1/models', { headers: { Authorization: 'Bearer test-key-123' } });
  assert.equal(ok.status, 200);

  const chat = await postJson(base, '/v1/chat/completions', {
    model: 'brainiac',
    messages: [{ role: 'user', content: 'hi' }],
  }, { Authorization: 'Bearer test-key-123' });
  assert.equal(chat.status, 200);
  assert.equal((await chat.json()).choices[0].message.content, 'secret ok');

  const anth = await postJson(base, '/v1/messages', {
    model: 'brainiac',
    max_tokens: 10,
    messages: [{ role: 'user', content: 'hi' }],
  }, { 'x-api-key': 'test-key-123' });
  assert.equal(anth.status, 200);
  assert.equal((await anth.json()).content[0].text, 'secret ok');

  const anthNoKey = await postJson(base, '/v1/messages', {
    model: 'brainiac',
    max_tokens: 10,
    messages: [{ role: 'user', content: 'hi' }],
  });
  assert.equal(anthNoKey.status, 401);
  const anthNoKeyJson = await anthNoKey.json();
  assert.equal(anthNoKeyJson.type, 'error');
  assert.equal(anthNoKeyJson.error.type, 'authentication_error');
});

test('mid-stream upstream error becomes an SSE error event', async (t) => {
  const { base } = await startHarness(t, async (opts) => {
    opts.onDelta('partial');
    throw new UpstreamError(502, 'Upstream died');
  });
  const resp = await postJson(base, '/v1/chat/completions', {
    model: 'brainiac',
    stream: true,
    messages: [{ role: 'user', content: 'hi' }],
  });
  assert.equal(resp.status, 200);
  const events = parseOpenAiSse(await resp.text());
  assert.equal(events[0].choices[0].delta.content, '');
  assert.equal(events[1].choices[0].delta.content, 'partial');
  assert.ok(events.some((e) => e.error?.code === 'upstream_error'));
  assert.equal(events[events.length - 1].done, true);

  const { base: aBase } = await startHarness(t, async (opts) => {
    opts.onDelta('partial');
    throw new UpstreamError(502, 'Upstream died');
  });
  const aResp = await postJson(aBase, '/v1/messages', {
    model: 'brainiac',
    max_tokens: 10,
    stream: true,
    messages: [{ role: 'user', content: 'hi' }],
  });
  assert.equal(aResp.status, 200);
  const aEvents = parseAnthropicSse(await aResp.text());
  const last = aEvents[aEvents.length - 1];
  assert.equal(last.event, 'error');
  assert.equal(last.data.type, 'error');
  assert.equal(last.data.error.type, 'api_error');
});

test('stream=true upstream failure before first byte returns normal JSON error', async (t) => {
  const { base } = await startHarness(t, async () => {
    throw new UpstreamError(429, 'rate limited');
  });
  const resp = await postJson(base, '/v1/chat/completions', {
    model: 'brainiac',
    stream: true,
    messages: [{ role: 'user', content: 'hi' }],
  });
  assert.equal(resp.status, 429);
  assert.equal((await resp.json()).error.code, 'rate_limit_exceeded');
});
