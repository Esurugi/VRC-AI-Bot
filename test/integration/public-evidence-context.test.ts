import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createKnowledge} from '../../src/app/phase2-knowledge.js';
import {buildVisibleFtsPort} from '../../src/app/phase2-chat-ports.js';
import {SqliteClient} from '../../src/platform/storage/sqlite-client.js';

const query = 'VRChat PhysBones Show Avatar';
const details = {guildId:'test',channelId:'public',query,maxAgeMs:60_000,nowMs:Date.parse('2026-12-14T01:00Z')};
async function lookup(bodies:string[], platform='Quest', version?:string) {
  const db=new SqliteClient({path:':memory:'});
  try {
    assert.ok(db.applyMigrations().ok);
    let n=0;
    const k=createKnowledge(db,{
      inspect:async ()=>'allow',
      fetch:async () => ({kind:'body',title:version?'重み量子化':'VRChat PhysBones',
        body:bodies[n++]!,fetchedAt:new Date(details.nowMs-3000+n).toISOString()}),
    });
    for(let i=0;i<bodies.length;i++){
      const r=await k.save({guildId:'test',channelId:'article',userId:'author',scope:'public',text:'https://example.org/'+i+' を保存して'});
      assert.equal(r.status,'saved');
    }
    return await buildVisibleFtsPort(k).lookup({...details,...(platform?{platform}:{}),
      ...(version?{version,query:'重み量子化 (llama.cpp Q4_K_M)'}:{})});
  }finally{db.close()}
}

// VRC.02.02-01 前提 キーワードの一部が別単語にも現れる もし 資料を取り出す ならば 別の話・機種・版を根拠にしない
for(const text of [
  'VRChat の Quest 版は動画投稿の容量に上限があります。',
  'Questの Avatar Slideshow の人数上限は10人。',
  'Windows版専用のShow Avatar request limit は毎秒10回です。',
  'Quest Air Linkでの Show Avatar の制限は別です。',
]){
  test('部分一致と適用条件を区別する '+text,async()=>assert.deepEqual(await lookup([text]),[]));
}

test('別の量子化方式を版の接頭辞で採用しない',async()=>{
  assert.deepEqual(await lookup(['混合版 (llama.cpp の形式 Q4_K_M) 専用のメモリ上限。'],'','Q4_K'),[]);
});

// VRC.02.02-02 前提 新しい20件は別条件 もし 個別の条件で尋ねる ならば 21件目の有効な記事を採用
test('機種を絞った後に表示件数を制限する',async()=>{
  const hit=await lookup(['Quest単体の Show Avatar で戻らない上限があります。',...Array<string>(20).fill('PC版の Show Avatar は別の条件です。')]);
  assert.deepEqual(hit.map(h=>h.url),['https://example.org/0']);
});

test('概要より根拠のある段落を優先し、元の文字位置を保つ',async()=>{
  const hit=await lookup(['İ Questの Show Avatar の概要。'+'説明。'.repeat(210)+'\nQuest単体では Show Avatar でも上限超過分は戻らない。']);
  assert.match(hit[0]?.body??'',/Quest単体では Show Avatar でも上限超過分/);
  assert.doesNotMatch(hit[0]?.body ?? '', /[\ud800-\udfff]/u);
});

// VRC.02.02-02 機種自体が対象外の資料と、その機種の仕様が操作を認めない資料を区別する。
for (const [platform, exclusion] of [
  ['Quest', 'Quest単体用ではありません。'],
  ['Quest', 'Quest単体には非対応です。'],
  ['Quest', 'この資料はQuest版を対象としません。'],
  ['PC', 'PC版は対象外です。'],
  ['PC', 'This page does not apply to PC. '],
] as const) {
  test('適用外の資料を除く '+exclusion, async () => {
    const applicable = platform + 'ではShow AvatarでもPhysBonesの上限は回避できません。';
    const other = exclusion + 'Show AvatarでPhysBonesの上限は99個です。';
    assert.deepEqual(await lookup([other],platform),[]);
    const found=await lookup([applicable,other],platform);
    assert.equal(found.length,1);
    assert.equal(found[0]?.body,applicable);
  });
}
