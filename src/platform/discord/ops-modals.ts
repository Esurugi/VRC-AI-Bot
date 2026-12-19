import { ActionRowBuilder, ModalBuilder, TextInputBuilder, TextInputStyle } from 'discord.js';
import type { LtSlot } from '../../core/ops/domain/schedule.js';
import type { LtActiveRegistration, LtProposal } from '../../core/ops/domain/lt-ticket.js';
import type { IsoDate } from '../../shared/types.js';
import type { DateMenuAction } from './ops-ui.js';

function textRow(input: TextInputBuilder): ActionRowBuilder<TextInputBuilder> {
  return new ActionRowBuilder<TextInputBuilder>().addComponents(input);
}

export function buildApplicantDraftModal(userId: string): ModalBuilder {
  const modal = new ModalBuilder().setCustomId(`lt:draft:${userId}`).setTitle('非公開のLT登壇申請');
  const fields: Array<{ id: string; label: string; max: number; style: TextInputStyle; placeholder: string }> = [
    { id: 'speaker', label: 'お名前（発表者名）', max: 200, style: TextInputStyle.Short, placeholder: '例：ティラピコ' },
    { id: 'title', label: '希望する演題（仮題可）', max: 200, style: TextInputStyle.Short, placeholder: '例：無料LLMでBotを作ってみた話' },
    { id: 'summary', label: '概要・希望日程などのメモ（非公開）', max: 700, style: TextInputStyle.Paragraph, placeholder: '話したい内容や希望する月曜日があればご記入ください' },
  ];
  for (const f of fields) {
    modal.addComponents(
      textRow(
        new TextInputBuilder()
          .setCustomId(f.id)
          .setLabel(f.label)
          .setPlaceholder(f.placeholder)
          .setRequired(true)
          .setMaxLength(f.max)
          .setStyle(f.style),
      ),
    );
  }
  return modal;
}

export function buildProposeModal(
  ticketId: string,
  suggestion: LtSlot | undefined,
  maxSlots: number,
  previous?: LtProposal,
): ModalBuilder {
  const modal = new ModalBuilder().setCustomId(`ops:modal:propose:${ticketId}`).setTitle('LT日程・公開内容の提案');
  const speaker = new TextInputBuilder()
    .setCustomId('speaker').setLabel('公開発表者名（告知・カレンダーに掲載）').setRequired(true).setMaxLength(200).setStyle(TextInputStyle.Short);
  if (previous?.publicSpeakerName) speaker.setValue(previous.publicSpeakerName);
  const title = new TextInputBuilder()
    .setCustomId('title').setLabel('公開演題（告知・カレンダーに掲載）').setRequired(true).setMaxLength(200).setStyle(TextInputStyle.Short);
  if (previous?.publicTitle) title.setValue(previous.publicTitle);
  const summary = new TextInputBuilder()
    .setCustomId('summary').setLabel('公開概要（任意・告知に掲載）').setRequired(false).setMaxLength(700).setStyle(TextInputStyle.Paragraph);
  if (previous?.publicSummary) summary.setValue(previous.publicSummary);
  const date = new TextInputBuilder().setCustomId('date').setLabel('開催日（月曜日 YYYY-MM-DD）')
    .setRequired(true).setMaxLength(10).setStyle(TextInputStyle.Short);
  const slot = new TextInputBuilder().setCustomId('slot').setLabel(`枠番号（1〜${maxSlots}）`)
    .setRequired(true).setMaxLength(4).setStyle(TextInputStyle.Short);
  if (suggestion) {
    date.setValue(suggestion.eventDate);
    slot.setValue(String(suggestion.slotIndex));
  }
  modal.addComponents(
    textRow(date),
    textRow(slot),
    textRow(speaker),
    textRow(title),
    textRow(summary),
  );
  return modal;
}

export function buildAdjustModal(ticketId: string, current: LtActiveRegistration, maxSlots: number): ModalBuilder {
  const summary = new TextInputBuilder()
    .setCustomId('summary').setLabel('公開概要（任意）').setRequired(false).setMaxLength(700).setStyle(TextInputStyle.Paragraph);
  if (current.publicSummary) summary.setValue(current.publicSummary);
  return new ModalBuilder()
    .setCustomId(`ops:modal:adjust:${ticketId}`)
    .setTitle('確定済みLT内容の調整')
    .addComponents(
      textRow(new TextInputBuilder().setCustomId('date').setLabel('開催日（月曜日 YYYY-MM-DD）').setValue(current.eventDate).setRequired(true).setMaxLength(10).setStyle(TextInputStyle.Short)),
      textRow(new TextInputBuilder().setCustomId('slot').setLabel(`枠番号（1〜${maxSlots}）`).setValue(String(current.slotIndex)).setRequired(true).setMaxLength(4).setStyle(TextInputStyle.Short)),
      textRow(new TextInputBuilder().setCustomId('speaker').setLabel('公開発表者名').setValue(current.publicSpeakerName).setRequired(true).setMaxLength(200).setStyle(TextInputStyle.Short)),
      textRow(new TextInputBuilder().setCustomId('title').setLabel('公開演題').setValue(current.publicTitle).setRequired(true).setMaxLength(200).setStyle(TextInputStyle.Short)),
      textRow(summary),
    );
}

export function buildCancelModal(ticketId: string): ModalBuilder {
  return new ModalBuilder()
    .setCustomId(`ops:modal:cancel:${ticketId}`)
    .setTitle('確定済み登壇の取消')
    .addComponents(
      textRow(
        new TextInputBuilder()
          .setCustomId('reason')
          .setLabel('取消理由（非公開・運営記録用）')
          .setPlaceholder('例：体調不良のため日程変更（この内容は公開されません）')
          .setRequired(true)
          .setMaxLength(500)
          .setStyle(TextInputStyle.Paragraph),
      ),
    );
}

export function buildMeetupModal(
  date: IsoDate,
  current?: { title: string; note: string; isSkipped: boolean },
): ModalBuilder {
  const title = new TextInputBuilder()
    .setCustomId('title').setLabel('開催タイトル上書き（空欄で既定値）').setRequired(false).setMaxLength(200).setStyle(TextInputStyle.Short);
  if (current?.title) title.setValue(current.title);
  const note = new TextInputBuilder()
    .setCustomId('note').setLabel('告知への補足メモ（任意）').setRequired(false).setMaxLength(700).setStyle(TextInputStyle.Paragraph);
  if (current?.note) note.setValue(current.note);
  const skip = new TextInputBuilder()
    .setCustomId('skip')
    .setLabel('休会にする場合のみ「休会」と入力（通常開催は空欄）')
    .setPlaceholder('休会にする場合は「休会」、通常開催に戻す場合は空欄')
    .setRequired(false).setMaxLength(20).setStyle(TextInputStyle.Short);
  if (current?.isSkipped) skip.setValue('休会');
  return new ModalBuilder()
    .setCustomId(`ops:modal:meetup:${date}`)
    .setTitle(`開催回の設定（${date}）`)
    .addComponents(textRow(title), textRow(note), textRow(skip));
}

export function buildMeetupManualDateModal(defaultDate: IsoDate): ModalBuilder {
  return new ModalBuilder()
    .setCustomId('ops:modal:meetup_manual')
    .setTitle('開催回の設定（日付指定）')
    .addComponents(
      textRow(new TextInputBuilder().setCustomId('date').setLabel('対象の開催日（月曜日 YYYY-MM-DD）').setValue(defaultDate).setRequired(true).setMaxLength(10).setStyle(TextInputStyle.Short)),
      textRow(new TextInputBuilder().setCustomId('title').setLabel('開催タイトル上書き（空欄で既定値）').setRequired(false).setMaxLength(200).setStyle(TextInputStyle.Short)),
      textRow(new TextInputBuilder().setCustomId('note').setLabel('告知への補足メモ（任意）').setRequired(false).setMaxLength(700).setStyle(TextInputStyle.Paragraph)),
      textRow(new TextInputBuilder().setCustomId('skip').setLabel('休会にする場合のみ「休会」と入力（通常開催は空欄）').setPlaceholder('休会にする場合は「休会」、通常開催は空欄').setRequired(false).setMaxLength(20).setStyle(TextInputStyle.Short)),
    );
}

export function buildDateInputModal(action: Exclude<DateMenuAction, 'meetup'>, defaultDate: IsoDate): ModalBuilder {
  return new ModalBuilder()
    .setCustomId(`ops:modal:date:${action}`)
    .setTitle('対象開催日（月曜）の指定')
    .addComponents(
      textRow(
        new TextInputBuilder()
          .setCustomId('date')
          .setLabel('開催日（月曜日 YYYY-MM-DD）')
          .setValue(defaultDate)
          .setRequired(true)
          .setMaxLength(10)
          .setStyle(TextInputStyle.Short),
      ),
    );
}
