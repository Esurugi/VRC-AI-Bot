import assert from 'node:assert/strict';
import {test} from 'node:test';
import {ChatSearchAnswerAdapter} from '../../src/platform/llm/chat-search-answer-adapter.js';
import {OpenRouterClient} from '../../src/platform/llm/openrouter-client.js';
import type {OpenRouterClientConfig} from '../../src/platform/llm/ports.js';

// VRC.01.01-04 既存の明示設定や別経路のモデル能力を上書きしない。
for (const [name, settings, expected] of [
  ['履歴が長い', {}, {enabled:false}],
  ['明示設定', {reasoning:{enabled:true,effort:'medium'}}, {enabled:true,effort:'medium'}],
  ['異なる送信先の設定', {baseUrl:'https://example.org/api'}, undefined],
  ['プロバイダー指定', {provider:{order:['example']}}, undefined],
] as const) {
  test(name,async()=>{
    const sent: Record<string,unknown>[] = [];
    const model='nvidia/nemotron-3.5-lightning:free';
    const config: OpenRouterClientConfig = {
      ...settings, model, apiKey:'offline',rpmLimit:1,rpdLimit:1,clock:{now:()=>new Date('2026-12-14T00:00:00Z')},
      fetchImpl: async (_url,init)=>{
        sent.push(JSON.parse(String(init?.body)));
        return Response.json({model,choices:[{message:{content:'おはよ！'},finish_reason:'stop'}]});
      },
    };
    const client = new OpenRouterClient(config);
    const result=await new ChatSearchAnswerAdapter(client).chat({message:'おはよう！',userId:'user',
      guildId:'guild',channelId:'room',conversationHistory:[{role:'user',content:'話'.repeat(500),timestamp:'2026-12-14T00:00:00Z'}]});
    assert.ok(result.ok);
    assert.equal(sent.length,1);
    assert.deepEqual(sent[0]?.reasoning,expected);
    assert.match(JSON.stringify(sent[0]?.messages),/話{500}/u);
  });
}

// VRC.01.01-04 The adapter may receive a mixed utterance even if the main
// classifier selected conversation. Keep the ordinary generation request.
for (const message of ['AI集会は何時に始まりますか。','こんにちは、次の集会は何時から？',
  'おはよう、富士山の標高は何メートル？','お疲れ、定員を教えて','hello, when is the next talk?']) {
  test('挨拶と具体的な質問に指定を足さない '+message,async()=>{
    const output: Array<Record<string,unknown>> = [];
    const model='nvidia/nemotron-3.5-lightning:free';
    const client=new OpenRouterClient({
      model,apiKey:'offline',rpmLimit:1,rpdLimit:1,clock:{now:()=>new Date('2026-12-14T00:00:00Z')},
      fetchImpl: async (_endpoint,init)=>{
        output.push(JSON.parse(String(init?.body)));
        return Response.json({model,choices:[{message:{content:'確認するね'},finish_reason:'stop'}]});
      },
    });
    await new ChatSearchAnswerAdapter(client).chat({message,guildId:'g',channelId:'room',userId:'u'});
    assert.equal(output.length,1);
    assert.equal(output[0]?.reasoning,undefined);
  });
}
