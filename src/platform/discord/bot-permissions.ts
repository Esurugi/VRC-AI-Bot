import { PermissionFlagsBits } from 'discord.js';
import { Result } from '../../shared/types.js';

const SNOWFLAKE_RE = /^[1-9]\d{16,19}$/;

export interface BotPermissionEntry {
  readonly name: string;
  readonly bit: bigint;
  readonly reason: string;
}

export const REQUIRED_GATEWAY_INTENTS = ['Guilds'] as const;
export const PHASE2_GATEWAY_INTENTS = ['Guilds', 'GuildMessages', 'MessageContent'] as const;

export const REQUIRED_BOT_PERMISSION_ENTRIES: readonly BotPermissionEntry[] = [
  { name: 'ViewChannel', bit: PermissionFlagsBits.ViewChannel, reason: 'チャンネル閲覧' },
  { name: 'SendMessages', bit: PermissionFlagsBits.SendMessages, reason: '告知・チケット案内送信' },
  { name: 'SendMessagesInThreads', bit: PermissionFlagsBits.SendMessagesInThreads, reason: 'アーカイブ時のスレッド送信ロック権限整合' },
  { name: 'CreatePublicThreads', bit: PermissionFlagsBits.CreatePublicThreads, reason: 'アーカイブ時の公開スレッド作成ロック権限整合' },
  { name: 'CreatePrivateThreads', bit: PermissionFlagsBits.CreatePrivateThreads, reason: 'アーカイブ時の非公開スレッド作成ロック権限整合' },
  { name: 'ManageMessages', bit: PermissionFlagsBits.ManageMessages, reason: '運営ロール用チケット権限整合・管理' },
  { name: 'EmbedLinks', bit: PermissionFlagsBits.EmbedLinks, reason: '週次・開場 Embed 送信' },
  { name: 'AttachFiles', bit: PermissionFlagsBits.AttachFiles, reason: 'カレンダー/公開データファイル添付' },
  { name: 'ReadMessageHistory', bit: PermissionFlagsBits.ReadMessageHistory, reason: 'チケットチャンネル履歴参照' },
  { name: 'MentionEveryone', bit: PermissionFlagsBits.MentionEveryone, reason: '週次・開場告知の @everyone 通知' },
  { name: 'ManageChannels', bit: PermissionFlagsBits.ManageChannels, reason: '専用チケットチャンネル作成・アーカイブ改名' },
  { name: 'ManageRoles', bit: PermissionFlagsBits.ManageRoles, reason: '専用チケットチャンネル ACL（PermissionOverwrites）設定・ロック' },
] as const;

export const REQUIRED_BOT_PERMISSIONS_BITFIELD: bigint = REQUIRED_BOT_PERMISSION_ENTRIES.reduce(
  (acc, entry) => acc | entry.bit,
  0n,
);

export function isValidSnowflake(value: string | undefined): value is string {
  return typeof value === 'string' && SNOWFLAKE_RE.test(value.trim());
}

export function buildInviteUrl(applicationId: string, guildId?: string): Result<string, string> {
  const app = applicationId.trim();
  if (!isValidSnowflake(app)) {
    return Result.err('Invalid DISCORD_APPLICATION_ID: expected a Discord Snowflake ID');
  }
  const params = new URLSearchParams({
    client_id: app,
    permissions: REQUIRED_BOT_PERMISSIONS_BITFIELD.toString(),
  });
  if (guildId !== undefined) {
    const guild = guildId.trim();
    if (!isValidSnowflake(guild)) {
      return Result.err('Invalid DISCORD_GUILD_ID: expected a Discord Snowflake ID');
    }
    params.set('guild_id', guild);
    params.set('disable_guild_select', 'true');
  }
  return Result.ok(`https://discord.com/oauth2/authorize?${params.toString()}&scope=bot%20applications.commands`);
}
