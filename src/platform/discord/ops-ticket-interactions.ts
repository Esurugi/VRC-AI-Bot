import type { ButtonInteraction, ModalSubmitInteraction, TextChannel } from 'discord.js';
import type { LtContext } from '../../core/ops/domain/lt-ticket.js';
import type { OpsScheduleConfig } from '../../core/ops/domain/types.js';
import type { LtTicketService } from '../../core/ops/services/lt-ticket-service.js';
import {
  parseIsoDate,
  parseTicketId,
  type ChannelId,
  type Clock,
  type RoleId,
  type TicketId,
  type UserId,
} from '../../shared/types.js';
import type { DiscordGateway } from './discord-gateway.js';
import { ERR_DATE_FORMAT, ERR_OPERATOR_ONLY, formatLtErrorJa } from './ops-messages.js';
import { buildAdjustModal, buildApplicantDraftModal, buildCancelModal, buildProposeModal } from './ops-modals.js';
import { listSelectableMondays, singleButtonRow } from './ops-ui.js';

const quiet = { parse: [], repliedUser: false };

export interface TicketActionEnv {
  config: OpsScheduleConfig;
  gateway: DiscordGateway;
  tickets: LtTicketService;
  matchesApplicant: (channel: ChannelId, user: string) => boolean;
  clock: Clock;
  bot: string;
  user: UserId;
  channelId: ChannelId;
  roleIds: RoleId[];
  isOperator: boolean;
  getText: (id: string) => Promise<TextChannel | null>;
  privateApplicant: (ch: TextChannel, config: OpsScheduleConfig, bot: string) => string | undefined;
  resolvePrivateTicket: () => Promise<
    | { ok: true; ch: TextChannel; applicant: string; ctx: LtContext }
    | { ok: false; reason: string; message: string }
  >;
  replyNow: (content: string) => Promise<void>;
  reject: (action: string, reason: string, message: string) => Promise<void>;
}

function parseSlotNumber(raw: string): number | null {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const n = Number(trimmed);
  return Number.isSafeInteger(n) ? n : null;
}

export async function handleTicketModalTrigger(input: ButtonInteraction, env: TicketActionEnv): Promise<boolean> {
  if (input.customId.startsWith('lt:form:')) {
    if (input.customId !== 'lt:form:' + env.user) {
      await env.reject('lt:form', 'not_applicant', 'このボタンは申請者本人のみ操作できます。');
      return true;
    }
    await input.showModal(buildApplicantDraftModal(env.user));
    return true;
  }
  if (!input.customId.startsWith('ops:ticket:')) return false;
  const [, , action, ticketIdParam] = input.customId.split(':');
  if (action !== 'propose' && action !== 'adjust' && action !== 'cancel') return false;
  if (!env.isOperator) {
    await env.reject(`ops:ticket:${action}`, 'forbidden', ERR_OPERATOR_ONLY);
    return true;
  }
  const resolved = await env.resolvePrivateTicket();
  if (!resolved.ok) {
    await env.reject(`ops:ticket:${action}`, resolved.reason, resolved.message);
    return true;
  }
  if (!env.matchesApplicant(env.channelId, resolved.applicant)) {
    await env.reject(`ops:ticket:${action}`, 'ticket_not_found', formatLtErrorJa('ticket_not_found', env.config));
    return true;
  }
  const inspected = await env.tickets.inspect(resolved.ctx);
  if (!inspected.ok) {
    await env.reject(`ops:ticket:${action}`, inspected.error, formatLtErrorJa(inspected.error, env.config));
    return true;
  }
  const summary = inspected.value;
  if (summary.ticketId !== ticketIdParam) {
    await env.reject(`ops:ticket:${action}`, 'ticket_mismatch', 'このボタンはこのチャンネルの最新チケットと一致しません。もう一度 `/ops` を実行してください。');
    return true;
  }
  if (action === 'propose') {
    if (summary.status !== 'open' && summary.status !== 'proposed') {
      const code = summary.status === 'confirmed' ? 'ticket_already_confirmed' : 'invalid_state';
      await env.reject('ops:ticket:propose', code, formatLtErrorJa(code, env.config));
      return true;
    }
    const dates = listSelectableMondays(env.config, env.clock.now(), 16);
    const slot = env.tickets.suggest(resolved.ctx, dates, summary.proposal);
    if (!slot.ok) {
      await env.reject('ops:ticket:propose', slot.error, formatLtErrorJa(slot.error, env.config));
      return true;
    }
    await input.showModal(buildProposeModal(summary.ticketId, slot.value, env.config.maxSlotsPerMeetup, summary.proposal));
    return true;
  }
  if (!summary.activeRegistration) {
    await env.reject(`ops:ticket:${action}`, 'registration_not_found', formatLtErrorJa('registration_not_found', env.config));
    return true;
  }
  if (action === 'adjust') {
    await input.showModal(buildAdjustModal(summary.ticketId, summary.activeRegistration, env.config.maxSlotsPerMeetup));
    return true;
  }
  await input.showModal(buildCancelModal(summary.ticketId));
  return true;
}

export async function handleTicketApply(input: ButtonInteraction, env: TicketActionEnv): Promise<void> {
  if (env.channelId !== env.config.ltPanelChannelId) {
    return await env.reject('lt:apply', 'wrong_panel_channel', 'LT 受付パネルが設置されたチャンネルから申し込んでください。');
  }
  const created = await env.gateway.createPrivateTicketChannel(
    'lt-' + input.id,
    env.config.ticketCategoryId ?? null,
    env.user,
    env.config.operatorRoleIds,
  );
  if (!created.ok) {
    return await env.reject('lt:apply', 'create_channel_failed', '専用の申請チャンネルを作成できませんでした。Bot のチャンネル管理・ロール管理権限を確認してください。');
  }
  const ch = await env.getText(created.value);
  if (!ch || env.privateApplicant(ch, env.config, env.bot) !== env.user) {
    if (ch && typeof ch.delete === 'function') {
      await ch.delete('Ticket initialization rollback').catch(() => {
        console.warn('[LT] 申請チャンネルの初期化を取り消せませんでした。非公開設定を確認してください。');
      });
    }
    return await env.reject('lt:apply', 'acl_verification_failed', '作成した申請チャンネルの非公開権限を確認できなかったため中断しました。Bot の権限順位を確認してください。');
  }
  const openCtx: LtContext = {
    guildId: env.config.guildId,
    channelId: created.value,
    userId: env.user,
    roleIds: env.roleIds,
    privateChannel: true,
  };
  const opened = await env.tickets.open(openCtx, {});
  if (!opened.ok) {
    if (typeof ch.delete === 'function') {
      await ch.delete('Ticket initialization rollback').catch(() => {
        console.warn('[LT] 申請チャンネルの初期化を取り消せませんでした。非公開設定を確認してください。');
      });
    }
    return await env.reject('lt:apply', opened.error, formatLtErrorJa(opened.error, env.config));
  }
  await ch.send({
    content:
      'こちらは非公開の LT 申請チャンネルです。\n' +
      '下の「申請内容を入力」ボタンから希望内容を入力するか、このままチャットで運営と相談してください。（まだ登壇は確定していません）',
    components: [singleButtonRow('lt:form:' + env.user, '申請内容を入力')],
    allowedMentions: quiet,
  });
  await env.replyNow(`専用の LT 申請チャンネルを作成しました：<#${created.value}>`);
}

export async function handlePrivateTicketInteraction(
  input: ButtonInteraction | ModalSubmitInteraction,
  env: TicketActionEnv,
): Promise<void> {
  const resolved = await env.resolvePrivateTicket();
  if (!resolved.ok) return await env.reject('ticket_op', resolved.reason, resolved.message);
  const { ch, applicant, ctx } = resolved;

  if (input.isModalSubmit() && input.customId.startsWith('lt:draft:')) {
    if ((input.message && input.message.author.id !== env.bot) || applicant !== env.user || input.customId !== 'lt:draft:' + env.user) {
      return await env.reject('lt:draft', 'forbidden', 'この申請フォームは申請者本人のみ送信できます。');
    }
    const speaker = input.fields.getTextInputValue('speaker');
    const title = input.fields.getTextInputValue('title');
    const summary = input.fields.getTextInputValue('summary');
    const saved = await env.tickets.saveDraft(ctx, { draftSpeakerName: speaker, draftTitle: title, draftSummary: summary });
    if (!saved.ok) return await env.reject('lt:draft', saved.error, formatLtErrorJa(saved.error, env.config));
    await ch.send({
      content: '申請内容を受け付けました。まだ登壇は確定していません。\n' + [speaker, title, summary].join('\n'),
      allowedMentions: quiet,
    });
    return await env.replyNow('申請内容を下書き保存しました。運営からの日程提案をお待ちください。');
  }

  if (input.isButton() && input.customId.startsWith('lt:accept:')) {
    const found = await env.tickets.lookup(ctx);
    if (!found.ok || !env.matchesApplicant(env.channelId, applicant)) {
      const reason = found.ok ? 'applicant_mismatch' : found.error;
      return await env.reject('lt:accept', reason, formatLtErrorJa(found.ok ? 'ticket_not_found' : found.error, env.config));
    }
    if (env.user !== applicant) {
      return await env.reject('lt:accept', 'not_applicant', 'この承諾ボタンは申請者本人のみ押せます。');
    }
    const [prefix, action, id, day, slot, version, ...rest] = input.customId.split(':');
    if (
      prefix !== 'lt' || action !== 'accept' || !id || !day || rest.length ||
      id !== found.value.ticketId || !slot || !version || !/^\d+$/.test(slot) || !/^\d+$/.test(version)
    ) {
      return await env.reject('lt:accept', 'invalid_button_payload', '提案ボタンの情報が不正です。最新の提案メッセージから操作してください。');
    }
    const parsedTicket = parseTicketId(id);
    const parsedDay = parseIsoDate(day);
    if (!parsedTicket.ok || !parsedDay.ok) {
      return await env.reject('lt:accept', 'invalid_button_payload', '提案ボタンの情報が不正です。最新の提案メッセージから操作してください。');
    }
    const confirmed = await env.tickets.confirm(ctx, {
      ticketId: parsedTicket.value,
      eventDate: parsedDay.value,
      slotIndex: Number(slot),
      version: Number(version),
    });
    if (!confirmed.ok) return await env.reject('lt:accept', confirmed.error, formatLtErrorJa(confirmed.error, env.config));
    await ch.send({
      content: `登壇が確定しました：${day} 第${slot}枠（登録ID：${confirmed.value.registrationId}）`,
      allowedMentions: quiet,
    });
    return await env.replyNow(`登壇を確定しました（${day} 第${slot}枠）。週次告知やカレンダー準備へ自動で反映されます。`);
  }

  if (!env.isOperator) return await env.reject('ops:ticket', 'forbidden', ERR_OPERATOR_ONLY);
  if (!env.matchesApplicant(env.channelId, applicant)) {
    return await env.reject('ops:ticket', 'ticket_not_found', formatLtErrorJa('ticket_not_found', env.config));
  }

  if (input.isButton() && input.customId.startsWith('ops:ticket:close_archive:')) {
    const ticketIdParam = input.customId.slice('ops:ticket:close_archive:'.length) as TicketId;
    const found = await env.tickets.lookup(ctx);
    if (!found.ok) return await env.reject('ops:ticket:close_archive', found.error, formatLtErrorJa(found.error, env.config));
    if (found.value.ticketId !== ticketIdParam) {
      return await env.reject('ops:ticket:close_archive', 'ticket_mismatch', 'このボタンはこのチャンネルのチケットと一致しません。');
    }
    const archived = await env.tickets.closeAndArchive(ctx, found.value.ticketId);
    if (!archived.ok) return await env.reject('ops:ticket:close_archive', archived.error, formatLtErrorJa(archived.error, env.config));
    const locked = await env.gateway.lockAndArchiveTicketChannel(env.channelId);
    if (!locked.ok) {
      return await env.reject('ops:ticket:close_archive', 'channel_lock_failed', 'チケットはアーカイブ済みとして記録しましたが、チャンネルのロックまたはリネームに失敗しました。Bot の権限を確認してください。');
    }
    return await env.replyNow('チケットを終了し、チャンネルをロック・アーカイブしました。');
  }

  if (input.isModalSubmit() && input.customId.startsWith('ops:modal:propose:')) {
    const ticketIdParam = input.customId.slice('ops:modal:propose:'.length) as TicketId;
    const found = await env.tickets.lookup(ctx);
    if (!found.ok) return await env.reject('ops:modal:propose', found.error, formatLtErrorJa(found.error, env.config));
    if (found.value.ticketId !== ticketIdParam) {
      return await env.reject('ops:modal:propose', 'ticket_mismatch', 'チケットが一致しません。もう一度 `/ops` を実行してください。');
    }
    const parsedDate = parseIsoDate(input.fields.getTextInputValue('date').trim());
    if (!parsedDate.ok) return await env.reject('ops:modal:propose', 'invalid_date_format', ERR_DATE_FORMAT);
    const slot = parseSlotNumber(input.fields.getTextInputValue('slot'));
    if (slot === null) return await env.reject('ops:modal:propose', 'slot_out_of_range', formatLtErrorJa('slot_out_of_range', env.config));
    const proposed = await env.tickets.propose(ctx, {
      ticketId: found.value.ticketId,
      eventDate: parsedDate.value,
      slotIndex: slot,
      publicSpeakerName: input.fields.getTextInputValue('speaker'),
      publicTitle: input.fields.getTextInputValue('title'),
      publicSummary: input.fields.getTextInputValue('summary'),
    });
    if (!proposed.ok) return await env.reject('ops:modal:propose', proposed.error, formatLtErrorJa(proposed.error, env.config));
    const p = proposed.value;
    const acceptId = ['lt', 'accept', found.value.ticketId, p.eventDate, p.slotIndex, p.version].join(':');
    await ch.send({
      content: [
        `【未確定の提案】${p.eventDate} 第${p.slotIndex}枠`,
        `発表者名：${p.publicSpeakerName}`,
        `演題：${p.publicTitle}`,
        ...(p.publicSummary.trim() ? [`概要：${p.publicSummary}`] : []),
        '内容に問題がなければ、下のボタンを押すと登壇が確定します。',
      ].join('\n'),
      components: [singleButtonRow(acceptId, 'この内容で登壇を確定')],
      allowedMentions: quiet,
    });
    return await env.replyNow(`${p.eventDate} 第${p.slotIndex}枠の提案をチャンネルへ投稿しました（申請者の承諾待ちです）。`);
  }

  if (input.isModalSubmit() && input.customId.startsWith('ops:modal:adjust:')) {
    const ticketIdParam = input.customId.slice('ops:modal:adjust:'.length);
    const inspected = await env.tickets.inspect(ctx);
    if (!inspected.ok) return await env.reject('ops:modal:adjust', inspected.error, formatLtErrorJa(inspected.error, env.config));
    if (inspected.value.ticketId !== ticketIdParam || !inspected.value.activeRegistration) {
      return await env.reject('ops:modal:adjust', 'registration_not_found', formatLtErrorJa('registration_not_found', env.config));
    }
    const parsedDate = parseIsoDate(input.fields.getTextInputValue('date').trim());
    if (!parsedDate.ok) return await env.reject('ops:modal:adjust', 'invalid_date_format', ERR_DATE_FORMAT);
    const slot = parseSlotNumber(input.fields.getTextInputValue('slot'));
    if (slot === null) return await env.reject('ops:modal:adjust', 'slot_out_of_range', formatLtErrorJa('slot_out_of_range', env.config));
    const speaker = input.fields.getTextInputValue('speaker');
    const title = input.fields.getTextInputValue('title');
    const summary = input.fields.getTextInputValue('summary');
    const adjusted = await env.tickets.adjust(ctx, {
      registrationId: inspected.value.activeRegistration.registrationId,
      eventDate: parsedDate.value,
      slotIndex: slot,
      publicSpeakerName: speaker,
      publicTitle: title,
      publicSummary: summary,
    });
    if (!adjusted.ok) return await env.reject('ops:modal:adjust', adjusted.error, formatLtErrorJa(adjusted.error, env.config));
    await ch.send({
      content: `確定済みの登壇内容を更新しました：${parsedDate.value} 第${slot}枠「${title}」（${speaker}）`,
      allowedMentions: quiet,
    });
    return await env.replyNow('確定済みの登壇内容を更新しました。');
  }

  if (input.isModalSubmit() && input.customId.startsWith('ops:modal:cancel:')) {
    const ticketIdParam = input.customId.slice('ops:modal:cancel:'.length);
    const inspected = await env.tickets.inspect(ctx);
    if (!inspected.ok) return await env.reject('ops:modal:cancel', inspected.error, formatLtErrorJa(inspected.error, env.config));
    if (inspected.value.ticketId !== ticketIdParam || !inspected.value.activeRegistration) {
      return await env.reject('ops:modal:cancel', 'registration_not_found', formatLtErrorJa('registration_not_found', env.config));
    }
    const reason = input.fields.getTextInputValue('reason');
    const cancelled = await env.tickets.cancel(ctx, inspected.value.activeRegistration.registrationId, reason);
    if (!cancelled.ok) return await env.reject('ops:modal:cancel', cancelled.error, formatLtErrorJa(cancelled.error, env.config));
    await ch.send({
      content: '確定済みの登壇登録を取り消しました（対象枠は解放されました）。',
      allowedMentions: quiet,
    });
    return await env.replyNow('確定済みの登壇登録を取り消しました（取消理由は非公開のまま記録されています）。');
  }

  return await env.reject('unknown', 'unhandled_interaction', '未対応の操作です。もう一度 `/ops` を実行してください。');
}
