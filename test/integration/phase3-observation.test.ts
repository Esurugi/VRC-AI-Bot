import { test } from 'node:test';
import assert from 'node:assert/strict';
import { withRoom, thread, room, guild, quest, mention, follow } from './phase3-room.js';

// VRC.02.03-01 限定の親が公開されてから遅く届いたスレッド投稿を再開時に使わない。
for(const delay of [true,false]) {
  test('限定中の投稿を無効にする '+(delay?'遅着':'同じターンの公開変更'),()=>withRoom(async r=>{
    const app=await r.boot();
    r.controls.visible=false;
    r.controller().channelVisibilityChanged(guild,room);
    const message=r.message(quest+' 限定中の発言','earlier',thread);
    const pending=delay?undefined:r.receive(message);
    r.advance(30);
    r.controls.visible=true;
    r.controller().channelVisibilityChanged(guild,room);
    await (pending??r.receive(message));
    const row=app.services.db.prepare('SELECT COUNT(*) AS n FROM chat_public_observations WHERE message_id=?').get('earlier');
    await r.boot();
    await r.receive(r.message(mention+follow,'query',thread));
    assert.deepEqual(row,{n:0});
    assert.deepEqual(r.searches,[]);
    assert.deepEqual(r.prompts,[]);
    assert.doesNotMatch(JSON.stringify(r.sent),/限定中|Quest/);
  }));
}

// VRC.01.02-01 同時刻の別の人の回答も、投稿前に反映する。
test('同一ミリ秒の先着回答は短くても送信を取り消す',()=>withRoom(async r=>{
  await r.boot();
  const q=r.message('QuestでPhysBonesの上限は？');
  r.controls.onSearch=async()=>{
    const answer=r.message('上限は8個だよ','reply',room,q.id);
    Object.assign(answer,{author:{id:'another',bot:false},createdTimestamp:q.createdTimestamp});
    await r.controller().message(answer);
  };
  await r.receive(q);
  assert.equal(r.searches.length,1);
  assert.deepEqual(r.sent,[]);
}));

// VRC.07.02-04 別の話の後も、新しい明示の引用は確認できた旧発言に結び付ける。
test('再起動後の別の話題をまたいだ明示引用',()=>withRoom(async r=>{
  await r.boot();
  const old=r.message(quest);
  await r.receive(old);
  await r.boot();
  await r.receive(r.message('今日は重み量子化の話をしたい'));
  await r.receive(r.message(mention+follow,'quoted',room,old.id));
  assert.equal(r.searches.length,1);
  assert.match(r.searches[0]!,/Quest/);
  assert.doesNotMatch(JSON.stringify(r.prompts),/重み量子化/);
}));

// VRC.03.01-01 機種名が複数あれば現在の質問で肯定された条件を優先。
test('PCではなくQuest単体に訂正された条件を用いる',()=>withRoom(async r=>{
  await r.boot();
  await r.receive(r.message(mention+'訂正、PCじゃなくてQuest単体のPhysBonesの上限は？'));
  assert.match(r.searches[0]!,/Quest/);
  assert.doesNotMatch(r.searches[0]!,/\bPC\b/);
}));

test('第三者宛の問いに名前が登場してもスレッドで割り込まない',()=>withRoom(async r=>{
  await r.boot();
  await r.receive(r.message('ティラピコ、最近見かけないね。<@100000000000000012> さん、昨日あの子に会った？','ref',thread));
  assert.deepEqual(r.sent,[]);
  assert.deepEqual(r.prompts,[]);
}));
