// src/core/ops/ports/discord-ops-port.ts
// DiscordOpsPort interface - Discord operations for core operations
// Dependencies: shared, core/ops/domain/types (no discord.js)

import type { Result, GuildId, ChannelId, UserId, RoleId } from '../../../shared/types.js';
import type { DiscordEmbedPayload, DiscordButtonPayload } from '../domain/types.js';

export interface DiscordOpsPort {
  /**
   * Post or update the LT panel message in the LT panel channel
   * Returns message ID
   */
  postLtPanel(params: {
    guildId: GuildId;
    channelId: ChannelId;
    embed: DiscordEmbedPayload;
    buttons: DiscordButtonPayload[];
  }): Promise<Result<string, string>>;

  /**
   * Create a private ticket channel for LT application
   */
  createPrivateTicketChannel(params: {
    guildId: GuildId;
    name: string;
    parentCategoryId: ChannelId | null;
    applicantUserId: UserId;
    operatorRoleIds: RoleId[];
  }): Promise<Result<ChannelId, string>>;

  /**
   * Send a message to a ticket channel (for operator communication)
   */
  sendTicketMessage(params: {
    channelId: ChannelId;
    content: string;
    embed?: DiscordEmbedPayload;
    buttons?: DiscordButtonPayload[];
  }): Promise<Result<string, string>>;

  /**
   * Lock and archive a ticket channel
   */
  lockAndArchiveTicketChannel(channelId: ChannelId): Promise<Result<void, string>>;

  /**
   * Post weekly announcement embed
   * Does NOT auto-crosspost (announcement channels are handled manually)
   * allowEveryoneMention controls @everyone/@here mention
   */
  postWeeklyAnnouncement(params: {
    channelId: ChannelId;
    content?: string;
    embed: DiscordEmbedPayload;
    allowEveryoneMention: boolean;
  }): Promise<Result<string, string>>;

  /**
   * Post opening notice
   * allowEveryoneMention controls @everyone/@here mention
   */
  postOpeningNotice(params: {
    channelId: ChannelId;
    content?: string;
    embed: DiscordEmbedPayload;
    allowEveryoneMention: boolean;
  }): Promise<Result<string, string>>;
}
