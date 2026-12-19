import assert from 'node:assert/strict';
import {test, type TestContext} from 'node:test';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {ChannelType, Events, type Message, type MessageCreateOptions} from 'discord.js';
import {loadConfig} from '../../src/app/config.js';
import {start} from '../../src/app/lifecycle.js';
import {createPhase2Runtime} from '../../src/app/phase2-runtime.js';
import {DiscordGatewayImpl} from '../../src/platform/discord/discord-gateway.js';
import {Result, type GuildId} from '../../src/shared/types.js';

const guildId='100000000000000001' as GuildId;
const bot='100000000000000090';
const channelId='100000000000000091';
const call='<@'+bot+'> ';
const url='https://example.org/schedule';
async function scenario(t:TestContext,topic:string,description:string,old=false) {
  const dir=mkdtempSync(join(tmpdir(),'article-match-'));
  let now=Date.parse('2026-12-17T07:00:00Z');
  let seq=0;
  const sent:string[]=[];
  const prompts:string[]=[];
  const searches:string[]=[];
  const gateway=new DiscordGatewayImpl({applicationId:bot,token:'offline',guildId,phase2Enabled:true});
  const client=gateway.getClient();
  Object.defineProperty(client,'user',{value:{id:bot}});
  const channel={guildId,id:channelId,type:ChannelType.GuildText,isThread:()=>false,
    permissionsFor:()=>({has:()=>true}),send:async(p:MessageCreateOptions)=>{
      sent.push(p.content??'');return {id:'reply-'+ ++seq};
    }};
  client.guilds.cache.set(guildId,{roles:{everyone:{id:guildId}},members:{me:{id:bot}}} as never);
  client.channels.cache.set(channelId,channel as never);
  const env={DISCORD_APPLICATION_ID:bot,DISCORD_GUILD_ID:guildId,DISCORD_BOT_TOKEN:'offline',BOT_OPS_CONFIG_PATH:'config/ops-config.test.example.json',
    BOT_DB_PATH:join(dir,'sample.sqlite'),BOT_PHASE2_CONFIG_PATH:'test',OPENROUTER_API_KEY:'offline',OPENROUTER_FREE_MODEL:'sample:free'};
  let stop:(()=>Promise<void>)|undefined;
  t.after(async()=>{try{if(stop)await stop();else await gateway.stop();}finally{rmSync(dir,{recursive:true,maxRetries:3,retryDelay:120})}});
  const app=createPhase2Runtime({config:loadConfig(env),env,gateway,clock:{now:()=>new Date(now)},
    readJson:()=>({mode:'phase2',guildId,chatSearch:{channelIds:[channelId],shadowOnly:false,
      decisionProvider:'mock',cooldownMs:1000,deadlineMs:8000,ftsMaxAgeMs:60000,nonMentionDailyCap:10,jevMonthlyBudgetUsd:0},
      maintenance:{roleIds:['100000000000000099'],draftTtlMs:6000},moderation:{reviewThreshold:2,action:'human_review_only'},
      retry:{delaysMs:[100],timeoutMs:5000}}),
    knowledgeTransport:{inspect:async()=>'allow',fetch:async()=>({kind:'body',title:topic+'の案内',body:description,
      fetchedAt:new Date(now-(old?120000:0)).toISOString()})},
    searchProvider:{search:async q=>{searches.push(q.query);return Result.err('empty_results')}},
    fetchImpl:async(_url,opts)=>{
      prompts.push(String(opts?.body));
      return Response.json({model:'sample:free',choices:[{message:{content:'資料の記載を確認したよ。'},finish_reason:'stop'}]});
    }});
  stop=await start({...app.runtime,gateway:{login:async()=>Result.ok(undefined),isReady:()=>true,getClient:()=>client,stop:()=>gateway.stop()}});
  async function receive(text:string) {
    now+=1200;
    const prev=sent.length;
    const msg={guildId,channelId,channel,id:'input-'+ ++seq,createdTimestamp:now,content:text,author:{bot:false,id:'speaker'},
      mentions:{users:new Map(text.startsWith(call)?[[bot,{}]]:[]),repliedUser:null}} as unknown as Message<true>;
    client.emit(Events.MessageCreate,msg);
    await new Promise<void>(resolve=>setImmediate(resolve));
    return sent.slice(prev);
  }
  assert.match((await receive(call+url+' を覚えておいて'))[0]??'',/保存しました/);
  return {receive,searches,prompts};
}

for(const topic of ['星雲観測会','木彫り体験会']){
  for(const how of ['指名','調査','雑談']){
    // VRC.02.02 前提 公開資料を自然文で保存 もし 別の発言で尋ねる ならば その資料の出典が付く
    test('K3 '+topic+'の'+how+'から実際の送信口へ届く',async t=>{
      const body=topic+'の定員の上限は12名です。参加希望者は事前に連絡してください。';
      const s=await scenario(t,topic,body);
      const input=how==='指名'?call+'前に貼った'+topic+'の記事どれだっけ？':
        how==='調査'?call+topic+'の条件を調べて':topic+'の上限ってどうなってる？';
      const replies=await s.receive(input);
      assert.equal(replies.length,1);
      assert.ok(replies[0]?.endsWith('出典: '+url));
      assert.equal(s.searches.length,0);
      assert.match(s.prompts.join(' '),/上限は12名/);
    });
  }
}

// VRC.02.02-01 同じ題名でも本文で確認できない上限は推測しない
test('K4 出典の指名は成功し未記載の上限の質問では引用しない',async t=>{
  const s=await scenario(t,'星雲観測会','星雲観測会は屋外で望遠鏡を使う催しです。');
  const ref=await s.receive(call+'前に貼った星雲観測会の記事どれだっけ？');
  assert.ok(ref[0]?.endsWith('出典: '+url));
  const count=s.prompts.length;
  assert.deepEqual(await s.receive('星雲観測会の上限って何人？'),[]);
  assert.equal(s.prompts.length,count);
  assert.equal(s.searches.length,0);
});

for (const text of ['<@100000000000000019> 星雲観測会の上限は？','星雲観測会の上限は？自己解決した！','例のやつどうなん？']){
  test('保存した名称があっても参加の条件を守る '+text,async t=>{
    const s=await scenario(t,'星雲観測会','星雲観測会の参加上限は12名。');
    assert.deepEqual(await s.receive(text),[]);
    assert.deepEqual(s.searches,[]);
    assert.deepEqual(s.prompts,[]);
  });
}
test('鮮度切れの資料の名前だけで新しい照会を起こさない',async t=>{
  const s=await scenario(t,'星雲観測会','星雲観測会の参加上限は12名。',true);
  assert.deepEqual(await s.receive('星雲観測会の上限は？'),[]);
  assert.deepEqual(s.searches,[]);
  assert.deepEqual(s.prompts,[]);
});
