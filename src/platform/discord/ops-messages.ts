import { EmbedBuilder } from 'discord.js';
import type { LtError } from '../../core/ops/domain/lt-ticket.js';
import type { DiscordEmbedPayload, LtTicketStatus, OpsScheduleConfig } from '../../core/ops/domain/types.js';
import { Result } from '../../shared/types.js';

export const ERR_OPERATOR_ONLY =
  'この操作は運営ロールを持つメンバーのみ実行できます。サーバーのロール設定を確認してください。';
export const ERR_TICKET_CHANNEL_ONLY =
  'この操作は LT 専用のプライベートチャンネル内でのみ実行できます（@everyone 閲覧拒否・申請者1名・運営ロールのみ許可が必要です）。';
export const ERR_TEST_DISABLED =
  'テスト送信先（BOT_TEST_CHANNEL_ID）が設定されていないため、テスト送信は利用できません。';
export const ERR_DATE_FORMAT =
  '開催日の形式が正しくありません。「YYYY-MM-DD」（例：2026-12-21）形式で入力してください。';

export function buildEmbed(data: DiscordEmbedPayload): EmbedBuilder {
  const b = new EmbedBuilder();
  if (data.title) b.setTitle(data.title);
  if (data.description) b.setDescription(data.description);
  if (data.fields) b.setFields(data.fields);
  if (data.color !== undefined) b.setColor(data.color);
  if (data.timestamp) b.setTimestamp(new Date(data.timestamp));
  if (data.image) b.setImage(data.image.url);
  if (data.thumbnail) b.setThumbnail(data.thumbnail.url);
  if (data.author) {
    b.setAuthor({
      name: data.author.name,
      ...(data.author.iconUrl ? { iconURL: data.author.iconUrl } : {}),
      ...(data.author.url ? { url: data.author.url } : {}),
    });
  }
  if (data.footer) {
    b.setFooter({
      text: data.footer.text,
      ...(data.footer.iconUrl ? { iconURL: data.footer.iconUrl } : {}),
    });
  }
  return b;
}

export function parseSkipFlag(raw: string): Result<boolean, string> {
  const normalized = raw.trim().toLowerCase();
  if (!normalized || ['なし', '開催', '通常', '通常開催', 'いいえ', 'false', '0', 'no'].includes(normalized)) {
    return Result.ok(false);
  }
  if (['休会', '休み', 'あり', 'はい', 'true', '1', 'yes', 'skip'].includes(normalized)) {
    return Result.ok(true);
  }
  return Result.err('休会欄の入力を解釈できませんでした。通常開催は空欄、休会にする場合は「休会」と入力してください。');
}

export function formatTicketStatusJa(status: LtTicketStatus): string {
  switch (status) {
    case 'open': return '受付済み（日程未提案）';
    case 'proposed': return '日程提案中（申請者の承諾待ち）';
    case 'confirmed': return '登壇確定済み';
    case 'closed': return '終了済み（未アーカイブ）';
    case 'archived': return 'アーカイブ済み';
  }
}

export function formatWeeklyStatusJa(status: string): string {
  switch (status) {
    case 'unsent': return '未送信';
    case 'sent': return '送信済み';
    case 'sent_changed': return '送信済み（送信後に内容変更あり）';
    case 'unknown': return '送信結果不明（要目視確認）';
    default: return status;
  }
}

export function formatCalendarStatusJa(status: string): string {
  switch (status) {
    case 'unsubmitted': return '未提出';
    case 'submitted': return '提出済み';
    case 'unsubmitted_changed': return '未提出（準備後に内容変更あり）';
    case 'submitted_changed': return '提出済み（提出後に内容変更あり・要再提出）';
    default: return status;
  }
}

export function formatLtErrorJa(error: LtError, config: OpsScheduleConfig): string {
  switch (error) {
    case 'forbidden':
      return '操作する権限がありません。運営ロール設定または申請者本人であることを確認してください。';
    case 'ticket_not_found':
      return 'このチャンネルに紐づく LT チケットがデータベースに見つかりません。LT 受付パネルの「申し込む」ボタンから作成した専用チャンネル内で実行してください。';
    case 'registration_not_found':
      return 'このチケットには確定済みの登壇登録がありません。先に「日程を提案」し、申請者の承諾後に操作してください。';
    case 'invalid_date_format':
      return ERR_DATE_FORMAT;
    case 'not_monday':
      return '開催日には月曜日（JST）を指定してください。';
    case 'before_first_event':
      return `指定された日付は第1回開催日（${config.firstEventDate}）より前のため指定できません。`;
    case 'date_skipped':
      return '指定された開催日は休会に設定されているため登録できません。別の月曜日を選ぶか、先に「開催回を設定」で休会を解除してください。';
    case 'past_event':
      return `指定された開催回の開始時刻（${config.eventTime} JST）を過ぎているため操作できません。今後の月曜日を指定してください。`;
    case 'slot_out_of_range':
      return `枠番号は 1〜${config.maxSlotsPerMeetup} の整数で指定してください。`;
    case 'empty_fields':
      return '公開発表者名と公開演題は空欄にできません。内容を入力してもう一度お試しください。';
    case 'slot_conflict':
      return '指定された開催日・枠番号はすでに他の登壇で確定しています。別の枠番号または開催日を選んでください。';
    case 'ticket_already_confirmed':
      return 'このチケットはすでに登壇確定済みです。内容を変更する場合は「確定内容を調整」を使ってください。';
    case 'channel_already_exists':
      return 'このチャンネルのチケットはすでに登録済みです。';
    case 'invalid_proposal':
      return '提案内容または提案の版が最新ではありません。最新の提案メッセージから操作してください。';
    case 'invalid_state':
      return '現在のチケット状態ではこの操作を実行できません（終了・アーカイブ済み、または古い提案ボタンの可能性があります）。最新の状態を確認してください。';
    case 'db_error':
      return 'データベース処理中にエラーが発生しました。時間をおいて再度お試しください。';
  }
}

export function formatPublicationErrorJa(
  error: string,
  config: OpsScheduleConfig,
  context: 'opening' | 'calendar' | 'meetup' | 'general' = 'general',
): string {
  switch (error) {
    case 'invalid_date':
      return context === 'opening'
        ? '本日の日付（JST）は開催予定の月曜日ではないため、本番の開場告知は送信できません。'
        : `指定された日付は無効です。${config.firstEventDate} 以降の月曜日（YYYY-MM-DD）を指定してください。`;
    case 'skipped':
      return context === 'opening'
        ? '本日の開催回は休会に設定されているため、開場告知は送信できません。'
        : '指定された開催日は休会に設定されています。通常開催に戻す場合は「開催回を設定」で休会を解除してください。';
    case 'configured_skip':
      return '指定された日付は設定ファイルの固定休会日（skipDates）に含まれているため、Discord 上から休会解除できません。';
    case 'stale_calendar':
      return '開催内容が更新されたため、古い準備データからは提出状態を切り替えられません。もう一度「VRCカレンダー準備」を実行して最新の状態から切り替えてください。';
    case 'delivery_unknown':
      return '送信結果を確認できませんでした。二重投稿を防ぐため自動再送は行いません。投稿先チャンネルを目視で確認してください。';
    case 'embed_too_long':
      return '告知メッセージの文字数が Discord の上限を超えています。タイトル・補足・登壇概要を短く調整してください。';
    case 'test_failed':
      return 'テスト送信に失敗しました。テスト送信先チャンネルの閲覧・送信権限を確認してください。';
    case 'invalid_slots':
      return '登壇枠データの整合性エラーが発生しました。確定済み登壇の内容を確認してください。';
    default:
      return '処理中にエラーが発生しました。設定と最新の状態を確認してください。';
  }
}
