import assert from 'node:assert/strict';
import test from 'node:test';
import { FALLBACK_MODELS, effortForModel, modelEntries, resolveModelId } from '../src/models.js';
import {
  builtinHijack,
  extractToolJson,
  looksLikeRefusal,
  normalizeTool,
  parseToolCalls,
  serializeToolCalls,
  stripBuiltinArtifacts,
  toolInstructions,
  toolReminder,
  toolRetryNudge,
  validateUniqueTools,
} from '../src/tools.js';
import { estimateTokens, contentToText, dataUriToImageBlock } from '../src/util.js';

const tools = [
  normalizeTool({ name: 'get_weather', description: 'Weather for a city', parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] } }),
  normalizeTool({ name: 'read_file', description: 'Read a file', parameters: { type: 'object', properties: { path: { type: 'string' } } } }),
];

test('normalizeTool validates names and defaults parameters', () => {
  assert.deepEqual(normalizeTool({ name: 'ping' }).parameters, { type: 'object', properties: {} });
  assert.throws(() => normalizeTool({ name: 'bad name' }), /Invalid tool name/);
  assert.throws(() => normalizeTool({ name: '' }), /Invalid tool name/);
  assert.throws(() => normalizeTool({ name: 'ok', parameters: [] }), /JSON schema/);
  assert.throws(() => normalizeTool(null), /must be objects/);
  assert.throws(() => validateUniqueTools([tools[0], { ...tools[0] }]), /Duplicate tool name/);
  assert.deepEqual(normalizeTool({ name: 'x', input_schema: { type: 'object' } }).parameters, { type: 'object' });
});

test('tool instructions include schema, contract, and forced mode', () => {
  const text = toolInstructions(tools, 'auto');
  assert.match(text, /get_weather: Weather for a city/);
  assert.match(text, /"city":\{"type":"string"\}/);
  assert.ok(text.includes('{"tool_calls": [{"name": "<tool name>", "arguments": {<arguments object>}}]}'));
  assert.match(toolInstructions(tools, 'required'), /MUST call at least one tool/);
  assert.match(toolInstructions(tools, 'forced', 'read_file'), /MUST call the tool named "read_file"/);
  assert.match(toolReminder('forced', 'read_file'), /You MUST call read_file/);
  assert.match(toolRetryNudge('required'), /MUST call at least one listed tool/);
  assert.match(toolRetryNudge('auto'), /If truly no listed tool covers the request/);
});

test('extractToolJson finds balanced JSON objects and arrays', () => {
  assert.equal(extractToolJson('  {"tool_calls": []}  '), '{"tool_calls": []}');
  assert.equal(
    extractToolJson('```json\n{"tool_calls":[{"name":"get_weather","arguments":{"city":"Delhi"}}]}\n```'),
    '{"tool_calls":[{"name":"get_weather","arguments":{"city":"Delhi"}}]}',
  );
  assert.equal(extractToolJson('prefix {"name":"x","arguments":{"s":"} not end"}} suffix'), '{"name":"x","arguments":{"s":"} not end"}}');
  assert.equal(extractToolJson('just plain text'), '');
  assert.equal(extractToolJson('{broken'), '');
});

test('parseToolCalls parses contract shapes', () => {
  const [one, two] = parseToolCalls(
    '{"tool_calls":[{"name":"get_weather","arguments":{"city":"Delhi"}},{"name":"read_file","arguments":"{\\"path\\":\\"a.txt\\"}"}]}',
    tools,
  );
  assert.equal(one.name, 'get_weather');
  assert.deepEqual(one.arguments, { city: 'Delhi' });
  assert.equal(one.argumentsJson, '{"city":"Delhi"}');
  assert.match(one.id, /^call_/);
  assert.deepEqual(two.arguments, { path: 'a.txt' });

  // Wrapped in prose / code fence
  const fenced = parseToolCalls('Sure!\n```json\n{"tool_calls":[{"name":"read_file","arguments":{"path":"x"}}]}\n```', tools);
  assert.equal(fenced[0].name, 'read_file');

  // Double-encoded arguments
  const doubleEncoded = parseToolCalls('{"tool_calls":[{"name":"read_file","arguments":"\\"{\\\\\\"path\\\\\\":\\\\\\"y\\\\\\"}\\""}]}', tools);
  assert.equal(doubleEncoded[0].name, 'read_file');

  // Single call shorthand and array shorthand
  assert.equal(parseToolCalls('{"name":"get_weather","arguments":{"city":"Goa"}}', tools)[0].arguments.city, 'Goa');
  assert.equal(parseToolCalls('[{"name":"read_file","input":{"path":"z"}}]', tools)[0].arguments.path, 'z');

  // OpenAI function wrapper inside tool_calls is accepted too
  const wrapped = parseToolCalls('{"tool_calls":[{"type":"function","function":{"name":"read_file","arguments":"{\\"path\\":\\"q\\"}"}}]}', tools);
  assert.deepEqual(wrapped[0].arguments, { path: 'q' });
});

test('parseToolCalls returns null for non-contract or unknown tools', () => {
  assert.equal(parseToolCalls('The weather is nice.', tools), null);
  assert.equal(parseToolCalls('', tools), null);
  assert.equal(parseToolCalls('{"tool_calls":[]}', tools), null);
  assert.equal(parseToolCalls('{"tool_calls":[{"name":"delete_everything","arguments":{}}]}', tools), null);
  assert.equal(parseToolCalls('{not json}', tools), null);
  assert.equal(parseToolCalls('{"name":"get_weather","arguments":"plain string"}', tools)[0].arguments.value, 'plain string');
});

test('serializeToolCalls renders calls for conversation history', () => {
  assert.equal(
    serializeToolCalls([{ name: 'read_file', argumentsJson: '{"path":"a"}' }, { name: 'get_weather', argumentsJson: '{"city":"Pune"}' }]),
    '[Called tool read_file with arguments {"path":"a"}]\n[Called tool get_weather with arguments {"city":"Pune"}]',
  );
});

test('refusal and builtin hijack detection', () => {
  assert.equal(looksLikeRefusal("I can't access your files."), true);
  assert.equal(looksLikeRefusal('The file you asked about is not available in this chat.'), true);
  assert.equal(looksLikeRefusal('The answer is 42.'), false);
  assert.equal(looksLikeRefusal(''), false);
  assert.equal(builtinHijack({ text: 'x', citations: [{ url: 'https://example.com' }] }), true);
  assert.equal(builtinHijack({ text: 'x', images: ['abc'] }), true);
  assert.equal(builtinHijack({ text: 'x', builtins: ['WebSearch'] }), true);
  assert.equal(builtinHijack({ text: 'x', citations: [], images: [], builtins: [] }), false);
  const stripped = stripBuiltinArtifacts({ text: 'Hello <citation>x</citation>world 【 citation src 】!', citations: [1], images: [1], builtins: [1] }, true);
  assert.equal(stripped.text, 'Hello world !');
  assert.deepEqual(stripped.citations, []);
});

test('model aliases and restrictions', () => {
  const models = FALLBACK_MODELS;
  for (const id of ['gpt', 'tusk', 'free', 'claude-sonnet-4-5', 'gpt-6-luna', 'qwen/qwen4-35b-a3b']) {
    assert.equal(resolveModelId(id, { models }), 'brainiac');
  }
  assert.equal(resolveModelId('tusklocal/brainiac', { models }), 'brainiac');
  assert.equal(resolveModelId('', { models, defaultModel: 'brainiac' }), 'brainiac');
  assert.throws(() => resolveModelId('no-such-model', { models }), /not available on the free guest tier/);
});

test('reasoning effort maps to supported values', () => {
  const brainiac = FALLBACK_MODELS.find((m) => m.id === 'brainiac');
  assert.equal(effortForModel(brainiac, undefined), 'none');
  assert.equal(effortForModel(brainiac, 'high'), 'none');
  assert.equal(effortForModel({ supportedReasoningEffort: ['none', 'low'] }, 'high'), 'low');
});

test('modelEntries expose the verified guest model', () => {
  const entries = modelEntries(FALLBACK_MODELS);
  const canonical = entries.find((e) => e.id === 'brainiac');
  assert.equal(canonical.name, 'Brainiac');
  assert.equal(canonical.guest_access, true);
  assert.equal(canonical.upstream, 'qwen/qwen4-35b-a3b');
  assert.ok(entries.some((e) => e.id === 'tusk' && e.alias_of === 'brainiac'));
});

test('utilities: tokens, content text, data URIs', () => {
  assert.equal(estimateTokens(''), 0);
  assert.ok(estimateTokens('hello world') >= 2);
  assert.ok(estimateTokens('नमस्ते दुनिया') >= 2);
  assert.equal(contentToText([{ type: 'text', text: 'a' }, { type: 'image_url' }, { type: 'text', text: 'b' }]), 'ab');
  assert.deepEqual(dataUriToImageBlock('data:image/webp;base64,AAAA'), { type: 'image', mimeType: 'image/webp', image: 'data:image/webp;base64,AAAA' });
  assert.throws(() => dataUriToImageBlock('not-a-data-uri'), /data: URI/);
});
