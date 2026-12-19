import { CONTEXT_AGE_MS } from '../core/qa/conversation.js';
import { publicObservations } from '../platform/storage/repositories/sqlite-public-observations.js';
import { ChannelType, PermissionFlagsBits } from 'discord.js';
import {
  createGovernance,
  type GovernanceService,
} from '../core/governance/governance.js';
import {
  DiscordGatewayImpl,
  type DiscordGateway,
} from '../platform/discord/discord-gateway.js';
import {
  createHandler,
  publicationAdapter,
  type OpsLogger,
} from '../platform/discord/ops-interaction-handler.js';
import { createPhase2GovernanceUiHandler } from '../platform/discord/phase2-governance-ui.js';
import { ChatSearchAnswerAdapter } from '../platform/llm/chat-search-answer-adapter.js';
import { OpenRouterClient } from '../platform/llm/openrouter-client.js';
import { validateFreeModel, type LlmClient } from '../platform/llm/ports.js';
import { createSqliteRequestBudget } from '../platform/llm/request-budget.js';
import { createPublicKnowledgeTransport } from '../platform/network/public-knowledge-transport.js';
import { PublicEvidenceReader } from '../platform/search/evidence-reader.js';
import {
  SqliteChatPublishStore,
  SqliteJevBudgetStore,
} from '../platform/storage/repositories/sqlite-chat-publish-store.js';
import { SqliteGovernanceStore } from '../platform/storage/repositories/sqlite-governance-store.js';
import type {
  AnswerPort,
  ChatSearchTrace,
  DecisionPort,
  EvidenceReaderPort,
  SearchProvider,
} from '../ports/chat-search.js';
import { Result, SystemClock, type ChannelId, type Clock } from '../shared/types.js';
import type { AppConfig } from './config.js';
import { createContainer } from './container.js';
import { isPlaceholderSecret } from './env.js';
import type { Runtime } from './lifecycle.js';
import {
  buildAnswerLlmClient,
  buildDecisionPort,
  buildSearchProvider,
  buildVisibleFtsPort,
} from './phase2-chat-ports.js';
import {
  createKnowledge,
  type KnowledgeService,
  type KnowledgeTransport,
} from './phase2-knowledge.js';
import {
  createChatSearchController,
  type ChatSearchRuntimeConfig,
} from './phase2-questions.js';
import {
  formatPhase2InvalidReason,
  loadPhase2SettingsFromEnv,
  type EnabledPhase2Settings,
  type Phase2SettingsCheck,
} from './phase2-settings.js';

export interface Phase2RuntimeLogger extends OpsLogger {
  info(message: string): void;
}

export interface CreatePhase2RuntimeOptions {
  readonly config: AppConfig;
  readonly env?: NodeJS.ProcessEnv;
  readonly clock?: Clock;
  readonly readJson?: (path: string) => unknown;
  readonly gateway?: DiscordGatewayImpl;
  readonly knowledgeTransport?: KnowledgeTransport;
  readonly decisionPort?: DecisionPort;
  readonly searchProvider?: SearchProvider;
  readonly evidenceReader?: EvidenceReaderPort;
  readonly answerPort?: AnswerPort;
  readonly fetchImpl?: typeof fetch;
  readonly onChatSearchTrace?: (trace: ChatSearchTrace) => void;
  readonly logger?: Phase2RuntimeLogger;
}

export interface ComposedPhase2Runtime {
  readonly runtime: Runtime;
  readonly settingsCheck: Phase2SettingsCheck;
  readonly phase2Enabled: boolean;
  readonly services: ReturnType<typeof createContainer>;
  readonly knowledge?: KnowledgeService;
  readonly governance?: GovernanceService;
  readonly llm?: LlmClient;
}

const SAVE_HINT_RE = /(?:覚えて|保存して|記録して|登録して|覚えといて)/u;

function parseBoundedPositiveInt(
  raw: string | undefined,
  fallback: number,
  max: number,
  label: string,
  logger: Phase2RuntimeLogger,
): number {
  if (!raw?.trim()) return fallback;
  const n = Number(raw.trim());
  if (!Number.isSafeInteger(n) || n < 1 || n > max) {
    logger.warn(`[Phase2] ${label} is invalid or out of bounds; using default ${fallback}`);
    return fallback;
  }
  return n;
}

interface PermissionCheckableChannel {
  readonly guildId?: string | null;
  readonly type?: number;
  readonly parent?: PermissionCheckableChannel | null;
  readonly parentId?: string | null;
  permissionsFor?(role: unknown): { has(bit: bigint): boolean } | null | undefined;
}

/**
 * Resolves channel visibility using effective Discord @everyone permissions.
 * Fail-closed to 'unknown' when guild, @everyone role, or parent permissions cannot be verified.
 */
export function resolveTrustedChannelScope(
  gateway: DiscordGateway,
  guildId: string,
  channelId: string,
): 'public' | 'limited' | 'unknown' {
  const client = gateway.getClient();
  const guild = client.guilds.cache.get(guildId);
  const everyoneRole = guild?.roles?.everyone;
  const ch = client.channels.cache.get(channelId) as PermissionCheckableChannel | undefined;
  if (!guild || !everyoneRole || !ch || String(ch.guildId ?? '') !== guildId) return 'unknown';

  if (ch.type === ChannelType.PrivateThread) return 'limited';

  const target =
    ch.type === ChannelType.PublicThread || ch.type === ChannelType.AnnouncementThread
      ? (ch.parent ??
          (ch.parentId
            ? (client.channels.cache.get(ch.parentId) as PermissionCheckableChannel | undefined)
            : undefined))
      : ch;
  if (!target || typeof target.permissionsFor !== 'function') return 'unknown';

  const perms = target.permissionsFor(everyoneRole);
  if (!perms) return 'unknown';
  return perms.has(PermissionFlagsBits.ViewChannel) ? 'public' : 'limited';
}

const DEFINITE_CLIENT_SEND_FAILURE_RE =
  /(?:Channel not found|Missing Permissions|Missing Access|Unknown Channel|Unknown Message|Cannot send an empty message|HTTP 40[0134]\b)/i;

function buildChatSearchRuntime(
  settings: EnabledPhase2Settings,
  gateway: DiscordGateway,
  knowledge: KnowledgeService,
  governance: GovernanceService,
  reservations: SqliteChatPublishStore,
  decision: DecisionPort,
  search: SearchProvider,
  reader: EvidenceReaderPort,
  answer: AnswerPort,
  clock: Clock,
): ChatSearchRuntimeConfig {
  return {
    channelIds: settings.chatSearch.channelIds,
    shadowOnly: settings.chatSearch.shadowOnly,
    cooldownMs: settings.chatSearch.cooldownMs,
    deadlineMs: settings.chatSearch.deadlineMs,
    ftsMaxAgeMs: settings.chatSearch.ftsMaxAgeMs,
    nonMentionDailyCap: settings.chatSearch.nonMentionDailyCap,
    now: () => clock.now().getTime(),
    resolveVisibility: (gId, chId) => resolveTrustedChannelScope(gateway, gId, chId),
    decision,
    fts: buildVisibleFtsPort(knowledge),
    search,
    reader,
    answer,
    reservations,
    beforeMentionSearch: async ({ guildId, channelId, userId, messageId, content, visibility }) => {
      if (visibility !== 'public' && visibility !== 'limited') {
        return { handled: true };
      }
      const govCheck = await governance.post(
        { guildId, userId, roles: [], verified: true },
        { eventId: messageId, text: content },
      );
      if (!govCheck.allowed && !govCheck.duplicate) {
        return { handled: true, reply: govCheck.message };
      }
      if (govCheck.duplicate && govCheck.caseId) {
        return { handled: true, reply: '承認を省略する操作はできません。' };
      }

      if (SAVE_HINT_RE.test(content) && /https:\/\//i.test(content)) {
        const trustedScope = resolveTrustedChannelScope(gateway, guildId, channelId);
        if (trustedScope === 'unknown') {
          return {
            handled: true,
            reply: 'このチャンネルの公開区分を確認できなかったため、保存を見送りました。',
          };
        }
        const saved = await knowledge.save({
          guildId,
          channelId,
          userId,
          text: content,
          scope: trustedScope,
        });
        if (saved.status === 'saved') {
          return {
            handled: true,
            reply:
              trustedScope === 'public'
                ? '公開資料の本文を取得・検証して知見へ保存しました。'
                : 'このチャンネル限定の資料として保存しました（公開チャンネルへは引用されません）。',
          };
        }
        return { handled: true, reply: '公開資料の取得または検証に失敗したため、保存を見送りました。' };
      }

      return { handled: false };
    },
    send: async (payload) => {
      const sent = await gateway.sendSafeChannelMessage(
        payload.channelId as ChannelId,
        payload.content,
        {
          parse: [...payload.allowedMentions.parse] as Array<'users' | 'roles' | 'everyone'>,
          repliedUser: payload.allowedMentions.repliedUser,
          roles: [...payload.allowedMentions.roles],
          users: [...payload.allowedMentions.users],
        },
        payload.replyToMessageId,
      );
      if (sent.ok) return { status: 'sent', messageId: sent.value };
      // Fail-closed: treat all non-definite client rejections as uncertain to prohibit duplicate auto-retries
      if (DEFINITE_CLIENT_SEND_FAILURE_RE.test(sent.error)) {
        return { status: 'failed', reason: sent.error };
      }
      return { status: 'uncertain', reason: sent.error };
    },
  };
}

export function createPhase2Runtime(options: CreatePhase2RuntimeOptions): ComposedPhase2Runtime {
  const env = options.env ?? process.env;
  const clock = options.clock ?? SystemClock;
  const logger = options.logger ?? console;
  const { config } = options;
  const guildId = config.schedule.guildId;

  const settingsCheck = loadPhase2SettingsFromEnv(env, guildId, options.readJson);
  const phase2Settings = settingsCheck.status === 'ready' ? settingsCheck.settings : undefined;
  if (settingsCheck.status === 'invalid') {
    logger.warn(`[Phase2] ${formatPhase2InvalidReason(settingsCheck.fields)}`);
  }

  const phase2Enabled = !!phase2Settings;
  const gateway =
    options.gateway ??
    new DiscordGatewayImpl({
      token: config.token,
      applicationId: config.applicationId,
      guildId,
      clock,
      phase2Enabled,
    });

  const services = createContainer(config, publicationAdapter(gateway), clock);

  try {
    if (!phase2Settings) {
      const runtime: Runtime = {
        gateway,
        applicationId: config.applicationId,
        guildId,
        handle: createHandler(config.schedule, gateway, services, config.testChannelId, clock, logger),
        tick: () => services.publication.tick(),
        close: services.close,
      };
      return { runtime, settingsCheck, phase2Enabled: false, services };
    }

    const transport =
      options.knowledgeTransport ??
      createPublicKnowledgeTransport({ timeoutMs: phase2Settings.retry.timeoutMs, clock });
    const knowledge = createKnowledge(services.db, transport);
    const reservations = new SqliteChatPublishStore(services.db);
    const jevBudgetStore = new SqliteJevBudgetStore(services.db);

    const governanceStore = new SqliteGovernanceStore(services.db);
    const governance = createGovernance({
      now: () => clock.now().getTime(),
      operatorRoles: phase2Settings.maintenance.roleIds,
      reviewThreshold: phase2Settings.moderation.reviewThreshold,
      store: governanceStore,
    });

    let llm: LlmClient | undefined;
    let answerLlm: LlmClient | undefined;
    const apiKey = env.OPENROUTER_API_KEY?.trim() ?? '';
    const freeModel = env.OPENROUTER_FREE_MODEL?.trim() ?? '';
    if (apiKey) {
      if (isPlaceholderSecret(apiKey)) {
        logger.warn('[Phase2] OPENROUTER_API_KEY is a placeholder value; LLM disabled (ops core unaffected)');
      } else {
        const rpmLimit = parseBoundedPositiveInt(env.OPENROUTER_RPM_LIMIT, 20, 60, 'OPENROUTER_RPM_LIMIT', logger);
        const rpdLimit = parseBoundedPositiveInt(env.OPENROUTER_RPD_LIMIT, 50, 1000, 'OPENROUTER_RPD_LIMIT', logger);
        const sharedSqliteBudget = createSqliteRequestBudget(services.db.getDatabase(), {
          clock,
          rpmLimit,
          rpdLimit,
        });
        if (!freeModel) {
          logger.warn('[Phase2] OPENROUTER_FREE_MODEL is missing while OPENROUTER_API_KEY is set; default free LLM disabled');
        } else {
          const modelCheck = validateFreeModel(freeModel);
          if (!modelCheck.ok) {
            logger.warn(`[Phase2] LLM disabled: ${modelCheck.error}`);
          } else {
            llm = new OpenRouterClient(
              {
                apiKey,
                model: freeModel,
                rpmLimit,
                rpdLimit,
                clock,
                ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
              },
              sharedSqliteBudget,
            );
            logger.info(`[Phase2] OpenRouter free model enabled (${freeModel}, rpm=${rpmLimit}, rpd=${rpdLimit})`);
          }
        }
        answerLlm = buildAnswerLlmClient(env, apiKey, llm, {
          rpmLimit,
          rpdLimit,
          clock,
          budget: sharedSqliteBudget,
          ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
          logger,
        });
      }
    } else {
      logger.info('[Phase2] OPENROUTER_API_KEY not set; running with ops core + local knowledge only');
    }

    const decision =
      options.decisionPort ??
      buildDecisionPort(phase2Settings, env, llm, clock, options.fetchImpl, logger, jevBudgetStore);
    const search =
      options.searchProvider ??
      buildSearchProvider(phase2Settings, env, clock, options.fetchImpl, logger);
    const reader = options.evidenceReader ?? new PublicEvidenceReader(transport);
    const adapterClock = { nowMs: () => clock.now().getTime() };
    // A paid search-answer opt-in does not authorize charging for greetings.
    const persona = llm ? new ChatSearchAnswerAdapter(llm, adapterClock) : undefined;
    const answer: AnswerPort = options.answerPort ?? (answerLlm
      ? new ChatSearchAnswerAdapter(answerLlm, adapterClock)
      : { compose: async () => Result.err('disabled') });

    const phase2Ui = createPhase2GovernanceUiHandler({
      guildId,
      maintenanceRoleIds: phase2Settings.maintenance.roleIds,
      draftTtlMs: phase2Settings.maintenance.draftTtlMs,
      hasCachedRole(authorId) {
        const member = gateway.getClient().guilds.cache.get(guildId)?.members?.cache?.get(authorId);
        if (!member) return undefined;
        return phase2Settings.maintenance.roleIds.some(role => member.roles.cache.has(role));
      },
      governance,
      clock,
    });

    const chatSearch = buildChatSearchRuntime(
      phase2Settings,
      gateway,
      knowledge,
      governance,
      reservations,
      decision,
      search,
      reader,
      answer,
      clock,
    );
    const chatSearchController = createChatSearchController({
      ...chatSearch,
      ...(persona ? { persona } : {}),
      observations: publicObservations(services.db, CONTEXT_AGE_MS),
      canSend(channelId) {
        const client = gateway.getClient();
        const ch = client.channels.cache.get(channelId);
        const guild = client.guilds.cache.get(guildId);
        if (!ch || !guild) return false;
        const me = guild.members?.me;
        if (!me) return !guild.members;
        if (!('permissionsFor' in ch)) return false;
        const permissions = ch.permissionsFor(me);
        const send = ch.type === ChannelType.PublicThread || ch.type === ChannelType.AnnouncementThread
          ? PermissionFlagsBits.SendMessagesInThreads : PermissionFlagsBits.SendMessages;
        return Boolean(permissions?.has(PermissionFlagsBits.ViewChannel) && permissions.has(send));
      },
      onTrace(trace) {
        if (/^(?:persona_|answer_|decision_|search_|read_)/u.test(trace.why)) {
          const reason = trace.why.match(/rate_limited|budget_exhausted|config_missing|disabled|timeout|payment_required/u)?.[0];
          logger.warn('[雑談] ' + (reason ?? 'unavailable') + '。設定と利用枠を確認してください。運営は継続します。');
        }
        options.onChatSearchTrace?.(trace);
      },
    }, guildId, config.applicationId);

    const runtime: Runtime = {
      gateway,
      applicationId: config.applicationId,
      guildId,
      handle: createHandler(config.schedule, gateway, services, config.testChannelId, clock, logger, phase2Ui),
      tick: () => services.publication.tick(),
      close: services.close,
      chatSearchController,
    };

    return {
      runtime,
      settingsCheck,
      phase2Enabled: true,
      services,
      knowledge,
      governance,
      ...(llm ? { llm } : {}),
    };
  } catch {
    logger.warn('[雑談] 初期化できません。設定を確認してください。運営のみで起動します。');
    return { phase2Enabled: false, settingsCheck, services, runtime: {
      gateway, applicationId: config.applicationId, guildId,
      handle: createHandler(config.schedule, gateway, services, config.testChannelId, clock, logger),
      tick: () => services.publication.tick(), close: services.close,
    } };
  }
}
