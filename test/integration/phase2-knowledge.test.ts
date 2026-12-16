// Proposed seam, not yet in 9189a4e. Import/shape/schema failure is BLOCKED, never behavioural RED.
// Run with the existing test/ops/public-export-boundary.test.ts (LT -> announcements/calendar/export).
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { SqliteClient } from '../../src/platform/storage/sqlite-client.js';
import { Result } from '../../src/shared/types.js';

type Verdict = 'allow'|'deny'|'unknown';
type Page = { kind:'body'; body:string; title:string; fetchedAt:string } |
  { kind:'snippet'; text:string } | { kind:'redirect'; next:string } | { kind:'failed' };
type Transport = {
  inspect(url:string, stage:'target'|'connect'):Promise<Verdict>;
  fetch(url:string):Promise<Page>;
};
type Scope = 'public'|'limited'|'unknown';
type Knowledge = {
  save(x:{guildId:string; channelId:string; userId:string; text:string; scope:Scope}):
    Promise<{status:'saved'|'not_saved'}>;
  recall(x:{guildId:string; channelId:string; userId:string; query:string; mode:'chat'|'named'|'research';
    destination:'public'|'limited'; allowedChannels:string[]; limit:number}):
    Promise<{total:number; sources:string[]; reply:string; externalEvidence:{sourceUrl:string; text:string}[]}>;
};
type Factory = (db:SqliteClient, transport:Transport)=>Knowledge;
const base = 'https://example.org/';
const stamp = '2026-01-01T00:00:00.000Z';
const keyword = '星雲観測会';
const body = '星雲観測会では青い望遠鏡を使います。';
const actor = {guildId:'g',channelId:'room',userId:'reader'};
const query = {...actor,query:keyword,mode:'named',destination:'public',allowedChannels:[],limit:1} as const;
function page(text=body):Page {return {kind:'body',title:keyword,body:text,fetchedAt:stamp};}

async function setup(t:TestContext) {
  const modulePath = '../../src/app/phase2-knowledge.js';
  const {createKnowledge} = await import(modulePath) as {createKnowledge:Factory};
  if (typeof createKnowledge !== 'function') throw Error('BLOCKED: missing production factory');
  const dir = mkdtempSync(join(tmpdir(),'vrc-k-'));
  const path = join(dir,'test.sqlite');
  const pages = new Map<string, Page>([[base+'article',page()]]);
  const decisions = new Map<string,Verdict>();
  const log:string[] = [];
  const transport:Transport = {
    async inspect(url,stage){const key=stage+':'+url; log.push(key);return decisions.get(key)??'allow';},
    async fetch(url){log.push('fetch:'+url);return pages.get(url)??{kind:'failed'};}
  };
  let client:SqliteClient|undefined;
  t.after(()=>{client?.close();rmSync(dir,{recursive:true,force:true});});
  function open(){
    client?.close();
    client=new SqliteClient({path,clock:{now:()=>new Date(stamp)}});
    Result.unwrap(client.applyMigrations());
    const db=client.getDatabase();
    const service=createKnowledge(client,transport);
    return {db,service};
  }
  let current=open();
  return {pages,decisions,log,get db(){return current.db;},reopen(){current=open();},
    save:(id:string,scope:Scope='public',guildId='g')=>current.service.save({...actor,guildId,scope,text:'この記事を覚えておいて '+base+id}),
    recall:(overrides:Partial<Parameters<Knowledge['recall']>[0]>={})=>
      current.service.recall({...query,allowedChannels:[],...overrides}),
    rows:()=>current.db.prepare('SELECT source_url,body_sha256,fetched_at FROM knowledge_documents ORDER BY source_url').all(),
    hits:()=>current.db.prepare('SELECT rowid FROM knowledge_fts WHERE knowledge_fts MATCH ?').all(keyword)
  };
}

test('K01 verified natural-language save survives restart; failed and snippet-only do not index',async t=>{
  const k=await setup(t);
  k.pages.set(base+'snippet',{kind:'snippet',text:keyword});
  assert.equal((await k.save('article')).status,'saved');
  for(const id of ['missing','snippet']) {
    assert.equal((await k.save(id)).status,'not_saved');
    assert.ok(k.log.includes('fetch:'+base+id));
  }
  k.reopen();
  assert.deepEqual(k.rows(),[{source_url:base+'article',body_sha256:createHash('sha256').update(body).digest('hex'),fetched_at:stamp}]);
  assert.equal(k.hits().length,1);
});

test('K02 chat, named and research recall the same Japanese article, not unrelated topics',async t=>{
  const k=await setup(t);
  assert.equal((await k.save('article')).status,'saved');
  k.reopen();
  for(const mode of ['chat','named','research'] as const){
    const result=await k.recall({mode,channelId:'elsewhere'});
    assert.deepEqual(result.sources,[base+'article']);
    assert.equal(result.total,1);
    assert.match(result.reply,/望遠鏡/);
    const miss=await k.recall({mode,query:'製パン発酵'});
    assert.deepEqual([miss.total,miss.sources,miss.externalEvidence],[0,[],[]]);
  }
});

test('K03 scope before total/limit, permission loss, no private external evidence',async t=>{
  const k=await setup(t);
  for(const [id,scope,guild] of [['SECRET_limited','limited','g'],['SECRET_foreign','public','g2'],['SECRET_old','unknown','g']] as const){
    k.pages.set(base+id,{kind:'body',body:keyword.repeat(5)+' '+id,title:keyword+' '+id,fetchedAt:stamp});
    assert.equal((await k.save(id,scope,guild)).status,'saved');
  }
  assert.equal((await k.save('article')).status,'saved');
  k.db.prepare('INSERT INTO lt_tickets (ticket_id,guild_id,ticket_channel_id,applicant_user_id,status,private_notes,draft_title,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?)')
    .run('ticket','g','room','reader','confirmed',keyword+' SECRET_LT',keyword,stamp,stamp);
  k.reopen();
  assert.equal(k.rows().length,4);
  const authorized=await k.recall({destination:'limited',allowedChannels:['room'],limit:10,mode:'research'});
  assert.equal(authorized.total,2);
  assert.ok(authorized.sources.includes(base+'SECRET_limited'));
  assert.doesNotMatch(JSON.stringify(authorized),/SECRET_(foreign|old|LT)/);
  assert.doesNotMatch(JSON.stringify(authorized.externalEvidence),/SECRET_/);
  for(const destination of ['limited','public'] as const){
    for(const limit of [1,10]){
      const result=await k.recall({destination,allowedChannels:destination==='limited'?[]:['room'],limit,mode:'research'});
      assert.equal(result.total,1);
      assert.deepEqual(result.sources,[base+'article']);
      assert.ok(result.externalEvidence.some(e=>e.sourceUrl===base+'article'));
      assert.doesNotMatch(JSON.stringify(result),/SECRET_/);
    }
  }
});

test('K04 deny/unknown stop before retrieval at each decision, including transitions',async t=>{
  const k=await setup(t);
  const start=base+'start', end=base+'article';
  k.pages.set(start,{kind:'redirect',next:end});
  const trace=['target:'+start,'connect:'+start,'fetch:'+start,'target:'+end,'connect:'+end,'fetch:'+end];
  for(const i of [0,1,3,4]) for(const decision of ['deny','unknown'] as const){
    k.log.length=0;k.decisions.clear();k.decisions.set(trace[i]!,decision);
    assert.equal((await k.save('start')).status,'not_saved');
    assert.deepEqual(k.log,trace.slice(0,i+1));
    k.reopen();
    assert.deepEqual(k.rows(),[]);assert.deepEqual(k.hits(),[]);
  }
  k.log.length=0;k.decisions.clear();
  assert.equal((await k.save('start')).status,'saved');
  assert.deepEqual(k.log,trace);
});

test('K04 failure during real SQLite write leaves neither article nor index',async t=>{
  const k=await setup(t);
  k.db.exec("CREATE TRIGGER stop_insert AFTER INSERT ON knowledge_documents BEGIN SELECT RAISE(ABORT,'K04_fault'); END");
  assert.equal((await k.save('article')).status,'not_saved');
  assert.ok(k.log.includes('fetch:'+base+'article'));
  k.reopen();
  assert.deepEqual(k.rows(),[]);assert.deepEqual(k.hits(),[]);
  k.db.exec('DROP TRIGGER stop_insert');
  assert.equal((await k.save('article')).status,'saved');
  k.reopen();
  assert.equal(k.rows().length,1);assert.equal(k.hits().length,1);
});
