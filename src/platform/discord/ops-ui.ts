import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  StringSelectMenuBuilder,
  StringSelectMenuOptionBuilder,
} from 'discord.js';
import type { LtTicketSummary } from '../../core/ops/domain/lt-ticket.js';
import { diagnoseLtSlot } from '../../core/ops/domain/schedule.js';
import type { OpsScheduleConfig } from '../../core/ops/domain/types.js';
import { addDays, formatIsoDateJst, resolveNextMondayIsoDate } from '../../shared/time-jst.js';
import type { ChannelId, IsoDate } from '../../shared/types.js';
import { formatTicketStatusJa } from './ops-messages.js';
import { buildPhase2OpsRow } from './phase2-governance-ui.js';

export type DateMenuAction = 'preview' | 'meetup' | 'calendar' | 'export' | 'test_weekly' | 'test_opening';

const DATE_ACTION_LABELS: Record<DateMenuAction, string> = {
  preview: '週次告知のプレビュー',
  meetup: '開催回の設定（タイトル・補足・休会）',
  calendar: 'VRCイベントカレンダー準備',
  export: '公開データの出力',
  test_weekly: '【テスト】週次告知のテスト送信',
  test_opening: '【テスト】開場告知のテスト送信',
};

export function singleButtonRow(id: string, label: string, style: ButtonStyle = ButtonStyle.Primary) {
  return new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder().setCustomId(id).setLabel(label).setStyle(style),
  );
}

export function listSelectableMondays(config: OpsScheduleConfig, now: Date, count = 8): IsoDate[] {
  const firstMonday = resolveNextMondayIsoDate(config.firstEventDate);
  const nextMonday = resolveNextMondayIsoDate(formatIsoDateJst(now));
  let cursor = firstMonday > nextMonday ? firstMonday : nextMonday;
  const list: IsoDate[] = [];
  for (let idx = 0; idx < count; idx++) {
    list.push(cursor);
    cursor = addDays(cursor, 7);
  }
  return list;
}

export function defaultSelectableMonday(config: OpsScheduleConfig, now: Date): IsoDate {
  return listSelectableMondays(config, now, 1)[0] ?? config.firstEventDate;
}

export function defaultProposableMonday(config: OpsScheduleConfig, now: Date): IsoDate {
  for (const candidate of listSelectableMondays(config, now, 16)) {
    if (diagnoseLtSlot(config, candidate, 1, now) === null) return candidate;
  }
  return defaultSelectableMonday(config, now);
}

export function buildMainMenuContent(testChannelId?: ChannelId): string {
  const lines = [
    '**AI集会 運営メニュー**（このメッセージはあなたにだけ表示されています）',
    '実行したい操作のボタンを押してください。',
    '・開場告知の本番送信は `/open` コマンドから 1 操作で実行できます。',
  ];
  if (testChannelId) {
    lines.push(`・テスト環境が有効です（テスト送信先：<#${testChannelId}>）。`);
  }
  return lines.join('\n');
}

export function buildMainMenuComponents(
  testChannelEnabled: boolean,
  phase2Enabled = false,
): ActionRowBuilder<ButtonBuilder>[] {
  const opsRow = new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder().setCustomId('ops:menu:panel').setLabel('LT受付パネルを設置').setStyle(ButtonStyle.Primary),
    new ButtonBuilder().setCustomId('ops:menu:preview').setLabel('週次告知をプレビュー').setStyle(ButtonStyle.Secondary),
    new ButtonBuilder().setCustomId('ops:menu:meetup').setLabel('開催回を設定').setStyle(ButtonStyle.Secondary),
    new ButtonBuilder().setCustomId('ops:menu:calendar').setLabel('VRCカレンダー準備').setStyle(ButtonStyle.Secondary),
    new ButtonBuilder().setCustomId('ops:menu:export').setLabel('公開データを出力').setStyle(ButtonStyle.Secondary),
  );
  const rows: ActionRowBuilder<ButtonBuilder>[] = [opsRow];
  if (phase2Enabled) rows.push(buildPhase2OpsRow());
  if (!testChannelEnabled) return rows;
  const testRow = new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder().setCustomId('ops:menu:test_weekly').setLabel('【テスト】週次告知をテスト送信').setStyle(ButtonStyle.Secondary),
    new ButtonBuilder().setCustomId('ops:menu:test_opening').setLabel('【テスト】開場告知をテスト送信').setStyle(ButtonStyle.Secondary),
  );
  rows.push(testRow);
  return rows;
}

export function buildTicketMenuContent(summary: LtTicketSummary): string {
  const lines = [
    '**LTチケット 運営メニュー**（このメッセージはあなたにだけ表示されています）',
    `・状態：${formatTicketStatusJa(summary.status)}`,
    `・申請者：<@${summary.applicantUserId}>`,
  ];
  if (summary.activeRegistration) {
    const r = summary.activeRegistration;
    lines.push(`・確定済み登壇：${r.eventDate} 第${r.slotIndex}枠「${r.publicTitle}」（${r.publicSpeakerName}）`);
  } else if (summary.proposal) {
    const p = summary.proposal;
    lines.push(`・現在の提案（第${p.version}版）：${p.eventDate} 第${p.slotIndex}枠「${p.publicTitle}」（${p.publicSpeakerName}）`);
  } else {
    lines.push('・申請フォーム未送信でも、下の「日程を提案」から直接候補を提案できます。');
  }
  return lines.join('\n');
}

export function buildTicketMenuComponents(summary: LtTicketSummary, channelArchived = true): ActionRowBuilder<ButtonBuilder>[] {
  const canPropose = summary.status === 'open' || summary.status === 'proposed';
  const hasConfirmed = !!summary.activeRegistration;
  const archiveComplete = summary.status === 'archived' && channelArchived;
  const archiveLabel = summary.status === 'archived' && !channelArchived ? 'ロック・アーカイブを再試行' : '終了してアーカイブ';
  const ticketRow = new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder().setCustomId(`ops:ticket:propose:${summary.ticketId}`).setLabel('日程を提案').setStyle(ButtonStyle.Primary).setDisabled(!canPropose),
    new ButtonBuilder().setCustomId(`ops:ticket:adjust:${summary.ticketId}`).setLabel('確定内容を調整').setStyle(ButtonStyle.Secondary).setDisabled(!hasConfirmed),
    new ButtonBuilder().setCustomId(`ops:ticket:cancel:${summary.ticketId}`).setLabel('登壇を取消').setStyle(ButtonStyle.Danger).setDisabled(!hasConfirmed),
    new ButtonBuilder().setCustomId(`ops:ticket:close_archive:${summary.ticketId}`).setLabel(archiveLabel).setStyle(ButtonStyle.Danger).setDisabled(archiveComplete),
  );
  const switchRow = new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder().setCustomId('ops:menu:main').setLabel('通常運営メニューを表示').setStyle(ButtonStyle.Secondary),
  );
  return [ticketRow, switchRow];
}

export function buildDateSelectContent(action: DateMenuAction): string {
  return `**${DATE_ACTION_LABELS[action]}**\n対象の開催日（月曜日）を一覧から選ぶか、「別の日付を直接入力」を押してください。`;
}

export function buildDateSelectComponents(
  action: DateMenuAction,
  config: OpsScheduleConfig,
  now: Date,
): [ActionRowBuilder<StringSelectMenuBuilder>, ActionRowBuilder<ButtonBuilder>] {
  const mondays = listSelectableMondays(config, now, 8);
  const select = new StringSelectMenuBuilder()
    .setCustomId(`ops:select:${action}`)
    .setPlaceholder('対象の開催日（月曜）を選んでください')
    .addOptions(
      mondays.map((d, idx) => {
        const isConfigSkip = config.skipDates.includes(d);
        const desc = isConfigSkip
          ? '設定ファイルで固定休会に指定された月曜日'
          : idx === 0
            ? '直近の開催予定月曜日（既定候補）'
            : `${idx}週後の月曜日`;
        return new StringSelectMenuOptionBuilder().setLabel(`${d}（月）`).setValue(d).setDescription(desc);
      }),
    );
  const selectRow = new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(select);
  const manualRow = new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder().setCustomId(`ops:dateinput:${action}`).setLabel('別の日付を直接入力').setStyle(ButtonStyle.Secondary),
  );
  return [selectRow, manualRow];
}

export function buildCalendarToggleRow(date: IsoDate, hash: string, status: string): ActionRowBuilder<ButtonBuilder> {
  return new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder().setCustomId(`ops:cal:set:${date}:1:${hash}`).setLabel('提出済みにする').setStyle(ButtonStyle.Success).setDisabled(status === 'submitted'),
    new ButtonBuilder().setCustomId(`ops:cal:set:${date}:0:${hash}`).setLabel('未提出に戻す').setStyle(ButtonStyle.Secondary).setDisabled(status === 'unsubmitted'),
  );
}
