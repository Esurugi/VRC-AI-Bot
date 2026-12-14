import { test } from 'node:test';
import assert from 'node:assert/strict';
import { OpenRouterClient } from '../../src/platform/llm/openrouter-client.js';

test('送信失敗もJST日次枠へ計上し、日付が変わるまでは通信しない', async () => {
  let at = '2026-12-14T14:58:00.000Z';
  let calls = 0;
  const client = new OpenRouterClient({
    apiKey: 'fixture', model: 'openrouter/free', rpmLimit: 20, rpdLimit: 1,
    clock: { now: () => new Date(at) },
    fetchImpl: async () => {
      if (++calls === 1) throw new Error('offline');
      return Response.json({ model: 'openrouter/free', choices: [
        { message: { role: 'assistant', content: 'ダミー回答' }, finish_reason: 'stop', index: 0 },
      ] });
    },
  });
  const run = () => client.complete({ messages: [{ role: 'user', content: 'ダミー質問' }] });
  assert.equal((await run()).ok, false);
  assert.equal(calls, 1);
  at = '2026-12-14T14:59:59.999Z';
  const denied = await run();
  assert.equal(calls, 1, '日次枠超過は通信前に拒否');
  assert.equal(denied.ok ? 'allowed' : denied.error, 'budget_exhausted');
  at = '2026-12-14T15:00:00.000Z';
  assert.equal((await run()).ok, true);
  assert.equal(calls, 2);
});
