import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mention, withRoom } from './phase3-room.js';

// VRC.01.02-01 / VRC.03.01-01 「？」の有無にかかわらず、具体的な疑問には根拠を探す。
for (const ending of ['8個で合ってる', '8個までかな']) {
  for (const direct of [true, false]) {
    test('会話中の疑問 ' + ending + (direct ? ' 指名' : ' 自発'), () => withRoom(async r => {
      await r.boot();
      await r.receive(r.message((direct ? mention : '') + 'QuestのPhysBonesは' + ending));
      assert.match(r.searches[0] ?? '', /PhysBones.*Quest/u);
      assert.match(r.sent[0]?.content ?? '', /出典/u);
    }));
  }
}

// VRC.01.01-01 直前の訂正と、すでに終わった別件での訂正とを区別する。
for (const kind of ['別件', '引用', '継続']) {
  test('機種の訂正を受け継ぐ範囲 ' + kind, () => withRoom(async r => {
    await r.boot();
    await r.receive(r.message('QuestのPhysBonesを調べていたよ', 'first'));
    await r.receive(r.message('ごめん、PC版だった'));
    if (kind !== '継続') await r.receive(r.message('ところで別件だけど'));
    const question = kind === '引用'
      ? r.message(mention + '上限は？', 'next', undefined, 'first')
      : r.message(mention + 'PhysBonesの上限は？');
    await r.receive(question);
    assert.match(r.searches[0] ?? '', kind === '継続' ? /\bPC\b/u : /Quest/u);
  }));
}

