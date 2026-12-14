import {
  ActionRowBuilder, ButtonBuilder, ButtonStyle, ChannelType, EmbedBuilder, MessageFlags,
  ModalBuilder, OverwriteType, PermissionFlagsBits, SlashCommandBuilder, TextInputBuilder,
  TextInputStyle, type Interaction, type TextChannel,
} from 'discord.js';
import type { DiscordGateway } from './discord-gateway.js';
import type { DiscordOpsPort } from '../../core/ops/ports/discord-ops-port.js';
import type { DiscordEmbedPayload, OpsScheduleConfig } from '../../core/ops/domain/types.js';
import type { LtTicketService } from '../../core/ops/services/lt-ticket-service.js';
import type { PublicationService } from '../../core/ops/services/publication-service.js';
import { Result, parseIsoDate, parseRegistrationId, parseTicketId,
  type RoleId, type ChannelId, type UserId } from '../../shared/types.js';

type Services = { tickets: LtTicketService; publication: PublicationService; matchesApplicant: (channel: ChannelId, user: string) => boolean };
type Posting = Pick<DiscordOpsPort, 'postWeeklyAnnouncement' | 'postOpeningNotice'>;
const quiet = { parse: [], repliedUser: false };
const failed = '操作できませんでした。権限・対象・最新の状態を確認してください。';
const ok = '処理が完了しました。';

class InputError extends Error {}

function unwrapInput<T>(result: Result<T, string>): T {
  if (!result.ok) throw new InputError(result.error);
  return result.value;
}

function embed(data: DiscordEmbedPayload) {
  const b = new EmbedBuilder();
  if (data.title) b.setTitle(data.title);
  if (data.description) b.setDescription(data.description);
  if (data.fields) b.setFields(data.fields);
  if (data.color !== undefined) b.setColor(data.color);
  if (data.timestamp) b.setTimestamp(new Date(data.timestamp));
  if (data.image) b.setImage(data.image.url);
  if (data.thumbnail) b.setThumbnail(data.thumbnail.url);
  if (data.author) b.setAuthor({ name: data.author.name,
    ...(data.author.iconUrl ? { iconURL: data.author.iconUrl } : {}),
    ...(data.author.url ? { url: data.author.url } : {}) });
  if (data.footer) b.setFooter({ text: data.footer.text,
    ...(data.footer.iconUrl ? { iconURL: data.footer.iconUrl } : {}) });
  return b;
}

export function publicationAdapter(gateway: DiscordGateway): Posting {
  const send = (method: keyof Posting): Posting['postWeeklyAnnouncement'] => p =>
    gateway[method](p.channelId, p.content ?? '', embed(p.embed), {
      firstChunkAllowedMentions: p.allowEveryoneMention ? { parse: ['everyone'] } : quiet,
    });
  return { postWeeklyAnnouncement: send('postWeeklyAnnouncement'), postOpeningNotice: send('postOpeningNotice') };
}

// Register this manifest for the configured guild separately. No command overwrite on boot.
export function opsCommand() {
  const spec: Record<string, string[]> = {
    panel: [], propose: ['date', 'slot', 'speaker', 'title', 'summary'],
    adjust: ['registration', 'date', 'slot', 'speaker', 'title', 'summary'],
    cancel: ['registration', 'reason'], close: [], archive: [],
    preview: ['date'], meetup: ['date', 'title', 'note', 'skip'],
    calendar: ['date'], export: ['date'], submitted: ['date', 'hash', 'state'],
    'test-weekly': ['date'], 'test-opening': ['date'], opening: [],
  };
  const cmd = new SlashCommandBuilder().setName('ops').setDescription('AI集会の運営');
  for (const [name, fields] of Object.entries(spec)) {
    cmd.addSubcommand(sub => {
      sub.setName(name).setDescription('運営専用: ' + name);
      for (const key of fields) {
        if (key === 'skip' || key === 'state') {
          sub.addBooleanOption(o => o.setName(key).setDescription(key === 'skip' ? '休会' : '提出済み').setRequired(true));
        } else if (key === 'slot') {
          sub.addIntegerOption(o => o.setName(key).setDescription('枠番号').setMinValue(1).setRequired(true));
        } else {
          sub.addStringOption(o => o.setName(key).setDescription(key === 'date' ? 'YYYY-MM-DD' : key)
            .setMaxLength(key === 'summary' ? 700 : 200).setRequired(true));
        }
      }
      return sub;
    });
  }
  return cmd.toJSON();
}

export function calendarCommand() {
  return new SlashCommandBuilder().setName('vrc-calendar-submit').setDescription('手動での提出状態を記録')
    .addStringOption(o => o.setName('date').setDescription('YYYY-MM-DD').setRequired(true))
    .addStringOption(o => o.setName('hash').setDescription('準備データのhash').setRequired(true))
    .addBooleanOption(o => o.setName('state').setDescription('提出済み').setRequired(true)).toJSON();
}

function button(id: string, label: string) {
  return new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder().setCustomId(id).setLabel(label).setStyle(ButtonStyle.Primary));
}

function form(user: string) {
  const modal = new ModalBuilder().setCustomId('lt:draft:' + user).setTitle('非公開のLT申請');
  for (const [id, label] of Object.entries({ speaker: 'お名前', title: '演題', summary: '概要' })) {
    modal.addComponents(new ActionRowBuilder<TextInputBuilder>().addComponents(
      new TextInputBuilder().setCustomId(id).setLabel(label).setRequired(true)
        .setMaxLength(id === 'summary' ? 700 : 200)
        .setStyle(id === 'summary' ? TextInputStyle.Paragraph : TextInputStyle.Short)));
  }
  return modal;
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

export function createHandler(config: OpsScheduleConfig, gateway: DiscordGateway,
  { tickets, publication, matchesApplicant }: Services, testChannelId?: ChannelId) {
  const seen = new Map<string, number>();
  return async function handle(input: Interaction): Promise<void> {
    if (!input.inGuild() || input.guildId !== config.guildId || input.user.bot) return;
    if (!input.isButton() && !input.isModalSubmit() && !input.isChatInputCommand()) return;
    const i = input;
    if (!(i.isButton() && i.customId.startsWith('lt:')) &&
        !(i.isModalSubmit() && i.customId.startsWith('lt:draft:')) &&
        !(i.isChatInputCommand() && ['ops', 'vrc-calendar-submit'].includes(i.commandName))) return;
    const user = i.user.id as UserId;
    const channelId = i.channelId as ChannelId;
    const client = gateway.getClient();
    const bot = client.user?.id;
    if (!bot || i.applicationId !== bot) return;
    const guild = client.guilds.cache.get(config.guildId);
    if (!guild || seen.has(i.id)) return;
    const now = Date.now();
    for (const [key, until] of seen) if (until < now) seen.delete(key);
    seen.set(i.id, now + 900_000);
    try {
      if (i.isButton() && i.customId === 'lt:form:' + user && i.message.author.id === bot) {
        await i.showModal(form(user));
        return;
      }
      // Discord only accepts the initial interaction response once. Never perform effects
      // unless the ephemeral acknowledgement succeeded.
      await i.deferReply({ flags: MessageFlags.Ephemeral });
      const reply = async (content: string) => {
        await i.editReply({ content, allowedMentions: quiet });
      };
      const roles = i.member?.roles;
      if (!roles) return reply(failed);
      const roleIds = config.operatorRoleIds.filter(r => Array.isArray(roles)
        ? roles.includes(r) : roles.cache.has(r));
      if (i.isChatInputCommand() && !roleIds.length) return reply(failed);
      if (i.isButton() && i.message.author.id !== bot) return reply(failed);
      const getText = async (id: string) => {
        const ch = await guild.channels.fetch(id, { force: true });
        if (ch?.type !== ChannelType.GuildText || ch.guildId !== config.guildId) throw new Error('Invalid channel');
        return ch;
      };
      if (i.isButton() && i.customId === 'lt:apply' && channelId === config.ltPanelChannelId) {
        const created = await gateway.createPrivateTicketChannel('lt-' + i.id,
          config.ticketCategoryId ?? null, user, config.operatorRoleIds);
        if (!created.ok) return reply(failed);
        const ch = await getText(created.value);
        if (privateApplicant(ch, config, bot) !== user) return reply(failed);
        await ch.send({ content: 'こちらから非公開の申請内容を入力してください。',
          components: [button('lt:form:' + user, '申請内容を入力')], allowedMentions: quiet });
        return reply('申請先：<#' + created.value + '>');
      }
      const cmd = i.isChatInputCommand() ? (i.commandName === 'ops' ? i.options.getSubcommand() : 'submitted') : '';
      const str = (name: string) => {
        if (!i.isChatInputCommand()) throw new Error('No options');
        return i.options.getString(name, true);
      };
      const date = () => unwrapInput(parseIsoDate(str('date')));
      const report = (result: Result<unknown, unknown>) => reply(result.ok ? ok : failed);
      if (i.isChatInputCommand()) {
        switch (cmd) {
          case 'panel': {
            const panel = await getText(config.ltPanelChannelId);
            await panel.send({ content: 'LT登壇の申し込み', components: [button('lt:apply', '申し込む')], allowedMentions: quiet });
            return reply(ok);
          }
          case 'preview': {
            const p = publication.preview(date());
            if (!p.ok) return reply(failed);
            await i.editReply({ content: '週次：' + p.value.weeklyStatus + '／カレンダー：' + p.value.calendarStatus,
              embeds: [embed(p.value.embed)], allowedMentions: quiet });
            return;
          }
          case 'meetup': return report(publication.adjust(date(), str('title'), str('note'), i.options.getBoolean('skip', true)));
          case 'calendar': {
            const p = publication.prepareCalendar(date());
            if (!p.ok) return reply(failed);
            await i.editReply({ content: '公式フォームへ手動提出：' + p.value.status + ' / ' + p.value.hash,
              files: [{ attachment: Buffer.from(p.value.text), name: 'calendar.txt' }], allowedMentions: quiet });
            return;
          }
          case 'export': {
            const p = publication.exportPublic([date()]);
            if (!p.ok) return reply(failed);
            await i.editReply({ content: '公開用データ。外部への公開は行っていません。',
              files: [{ attachment: Buffer.from(JSON.stringify(p.value, null, 2)), name: 'meetup-public.json' }],
              allowedMentions: quiet });
            return;
          }
          case 'submitted': return report(publication.setCalendar(date(), user, i.options.getBoolean('state', true), str('hash')));
          case 'test-weekly': return testChannelId ? report(await publication.testWeekly(date(), testChannelId)) : reply(failed);
          case 'test-opening': return testChannelId ? report(await publication.testOpening(date(), testChannelId)) : reply(failed);
          case 'opening': {
            const result = await publication.open(user);
            if (!result.ok) {
              if (result.error === 'delivery_unknown') {
                return reply('送信結果が不明です。再送せず投稿先を確認してください。');
              }
              if (result.error === 'skipped') return reply('休会です。');
              return reply(failed);
            }
            if (result.value === 'already_sent') return reply('すでに投稿済みです。');
            return reply(ok);
          }
        }
      }
      const ch = await getText(channelId);
      const applicant = privateApplicant(ch, config, bot);
      if (!applicant) return reply(failed);
      const ctx = { guildId: config.guildId, channelId, userId: user, roleIds, privateChannel: true };
      if (i.isModalSubmit()) {
        if (i.message?.author.id !== bot || applicant !== user || i.customId !== 'lt:draft:' + user) return reply(failed);
        const field = (id: string) => i.fields.getTextInputValue(id);
        const opened = await tickets.open(ctx, { draftSpeakerName: field('speaker'), draftTitle: field('title'),
          draftSummary: field('summary') });
        if (!opened.ok) return reply(failed);
        await ch.send({ content: '申請受付済み。まだ登壇は確定していません。\n' +
          [field('speaker'), field('title'), field('summary')].join('\n'), allowedMentions: quiet });
        return reply(ok);
      }
      const found = await tickets.lookup(ctx);
      if (!found.ok || !matchesApplicant(channelId, applicant)) return reply(failed);
      const { ticketId } = found.value;
      if (i.isButton()) {
        const [prefix, action, id, day, slot, version, ...rest] = i.customId.split(':');
        if (user !== applicant || prefix !== 'lt' || action !== 'accept' || !id || !day ||
          rest.length || id !== ticketId || !slot || !version || !/^\d+$/.test(slot) || !/^\d+$/.test(version)) return reply(failed);
        const result = await tickets.confirm(ctx, { ticketId: unwrapInput(parseTicketId(id)),
          eventDate: unwrapInput(parseIsoDate(day)), slotIndex: Number(slot), version: Number(version) });
        if (!result.ok) return reply('確定できませんでした。最新の提案・空き枠を確認してください。');
        await ch.send({ content: '登壇確定：' + day + ' 第' + slot + '枠／登録ID ' + result.value.registrationId,
          allowedMentions: quiet });
        return reply(ok);
      }
      if (!i.isChatInputCommand()) return reply(failed);
      const registration = () => unwrapInput(parseRegistrationId(str('registration')));
      if (cmd === 'cancel') return report(await tickets.cancel(ctx, registration(), str('reason')));
      if (cmd === 'close') return report(await tickets.close(ctx, ticketId));
      if (cmd === 'archive') {
        const archived = await tickets.archive(ctx, ticketId);
        if (!archived.ok) return reply(failed);
        return report(await gateway.lockAndArchiveTicketChannel(channelId));
      }
      const fields = { eventDate: date(), slotIndex: i.options.getInteger('slot', true),
        publicSpeakerName: str('speaker'), publicTitle: str('title'), publicSummary: str('summary') };
      if (cmd === 'adjust') return report(await tickets.adjust(ctx, { registrationId: registration(), ...fields }));
      if (cmd !== 'propose') return reply(failed);
      const result = await tickets.propose(ctx, { ticketId, ...fields });
      if (!result.ok) return reply(failed);
      const p = result.value;
      const accept = ['lt', 'accept', ticketId, p.eventDate, p.slotIndex, p.version].join(':');
      await ch.send({ content: ['未確定の提案：' + p.eventDate + ' 第' + p.slotIndex + '枠',
        p.publicSpeakerName, p.publicTitle, p.publicSummary].join('\n'),
        components: [button(accept, 'この内容で登壇を確定')], allowedMentions: quiet });
      return reply(ok);
    } catch (error) {
      if (i.deferred) await i.editReply({
        content: error instanceof InputError ? failed : '処理結果を確認できません。再操作前に状態を確認してください。',
        allowedMentions: quiet,
      }).catch(() => undefined);
    }
  };
}
