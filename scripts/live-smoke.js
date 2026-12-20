#!/usr/bin/env node
// Live smoke test against the real Tusk guest chat. This spends one guest
// request by default; use --models for a models-only check.
import { loadConfig } from '../src/config.js';
import { createApp } from '../src/server.js';

const args = new Set(process.argv.slice(2));
const config = { ...loadConfig(), host: '127.0.0.1', port: 0, debug: false };
const app = createApp({ config, silent: true });
await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
const { port } = app.server.address();
const base = `http://127.0.0.1:${port}`;

let failures = 0;
try {
  const modelsResp = await fetch(`${base}/v1/models`);
  const modelsJson = await modelsResp.json();
  if (!modelsResp.ok) throw new Error(`/v1/models returned HTTP ${modelsResp.status}: ${JSON.stringify(modelsJson)}`);
  console.log(`models: ${modelsJson.data.map((m) => m.id).join(', ')}`);

  if (!args.has('--models')) {
    const body = {
      model: 'brainiac',
      messages: [{ role: 'user', content: 'Reply with exactly the single word PONG.' }],
    };
    const path = args.has('--anthropic') ? '/v1/messages' : '/v1/chat/completions';
    const payload = args.has('--anthropic')
      ? { ...body, max_tokens: 64, messages: body.messages }
      : body;
    const resp = await fetch(base + path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'anthropic-version': '2023-06-01' },
      body: JSON.stringify(payload),
    });
    const json = await resp.json();
    if (!resp.ok) throw new Error(`${path} returned HTTP ${resp.status}: ${JSON.stringify(json)}`);
    const text = args.has('--anthropic')
      ? json.content?.filter((b) => b.type === 'text').map((b) => b.text).join('') ?? ''
      : json.choices?.[0]?.message?.content ?? '';
    if (!/PONG/i.test(text)) throw new Error(`expected PONG, got: ${JSON.stringify(text)}`);
    console.log(`${path}: OK -> ${JSON.stringify(text.slice(0, 80))}`);
  }
} catch (err) {
  failures++;
  console.error(`live smoke failed: ${err.message}`);
} finally {
  await new Promise((resolve) => app.server.close(resolve));
}
process.exit(failures ? 1 : 0);
