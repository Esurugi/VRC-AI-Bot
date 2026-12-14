// src/platform/discord/index.ts
// Public exports for Discord platform

export { DiscordGatewayImpl, type DiscordGateway, type DiscordGatewayConfig, type SendMessageOptions } from './discord-gateway.js';
export { splitMessage, buildSafeChunkPayloads, type SplitOptions, type AllowedMentions, type SafeChunk, type SplitResult } from './safe-message-splitter.js';
export {
  REQUIRED_BOT_PERMISSION_ENTRIES,
  REQUIRED_BOT_PERMISSIONS_BITFIELD,
  REQUIRED_GATEWAY_INTENTS,
  buildInviteUrl,
  isValidSnowflake,
  type BotPermissionEntry,
} from './bot-permissions.js';
export { openCommand, opsCommand, buildOpsCommandManifest } from './ops-commands.js';
export {
  buildGuildCommandManifest,
  resolveCommandRegistrationTarget,
  syncGuildCommands,
  type CommandRegistrationTarget,
  type CommandRestClient,
  type SyncGuildCommandsOptions,
  type SyncGuildCommandsSummary,
} from './command-registry.js';
