import {test} from 'node:test';
import assert from 'node:assert/strict';
import {ChatSearchAnswerAdapter} from '../../src/platform/llm/chat-search-answer-adapter.js';
import {saySomething} from '../../src/core/qa/conversation.js';
import {Result} from '../../src/shared/types.js';

// VRC.01.01-02 前提 はじめての報告で、過去の登壇や気持ちは述べていない
// もし 無料モデルが話者の経歴や感情を足す ならば 本人の話したことにだけ反応する
for (const [name,generated] of [
  ['経験を作った', '初LT、おめでとう！ 久しぶりに達成したの？ いい感じだったね！'],
  ['心情を作った', '初LT、おめでとう！ 最初からワクワクしてたね。'],
  ['余計な質問', '初LT！おめでとう！今日は新しくスタートしたね。何か話したいことある？'],
] as const) {
  test('初登壇の報告で' + name + '返事を出さない', async () => {
    const adapter = new ChatSearchAnswerAdapter({
      complete: async () => Result.ok({content: generated, finishReason: 'stop', model: 'sample:free', latencyMs: 1}),
      getModel: () => 'sample:free',
      healthCheck: async () => ({available: true, degraded: false, model: 'sample:free'}),
    });
    const reply = await saySomething(adapter, {
      message: '今日初めてLTできたよ', guildId: 'sample', channelId: 'public', userId: 'someone',
    });
    assert.ok('text' in reply);
    assert.match(reply.text, /初(?:LT|登壇)/u);
    assert.match(reply.text, /おめでとう|おつかれ|お疲れ/u);
    assert.doesNotMatch(reply.text, /久しぶり|前回|ワクワク|何か話したい|新しくスタート/u);
  });
}
