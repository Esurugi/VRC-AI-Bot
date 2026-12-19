import {test} from 'node:test';
import assert from 'node:assert/strict';
import { findExcerpt, termPattern } from '../../src/app/knowledge-excerpt.js';
import { articleForQuestion } from '../../src/core/qa/article-subject.js';
import { bindConversationCandidates } from '../../src/core/qa/context-binder.js';
import type { ChatEvent } from '../../src/ports/chat-search.js';

// VRC.02.02-01 条件を示す言葉だけが遠くにあるときも、質問に関連する段落を残す。
test('会場の上限より検索した製品の紹介を優先する', () => {
  const text = 'Blenderでの作業手順。' + '手順の説明。'.repeat(180) + '別件の会場には人数上限があります。';
  assert.match(findExcerpt('入門',text,[termPattern('Blender')],{},'') ?? '', /Blender/);
});

for(const platform of ['PC','Quest']) {
  test('英文の別機種の説明を同じ段落で混ぜない '+platform,()=>{
    const second='Quest has a hard PhysBones limit that Show Avatar cannot bypass.';
    const first='PC has different PhysBones limits.';
    const hit = findExcerpt('VRChat PhysBones Show Avatar', first+' '+second,
      [termPattern('PhysBones')], {platform}, '');
    assert.equal(hit?.trim(), platform==='PC'?first:second);
  });
}

for (const name of ['Blender勉強会','VRChat写真会']) {
  test('名前に含まれる製品名だけに縮めず資料を探す '+name,()=>{
    const event: ChatEvent = {id:'e',guildId:'g',channelId:'room',version:1,at:1,visibility:'public',
      authorId:'u',authorClass:'human',mentionsBot:true,text:name+'の参加費は？'};
    const context = bindConversationCandidates(event,[]);
    const lookups: string[] = [];
    const found = articleForQuestion(event, context.sources, context.candidates, {
      findArticle(e) { lookups.push(e.text); return undefined; },lookup: async()=>[],
    },1,60_000);
    assert.deepEqual(lookups,[event.text]);
    assert.ok(found && !found.saved);
  });
}
