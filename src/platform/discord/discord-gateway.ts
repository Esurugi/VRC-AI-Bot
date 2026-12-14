// src/platform/discord/discord-gateway.ts
// Discord.js adapter with safe message splitting and allowedMentions control
// Dependencies: discord.js, shared, safe-message-splitter

import {
  Client,
  GatewayIntentBits,
  TextChannel,
  ThreadChannel,
  ChannelType,
  PermissionFlagsBits,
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
  private readonly clock: Clock;

  constructor(config: DiscordGatewayConfig) {
    this.guildId = config.guildId;
    this.clock = config.clock ?? { now: () => new Date() };

    this.client = new Client({
      intents: [
        GatewayIntentBits.Guilds,
        GatewayIntentBits.GuildMessages,
        GatewayIntentBits.MessageContent,
        GatewayIntentBits.GuildMembers,
      ],
    });

    this.client.once('ready', () => {
      this.ready = true;
    });

    this.client.on('error', (error) => {
      console.error('[DiscordGateway] Client error:', error);
    });
  }

  async login(): Promise<Result<void, string>> {
    try {
      await this.client.login(this.client.token ?? '');
      return Result.ok(undefined);
    } catch (error) {
      return Result.err(`Login failed: ${error instanceof Error ? error.message : String(error)}`);
    }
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
        return Result.err(`Failed to send chunk ${i + 1}: ${error instanceof Error ? error.message : String(error)}`);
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
      return Result.err(`Failed to send embed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  async createPrivateTicketChannel(
    name: string,
    parentCategoryId: ChannelId | null,
    userId: UserId,
    operatorRoleIds: RoleId[]
  ): Promise<Result<ChannelId, string>> {
    const guild = this.client.guilds.cache.get(this.guildId);
    if (!guild) {
      return Result.err(`Guild not found: ${this.guildId}`);
    }

    try {
      const channel = await guild.channels.create({
        name,
        type: ChannelType.GuildText,
        parent: parentCategoryId ?? null,
        permissionOverwrites: [
          {
            id: this.guildId,
            deny: [PermissionFlagsBits.ViewChannel],
          },
          {
            id: userId,
            allow: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages, PermissionFlagsBits.ReadMessageHistory],
          },
          ...operatorRoleIds.map(roleId => ({
            id: roleId,
            allow: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages, PermissionFlagsBits.ReadMessageHistory, PermissionFlagsBits.ManageMessages],
          })),
        ],
      });

      return Result.ok(channel.id as ChannelId);
    } catch (error) {
      return Result.err(`Failed to create ticket channel: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  async lockAndArchiveTicketChannel(channelId: ChannelId): Promise<Result<void, string>> {
    const channel = await this.getTextChannel(channelId);
    if (!channel) {
      return Result.err(`Channel not found: ${channelId}`);
    }

    try {
      // Lock: remove SendMessages for @everyone (only for GuildText channels)
      if (channel.type === ChannelType.GuildText && 'permissionOverwrites' in channel) {
        await channel.permissionOverwrites.edit(channel.guild.roles.everyone, {
          SendMessages: false,
        });
      }

      // Archive: set thread archive (if thread) or just lock
      if (channel.isThread()) {
        await channel.setArchived(true, 'Ticket closed');
      } else if (channel.type === ChannelType.GuildText) {
        // For text channels, rename to archived- prefix
        await channel.setName(`archived-${channel.name}`, 'Ticket archived');
      }

      return Result.ok(undefined);
    } catch (error) {
      return Result.err(`Failed to lock/archive channel: ${error instanceof Error ? error.message : String(error)}`);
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

  private async getTextChannel(channelId: ChannelId): Promise<TextChannel | ThreadChannel | null> {
    const channel = this.client.channels.cache.get(channelId);
    if (!channel) {
      // Try fetching
      try {
        const fetched = await this.client.channels.fetch(channelId);
        if (fetched && (fetched.type === ChannelType.GuildText || fetched.type === ChannelType.GuildPublicThread || fetched.type === ChannelType.GuildPrivateThread)) {
          return fetched as TextChannel | ThreadChannel;
        }
      } catch {
        return null;
      }
      return null;
    }

    if (channel.type === ChannelType.GuildText || channel.type === ChannelType.GuildPublicThread || channel.type === ChannelType.GuildPrivateThread) {
      return channel as TextChannel | ThreadChannel;
    }

    return null;
  }
}
