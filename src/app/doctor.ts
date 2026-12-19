import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { ChannelType, REST, Routes } from 'discord.js';
import { readPublicationTemplate } from '../core/ops/domain/announcement.js';
import {
  PHASE2_GATEWAY_INTENTS,
  REQUIRED_BOT_PERMISSION_ENTRIES,
  REQUIRED_BOT_PERMISSIONS_BITFIELD,
  REQUIRED_GATEWAY_INTENTS,
  buildInviteUrl,
  isValidSnowflake,
} from '../platform/discord/bot-permissions.js';
import { buildGuildCommandManifest } from '../platform/discord/command-registry.js';
import { detectTypesafeEnvConfig } from '../platform/decision/jev-decision-adapter.js';
import { validateFreeModel } from '../platform/llm/ports.js';
import { validateRustXngEndpoint } from '../shared/url-validation.js';
import { loadConfig, type AppConfig } from './config.js';
import { collectSecretEnvValues, isPlaceholderSecret, loadEnvFile, parseEnvArg, redactSecrets } from './env.js';
import {
  formatPhase2InvalidReason,
  loadPhase2SettingsFromEnv,
  type EnabledPhase2Settings,
} from './phase2-settings.js';

export type CheckStatus = 'ok' | 'warn' | 'error';

export interface DoctorCheck {
  readonly id: string;
  readonly status: CheckStatus;
  readonly detail: string;
}

export interface DiscordProbeClient {
  getSelf(): Promise<{ id: string; username: string }>;
  getGuild(guildId: string): Promise<{ id: string; name: string }>;
  getGuildChannels(guildId: string): Promise<Array<{ id: string; name: string; type: number }>>;
  getGuildRoles(guildId: string): Promise<Array<{ id: string; name: string }>>;
  getGuildCommands(applicationId: string, guildId: string): Promise<Array<{ name: string }>>;
}

export interface DoctorOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly checkDiscord?: boolean;
  readonly probe?: DiscordProbeClient;
  readonly readJson?: (path: string) => unknown;
}

export interface DoctorReport {
  readonly ok: boolean;
  readonly checks: readonly DoctorCheck[];
  readonly errors: readonly DoctorCheck[];
  readonly warnings: readonly DoctorCheck[];
  readonly inviteUrl?: string;
  readonly requiredPermissionsBitfield: string;
  readonly requiredIntents: readonly string[];
  readonly commandNames: readonly string[];
  readonly phase2Enabled: boolean;
}

function createRestProbe(token: string): DiscordProbeClient {
  const rest = new REST({ version: '10' }).setToken(token);
  return {
    getSelf: () => rest.get(Routes.user('@me')) as Promise<{ id: string; username: string }>,
    getGuild: (guildId) => rest.get(Routes.guild(guildId)) as Promise<{ id: string; name: string }>,
    getGuildChannels: (guildId) =>
      rest.get(Routes.guildChannels(guildId)) as Promise<Array<{ id: string; name: string; type: number }>>,
    getGuildRoles: (guildId) =>
      rest.get(Routes.guildRoles(guildId)) as Promise<Array<{ id: string; name: string }>>,
    getGuildCommands: (applicationId, guildId) =>
      rest.get(Routes.applicationGuildCommands(applicationId, guildId)) as Promise<Array<{ name: string }>>,
  };
}

function looksLikeProductionDbPath(dbPath: string): boolean {
  const normalized = dbPath.replaceAll('\\', '/').toLowerCase();
  return normalized.startsWith('/data/') || normalized.includes('/prod') || normalized.includes('production');
}

function isTextPostable(type: number): boolean {
  return type === ChannelType.GuildText || type === ChannelType.GuildAnnouncement;
}

function isQuestionChannelType(type: number): boolean {
  return (
    isTextPostable(type) ||
    type === ChannelType.GuildForum ||
    type === ChannelType.PublicThread ||
    type === ChannelType.AnnouncementThread
  );
}

export async function runDoctor(options: DoctorOptions = {}): Promise<DoctorReport> {
  const env = options.env ?? process.env;
  const checks: DoctorCheck[] = [];
  const token = env.DISCORD_BOT_TOKEN?.trim() ?? '';
  const applicationId = env.DISCORD_APPLICATION_ID?.trim() ?? '';
  const guildId = env.DISCORD_GUILD_ID?.trim() ?? '';
  const dbPath = env.BOT_DB_PATH?.trim() ?? '';
  const opsConfigPath = env.BOT_OPS_CONFIG_PATH?.trim() ?? '';
  const testChannelId = env.BOT_TEST_CHANNEL_ID?.trim() ?? '';

  if (!token) {
    checks.push({ id: 'env.token', status: 'error', detail: 'DISCORD_BOT_TOKEN is missing' });
  } else if (isPlaceholderSecret(token)) {
    checks.push({ id: 'env.token', status: 'error', detail: 'DISCORD_BOT_TOKEN is still a placeholder value' });
  } else {
    checks.push({ id: 'env.token', status: 'ok', detail: 'DISCORD_BOT_TOKEN is set (value hidden)' });
  }

  checks.push(
    isValidSnowflake(applicationId)
      ? { id: 'env.applicationId', status: 'ok', detail: `DISCORD_APPLICATION_ID=${applicationId}` }
      : { id: 'env.applicationId', status: 'error', detail: 'DISCORD_APPLICATION_ID is missing or not a valid Snowflake' },
  );

  checks.push(
    isValidSnowflake(guildId)
      ? { id: 'env.guildId', status: 'ok', detail: `DISCORD_GUILD_ID=${guildId} (guild-scoped isolation enforced)` }
      : { id: 'env.guildId', status: 'error', detail: 'DISCORD_GUILD_ID is missing or not a valid Snowflake' },
  );

  if (!dbPath) {
    checks.push({ id: 'db.path', status: 'error', detail: 'BOT_DB_PATH is missing' });
  } else if (looksLikeProductionDbPath(dbPath)) {
    checks.push({
      id: 'db.path',
      status: 'warn',
      detail: `BOT_DB_PATH (${dbPath}) looks like a production path; use a local isolated path such as ./.tmp/test-guild.sqlite`,
    });
  } else {
    const resolvedDb = resolve(dbPath);
    const exists = existsSync(resolvedDb);
    const parentExists = existsSync(dirname(resolvedDb));
    checks.push({
      id: 'db.path',
      status: 'ok',
      detail: `BOT_DB_PATH=${dbPath} (${exists ? 'existing DB file' : 'new DB will be created'}, parentDir=${parentExists ? 'exists' : 'auto-create'})`,
    });
  }

  if (!testChannelId) {
    checks.push({
      id: 'env.testChannelId',
      status: 'warn',
      detail: 'BOT_TEST_CHANNEL_ID is not set (test-send buttons are hidden in /ops menu)',
    });
  } else if (!isValidSnowflake(testChannelId)) {
    checks.push({ id: 'env.testChannelId', status: 'error', detail: 'BOT_TEST_CHANNEL_ID is not a valid Snowflake' });
  } else {
    checks.push({ id: 'env.testChannelId', status: 'ok', detail: `BOT_TEST_CHANNEL_ID=${testChannelId}` });
  }

  checks.push({
    id: 'llm.independence',
    status: 'ok',
    detail: env.OPENROUTER_API_KEY?.trim()
      ? 'OPENROUTER_API_KEY is present (not required for Phase 1 ops core)'
      : 'OPENROUTER_API_KEY is unset (Phase 1 ops core runs with zero LLM dependency)',
  });

  const readJson = options.readJson ?? ((p: string): unknown => JSON.parse(readFileSync(p, 'utf8')));
  const openRouterKey = env.OPENROUTER_API_KEY?.trim() ?? '';
  const openRouterModel = env.OPENROUTER_FREE_MODEL?.trim() ?? '';
  const typesafeEnv = detectTypesafeEnvConfig(env);
  const secrets = [token, openRouterKey, typesafeEnv.apiKey, ...collectSecretEnvValues(env)];
  let loadedConfig: AppConfig | undefined;
  let phase2Settings: EnabledPhase2Settings | undefined;
  const phase2Check = loadPhase2SettingsFromEnv(env, isValidSnowflake(guildId) ? guildId : '', readJson);
  if (phase2Check.status === 'off') {
    checks.push({
      id: 'phase2.config',
      status: 'ok',
      detail: 'Phase 2 is disabled (Phase 1 default mode: Guilds intent only, /open and /ops)',
    });
  } else if (phase2Check.status === 'ready') {
    phase2Settings = phase2Check.settings;
    checks.push({
      id: 'phase2.config',
      status: 'ok',
      detail:
        `Phase 2 v2 enabled (guild=${phase2Settings.guildId}, chatSearchChannels=${phase2Settings.chatSearch.channelIds.length}, ` +
        `decision=${phase2Settings.chatSearch.decisionProvider}, shadowOnly=${phase2Settings.chatSearch.shadowOnly}, ` +
        `maintenanceRoles=${phase2Settings.maintenance.roleIds.length}, reviewThreshold=${phase2Settings.moderation.reviewThreshold})`,
    });
    checks.push({
      id: 'phase2.chatSearch.delivery',
      status: 'ok',
      detail: (phase2Settings.chatSearch.shadowOnly
        ? '雑談の投稿のみ送信を抑止します。'
        : '雑談の返信が実配信され得る設定です。') +
        '運営の告知や外部照会は別に動きます。この診断は実配信の成功を確認したものではありません。',
    });
    if (phase2Settings.chatSearch.decisionProvider === 'jev') {
      checks.push(
        typesafeEnv.apiKey
          ? {
              id: 'phase2.decision.jev',
              status: 'ok',
              detail: `Jev key detected via ${typesafeEnv.apiKeyVarName} (value hidden, model=${typesafeEnv.model})`,
            }
          : {
              id: 'phase2.decision.jev',
              status: 'warn',
              detail: 'decisionProvider=jev but no TYPESAFE_* / JEV_API_KEY env var is set (non-mention search will stay silent)',
            },
      );
    }
    const rxEndpoint = env.RUSTXNG_ENDPOINT?.trim() || env.SEARXNG_ENDPOINT?.trim() || phase2Settings.chatSearch.rustxngEndpoint?.trim();
    if (rxEndpoint) {
      const rxOk = validateRustXngEndpoint(rxEndpoint);
      checks.push(
        rxOk.ok
          ? { id: 'phase2.search.rustxng', status: 'ok', detail: `RustXNG endpoint configured (${rxOk.value})` }
          : { id: 'phase2.search.rustxng', status: 'error', detail: rxOk.error },
      );
    }
  } else {
    checks.push({
      id: 'phase2.config',
      status: 'error',
      detail: formatPhase2InvalidReason(phase2Check.fields),
    });
  }

  if (openRouterKey) {
    if (isPlaceholderSecret(openRouterKey)) {
      checks.push({
        id: 'llm.apiKey',
        status: 'error',
        detail: 'OPENROUTER_API_KEY is still a placeholder value',
      });
    } else {
      checks.push({
        id: 'llm.apiKey',
        status: 'ok',
        detail: 'OPENROUTER_API_KEY is set (value hidden)',
      });
    }
    if (!openRouterModel) {
      checks.push({
        id: 'llm.model',
        status: 'error',
        detail: 'OPENROUTER_FREE_MODEL is required when OPENROUTER_API_KEY is set (must be :free or openrouter/free)',
      });
    } else {
      const modelOk = validateFreeModel(openRouterModel);
      checks.push(
        modelOk.ok
          ? { id: 'llm.model', status: 'ok', detail: `OPENROUTER_FREE_MODEL=${openRouterModel} (free model verified)` }
          : { id: 'llm.model', status: 'error', detail: modelOk.error },
      );
    }
  }
  if (!opsConfigPath) {
    checks.push({ id: 'ops.config', status: 'error', detail: 'BOT_OPS_CONFIG_PATH is missing' });
  } else {
    try {
      loadedConfig = loadConfig(env, readJson);
      checks.push({
        id: 'ops.config',
        status: 'ok',
        detail: `Loaded ${opsConfigPath} (guild=${loadedConfig.schedule.guildId}, operators=${loadedConfig.schedule.operatorRoleIds.length}, maxSlots=${loadedConfig.schedule.maxSlotsPerMeetup})`,
      });
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      checks.push({ id: 'ops.config', status: 'error', detail: `Config validation failed: ${redactSecrets(msg, secrets)}` });
    }
  }

  if (loadedConfig) {
    try {
      readPublicationTemplate(loadedConfig.template);
      checks.push({
        id: 'ops.template',
        status: 'ok',
        detail: `Embed template validated (${loadedConfig.schedule.embedTemplatePath})`,
      });
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      checks.push({ id: 'ops.template', status: 'error', detail: `Embed template invalid: ${msg}` });
    }
  }

  const inviteResult = isValidSnowflake(applicationId) && isValidSnowflake(guildId)
    ? buildInviteUrl(applicationId, guildId)
    : undefined;

  if (options.checkDiscord && loadedConfig && !isPlaceholderSecret(token)) {
    const probe = options.probe ?? createRestProbe(token);
    try {
      const me = await probe.getSelf();
      checks.push(
        me.id === loadedConfig.applicationId
          ? { id: 'discord.self', status: 'ok', detail: `Authenticated as ${me.username} (${me.id})` }
          : { id: 'discord.self', status: 'error', detail: `Token belongs to ${me.id}, expected ${loadedConfig.applicationId}` },
      );

      const guild = await probe.getGuild(loadedConfig.schedule.guildId);
      checks.push({
        id: 'discord.guild',
        status: 'ok',
        detail: `Connected to guild "${guild.name}" (${guild.id}) — verify this is your isolated test guild`,
      });

      const channels = await probe.getGuildChannels(loadedConfig.schedule.guildId);
      const byId = new Map(channels.map((ch) => [ch.id, ch]));
      const verifyChannel = (label: string, id: string | undefined, expected: 'text' | 'category') => {
        if (!id) return;
        const found = byId.get(id);
        if (!found) {
          checks.push({ id: `discord.channel.${label}`, status: 'error', detail: `${label} (${id}) not found in guild` });
          return;
        }
        const okType = expected === 'category' ? found.type === ChannelType.GuildCategory : isTextPostable(found.type);
        checks.push({
          id: `discord.channel.${label}`,
          status: okType ? 'ok' : 'error',
          detail: okType
            ? `${label} -> #${found.name} (${found.id})`
            : `${label} (${found.id}) has unexpected channel type ${found.type}`,
        });
      };
      verifyChannel('announceChannelId', loadedConfig.schedule.announceChannelId, 'text');
      verifyChannel('ltPanelChannelId', loadedConfig.schedule.ltPanelChannelId, 'text');
      verifyChannel('ticketCategoryId', loadedConfig.schedule.ticketCategoryId, 'category');
      verifyChannel('BOT_TEST_CHANNEL_ID', loadedConfig.testChannelId, 'text');
      if (phase2Settings) {
        for (const qChId of phase2Settings.chatSearch.channelIds) {
          const found = byId.get(qChId);
          if (!found) {
            checks.push({ id: `discord.channel.phase2ChatSearch.${qChId}`, status: 'error', detail: `Phase 2 chat search channel (${qChId}) not found in guild` });
          } else {
            const okType = isQuestionChannelType(found.type);
            checks.push({
              id: `discord.channel.phase2ChatSearch.${qChId}`,
              status: okType ? 'ok' : 'error',
              detail: okType
                ? `Phase 2 chat search channel -> #${found.name} (${found.id})`
                : `Phase 2 chat search channel (${found.id}) has unexpected channel type ${found.type}`,
            });
          }
        }
      }

      const roles = await probe.getGuildRoles(loadedConfig.schedule.guildId);
      const roleSet = new Set(roles.map((r) => r.id));
      const missingRoles = loadedConfig.schedule.operatorRoleIds.filter((r) => !roleSet.has(r));
      checks.push(
        missingRoles.length === 0
          ? { id: 'discord.roles', status: 'ok', detail: `All ${loadedConfig.schedule.operatorRoleIds.length} operator role(s) exist in guild` }
          : { id: 'discord.roles', status: 'error', detail: `Missing operator role(s) in guild: ${missingRoles.join(', ')}` },
      );
      if (phase2Settings) {
        const missingMaintRoles = phase2Settings.maintenance.roleIds.filter((r) => !roleSet.has(r));
        checks.push(
          missingMaintRoles.length === 0
            ? { id: 'discord.phase2Roles', status: 'ok', detail: `All ${phase2Settings.maintenance.roleIds.length} Phase 2 maintenance role(s) exist in guild` }
            : { id: 'discord.phase2Roles', status: 'error', detail: `Missing Phase 2 maintenance role(s) in guild: ${missingMaintRoles.join(', ')}` },
        );
      }

      const registered = await probe.getGuildCommands(loadedConfig.applicationId, loadedConfig.schedule.guildId);
      const regNames = new Set(registered.map((c) => c.name));
      const expectedNames = buildGuildCommandManifest({ phase2Enabled: !!phase2Settings }).map((c) => c.name);
      const expectedSet = new Set(expectedNames);
      const missingCmds = expectedNames.filter((n) => !regNames.has(n));
      const extraCmds = [...regNames].filter((n) => !expectedSet.has(n));
      checks.push(
        missingCmds.length === 0 && extraCmds.length === 0
          ? { id: 'discord.commands', status: 'ok', detail: `Guild commands registered: ${expectedNames.map((n) => `/${n}`).join(', ')}` }
          : {
              id: 'discord.commands',
              status: 'warn',
              detail:
                [
                  missingCmds.length ? `Missing guild command(s): ${missingCmds.map((n) => `/${n}`).join(', ')}` : '',
                  extraCmds.length ? `Legacy/unexpected guild command(s): ${extraCmds.map((n) => `/${n}`).join(', ')}` : '',
                ].filter(Boolean).join('; ') + ' — run pnpm discord:register-commands',
            },
      );
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      checks.push({ id: 'discord.probe', status: 'error', detail: `Read-only Discord API probe failed: ${redactSecrets(msg, secrets)}` });
    }
  } else if (options.checkDiscord) {
    checks.push({
      id: 'discord.probe',
      status: 'warn',
      detail: 'Skipped --check-discord because offline configuration checks failed',
    });
  }

  const errors = checks.filter((c) => c.status === 'error');
  const warnings = checks.filter((c) => c.status === 'warn');
  const phase2Enabled = !!phase2Settings;
  const commandNames = buildGuildCommandManifest({ phase2Enabled }).map((c) => c.name);
  const requiredIntents = phase2Enabled ? PHASE2_GATEWAY_INTENTS : REQUIRED_GATEWAY_INTENTS;

  return {
    ok: errors.length === 0,
    checks,
    errors,
    warnings,
    ...(inviteResult?.ok ? { inviteUrl: inviteResult.value } : {}),
    requiredPermissionsBitfield: REQUIRED_BOT_PERMISSIONS_BITFIELD.toString(),
    requiredIntents,
    commandNames,
    phase2Enabled,
  };
}

export function formatDoctorReport(report: DoctorReport): string {
  const title = report.phase2Enabled
    ? '=== VRC-AI-Bot Phase 2 Discord Preflight Doctor ==='
    : '=== VRC-AI-Bot Phase 1 Discord Preflight Doctor ===';
  const lines: string[] = [title];
  for (const check of report.checks) {
    const badge = check.status === 'ok' ? '[OK]  ' : check.status === 'warn' ? '[WARN]' : '[ERR] ';
    lines.push(`${badge} ${check.id}: ${check.detail}`);
  }
  lines.push('');
  const intentNote = report.phase2Enabled
    ? '(Discord Developer Portal で Message Content Intent の有効化が必要)'
    : '(privileged intents NOT required)';
  lines.push(`Gateway Intents required: ${report.requiredIntents.join(', ')} ${intentNote}`);
  lines.push(`Permissions bitfield: ${report.requiredPermissionsBitfield}`);
  lines.push(`Required permissions: ${REQUIRED_BOT_PERMISSION_ENTRIES.map((p) => p.name).join(', ')}`);
  lines.push(`Guild commands manifest: ${report.commandNames.map((n) => `/${n}`).join(', ')}`);
  if (report.inviteUrl) {
    lines.push(`Invite URL: ${report.inviteUrl}`);
  }
  lines.push('');
  lines.push(
    report.ok
      ? `Result: READY (${report.warnings.length} warning(s))`
      : `Result: NOT READY (${report.errors.length} error(s), ${report.warnings.length} warning(s))`,
  );
  return lines.join('\n');
}

async function runCli(): Promise<void> {
  const args = process.argv.slice(2);
  const loaded = loadEnvFile({ ...(parseEnvArg(args) ? { envPath: parseEnvArg(args)! } : {}) });
  if (!loaded.ok) {
    console.error(`Error: ${loaded.error}`);
    process.exitCode = 1;
    return;
  }
  const report = await runDoctor({ checkDiscord: args.includes('--check-discord') });
  console.log(formatDoctorReport(report));
  if (!report.ok) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  void runCli();
}
