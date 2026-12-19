import assert from 'node:assert/strict';
import {test, type TestContext} from 'node:test';
import {spawnSync} from 'node:child_process';
import {mkdtempSync,rmSync,existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import Database from 'better-sqlite3';
import type { ButtonInteraction, ModalSubmitInteraction, ModalBuilder, MessageEditOptions } from 'discord.js';
import {createGovernance} from '../../src/core/governance/governance.js';
import {createPhase2GovernanceUiHandler} from '../../src/platform/discord/phase2-governance-ui.js';
import {SqliteGovernanceStore} from '../../src/platform/storage/repositories/sqlite-governance-store.js';
import {SqliteClient} from '../../src/platform/storage/sqlite-client.js';
import type {GuildId} from '../../src/shared/types.js';

const guild = '100000000000000001' as GuildId;
const approved = '告知文の句読点を確認してください。';
const unapproved = '差し替え後の未確認の内容';
const id = 'sample';
const fields = (version:number,body:string) => ({draft_id:id,version:String(version),body});

function trial(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'vrc-handoff-'));

  const path = join(dir,'sender.sqlite');
  const inbox = join(dir,'private-receiver.sqlite');
  const client = new SqliteClient({path});
  let closed = false;
  const stop = () => { if(!closed){ client.close();closed = true; } };
  t.after(()=>{try{stop();}finally{rmSync(dir,{recursive:true,maxRetries:4,retryDelay:120});}});
  assert.ok(client.applyMigrations().ok);
  let now = Date.parse('2026-12-14T07:00:00Z');
  const governance=createGovernance({now:()=>now,operatorRoles:['staff'],reviewThreshold:2,store:new SqliteGovernanceStore(client)});
  const ui=createPhase2GovernanceUiHandler({guildId:guild,maintenanceRoleIds:['staff'],draftTtlMs:5000,
    governance,clock:{now:()=>new Date(now)}});
  let seq=0;
  async function send(user:string,customId:string,submission?:Record<string,string>,role=true) {
    let message='';
    let buttons:string[]=[];
    let inputs:string[]=[];
    const input={user:{id:user,bot:false},member:{roles:role?['staff']:[]},guildId:guild,
      inGuild:()=>true,id:'event-'+(++seq),customId,
      fields:{getTextInputValue:(k:string)=>submission?.[k]??''},
      showModal:async (m:ModalBuilder)=>{inputs=m.toJSON().components.flatMap(row=>
        'components' in row ? row.components.flatMap(c=>'custom_id' in c?[c.custom_id]:[]):[]);},
      editReply:async (value:MessageEditOptions)=>{
        message=value.content??'';
        const data=JSON.stringify(value.components??[]);
        buttons=[...data.matchAll(/"custom_id":"([^"]+)"/gu)].map(match=>match[1]!);
        assert.deepEqual(value.allowedMentions?.parse,[]);
      }};
    if(submission)await ui.handleModalSubmit(input as unknown as ModalSubmitInteraction);
    else if(customId==='p2:gov:draft_new')await ui.handleModalTrigger(input as unknown as ButtonInteraction);
    else await ui.handleButton(input as unknown as ButtonInteraction);
    return {message,buttons,inputs};
  }
  async function review(user='reviewer') {
    const listed=await send(user,'p2:gov:drafts');
    const reviewButton=listed.buttons.find(b=>b.startsWith('p2:gov:review:'));
    return reviewButton ? send(user,reviewButton) : listed;
  }
  async function register(version=1,body=approved) {
    const result=await send('author','p2:gov:modal:draft',fields(version,body));
    assert.match(result.message,/登録しました/u);
  }
  const records=()=>client.getDatabase().prepare('SELECT * FROM governance_approvals').all() as Record<string,unknown>[];
  function receive() {
    const result=spawnSync(process.execPath,['--import','tsx','src/maintenance-receive.ts','--source',path,
      '--guild',guild,'--inbox',inbox],{encoding:'utf8',windowsHide:true,timeout:15000});
    assert.equal(result.status,0,result.stderr);
    assert.doesNotMatch(result.stdout+result.stderr,/句読点|差し替え後/u);
    return JSON.parse(result.stdout);
  }
  return {send,review,register,records,stop,inbox,receive,expire:()=>{now+=6000;}};
}

// VRC.06.01-01 前提 保守ロールの申請者 もし 非公開フォームを開く ならば 要望本文も入力できる
test('M1 実モーダルに要望本文の欄がある',async t=>{
  const x=trial(t);
  const modal=await x.send('author','p2:gov:draft_new');
  assert.deepEqual(modal.inputs,['draft_id','version','body']);
});

// VRC.06.01-01 前提 依頼を登録済み もし 他の運営が確認 ならば 承認ボタンと同じ面にその版の本文が出る
test('M2 別の権限者だけが本文を確認して承認する',async t=>{
  const x=trial(t);await x.register();
  const blocked=await x.send('outsider','p2:gov:drafts',undefined,false);
  assert.ok(!blocked.message.includes(approved));
  const review=await x.review();
  assert.ok(review.message.includes(approved));
  assert.match(review.message,/sample.*v1/s);
  assert.equal(review.buttons.filter(b=>b.startsWith('p2:gov:approve:')).length,1);
});

// VRC.06.01-02 前提 受取側が停止 もし 承認後に別版を登録し受取側だけ起動 ならば 承認した原版を一度だけ受領
test('M3 停止をまたいで承認した本文と版だけが独立した受取DBに届く',async t=>{
  const x=trial(t);await x.register();
  const review=await x.review();
  const button=review.buttons.find(b=>b.startsWith('p2:gov:approve:'));
  assert.ok(button);
  const sameVersion=await x.send('author','p2:gov:modal:draft',fields(1,unapproved));
  assert.doesNotMatch(sameVersion.message,/登録しました/);
  await x.send('reviewer',button);
  await x.send('reviewer',button);
  assert.equal(x.records().length,1);
  assert.equal(x.records()[0]?.body,approved);
  // A denied revision shares the same sender DB as a valid approval.
  await x.send('author','p2:gov:modal:draft',{...fields(1,'未承認の別件'),draft_id:'rejected'});
  const listed=await x.send('reviewer','p2:gov:drafts');
  const reference=listed.buttons.find(b=>b.startsWith('p2:gov:review:rejected:'));
  const rejected=reference ? await x.send('reviewer',reference) : listed;
  const rejectButton=rejected.buttons.find(b=>b.startsWith('p2:gov:approve:rejected:'));
  assert.ok(rejectButton);
  await x.send('author',rejectButton);
  assert.equal(x.records().length,1);
  await x.register(2,unapproved);
  x.expire();
  assert.equal(existsSync(x.inbox),false);
  x.stop();
  assert.equal(x.receive().received,1);
  assert.equal(x.receive().received,0);
  const db=new Database(x.inbox,{readonly:true,fileMustExist:true});
  try {
    assert.deepEqual(db.prepare('SELECT draft_id,version,body FROM received_requests').all(),[{draft_id:id,version:1,body:approved}]);
    assert.equal(db.serialize().includes(Buffer.from(unapproved)),false);
    assert.equal(db.serialize().includes(Buffer.from('未承認の別件')),false);
    assert.deepEqual(db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all(),[{name:'received_requests'}]);
  } finally {db.close();}
});

for(const reason of ['自己承認','権限失効','期限切れ','差し替え']) {
  test('拒否した申請は渡さない '+reason,async t=>{
    const x=trial(t);await x.register();
    const draft=await x.review();
    const button=draft.buttons.find(b=>b.startsWith('p2:gov:approve:'));
    assert.ok(button);
    if(reason==='期限切れ')x.expire();
    if(reason==='差し替え')await x.register(2,unapproved);
    await x.send(reason==='自己承認'?'author':'reviewer',button,undefined,reason!=='権限失効');
    assert.deepEqual(x.records(),[]);
    assert.equal(existsSync(x.inbox),false);
  });
}
