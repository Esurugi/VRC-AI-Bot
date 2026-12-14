// src/platform/discord/print-invite.ts
// CLI utility to print Discord bot invite URL (pinned to DISCORD_GUILD_ID when set)
// Usage: pnpm discord:invite [-- --env .env.test]

import { existsSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { config as dotenvConfig } from 'dotenv';
import {
  REQUIRED_BOT_PERMISSION_ENTRIES,
  REQUIRED_BOT_PERMISSIONS_BITFIELD,
  REQUIRED_GATEWAY_INTENTS,
  buildInviteUrl,
  isValidSnowflake,
} from './bot-permissions.js';

function parseEnvPathArg(argv: readonly string[]): string | undefined {
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--env') return argv[i + 1]?.trim() || undefined;
    if (arg?.startsWith('--env=')) return arg.slice('--env='.length).trim() || undefined;
  }
  return undefined;
}

function runCli(): void {
  const envPath = parseEnvPathArg(process.argv.slice(2)) ?? process.env.DOTENV_CONFIG_PATH?.trim();
  if (envPath) {
    if (!existsSync(envPath)) {
      console.error(`Error: Env file not found: ${envPath}`);
      process.exitCode = 1;
      return;
    }
    dotenvConfig({ path: envPath, override: false, quiet: true });
  } else if (existsSync('.env')) {
    dotenvConfig({ path: '.env', override: false, quiet: true });
  }

  const applicationId = process.env.DISCORD_APPLICATION_ID?.trim() ?? '';
  const guildId = process.env.DISCORD_GUILD_ID?.trim() ?? '';
  if (!isValidSnowflake(guildId)) {
    console.error('Error: DISCORD_GUILD_ID must be a valid Discord Snowflake so the invite URL is pinned to your target guild.');
    process.exitCode = 1;
    return;
  }
  const urlResult = buildInviteUrl(applicationId, guildId);
  if (!urlResult.ok) {
    console.error(`Error: ${urlResult.error}`);
    process.exitCode = 1;
    return;
  }

  console.log(urlResult.value);
  console.log(`Permissions bitfield: ${REQUIRED_BOT_PERMISSIONS_BITFIELD.toString()}`);
  console.log(`Required permissions: ${REQUIRED_BOT_PERMISSION_ENTRIES.map((p) => p.name).join(', ')}`);
  console.log(`Required Gateway Intents: ${REQUIRED_GATEWAY_INTENTS.join(', ')} (privileged intents NOT required)`);
  console.log(`Target guild pinned: ${guildId} (guild selector locked to prevent accidental production invite)`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runCli();
}
