// src/platform/discord/index.ts
// Public exports for Discord platform

export { DiscordGatewayImpl, type DiscordGateway, type DiscordGatewayConfig, type SendMessageOptions } from './discord-gateway.js';
export { splitMessage, buildSafeChunkPayloads, type SplitOptions, type AllowedMentions, type SafeChunk, type SplitResult } from './safe-message-splitter.js';
