// src/platform/discord/discord-gateway.ts
// Discord.js adapter with safe message splitting and allowedMentions control
// Dependencies: discord.js, shared, safe-message-splitter

import {
  Client,
  Events,
  GatewayIntentBits,
  Partials,
  TextChannel,
  NewsChannel,
  ThreadChannel,
  ChannelType,
  PermissionFlagsBits,
  OverwriteType,
  EmbedBuilder,
  MessageCreateOptions,
  AllowedMentionsTypes,
} from 'discord.js';
import { Result, type GuildId, type ChannelId, type UserId, type RoleId, type Clock } from '../../shared/types.js';
import { splitMessage, buildSafeChunkPayloads, type SplitOptions, type AllowedMentions } from './safe-message-splitter.js';

export interface DiscordGatewayConfig {
  token: string;
  applicationId: string;
  guildId: GuildId;
  clock?: Clock;
  /** Phase 2 explicit opt-in: adds GuildMessages and MessageContent intents. */
  phase2Enabled?: boolean;
}

export interface SendMessageOptions extends SplitOptions {
  embed?: EmbedBuilder;
  components?: MessageCreateOptions['components'];
  files?: MessageCreateOptions['files'];
}

export interface DiscordGateway {
  sendLongMessage(channelId: ChannelId, content: string, options?: SendMessageOptions): Promise<Result<string[], string>>;
  sendEmbedMessage(channelId: ChannelId, embed: EmbedBuilder, content?: string, options?: SplitOptions): Promise<Result<string, string>>;
  createPrivateTicketChannel(
    name: string,
    parentCategoryId: ChannelId | null,
    userId: UserId,
    operatorRoleIds: RoleId[]
  ): Promise<Result<ChannelId, string>>;
  lockAndArchiveTicketChannel(channelId: ChannelId): Promise<Result<void, string>>;
  postWeeklyAnnouncement(
    channelId: ChannelId,
    content: string,
    embed: EmbedBuilder,
    options?: SplitOptions
  ): Promise<Result<string, string>>;
  postOpeningNotice(
    channelId: ChannelId,
    content: string,
    embed: EmbedBuilder,
    options?: SplitOptions
  ): Promise<Result<string, string>>;
  sendSafeChannelMessage(
    channelId: ChannelId,
    content: string,
    allowedMentions?: AllowedMentions,
    replyToMessageId?: string
  ): Promise<Result<string, string>>;
  getClient(): Client<boolean>;
  isReady(): boolean;
}

function mapAllowedMentions(mentions: AllowedMentions): NonNullable<MessageCreateOptions['allowedMentions']> {
  const parse: AllowedMentionsTypes[] = [];
  if (mentions.parse?.includes('users')) parse.push(AllowedMentionsTypes.User);
  if (mentions.parse?.includes('roles')) parse.push(AllowedMentionsTypes.Role);
  if (mentions.parse?.includes('everyone')) parse.push(AllowedMentionsTypes.Everyone);

  return {
    parse,
    roles: mentions.roles ?? [],
    users: mentions.users ?? [],
    repliedUser: mentions.repliedUser ?? false,
  };
}

export class DiscordGatewayImpl implements DiscordGateway {
  private client: Client<boolean>;
  private ready = false;
  private readonly guildId: GuildId;
  private readonly token: string;
  private readonly clock: Clock;

  constructor(config: DiscordGatewayConfig) {
    this.guildId = config.guildId;
    this.token = config.token;
    this.clock = config.clock ?? { now: () => new Date() };

    const intents = config.phase2Enabled
      ? [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages, GatewayIntentBits.MessageContent]
      : [GatewayIntentBits.Guilds];

    // Recovered context was fetched uncached. Edit/delete packets must still reach the controller.
    this.client = new Client({ intents, partials: config.phase2Enabled ? [Partials.Message] : [] });

    this.client.once(Events.ClientReady, () => {
      this.ready = true;
    });

    this.client.on('error', (error) => {
      const msg = error instanceof Error ? error.message : String(error);
      console.error(`[DiscordGateway] Client error: ${this.redact(msg)}`);
    });
  }

  private redact(text: string): string {
    return this.token ? text.split(this.token).join('[REDACTED]') : text;
  }

  async login(): Promise<Result<void, string>> {
    try {
      await this.client.login(this.token);
      return Result.ok(undefined);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      const safe = this.token ? msg.split(this.token).join('[REDACTED]') : msg;
      return Result.err(`Login failed: ${safe}`);
    }
  }

  async stop(): Promise<void> {
    this.ready = false;
    await this.client.destroy();
  }

  getClient(): Client<boolean> {
    return this.client;
  }

  isReady(): boolean {
    return this.ready && this.client.isReady();
  }

  async sendLongMessage(
    channelId: ChannelId,
    content: string,
    options: SendMessageOptions = {}
  ): Promise<Result<string[], string>> {
    const channel = await this.getTextChannel(channelId);
    if (!channel) {
      return Result.err(`Channel not found or not a text channel: ${channelId}`);
    }

    const splitResult = buildSafeChunkPayloads(content, options);
    if (!splitResult.ok) {
      return Result.err(splitResult.error);
    }

    const messageIds: string[] = [];

    for (let i = 0; i < splitResult.value.length; i++) {
      const chunk = splitResult.value[i];
      if (!chunk) continue;
      const chunkContent = chunk.content;
      const chunkAllowedMentions = chunk.allowedMentions;

      const allowedMentions = mapAllowedMentions(chunkAllowedMentions);
      const messageOptions: MessageCreateOptions = {
        content: chunkContent,
        allowedMentions,
      };

      // Only add embed/components/files to first chunk
      if (i === 0) {
        if (options.embed) messageOptions.embeds = [options.embed];
        if (options.components) messageOptions.components = options.components;
        if (options.files) messageOptions.files = options.files;
      }

      try {
        const message = await channel.send(messageOptions);
        messageIds.push(message.id);
      } catch (error) {
        return Result.err(`Failed to send chunk ${i + 1}: ${this.redact(error instanceof Error ? error.message : String(error))}`);
      }
    }

    return Result.ok(messageIds);
  }

  async sendEmbedMessage(
    channelId: ChannelId,
    embed: EmbedBuilder,
    content?: string,
    options: SplitOptions = {}
  ): Promise<Result<string, string>> {
    const channel = await this.getTextChannel(channelId);
    if (!channel) {
      return Result.err(`Channel not found or not a text channel: ${channelId}`);
    }

    const allowedMentions = mapAllowedMentions(options.firstChunkAllowedMentions ?? { parse: [], repliedUser: false });
    const messageOptions: MessageCreateOptions = {
      embeds: [embed],
      allowedMentions,
    };

    if (content) {
      messageOptions.content = content;
    }

    try {
      const message = await channel.send(messageOptions);
      return Result.ok(message.id);
    } catch (error) {
      return Result.err(`Failed to send embed: ${this.redact(error instanceof Error ? error.message : String(error))}`);
    }
  }

  async createPrivateTicketChannel(
    name: string,
    parentCategoryId: ChannelId | null,
    userId: UserId,
    operatorRoleIds: RoleId[]
  ): Promise<Result<ChannelId, string>> {
    const guild = this.client.guilds.cache.get(this.guildId);
    const bot = this.client.user;
    if (!guild || !bot) return Result.err('Discord guild or bot is unavailable');
    if (operatorRoleIds.some(roleId => String(roleId) === String(this.guildId))) {
      return Result.err('The everyone role cannot be an operator');
    }

    try {
      const channel = await guild.channels.create({
        name,
        type: ChannelType.GuildText,
        parent: parentCategoryId ?? null,
        permissionOverwrites: [
          {
            id: this.guildId,
            type: OverwriteType.Role,
            deny: [PermissionFlagsBits.ViewChannel],
          },
          {
            id: userId,
            type: OverwriteType.Member,
            allow: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages, PermissionFlagsBits.ReadMessageHistory],
          },
          {
            id: bot.id,
            type: OverwriteType.Member,
            allow: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages, PermissionFlagsBits.ReadMessageHistory, PermissionFlagsBits.ManageChannels],
          },
          ...operatorRoleIds.map(roleId => ({
            id: roleId,
            type: OverwriteType.Role,
            allow: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages, PermissionFlagsBits.ReadMessageHistory, PermissionFlagsBits.ManageMessages],
          })),
        ],
      });

      return Result.ok(channel.id as ChannelId);
    } catch (error) {
      return Result.err(`Failed to create ticket channel: ${this.redact(error instanceof Error ? error.message : String(error))}`);
    }
  }

  async lockAndArchiveTicketChannel(channelId: ChannelId): Promise<Result<void, string>> {
    const channel = await this.getTextChannel(channelId);
    if (!channel) {
      return Result.err(`Channel not found: ${channelId}`);
    }

    try {
      if (channel.type !== ChannelType.GuildText || !this.client.user ||
          !channel.permissionOverwrites.cache.get(channel.guild.id)?.deny.has(PermissionFlagsBits.ViewChannel)) {
        return Result.err('Expected a private ticket text channel');
      }
      for (const overwrite of channel.permissionOverwrites.cache.values()) {
        if (overwrite.id === this.client.user.id) continue;
        await channel.permissionOverwrites.edit(overwrite.id, {
          SendMessages: false,
          SendMessagesInThreads: false,
          CreatePublicThreads: false,
          CreatePrivateThreads: false,
        }, { type: overwrite.type });
      }
      if (!channel.name.startsWith('archived-')) {
        await channel.setName(('archived-' + channel.name).slice(0, 100), 'Ticket archived');
      }

      return Result.ok(undefined);
    } catch (error) {
      return Result.err(`Failed to lock/archive channel: ${this.redact(error instanceof Error ? error.message : String(error))}`);
    }
  }

  async postWeeklyAnnouncement(
    channelId: ChannelId,
    content: string,
    embed: EmbedBuilder,
    options: SplitOptions = {}
  ): Promise<Result<string, string>> {
    // Weekly announcements use embed + optional content, no crosspost
    return this.sendEmbedMessage(channelId, embed, content, options);
  }

  async postOpeningNotice(
    channelId: ChannelId,
    content: string,
    embed: EmbedBuilder,
    options: SplitOptions = {}
  ): Promise<Result<string, string>> {
    // Opening notices use embed + optional content
    return this.sendEmbedMessage(channelId, embed, content, options);
  }

  async sendSafeChannelMessage(
    channelId: ChannelId,
    content: string,
    allowedMentions: AllowedMentions = { parse: [], repliedUser: false, roles: [], users: [] },
    replyToMessageId?: string
  ): Promise<Result<string, string>> {
    const channel = await this.getTextChannel(channelId);
    if (!channel) {
      return Result.err(`Channel not found or not a text channel: ${channelId}`);
    }
    try {
      const payload: MessageCreateOptions = {
        content,
        allowedMentions: mapAllowedMentions(allowedMentions),
        ...(replyToMessageId
          ? { reply: { messageReference: replyToMessageId, failIfNotExists: true } }
          : {}),
      };
      const message = await channel.send(payload);
      return Result.ok(message.id);
    } catch (error) {
      return Result.err(`Failed to send message: ${this.redact(error instanceof Error ? error.message : String(error))}`);
    }
  }

  private async getTextChannel(channelId: ChannelId): Promise<TextChannel | NewsChannel | ThreadChannel | null> {
    try {
      const channel = this.client.channels.cache.get(channelId) ?? await this.client.channels.fetch(channelId);
      if (!channel || !('guildId' in channel) || String(channel.guildId) !== String(this.guildId)) return null;
      if (channel.type === ChannelType.GuildText || channel.type === ChannelType.GuildAnnouncement ||
          channel.type === ChannelType.GuildPublicThread || channel.type === ChannelType.GuildPrivateThread ||
          channel.type === ChannelType.AnnouncementThread) return channel;
      return null;
    } catch {
      console.warn('[Discord] 送信先のチャンネルを取得できません。接続と権限を確認してください。');
      return null;
    }
  }
}
