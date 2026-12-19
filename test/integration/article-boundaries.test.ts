import {test} from 'node:test';
import assert from 'node:assert/strict';
import {withRoom, mention, quest} from './phase3-room.js';

// VRC.02.02-01 明示された題材を前の話題にすり替えず、確認できない点だけを聞く。
for (const subject of ['参加条件','上限']) {
  test('記事に一致しない新しい話題 '+subject,()=>withRoom(async r=>{
    await r.boot();
    await r.receive(r.message(quest));
    await r.receive(r.message(mention+'夜空写真会の'+subject+'は？'));
    assert.deepEqual(r.searches,[]);
    assert.deepEqual(r.prompts,[]);
    assert.equal(r.sent.length,1);
    assert.match(r.sent[0]?.content??'',/資料|記事/u);
    assert.doesNotMatch(r.sent[0]?.content??'',/どの話の続き|Quest|PhysBones/u);
  }));
}
for (const name of ['陶笛練習会って上限は？','「陶笛練習会」の上限は？']) {
  test('別題材で古い検索を続けない '+name,()=>withRoom(async r=>{
    await r.boot();
    await r.receive(r.message(quest));
    await r.receive(r.message(name));
    await r.receive(r.message(mention+name));
    assert.deepEqual(r.searches,[]);
    assert.equal(r.sent.length,1);
    assert.match(r.sent[0]?.content??'',/資料|記事/u);
  }));
}
