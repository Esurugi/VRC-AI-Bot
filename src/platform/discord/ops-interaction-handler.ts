import {
  ChannelType,
  MessageFlags,
  OverwriteType,
  PermissionFlagsBits,
  type Interaction,
  type TextChannel,
} from 'discord.js';
import type { DiscordGateway } from './discord-gateway.js';
import type { DiscordOpsPort } from '../../core/ops/ports/discord-ops-port.js';
import type { OpsScheduleConfig } from '../../core/ops/domain/types.js';
import type { LtTicketService } from '../../core/ops/services/lt-ticket-service.js';
import type { PublicationService } from '../../core/ops/services/publication-service.js';
import {
  SystemClock,
  parseIsoDate,
  type ChannelId,
  type Clock,
  type IsoDate,
  type RoleId,
  type UserId,
} from '../../shared/types.js';
import { openCommand, opsCommand } from './ops-commands.js';
import {
  ERR_DATE_FORMAT,
  ERR_OPERATOR_ONLY,
  ERR_TEST_DISABLED,
  ERR_TICKET_CHANNEL_ONLY,
  buildEmbed,
  formatCalendarStatusJa,
  formatPublicationErrorJa,
  formatWeeklyStatusJa,
  parseSkipFlag,
} from './ops-messages.js';
import { buildDateInputModal, buildMeetupManualDateModal, buildMeetupModal } from './ops-modals.js';
import {
  handlePrivateTicketInteraction,
  handleTicketApply,
  handleTicketModalTrigger,
  type TicketActionEnv,
} from './ops-ticket-interactions.js';
import {
  buildCalendarToggleRow,
  buildDateSelectComponents,
  buildDateSelectContent,
  buildMainMenuComponents,
  buildMainMenuContent,
  buildTicketMenuComponents,
  buildTicketMenuContent,
  defaultSelectableMonday,
  singleButtonRow,
  type DateMenuAction,
} from './ops-ui.js';
import type { Phase2GovernanceUiHandler } from './phase2-governance-ui.js';

export { openCommand, opsCommand };

export interface OpsLogger {
  warn(message: string): void;
  error(message: string): void;
}

type Services = {
  tickets: LtTicketService;
  publication: PublicationService;
  matchesApplicant: (channel: ChannelId, user: string) => boolean;
};
type Posting = Pick<DiscordOpsPort, 'postWeeklyAnnouncement' | 'postOpeningNotice'>;

const quiet = { parse: [], repliedUser: false };
const DATE_ACTIONS = new Set<DateMenuAction>(['preview', 'meetup', 'calendar', 'export', 'test_weekly', 'test_opening']);

export function publicationAdapter(gateway: DiscordGateway): Posting {
  const send = (method: keyof Posting): Posting['postWeeklyAnnouncement'] => (p) =>
    gateway[method](p.channelId, p.content ?? '', buildEmbed(p.embed), {
      firstChunkAllowedMentions: p.allowEveryoneMention ? { parse: ['everyone'] } : quiet,
    });
  return { postWeeklyAnnouncement: send('postWeeklyAnnouncement'), postOpeningNotice: send('postOpeningNotice') };
}

// Require a single applicant overwrite, no additional readers and an explicit guild deny.
// Guild owners and Discord administrators inherently bypass channel visibility restrictions.
export function privateApplicant(ch: TextChannel, config: OpsScheduleConfig, bot: string) {
  const acl = ch.permissionOverwrites.cache;
  const view = PermissionFlagsBits.ViewChannel;
  if (ch.guildId !== config.guildId || !acl.get(ch.guildId)?.deny.has(view, false) ||
      (config.ticketCategoryId && ch.parentId !== config.ticketCategoryId)) return;
  let applicant: string | undefined;
  for (const rule of acl.values()) {
    if (!rule.allow.has(view, false)) continue;
    if (rule.type === OverwriteType.Role) {
      if (!config.operatorRoleIds.includes(rule.id as RoleId)) return;
    } else if (rule.id !== bot) {
      if (applicant) return;
      applicant = rule.id;
    }
  }
  return applicant;
}

function isDateAction(value: string | undefined): value is DateMenuAction {
  return !!value && DATE_ACTIONS.has(value as DateMenuAction);
}

export function createHandler(
  config: OpsScheduleConfig,
  gateway: DiscordGateway,
  { tickets, publication, matchesApplicant }: Services,
  testChannelId?: ChannelId,
  clock: Clock = SystemClock,
  logger: OpsLogger = console,
  phase2Ui?: Phase2GovernanceUiHandler,
) {
  const seen = new Map<string, number>();

  return async function handle(input: Interaction): Promise<void> {
    if (!input.inGuild() || input.guildId !== config.guildId || input.user.bot) return;
    const isCmd = input.isChatInputCommand();
    const isBtn = input.isButton();
    const isSelect = input.isStringSelectMenu();
    const isModal = input.isModalSubmit();
    if (!isCmd && !isBtn && !isSelect && !isModal) return;

    const handled =
      (isCmd && ['open', 'ops'].includes(input.commandName)) ||
      (isBtn &&
        (input.customId.startsWith('lt:') ||
          input.customId.startsWith('ops:') ||
          (!!phase2Ui && phase2Ui.canHandle(input.customId)))) ||
      (isSelect && input.customId.startsWith('ops:select:')) ||
      (isModal &&
        (input.customId.startsWith('lt:draft:') ||
          input.customId.startsWith('ops:modal:') ||
          (!!phase2Ui && phase2Ui.canHandle(input.customId))));
    if (!handled) return;

    const user = input.user.id as UserId;
    const channelId = input.channelId as ChannelId;
    const client = gateway.getClient();
    const bot = client.user?.id;
    if (!bot || input.applicationId !== bot) return;
    const guild = client.guilds.cache.get(config.guildId);
    if (!guild || seen.has(input.id)) return;
    const nowMs = Date.now();
    for (const [key, until] of seen) if (until < nowMs) seen.delete(key);
    seen.set(input.id, nowMs + 900_000);

    const roles = input.member?.roles;
    const roleIds = roles
      ? config.operatorRoleIds.filter((r) => (Array.isArray(roles) ? roles.includes(r) : roles.cache.has(r)))
      : [];
    const isOperator = roleIds.length > 0;

    const getText = async (id: string): Promise<TextChannel | null> => {
      try {
        const ch = await guild.channels.fetch(id, { force: true });
        if (ch?.type !== ChannelType.GuildText || ch.guildId !== config.guildId) return null;
        return ch;
      } catch {
        logger.warn('[Ops] チャンネルを照合できなかったため操作を取りやめました。');
        return null;
      }
    };

    const replyNow = async (content: string) => {
      if (input.deferred || input.replied) {
        await input.editReply({ content, allowedMentions: quiet });
      } else {
        await input.reply({ content, flags: MessageFlags.Ephemeral, allowedMentions: quiet });
      }
    };

    const reject = async (action: string, reason: string, message: string) => {
      logger.warn(
        `[Ops] Interaction rejected: action=${action} reason=${reason} guild=${config.guildId} channel=${channelId} user=${user}`,
      );
      await replyNow(message);
    };

    const resolvePrivateTicket = async () => {
      const ch = await getText(channelId);
      if (!ch) return { ok: false as const, reason: 'invalid_channel', message: ERR_TICKET_CHANNEL_ONLY };
      const applicant = privateApplicant(ch, config, bot);
      if (!applicant) return { ok: false as const, reason: 'not_private_ticket', message: ERR_TICKET_CHANNEL_ONLY };
      const ctx = { guildId: config.guildId, channelId, userId: user, roleIds, privateChannel: true };
      return { ok: true as const, ch, applicant, ctx };
    };

    const ticketEnv: TicketActionEnv = {
      config, gateway, tickets, matchesApplicant, clock, bot, user, channelId, roleIds,
      isOperator, getText, privateApplicant, resolvePrivateTicket, replyNow, reject,
    };

    let review: ReturnType<Phase2GovernanceUiHandler['watchAccess']> | undefined;
    try {
      if ((isBtn || isSelect) && input.message.author.id !== bot) {
        return await reject('component', 'foreign_message', 'Bot 以外のメッセージからの操作は受け付けられません。');
      }

      if ((isBtn || isModal) && phase2Ui?.canHandle(input.customId)) review = phase2Ui.watchAccess(input);

      // ---- Modal-opening interactions MUST call showModal() before deferReply() ----
      if (isBtn && phase2Ui && await phase2Ui.handleModalTrigger(input)) return;
      if (isBtn && await handleTicketModalTrigger(input, ticketEnv)) return;

      if (isSelect && input.customId === 'ops:select:meetup') {
        if (!isOperator) return await reject('ops:select:meetup', 'forbidden', ERR_OPERATOR_ONLY);
        const parsed = parseIsoDate(input.values[0] ?? '');
        if (!parsed.ok) return await reject('ops:select:meetup', 'invalid_date', ERR_DATE_FORMAT);
        const current = publication.getOccurrence(parsed.value);
        await input.showModal(buildMeetupModal(parsed.value, current.ok ? current.value : undefined));
        return;
      }

      if (isBtn && input.customId.startsWith('ops:dateinput:')) {
        const action = input.customId.slice('ops:dateinput:'.length);
        if (!isOperator) return await reject('ops:dateinput', 'forbidden', ERR_OPERATOR_ONLY);
        if (!isDateAction(action)) return await reject('ops:dateinput', 'invalid_action', '無効な操作が指定されました。もう一度 `/ops` を実行してください。');
        if ((action === 'test_weekly' || action === 'test_opening') && !testChannelId) {
          return await reject(`ops:dateinput:${action}`, 'test_disabled', ERR_TEST_DISABLED);
        }
        const defaultDate = defaultSelectableMonday(config, clock.now());
        await input.showModal(action === 'meetup' ? buildMeetupManualDateModal(defaultDate) : buildDateInputModal(action, defaultDate));
        return;
      }

      // ---- Standard Ephemeral interactions ----
      await input.deferReply({ flags: MessageFlags.Ephemeral });

      if (review && !review.valid) {
        await input.editReply({ content: 'この操作は Phase 2 保守・審査ロールを持つ運営メンバーのみ実行できます。', allowedMentions: quiet });
        return;
      }

      const executeDateAction = async (action: Exclude<DateMenuAction, 'meetup'>, date: IsoDate) => {
        switch (action) {
          case 'preview': {
            const p = publication.preview(date);
            if (!p.ok) return await reject('preview', p.error, formatPublicationErrorJa(p.error, config));
            await input.editReply({
              content: `**${date} の週次告知プレビュー**\n・週次告知：${formatWeeklyStatusJa(p.value.weeklyStatus)}\n・VRCカレンダー：${formatCalendarStatusJa(p.value.calendarStatus)}`,
              embeds: [buildEmbed(p.value.embed)],
              allowedMentions: quiet,
            });
            return;
          }
          case 'calendar': {
            const p = publication.prepareCalendar(date);
            if (!p.ok) return await reject('calendar', p.error, formatPublicationErrorJa(p.error, config, 'calendar'));
            await input.editReply({
              content:
                `**${date} の VRC イベントカレンダー準備**\n・提出状態：${formatCalendarStatusJa(p.value.status)}\n` +
                `・公式フォーム：${config.vrcCalendarFormUrl}\n添付の \`calendar.txt\` を使って公式フォームから手動提出したあと、下のボタンで提出状態を記録してください。`,
              files: [{ attachment: Buffer.from(p.value.text), name: 'calendar.txt' }],
              components: [buildCalendarToggleRow(date, p.value.hash, p.value.status)],
              allowedMentions: quiet,
            });
            return;
          }
          case 'export': {
            const p = publication.exportPublic([date]);
            if (!p.ok) return await reject('export', p.error, formatPublicationErrorJa(p.error, config));
            await input.editReply({
              content: `**${date} の公開用データ**を出力しました（非公開メモ・取消理由は含まれません。外部への自動公開は行っていません）。`,
              files: [{ attachment: Buffer.from(JSON.stringify(p.value, null, 2)), name: 'meetup-public.json' }],
              allowedMentions: quiet,
            });
            return;
          }
          case 'test_weekly':
          case 'test_opening': {
            if (!testChannelId) return await reject(action, 'test_disabled', ERR_TEST_DISABLED);
            const sent = action === 'test_weekly'
              ? await publication.testWeekly(date, testChannelId)
              : await publication.testOpening(date, testChannelId);
            if (!sent.ok) return await reject(action, sent.error, formatPublicationErrorJa(sent.error, config));
            const label = action === 'test_weekly' ? '週次告知' : '開場告知';
            await replyNow(`<#${testChannelId}> へ ${date} の${label}をテスト送信しました（@everyone なし・本番配信記録には影響しません）。`);
            return;
          }
        }
      };

      if (isCmd) {
        if (!isOperator) return await reject(`cmd:${input.commandName}`, 'forbidden', ERR_OPERATOR_ONLY);
        if (input.commandName === 'open') {
          const result = await publication.open(user);
          if (!result.ok) return await reject('cmd:open', result.error, formatPublicationErrorJa(result.error, config, 'opening'));
          if (result.value === 'already_sent') return await replyNow('本日の開場告知はすでに投稿済みです（二重送信を防ぐため再送しませんでした）。');
          return await replyNow(`<#${config.announceChannelId}> に本日の開場告知を投稿しました。`);
        }
        const ch = await getText(channelId);
        const applicant = ch ? privateApplicant(ch, config, bot) : undefined;
        if (ch && applicant) {
          const ctx = { guildId: config.guildId, channelId, userId: user, roleIds, privateChannel: true };
          const inspected = await tickets.inspect(ctx);
          if (inspected.ok && matchesApplicant(channelId, applicant)) {
            const channelArchived = typeof ch.name === 'string' && ch.name.startsWith('archived-');
            await input.editReply({ content: buildTicketMenuContent(inspected.value), components: buildTicketMenuComponents(inspected.value, channelArchived), allowedMentions: quiet });
            return;
          }
          if (!inspected.ok && inspected.error === 'ticket_not_found') {
            await input.editReply({
              content: 'この専用チャンネルにはまだ LT チケット記録がありません。申請者が「申請内容を入力」を送信するか、LT 受付パネルから新しくチケットを作成してください。',
              components: [singleButtonRow('ops:menu:main', '通常運営メニューを表示')],
              allowedMentions: quiet,
            });
            return;
          }
        }
        await input.editReply({ content: buildMainMenuContent(testChannelId), components: buildMainMenuComponents(!!testChannelId, !!phase2Ui), allowedMentions: quiet });
        return;
      }

      if (isBtn && phase2Ui && phase2Ui.canHandle(input.customId)) {
        await phase2Ui.handleButton(input);
        return;
      }

      if (isModal && phase2Ui && phase2Ui.canHandle(input.customId)) {
        await phase2Ui.handleModalSubmit(input);
        return;
      }

      if (isBtn && input.customId === 'lt:apply') return await handleTicketApply(input, ticketEnv);

      if (isBtn && input.customId.startsWith('ops:menu:')) {
        if (!isOperator) return await reject(input.customId, 'forbidden', ERR_OPERATOR_ONLY);
        const action = input.customId.slice('ops:menu:'.length);
        if (action === 'main') {
          await input.editReply({ content: buildMainMenuContent(testChannelId), components: buildMainMenuComponents(!!testChannelId, !!phase2Ui), allowedMentions: quiet });
          return;
        }
        if (action === 'panel') {
          const panel = await getText(config.ltPanelChannelId);
          if (!panel) return await reject('ops:menu:panel', 'panel_channel_missing', 'LT 受付パネル設置先チャンネルが見つかりません。設定を確認してください。');
          await panel.send({
            content: 'LT登壇の申し込み\n下のボタンを押すと、運営とあなただけが閲覧できる専用チャンネルが作成されます。',
            components: [singleButtonRow('lt:apply', '申し込む')],
            allowedMentions: quiet,
          });
          return await replyNow(`<#${config.ltPanelChannelId}> に LT 受付パネルを設置しました。`);
        }
        if (!isDateAction(action)) return await reject(input.customId, 'invalid_action', '無効なメニュー項目です。');
        if ((action === 'test_weekly' || action === 'test_opening') && !testChannelId) {
          return await reject(input.customId, 'test_disabled', ERR_TEST_DISABLED);
        }
        await input.editReply({ content: buildDateSelectContent(action), components: buildDateSelectComponents(action, config, clock.now()), allowedMentions: quiet });
        return;
      }

      if (isBtn && input.customId.startsWith('ops:cal:set:')) {
        if (!isOperator) return await reject('ops:cal:set', 'forbidden', ERR_OPERATOR_ONLY);
        const parts = input.customId.split(':');
        const parsedDate = parseIsoDate(parts[3] ?? '');
        const stateRaw = parts[4] ?? '';
        const hash = parts[5] ?? '';
        if (!parsedDate.ok || (stateRaw !== '0' && stateRaw !== '1') || !/^[a-f0-9]{64}$/i.test(hash) || parts.length !== 6) {
          return await reject('ops:cal:set', 'invalid_button_payload', 'カレンダー切替ボタンの情報が不正です。もう一度「VRCカレンダー準備」を実行してください。');
        }
        const submitted = stateRaw === '1';
        const updated = publication.setCalendar(parsedDate.value, user, submitted, hash);
        if (!updated.ok) return await reject('ops:cal:set', updated.error, formatPublicationErrorJa(updated.error, config, 'calendar'));
        const latest = publication.prepareCalendar(parsedDate.value);
        if (!latest.ok) return await replyNow(`${parsedDate.value} の VRC カレンダー提出状態を「${submitted ? '提出済み' : '未提出'}」に更新しました。`);
        await input.editReply({
          content: `**${parsedDate.value} の VRC カレンダー提出状態を「${formatCalendarStatusJa(latest.value.status)}」に更新しました。**\n・公式フォーム：${config.vrcCalendarFormUrl}`,
          components: [buildCalendarToggleRow(parsedDate.value, latest.value.hash, latest.value.status)],
          allowedMentions: quiet,
        });
        return;
      }

      if (isSelect && input.customId.startsWith('ops:select:')) {
        if (!isOperator) return await reject(input.customId, 'forbidden', ERR_OPERATOR_ONLY);
        const action = input.customId.slice('ops:select:'.length);
        if (!isDateAction(action) || action === 'meetup') return await reject(input.customId, 'invalid_action', '無効な選択メニューです。もう一度 `/ops` を実行してください。');
        const parsed = parseIsoDate(input.values[0] ?? '');
        if (!parsed.ok) return await reject(input.customId, 'invalid_date', ERR_DATE_FORMAT);
        return await executeDateAction(action, parsed.value);
      }

      if (isModal && input.customId.startsWith('ops:modal:date:')) {
        if (!isOperator) return await reject(input.customId, 'forbidden', ERR_OPERATOR_ONLY);
        const action = input.customId.slice('ops:modal:date:'.length);
        if (!isDateAction(action) || action === 'meetup') return await reject(input.customId, 'invalid_action', '無効な入力フォームです。もう一度 `/ops` を実行してください。');
        const parsed = parseIsoDate(input.fields.getTextInputValue('date').trim());
        if (!parsed.ok) return await reject(input.customId, 'invalid_date', ERR_DATE_FORMAT);
        return await executeDateAction(action, parsed.value);
      }

      if (isModal && (input.customId.startsWith('ops:modal:meetup:') || input.customId === 'ops:modal:meetup_manual')) {
        if (!isOperator) return await reject('ops:modal:meetup', 'forbidden', ERR_OPERATOR_ONLY);
        const dateStr = input.customId === 'ops:modal:meetup_manual'
          ? input.fields.getTextInputValue('date').trim()
          : input.customId.slice('ops:modal:meetup:'.length);
        const parsedDate = parseIsoDate(dateStr);
        if (!parsedDate.ok) return await reject('ops:modal:meetup', 'invalid_date', ERR_DATE_FORMAT);
        const skipParsed = parseSkipFlag(input.fields.getTextInputValue('skip'));
        if (!skipParsed.ok) return await reject('ops:modal:meetup', 'invalid_skip_flag', skipParsed.error);
        const adjusted = publication.adjust(parsedDate.value, input.fields.getTextInputValue('title'), input.fields.getTextInputValue('note'), skipParsed.value);
        if (!adjusted.ok) return await reject('ops:modal:meetup', adjusted.error, formatPublicationErrorJa(adjusted.error, config, 'meetup'));
        return await replyNow(`${parsedDate.value} の開催回設定を保存しました（状態：${skipParsed.value ? '休会' : '通常開催'}）。`);
      }

      if (isBtn || isModal) return await handlePrivateTicketInteraction(input, ticketEnv);
      return await reject('unknown', 'unhandled_interaction', '未対応の操作です。もう一度 `/ops` を実行してください。');
    } catch (error) {
      const code = (error as { code?: unknown } | null)?.code;
      const errTag = typeof code === 'number' || typeof code === 'string'
        ? String(code)
        : error instanceof Error ? error.name : 'unknown';
      logger.error(`[Ops] Interaction error: code=${errTag} guild=${config.guildId} channel=${channelId} user=${user}`);
      const fallback = error instanceof Error && error.name === 'MaintenancePaused'
        ? '保守承認を一時停止しました。運営が失効記録と本体DBを照合し、書き込みを復旧してから再操作してください。'
        : '処理中に予期しないエラーが発生しました。再操作の前に最新の状態を確認してください。';
      if (input.deferred || input.replied) {
        await input.editReply({ content: fallback, allowedMentions: quiet }).catch(() => {
          logger.warn('[Ops] 非公開のエラー案内を送信できませんでした。');
        });
      } else {
        await input.reply({ content: fallback, flags: MessageFlags.Ephemeral, allowedMentions: quiet }).catch(() => {
          logger.warn('[Ops] 非公開のエラー案内を送信できませんでした。');
        });
      }
    } finally {
      review?.close();
    }
  };
}
