# tusklocal — free local API for Tusk Central AI

[![License: MIT](./LICENSE)](https://opensource.org/licenses/MIT)
[![Node.js >= 20](https://img.shields.io/badge/Node.js-%3E%3D20-339933?logo=node.js&logoColor=white)](https://nodejs.org)
[![OpenAI compatible](https://img.shields.io/badge/OpenAI-API-compatible-412991?logo=openai&logoColor=white)](#openai-endpoint)
[![Anthropic compatible](https://img.shields.io/badge/Anthropic-API-compatible-D97757)](#anthropic-endpoint)

**A tiny local Node.js gateway that turns Tusk Central AI's free, ad-supported guest chat (`https://new.tusksearch.com`) into OpenAI- and Anthropic-compatible APIs.** No paid API key, no account, no browser, no runtime dependencies. Works with OpenCode, Claude Code, OpenAI SDKs, and curl.

> This project does **not** bypass ads, signups, paywalls, account limits, IP restrictions, or rate limits. It only uses the same public guest flow the website uses. If Tusk asks you to sign up or rate-limits you, the gateway returns that error honestly.

## Features

- `POST /v1/chat/completions` — OpenAI-style chat, streaming SSE, tool calls
- `GET /v1/models` — model list
- `POST /v1/messages` and `POST /v1/messages/count_tokens` — Anthropic-style API
- **Zero runtime dependencies** — plain Node.js 20+ ESM + `fetch`
- Fresh single-use guest session per request, with the session rotation Tusk sends in response headers
- NDJSON stream parsing with real text deltas
- Tool/function calling emulated through a strict JSON reply contract (OpenCode and Claude Code tool schemas work)
- Hidden OpenCode session-title requests answered locally, so they do not spend a guest request
- Optional API-key protection, loopback bind by default

## Why make this?

Tusk Central AI exposes many models on its website, but its **guest/no-account flow currently only allows the free default model, Brainiac** (upstream `efb6b775-3a32-4b74-8e8a-3fbb6f9627d4`, served as `qwen/qwen4-35b-a3b` during testing). Other models that look free in the public providers list answer `403: Sign up for a free account to use this model.` The gateway therefore advertises one honest guest model instead of faking access.

## Quick start

```bash
git clone https://github.com/KozyPy/tusklocal.git
cd tusklocal
npm start
```

Default: `http://127.0.0.1:8788`

```bash
curl http://127.0.0.1:8788/health
curl http://127.0.0.1:8788/v1/models
```

### OpenAI endpoint

```bash
curl http://127.0.0.1:8788/v1/chat/completions \
  -H 'Content-Type: application/json' \
  -d '{
    "model": "brainiac",
    "messages": [{"role": "user", "content": "Reply with exactly PONG."}]
  }'
```

Streaming: add `"stream": true`.

### Anthropic endpoint

```bash
curl http://127.0.0.1:8788/v1/messages \
  -H 'Content-Type: application/json' \
  -H 'anthropic-version: 2023-06-01' \
  -d '{
    "model": "brainiac",
    "max_tokens": 128,
    "messages": [{"role": "user", "content": "Reply with exactly PONG."}]
  }'
```

## Use with OpenCode

In `~/.config/opencode/opencode.json`:

```json
{
  "$schema": "https://opencode.ai/config.json",
  "model": "tusklocal/brainiac",
  "providers": {
    "tusklocal": {
      "name": "Unlimited AI API (Tusk)",
      "package": "@opencode/ai/providers/openai-compatible",
      "settings": {
        "baseURL": "http://127.0.0.1:8788/v1",
        "apiKey": "local"
      },
      "models": {
        "brainiac": {
          "modelID": "brainiac",
          "name": "Brainiac (Tusk free guest)",
          "capabilities": { "tools": true, "input": ["text"], "output": ["text"] },
          "limit": { "context": 128000, "output": 16000 }
        }
      }
    }
  }
}
```

Check with `opencode models`. If you set `TUSKLOCAL_API_KEY`, use the same value as `apiKey`.

## Use with Claude Code

```bash
export ANTHROPIC_BASE_URL=http://127.0.0.1:8788
export ANTHROPIC_AUTH_TOKEN=local
export ANTHROPIC_MODEL=brainiac
claude
```

Claude model names are mapped to the free guest model.

## Tool calling

Tusk's guest chat does not accept OpenAI/Anthropic tool schemas. The gateway converts them into a system instruction with an exact JSON contract:

```json
{"tool_calls": [{"name": "get_weather", "arguments": {"city": "Delhi"}}]}
```

A conforming reply becomes `tool_calls` (OpenAI) or `tool_use` blocks (Anthropic). Refusals or replies using built-in tools are retried with a correction nudge. The client executes the tools; the gateway never does.

For streaming tool calls, the reply is buffered to parse the contract, then emitted as one structured chunk.

## How it works

```text
Client
  │ OpenAI / Anthropic JSON or SSE
  ▼
tusklocal (127.0.0.1:8788)
  ├─ validates request and folds system/tool history into one user message
  ├─ GET  /static/session/bootstrap.js  → fresh single-use x-sid header
  ├─ POST /api/v2/chat/conversations    → chatId + sessionId
  ├─ rotate to the x-sid header returned by that response
  └─ POST /api/V2/Chat                  → application/x-ndjson stream
  ▼
SSE chunks in the client's native protocol
```

System messages, assistant history, and tool results are serialized as labelled text in the single user message, because the guest endpoint has no separate system field.

## Configuration

Environment variables (`.env` is loaded automatically):

| Variable | Default | Description |
| --- | --- | --- |
| `TUSKLOCAL_HOST` | `127.0.0.1` | Bind address |
| `TUSKLOCAL_PORT` / `PORT` | `8788` | Listen port |
| `TUSKLOCAL_API_KEY` | empty | Require a bearer key on `/v1/*` |
| `TUSKLOCAL_DEFAULT_MODEL` | `brainiac` | Default model |
| `TUSKLOCAL_TIMEOUT_MS` | `180000` | Upstream timeout |
| `TUSKLOCAL_MAX_BODY_MB` | `30` | Max request body |
| `TUSKLOCAL_MAX_RETRIES` | `1` | Retries for transient session/network errors only |
| `TUSKLOCAL_DEBUG` | `0` | Verbose logs |
| `TUSKLOCAL_USER_AGENT` | Chrome 145 UA | User-Agent sent upstream |
| `TUSK_BASE_URL` | `https://new.tusksearch.com` | Upstream override for testing |

## Limits and fair use

- Tusk is ad-supported and may rate limit (`429`) or require signup (`403`). Those errors are passed through with `Retry-After` when provided.
- No account rotation, cookie rotation, IP rotation, ad bypass, or quota evasion is implemented.
- Guest conversation creation is limited; avoid hammering the service. The gateway caches the model list for five minutes.
- Image input and upstream web search/citations are not supported in this guest-model gateway; unsupported image parts are rejected clearly.

## Development

```bash
npm test
npm run test:live        # optional: one real guest chat request
```

`npm test` uses a mock upstream client, so it does not spend guest requests. `npm run test:live` does.

## Project structure

```text
src/
  index.js          CLI entry
  server.js         HTTP routes, CORS, auth, errors
  config.js         environment config
  models.js         guest model aliases and capability metadata
  messages.js       history/system helpers
  tools.js          tool prompt contract and parser
  gateway.js        model resolution, tool retry loop
  openai.js         OpenAI handler
  anthropic.js      Anthropic handler
  sse.js            SSE helpers
  util.js           ids and token estimates
  errors.js         error classes and protocol envelopes
  tusk/client.js    bootstrap session, conversation, NDJSON stream
test/               offline tests with a mock client
```

## FAQ

**Why only one model?** Because only Brainiac worked without an account during verification. Other free-looking models returned `403 Sign up for a free account to use this model.`

**Is this affiliated with Tusk?** No. This is an independent, experimental client.

**Does it store conversations?** No. Requests are kept in memory only and forwarded to Tusk.

## License

MIT. See [LICENSE](./LICENSE).
