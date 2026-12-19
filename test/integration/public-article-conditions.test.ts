import {test} from 'node:test';
import assert from 'node:assert/strict';
import {SqliteClient} from '../../src/platform/storage/sqlite-client.js';
import {createKnowledge} from '../../src/app/phase2-knowledge.js';
import {matchPublicArticle} from '../../src/app/public-article.js';
const now=Date.parse('2026-12-14T01:00:00Z');
// VRC.02.02-01 一致した題名が指す条件を取り違えず、当該項目が次の文にある場合も根拠を保つ。
for(const [key,title,body,found] of [
  ['別の送迎','星雲観測会の案内','星雲観測会の送迎バスです。定員は4名。',false],
  ['撤回した定員','星雲観測会の案内','星雲観測会の定員は12名。訂正：定員は未定。',false],
  ['題名のみ','星雲観測会','受付の上限は10人。',true],
  ['引用の境目','星雲観測会の案内','あ'.repeat(467)+'。星雲観測会の定員は18名ではありません。',false],
  ['後続の受付条件','星雲観測会の案内','星雲観測会では青い望遠鏡を使います。受付の上限は10人。',true],
  ['疑問文の人数','星雲観測会の案内','星雲観測会の定員は18名？いいえ、まだ未定です。',false],
  ['他の会場の人数','星雲観測会の案内','星雲観測会は屋外です。参加者用の送迎車の定員は5名です。',false],
  ['否定した人数','星雲観測会の案内','星雲観測会の定員は18名ではありません。',false],
  ['部分一致の別の催し','空の星雲観測会の案内','空の星雲観測会の定員は3名です。',false],
  ['別の項目','星雲観測会の案内','星雲観測会のスタッフの募集上限は4名です。',false],
  ['別の会場','星雲観測会の案内','星雲観測会について。隣室の定員は25名です。',false],
] as const) {
  test('公開資料の条件を区別する '+key,async()=>{
    const db=new SqliteClient({path:':memory:'});
    try {
      assert.ok(db.applyMigrations().ok);
      const knowledge=createKnowledge(db,{inspect:async()=>'allow',fetch:async()=>({
        kind:'body',title,body,fetchedAt:new Date(now).toISOString()})});
      const place={guildId:'example',channelId:'public'};
      const url='https://example.org/sky';
      assert.equal((await knowledge.save({...place,userId:'user',scope:'public',text:url+' を保存して'})).status,'saved');
      const hit=matchPublicArticle(knowledge,{...place,at:now,id:'query',version:1,authorId:'other',
        authorClass:'human',text:'星雲観測会の上限って何人？',visibility:'public'},now,60_000);
      assert.equal(!!hit,found);
      if(found) {
        assert.equal(hit?.evidence.url,url);
        assert.match(hit?.evidence.body??'',/受付の上限は10人/u);
      }
    }finally{db.close()}
  });
}

// VRC.02.02-02 生成前・送信前に同じ版の根拠を同期で確認できる。
test('同じ公開原文を重ねて保存しても一つの出典に戻り、変更後は失効する', async t=>{
  const db=new SqliteClient({path:':memory:'});
  t.after(()=>db.close());
  assert.ok(db.applyMigrations().ok);
  let body='星雲観測会の定員は10名です。';
  const knowledge=createKnowledge(db,{inspect:async()=>'allow',fetch:async()=>({
    kind:'body',title:'星雲観測会',body,fetchedAt:new Date(now).toISOString()})});
  const save=async(channelId:string)=>knowledge.save({guildId:'example',channelId,userId:'user',
    scope:'public',text:'https://example.org/sky を保存して'});
  await save('one');
  await save('two');
  const hit=matchPublicArticle(knowledge,{guildId:'example',channelId:'one',at:now,id:'q',version:1,authorId:'other',
    authorClass:'human',text:'星雲観測会の定員は？',visibility:'public'},now,60_000);
  assert.ok(hit);
  const proof=hit.evidence as typeof hit.evidence & { isCurrent?: (clock:number)=>boolean };
  assert.equal(proof.isCurrent?.(now+60_000),true);
  assert.equal(proof.isCurrent?.(now+60_001),false);
  body='星雲観測会の定員は未定です。';
  await save('two');
  assert.equal(proof.isCurrent?.(now),false);
});
