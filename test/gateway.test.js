import assert from 'node:assert/strict';
import test from 'node:test';
import { Gateway } from '../src/gateway.js';

function makeGateway(handler) {
  let calls = 0;
  const client = {
    async chat() {
      calls++;
      return { text: 'upstream', images: [] };
    },
    async getModels() {
      return { models: [] };
    },
  };
  const gateway = new Gateway({ client, config: {}, logger: null });
  return { gateway, getCalls: () => calls, handler };
}

test('OpenCode title-generation requests are answered locally', async () => {
  const { gateway, getCalls } = makeGateway();
  const messages = [
    {
      role: 'user',
      blocks: [{
        type: 'text',
        text: 'You name conversations so the user can find them later in a list of past sessions.\n\n'
          + 'Reply with a title for it and nothing else.\n\n'
          + 'Here is the first message of the conversation:\n\n<message>\nfix the retry logic in src/client.js\n</message>\n\n'
          + 'Reply with only the title.',
      }],
    },
  ];
  const result = await gateway.chat({ model: 'brainiac', messages });
  assert.equal(result.text, 'Fix the retry logic in src/client.js');
  assert.equal(getCalls(), 0);
});

test('normal chat requests still reach the upstream client', async () => {
  const { gateway, getCalls } = makeGateway();
  const result = await gateway.chat({
    model: 'brainiac',
    messages: [{ role: 'user', blocks: [{ type: 'text', text: 'Hello' }] }],
  });
  assert.equal(result.text, 'upstream');
  assert.equal(getCalls(), 1);
});
