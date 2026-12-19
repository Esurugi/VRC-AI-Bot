import assert from 'node:assert/strict';
import { test } from 'node:test';
import { withRoom, bot, mention, room } from './phase3-room.js';
import { bindConversationCandidates } from '../../src/core/qa/context-binder.js';
import { JevDecisionAdapter } from '../../src/platform/decision/jev-decision-adapter.js';
import type { ChatEvent } from '../../src/ports/chat-search.js';

const question: ChatEvent = {
  id:'new', authorId:'speaker', authorClass:'human', guildId:'g', channelId:'c',
  at:2000, text:'QuestのPhysBonesの上限は？',version:1,visibility:'public',
};
const answer: ChatEvent = { ...question, id:'previous', authorId:'other', at:1000,
  text:'QuestのPhysBonesは8個までだよ、公式に書いてある' };

// VRC.01.02 初めての疑問と直前に解決した話題を、実判定ポートの入力で区別する。
for(const previous of [false,true]) {
  test('先行する回答が' + (previous ? 'ある場合だけ文脈を判定に渡す' : 'なければ解決済みの判断を求めない'), async () => {
    const outside = [
      { ...answer, id:'older', at:question.at-600_000, text:'Questで以前の無関係な話' },
      { ...answer, id:'other-room', channelId:'elsewhere', text:'別室のPhysBones' },
      { ...answer, id:'other-topic', text:'KVキャッシュ圧縮の上限も調べたい', at:1030 },
    ];
    const bound = bindConversationCandidates(question, previous ? [...outside, answer] : outside.slice(0,2));
    let excerpt = '';
    let requested = false;
    const port=new JevDecisionAdapter({
      apiKey:'offline', baseUrl:'https://api.typesafe.ai', model:'jev-latest', maxBudgetUsd:0.01,
      fetchImpl:async (_url, init) => {
        const data=JSON.parse(String(init?.body));
        excerpt=JSON.stringify(data.state);
        requested=Boolean(data.questions.alreadyAnswered);
        const noul=(value:number)=>({type:'noul',noul:value});
        return Response.json({answers:{
          seeksInformation:noul(.95),publiclyVerifiable:noul(.95),requiresPersonalKnowledge:noul(.03),
          referent:{type:'choice',choice:'c0',confidence:.96,probabilities:{c0:.96,none:.04}},
          focus:{type:'choice',choice:'exception',confidence:.96,probabilities:{exception:.96,official_rule:.04}},
          ...(requested?{alreadyAnswered:noul(.95)}:{}),
        }});
      },
    });
    const result=await port.decide({latestText:question.text,sanitizedExcerpt:bound.sanitizedExcerpt,
      candidates:bound.candidates,hasPendingFollowup:false,deadlineMs:2000});
    assert.doesNotMatch(excerpt,/以前の無関係|別室の|KVキャッシュ圧縮/u);
    assert.equal(requested,previous);
    assert.equal(excerpt.includes(answer.text),previous);
    assert.ok(result.ok);
    assert.equal(result.value.route,previous ? 'already_resolved' : 'open_fact');
  });
}



// VRC.01.02-01 通知しない返信は本文に宛先がなくても、実際の参照先と呼びかけで分ける。
for (const target of ['human', 'bot', 'quote'] as const) {
  test('返信通知なしの会話 ' + target, () => withRoom(async r => {
    await r.boot();
    // 前提 メンション通知を切り、別の人またはBotの発言に直接返信する。
    const old = r.message('QuestのShow AvatarとPhysBonesの件なんだけど', 'parent');
    Object.assign(old, {author: target === 'bot' ? {id:bot,bot:true} : {id:'other',bot:false}});
    await r.receive(old);
    const text = target === 'human' ? 'そっちのQuestではPhysBones何本動いた？'
      : (target === 'quote' ? mention : '') + 'そこんとこどうなん？';
    // もし 個人の実測を尋ねるか、ボットに疑問を向ける。
    const next = r.message(text, 'next', room, old.id);
    assert.equal(next.mentions.repliedUser, null);
    await r.receive(next);
    // ならば 人への質問には沈黙し、Bot宛は通知なしで新しい問いに一度返す。
    if (target === 'human') {
      assert.deepEqual(r.searches, []);
      assert.deepEqual(r.prompts, []);
      assert.deepEqual(r.sent, []);
      return;
    }
    assert.deepEqual(r.sent.map(m => m.reply?.messageReference), ['next']);
    assert.equal(r.sent[0]?.allowedMentions?.repliedUser, false);
    assert.match(r.sent[0]?.content ?? '', /Quest単体.*\n出典/u);
  }));
}
