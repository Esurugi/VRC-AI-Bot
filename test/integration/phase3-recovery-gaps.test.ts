import {test} from 'node:test';
import assert from 'node:assert/strict';
import {withRoom, mention, quest, follow} from './phase3-room.js';

// VRC.07.02-04 前提 直前は一つの技術の話 もし 再開後に一人が相づちを挟む ならば 続きは同じ根拠で返す
test('再起動後の相づちだけで話題を失わない', () => withRoom(async r => {
  await r.boot();
  await r.receive(r.message(quest));
  await r.boot();
  await r.receive(r.message('なるほど'));
  await r.receive(r.message(mention + follow));
  assert.equal(r.sent.length, 1);
  assert.match(r.sent[0]?.content ?? '', /Quest単体.+\n出典/);
}));

// VRC.01.01-01 前提 一度確認を返した もし 同じ人が宛先を明示して同じことを聞く ならば 確認を重ねない
test('同じ人が確認に「どっち？」と返しても再質問をループしない', () => withRoom(async r => {
  await r.boot();
  await r.receive(r.message('重み量子化とKVキャッシュ圧縮を比べてた'));
  await r.receive(r.message(mention + follow, 'q'));
  await r.receive(r.message(mention + 'どっち？', 'q2'));
  assert.deepEqual(r.sent.map(m => m.reply?.messageReference), ['q']);
}));

// VRC.01.02 前提 具体的な疑問 もし 同じ投稿で自己解決したと書かれた ならば 補足しない
test('既に自己解決した疑問を検索し直さない', () => withRoom(async r => {
  await r.boot();
  await r.receive(r.message('Quest単体のPhysBonesって何個？ ごめん、自己解決した！'));
  assert.deepEqual(r.searches, []);
  assert.deepEqual(r.sent, []);
}));
