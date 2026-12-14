import { existsSync, readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { config as dotenvConfig } from 'dotenv';
import { REST, Routes, type RESTPostAPIChatInputApplicationCommandsJSONBody } from 'discord.js';
import { Result } from '../../shared/types.js';
import { formatPhase2InvalidReason, loadPhase2SettingsFromEnv } from '../phase2-settings.js';
import { isValidSnowflake } from './bot-permissions.js';
import { buildOpsCommandManifest, buildPhase2CommandManifest } from './ops-commands.js';

const PLACEHOLDER_RE = /^(replace-me|your[_-]|changeme|example|dummy)/i;

export interface CommandRegistrationTarget {
  readonly token: string;
  readonly applicationId: string;
  readonly guildId: string;
  readonly opsConfigChecked: boolean;
  readonly phase2Enabled: boolean;
}

export interface CommandRestClient {
  put(route: `/${string}`, options: { body: unknown }): Promise<unknown>;
}

export interface SyncGuildCommandsOptions {
  readonly mode: 'register' | 'clear';
  readonly env?: NodeJS.ProcessEnv;
  readonly dryRun?: boolean;
  readonly rest?: CommandRestClient;
  readonly readText?: (path: string) => string;
}

export interface SyncGuildCommandsSummary {
  readonly mode: 'register' | 'clear';
  readonly dryRun: boolean;
  readonly applicationId: string;
  readonly guildId: string;
  readonly route: string;
  readonly commandNames: readonly string[];
  readonly registeredCount: number;
}

export function buildGuildCommandManifest(
  options: { readonly phase2Enabled?: boolean } = {},
): readonly RESTPostAPIChatInputApplicationCommandsJSONBody[] {
  return options.phase2Enabled ? buildPhase2CommandManifest() : buildOpsCommandManifest();
}

function redactToken(text: string, token: string): string {
  return token ? text.split(token).join('[REDACTED]') : text;
}

export function resolveCommandRegistrationTarget(
  env: NodeJS.ProcessEnv = process.env,
  readText: (path: string) => string = (p) => readFileSync(p, 'utf8'),
): Result<CommandRegistrationTarget, string> {
  const token = env.DISCORD_BOT_TOKEN?.trim() ?? '';
  if (!token || PLACEHOLDER_RE.test(token)) {
    return Result.err('DISCORD_BOT_TOKEN is missing or still set to a placeholder');
  }
  const applicationId = env.DISCORD_APPLICATION_ID?.trim() ?? '';
  if (!isValidSnowflake(applicationId)) {
    return Result.err('DISCORD_APPLICATION_ID is missing or not a valid Discord Snowflake');
  }
  const guildId = env.DISCORD_GUILD_ID?.trim() ?? '';
  if (!isValidSnowflake(guildId)) {
    return Result.err('DISCORD_GUILD_ID is missing or not a valid Discord Snowflake (guild-only registration is mandatory)');
  }

  const opsConfigPath = env.BOT_OPS_CONFIG_PATH?.trim();
  if (!opsConfigPath) {
    return Result.err(
      'BOT_OPS_CONFIG_PATH is required to verify guildId consistency before modifying Discord commands',
    );
  }
  try {
    const parsed = JSON.parse(readText(opsConfigPath)) as { guildId?: unknown };
    if (typeof parsed.guildId !== 'string' || parsed.guildId.trim() !== guildId) {
      return Result.err(
        `Safety block: guildId mismatch between DISCORD_GUILD_ID (${guildId}) and BOT_OPS_CONFIG_PATH (${String(parsed.guildId ?? 'missing')})`,
      );
    }
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    return Result.err(`Failed to verify BOT_OPS_CONFIG_PATH (${opsConfigPath}): ${redactToken(msg, token)}`);
  }

  const phase2Check = loadPhase2SettingsFromEnv(env, guildId, (p) => JSON.parse(readText(p)));
  if (phase2Check.status === 'invalid') {
    return Result.err(`Safety block: ${formatPhase2InvalidReason(phase2Check.fields)}`);
  }

  return Result.ok({
    token,
    applicationId,
    guildId,
    opsConfigChecked: true,
    phase2Enabled: phase2Check.status === 'ready',
  });
}

export async function syncGuildCommands(
  options: SyncGuildCommandsOptions,
): Promise<Result<SyncGuildCommandsSummary, string>> {
  const targetResult = resolveCommandRegistrationTarget(options.env, options.readText);
  if (!targetResult.ok) return targetResult;
  const target = targetResult.value;
  const manifest =
    options.mode === 'register' ? buildGuildCommandManifest({ phase2Enabled: target.phase2Enabled }) : [];
  const commandNames = manifest.map((cmd) => cmd.name);
  // Strictly guild-scoped endpoint. Global command registration is intentionally prohibited.
  const route = Routes.applicationGuildCommands(target.applicationId, target.guildId);

  if (options.dryRun) {
    return Result.ok({
      mode: options.mode,
      dryRun: true,
      applicationId: target.applicationId,
      guildId: target.guildId,
      route,
      commandNames,
      registeredCount: commandNames.length,
    });
  }

  const rest: CommandRestClient = options.rest ?? new REST({ version: '10' }).setToken(target.token);
  try {
    const response = await rest.put(route, { body: manifest });
    const count = Array.isArray(response) ? response.length : commandNames.length;
    return Result.ok({
      mode: options.mode,
      dryRun: false,
      applicationId: target.applicationId,
      guildId: target.guildId,
      route,
      commandNames,
      registeredCount: count,
    });
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    return Result.err(`Discord command ${options.mode} failed: ${redactToken(msg, target.token)}`);
  }
}

function parseEnvPathArg(argv: readonly string[]): string | undefined {
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--env') return argv[i + 1]?.trim() || undefined;
    if (arg?.startsWith('--env=')) return arg.slice('--env='.length).trim() || undefined;
  }
  return undefined;
}

async function runCli(): Promise<void> {
  const args = process.argv.slice(2);
  const mode = args[0];
  if (mode !== 'register' && mode !== 'clear') {
    console.error('Usage: tsx src/platform/discord/command-registry.ts <register|clear> [--dry-run] [--env <path>]');
    process.exitCode = 1;
    return;
  }
  const envPath = parseEnvPathArg(args) ?? process.env.DOTENV_CONFIG_PATH?.trim();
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

  const dryRun = args.includes('--dry-run');
  const result = await syncGuildCommands({ mode, dryRun });
  if (!result.ok) {
    console.error(`Error: ${result.error}`);
    process.exitCode = 1;
    return;
  }
  const s = result.value;
  const verb = s.dryRun ? `[DRY-RUN] Would ${s.mode}` : s.mode === 'register' ? 'Registered' : 'Cleared';
  const list = s.commandNames.length ? s.commandNames.map((n) => `/${n}`).join(', ') : '(none)';
  console.log(`${verb} guild commands (${s.registeredCount}) for guild ${s.guildId} [app ${s.applicationId}]: ${list}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  void runCli();
}
