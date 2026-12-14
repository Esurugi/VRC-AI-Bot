import assert from 'node:assert/strict';
import { test } from 'node:test';
import { OpenRouterClient } from '../../src/platform/llm/openrouter-client.js';
import type { LlmRequest } from '../../src/platform/llm/ports.js';

const freeModel = 'fixture/model:free';
const request: LlmRequest = { messages: [{ role: 'user', content: 'ダミーの質問' }] };

function setup() {
  const outbound: string[] = [];
  const fetchImpl: typeof fetch = async (_input, init) => {
    const payload = JSON.parse(String(init?.body)) as { model: string };
    outbound.push(payload.model);
    return new Response(JSON.stringify({
      model: payload.model,
      choices: [{ message: { role: 'assistant', content: 'ダミーの回答' }, finish_reason: 'stop' }],
    }), { status: 200 });
  };
  const client = new OpenRouterClient({
    apiKey: 'dummy-not-a-real-token',
    model: freeModel,
    rpmLimit: 1,
    rpdLimit: 50,
    clock: { now: () => new Date('2024-01-15T14:59:30.000Z') },
    fetchImpl,
  });
  return { outbound, client };
}

test('無料枠の残り1件へ同時に2件来ても外向き送信は1件だけ (VRC.07.01-01)', async () => {
  const { outbound, client } = setup();
  const outcomes = await Promise.all([client.complete(request), client.complete(request)]);
  assert.deepEqual(outbound, [freeModel]);
  assert.equal(outcomes.filter(result => result.ok).length, 1);
  assert.equal(outcomes.filter(result => !result.ok).length, 1);
});

test('正式な無料ルーター名に似た未許可モデルは送信しない (VRC.07.01-02)', async () => {
  const { outbound, client } = setup();
  const rejected = await client.complete({ ...request, model: 'openrouter/free-extra' });
  assert.deepEqual(outbound, []);
  assert.equal(rejected.ok, false);
});
