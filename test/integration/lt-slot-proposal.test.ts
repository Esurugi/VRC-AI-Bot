import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ButtonInteraction, ModalBuilder, TextChannel } from 'discord.js';
import { loadConfig } from '../../src/app/config.js';
import { createContainer } from '../../src/app/container.js';
import type { LtContext } from '../../src/core/ops/domain/lt-ticket.js';
import { handleTicketModalTrigger, type TicketActionEnv } from '../../src/platform/discord/ops-ticket-interactions.js';
import { Result, type ChannelId, type IsoDate, type UserId } from '../../src/shared/types.js';

const first = '2026-12-14' as IsoDate;
const second = '2026-12-21' as IsoDate;
const third = '2026-12-28' as IsoDate;
function fixture(t: {after: (fn: () => void) => void}) {
  const clock = { now: () => new Date('2026-12-14T09:05:00Z') };
  const app = loadConfig({ DISCORD_GUILD_ID: '100000000000000001', DISCORD_APPLICATION_ID: '100000000000000098',
    DISCORD_BOT_TOKEN:'offline', BOT_DB_PATH:':memory:', BOT_OPS_CONFIG_PATH:'config/ops-config.test.example.json' });
  const config = { ...app.schedule, maxSlotsPerMeetup: 2 };
  const ops = createContainer({ ...app, schedule:config }, {
    postOpeningNotice: async () => Result.err('offline'), postWeeklyAnnouncement: async () => Result.err('offline'),
  }, clock);
  t.after(() => ops.close());
  const tickets = ops.tickets;
  const actor = '100000000000000010' as UserId;
  async function open(i:number) {
    const ctx: LtContext = { guildId:config.guildId, channelId:('10000000000000002' + i) as ChannelId,
      userId:('10000000000000003' + i) as UserId,roleIds:[],privateChannel:true };
    const admin = {...ctx,userId:actor,roleIds:config.operatorRoleIds};
    const {ticketId} = Result.unwrap(await tickets.open(ctx, {privateNotes:'PRIVATE_CANARY'}));
    const candidate = (eventDate:IsoDate,slotIndex:number) => ({ ticketId, eventDate,slotIndex,
      publicTitle:'公開用の演題',publicSpeakerName:'登壇者',publicSummary:'概要' });
    const offer = async (date:IsoDate,slot:number) => Result.unwrap(await tickets.propose(admin,candidate(date,slot)));
    const confirm = async (date:IsoDate,slot:number) => Result.unwrap(await tickets.confirm(ctx,await offer(date,slot)));
    async function modal() {
      let fields: Record<string,string | undefined> = {};
      const customId = 'ops:ticket:propose:' + ticketId;
      const input = {
        customId, showModal: async (m:ModalBuilder) => {
          const data = m.toJSON();
          assert.equal(data.custom_id, 'ops:modal:propose:' + ticketId);
          assert.doesNotMatch(JSON.stringify(data),/PRIVATE_CANARY/);
          for(const row of data.components) {
            if (!('components' in row)) continue;
            const field = row.components[0];
            if (field && 'custom_id' in field && 'value' in field) fields[field.custom_id] = String(field.value);
          }
        },
      };
      const boundary: TicketActionEnv = {
        config, tickets, clock, user:actor, roleIds:[...admin.roleIds], bot:app.applicationId,
        channelId:ctx.channelId, isOperator:true, matchesApplicant:ops.matchesApplicant,
        getText:async()=>null, gateway:{} as TicketActionEnv['gateway'], privateApplicant:()=>ctx.userId,
        resolvePrivateTicket:async()=>({ok:true,applicant:ctx.userId,ctx:admin,ch:{} as TextChannel}),
        replyNow:async()=>{}, reject:async(_action,_code,message)=>assert.fail(message),
      };
      assert.equal(await handleTicketModalTrigger(input as unknown as ButtonInteraction, boundary), true);
      return fields;
    }
    return {ctx,admin,offer,confirm,modal,candidate};
  }
  return {open,tickets,publication:ops.publication};
}

// VRC.04.02-01 前提 1枠目は確定済み もし 運営が別の申請の提案を開く ならば 同日の空き枠が選ばれる
test('L1 確定済みの枠を提案モーダルの初期値にしない', async t => {
  const {open} = fixture(t);
  await (await open(1)).confirm(first,1);
  const next = await open(2);
  assert.deepEqual(await next.modal(), {date:first,slot:'2'});
});

// VRC.04.02-01 前提 満枠の後が休会 もし 提案画面を開く ならば 次回の空きを案内する
test('L2 満枠と運営が休会にした日を飛ばす', async t => {
  const {open,publication} = fixture(t);
  await (await open(1)).confirm(first,1);
  await (await open(2)).confirm(first,2);
  assert.equal(publication.adjust(second,'休会','',true).ok,true);
  const next = await open(3);
  assert.deepEqual(await next.modal(), {date:third,slot:'1'});
});

// VRC.04.02-02 前提 手動提案後に競合 もし 申請者が承諾を試み運営が再提案する ならば 受付は重複せず新しい空きを示す
test('L3 提案後に埋まった枠は再選択し、公開用入力は残す', async t => {
  const {open,tickets} = fixture(t);
  const a = await open(1), b = await open(2);
  const offer = await a.offer(first,2);
  assert.equal((await a.modal()).slot,'2');
  await b.confirm(first,2);
  assert.deepEqual(await tickets.confirm(a.ctx,offer),{ok:false,error:'slot_conflict'});
  const fields = await a.modal();
  assert.equal(fields.title, '公開用の演題');
  assert.equal(fields.slot,'1');
  assert.equal(fields.date,first);
});

test('手動の別日候補と、取消で空いた枠を引き続き選べる', async t => {
  const {open,tickets} = fixture(t);
  const a = await open(1), b = await open(2);
  const {registrationId} = await a.confirm(first,1);
  await b.offer(second,2);
  assert.equal((await b.modal()).date, second);
  assert.equal((await b.modal()).slot,'2');
  assert.equal((await tickets.cancel(a.admin,registrationId,'本人からの辞退')).ok,true);
  assert.deepEqual(await (await open(3)).modal(), {date:first,slot:'1'});
});
