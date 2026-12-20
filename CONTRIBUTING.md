# Contributing

Thanks for helping improve `tusklocal`.

## Ground rules

- Keep `npm test` offline. Use a fake upstream client in tests.
- Do not add account rotation, IP rotation, cookie rotation, ad-gate bypasses, or rate-limit evasion.
- Respect Tusk Central AI's terms of service. Live calls spend the free guest budget, so use them sparingly.
- Do not request or commit API keys, cookies, or session tokens.

## Development

```bash
npm install
npm test
npm start
```

`npm run test:live` intentionally talks to the real guest chat. Use it only for a final sanity check.

## Where things live

- `src/server.js` — routing, auth, request parsing, error envelopes
- `src/openai.js`, `src/anthropic.js` — protocol handlers
- `src/gateway.js` — model resolution and tool-call retry loop
- `src/tusk/client.js` — guest bootstrap, conversation creation, NDJSON stream parser
- `src/models.js` — verified guest model and aliases
- `test/tusk-client.test.js` — stream parsing and header-rotation behavior

## Reporting protocol breakage

Include:

- The endpoint and request shape
- HTTP status and a redacted response body
- `TUSKLOCAL_DEBUG=1` log lines
- Whether the Tusk website itself still works from the same network

Never paste session headers or cookies into an issue.
