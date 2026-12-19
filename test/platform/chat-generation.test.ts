import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ChatSearchAnswerAdapter } from '../../src/platform/llm/chat-search-answer-adapter.js';
import { OpenRouterClient } from '../../src/platform/llm/openrouter-client.js';

const supported = 'nvidia/nemotron-3.5-lightning:free';
const greeting = 'おはよう！';
const sample = { guildId:'local', userId:'speaker', channelId:'public' };
const content = 'おはよ！';
type Wire = {model: string; messages: {role:string; content:string}[]; reasoning?:unknown; max_tokens?: number};

function fixture(model: string, status = 200) {
  const calls: Wire[] = [];
  const client = new OpenRouterClient({
    apiKey: 'offline', model, rpmLimit: 1, rpdLimit: 1,
    clock: {now: () => new Date('2026-12-14T03:00:00Z')},
    fetchImpl: async (endpoint, init) => {
      assert.equal(endpoint,'https://openrouter.ai/api/v1/chat/completions');
      calls.push(JSON.parse(String(init?.body)) as Wire);
      return Response.json({model, choices: [{message:{content}, finish_reason:'stop'}]}, {status});
    },
  });
  return { calls, adapter: new ChatSearchAnswerAdapter(client) };
}

// VRC.01.01-04 既に選んだ無料モデルで短い会話にだけ追加推論を省く。実際の送信JSONを検査する。
for (const [label, message] of [['挨拶',greeting], ['否定','初LT、最後まで話せたわけじゃない'],
  ['境界','話'.repeat(255)+'🌙']] as const) {
  test('T1 短い雑談 ' + label, async () => {
    const {calls,adapter} = fixture(supported);
    const result = await adapter.chat({...sample,message});
    assert.ok(result.ok);
    assert.equal(result.value.reply, content);
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.model, supported);
    assert.deepEqual(calls[0]?.messages.at(-1), {role:'user',content:message});
    assert.equal(calls[0]?.max_tokens, undefined);
    assert.deepEqual(calls[0]?.reasoning, {enabled:false});
  });
}

// モデル名での部分一致や推論を必須とする構成、長い相談には指定を足さない。
for (const [label,model,message] of [
  ['未確認','example/unknown:free',greeting], ['推論必須','example/reasoning-required:free',greeting],
  ['近い名前','nvidia/nemotron-3.5-lightning-preview:free',greeting],
  ['長文',supported,'話'.repeat(256)+'🌙'],
] as const) {
  test('対照 '+label, async () => {
    const {calls,adapter} = fixture(model);
    assert.ok((await adapter.chat({...sample,message})).ok);
    assert.equal(calls.length,1);
    assert.equal(calls[0]?.model,model);
    assert.equal(calls[0]?.messages.at(-1)?.content,message);
    assert.equal(calls[0]?.reasoning,undefined);
  });
}

test('対照 失敗した雑談を再送せず同じ枠を守る', async () => {
  const {calls,adapter} = fixture(supported,429);
  assert.equal((await adapter.chat({...sample,message:greeting})).ok,false);
  assert.equal((await adapter.chat({...sample,message:greeting})).ok,false);
  assert.equal(calls.length,1);
});

test('対照 資料をもとにした回答の送信条件を変えない', async () => {
  const {calls,adapter} = fixture(supported);
  const result = await adapter.compose({triggerMode:'mention',sanitizedQuestion:'上限は？',
    candidate:{entity:'参加案内',id:'c0',aliases:[],exceptionAxes:[],topicKey:'event',
      sourceMessageId:'question',excerpt:'上限は？',domainKind:'general'},focus:'none',
    evidence:{title:'案内',url:'https://example.org/local',evidenceId:'e1',footnotes:[],excerpt:'18名です。',
      fetchedAt:'2026-12-14T03:00:00Z',kind:'original',fromFts:true,bodyHash:'synthetic'}});
  assert.ok(result.ok);
  assert.equal(calls.length,1);
  assert.equal(calls[0]?.reasoning,undefined);
  assert.match(calls[0]?.messages.at(-1)?.content ?? '', /18名/);
});
