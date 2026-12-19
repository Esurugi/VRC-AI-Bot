import assert from 'node:assert/strict';
import {test} from 'node:test';
import type { ButtonInteraction, MessageEditOptions } from 'discord.js';
import {createGovernance} from '../../src/core/governance/governance.js';
import {createPhase2GovernanceUiHandler} from '../../src/platform/discord/phase2-governance-ui.js';
import {SqliteGovernanceStore} from '../../src/platform/storage/repositories/sqlite-governance-store.js';
import {SqliteClient} from '../../src/platform/storage/sqlite-client.js';
import type {GuildId} from '../../src/shared/types.js';

// VRC.06.01-01 先行する別の申請に押し出された有効な要望を、IDと版で安全に確認する。
for(const count of [4, 53]){
  test('非公開の一覧から' + (count + 1) + '件目の依頼へ移動できる',async t=>{
    const client = new SqliteClient({path:':memory:'});
    t.after(()=>client.close());
    assert.ok(client.applyMigrations().ok);
    let time=100;
    const service = createGovernance({now:()=>time,operatorRoles:['staff'],reviewThreshold:2,store:new SqliteGovernanceStore(client)});
    const guildId='example' as GuildId;
    const ui=createPhase2GovernanceUiHandler({guildId,maintenanceRoleIds:['staff'],governance:service,
      draftTtlMs:1000,clock:{now:()=>new Date(time)}});
    const register=(id:string,version:number,authorId:string,expiresAt:number,body:string)=>
      service.registerDraft({id,guildId,scope:'private-draft',version,authorId,expiresAt,body});
    // 前提 先に保存した有効な要望を、確認者本人の申請と期限切れの申請が覆っている。
    await register('z-target',1,'author',2000,'会場案内の漢字に読みを添えてください。');
    for(let i=0;i<count;i++){
      time++;
      await register('a-'+i,1,i%2===0?'reviewer':'someone',i%2===0?2000:200,'無関係の内容'+i);
    }
    time=300;
    async function click(customId:string){
      let text='';
      let buttons:string[]=[];
      const input={user:{id:'reviewer',bot:false},member:{roles:['staff']},id:'e-'+(++time),guildId,
        inGuild:()=>true,customId,editReply:async (v:MessageEditOptions)=>{
          text=v.content??'';
          buttons=[...JSON.stringify(v.components??[]).matchAll(/"custom_id":"([^"]+)"/gu)].map(m=>m[1]!);
          assert.ok(text.length<=2000);
          assert.ok((v.components?.length??0)<=5);
        }};
      await ui.handleButton(input as unknown as ButtonInteraction);
      assert.doesNotMatch(text,/無関係の内容/);
      return {text,buttons};
    }
    // もし 途中で新着が挟まっても、実際のボタンだけをたどって確認する。
    let page=await click('p2:gov:drafts');
    await register('a-fresh',1,'someone',2000,'無関係の内容 新着');
    let chosen:string|undefined;
    for(let i=0;i<20;i++){
      chosen=page.buttons.find(k=>k==='p2:gov:review:z-target:1');
      if(chosen) break;
      const next=page.buttons.find(k=>k.startsWith('p2:gov:page:'));
      if(!next) break;
      page=await click(next);
    }
    // ならば 表示中の版を承認しても違う版・別の依頼には効かない。
    assert.ok(chosen);
    const original=await click(chosen);
    assert.match(original.text,/会場案内の漢字/);
    const old=original.buttons.find(k=>k.startsWith('p2:gov:approve:z-target:1:'));
    assert.ok(old);
    await register('z-target',2,'author',2000,'改訂後の案内を確認してください。');
    await click(old);
    assert.deepEqual(client.prepare('SELECT COUNT(*) AS n FROM governance_approvals').get(),{n:0});
    assert.doesNotMatch((await click(chosen)).text,/改訂後/);
    const current=await click('p2:gov:review:z-target:2');
    assert.match(current.text,/改訂後の案内/);
    const valid=current.buttons.find(k=>k.startsWith('p2:gov:approve:z-target:2:'));
    assert.ok(valid);
    await click(valid);
    assert.deepEqual(client.prepare('SELECT draft_id, version, body FROM governance_approvals').all(),
      [{draft_id:'z-target',version:2,body:'改訂後の案内を確認してください。'}]);
  });
}

// VRC.06.01-01 申請時の権限が失効したと観測してから、古い版に新しい承認を付けない。
for (const stage of ['確認後','再起動','承認済み','確認応答中の確認者失効','読取直後の確認者失効']) {
  test('観測された申請権限の失効 '+stage, async t=>{
    const client=new SqliteClient({path:':memory:'});
    t.after(()=>client.close());
    assert.ok(client.applyMigrations().ok);
    const guildId='example' as GuildId;
    let now=200;
    const open=()=>{
      const governance=createGovernance({now:()=>now,operatorRoles:['staff'],reviewThreshold:2,
        store:new SqliteGovernanceStore(client)});
      return createPhase2GovernanceUiHandler({guildId,maintenanceRoleIds:['staff'],draftTtlMs:10000,governance,clock:{now:()=>new Date(now)}});
    };
    let ui=open();
    const action=async(user:string,roles:string[],customId:string)=>{
      let keys:string[]=[];
      const input={user:{id:user,bot:false},id:'ev'+(++now),member:{roles},customId,inGuild:()=>true,guildId,
        fields:{getTextInputValue:(k:string)=>({draft_id:'private',version:'1',body:'案内を修正'} as Record<string,string>)[k]},
        editReply:async (m:MessageEditOptions)=>{
          if(stage==='確認応答中の確認者失効' && customId==='p2:gov:review:private:1') {
            await action('reviewer',[],'p2:gov:drafts');
          }
          keys=[...JSON.stringify(m.components??[]).matchAll(/"custom_id":"([^"]+)"/gu)].map(match=>match[1]!);
        }};
      if(customId==='p2:gov:modal:draft') await ui.handleModalSubmit(input as never);
      else await ui.handleButton(input as never);
      return keys.find(k=>k.startsWith('p2:gov:approve:'));
    };
    await action('owner',['staff'],'p2:gov:modal:draft');
    const review='p2:gov:review:private:1';
    const opening=action('reviewer',['staff'],review);
    if(stage==='読取直後の確認者失効') await action('reviewer',[],'p2:gov:drafts');
    const approved=await opening;
    assert.ok(approved);
    if(stage==='承認済み') await action('reviewer',['staff'],approved);
    if(!stage.endsWith('確認者失効')) await action('owner',[],'p2:gov:drafts');
    if(stage==='再起動')ui=open();
    const later=stage==='再起動'?await action('reviewer',['staff'],review):approved;
    if(later)await action('reviewer',['staff'],later);
    const rows=client.prepare('SELECT body FROM governance_approvals').all();
    assert.deepEqual(rows,stage==='承認済み'?[{body:'案内を修正'}]:[]);
  });
}
