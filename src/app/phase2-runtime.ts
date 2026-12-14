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
import { OpenRouterClient } from '../platform/llm/openrouter-client.js';
import { validateFreeModel, type LlmClient } from '../platform/llm/ports.js';
import { createSqliteRequestBudget } from '../platform/llm/request-budget.js';
import { createPublicKnowledgeTransport } from '../platform/network/public-knowledge-transport.js';
import { SqliteGovernanceStore } from '../platform/storage/repositories/sqlite-governance-store.js';
import { SystemClock, type ChannelId, type Clock } from '../shared/types.js';
import type { AppConfig } from './config.js';
import { createContainer } from './container.js';
import { isPlaceholderSecret } from './env.js';
import type { Runtime } from './lifecycle.js';
import {
  createKnowledge,
  type KnowledgeService,
  type KnowledgeTransport,
} from './phase2-knowledge.js';
import type {
  QuestionAnswer,
  QuestionRequest,
  QuestionRuntimeConfig,
  QuestionSource,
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
  readonly fetchImpl?: typeof fetch;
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

const RESEARCH_HINT_RE = /(?:調査|調べ|根拠|一次資料|論文|比較|深掘り|裏付け)/u;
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

function extractKnowledgeQuery(text: string): string {
  const stripped = text
    .replace(/<@!?\d+>/gu, ' ')
    .replace(/https?:\/\/\S+/giu, ' ')
    .replace(
      /(?:について|に関して)?(?:を)?(?:調査|調べ|教え|解説|説明|まとめ)(?:して|て)?(?:ください|下さい|ほしい|もらえますか|くれますか)?[？?。！!]*$/u,
      '',
    )
    .replace(/[？?。！!]+$/gu, '')
    .replace(/\s+/gu, ' ')
    .trim();
  return stripped.slice(0, 128);
}

function buildDegradedMessage(reason: string, knowledgeReply: string): string {
  const prefix =
    reason === 'budget_exhausted'
      ? '本日の無料モデル利用枠に達したため、蓄積済みの公開知見のみでご案内します（運営機能は通常どおり稼働中です）。'
      : reason === 'rate_limited'
        ? '無料モデルの短時間上限に達したため、蓄積済みの公開知見のみでご案内します。少し待ってから再度お試しください。'
        : '現在無料モデルを利用できないため、蓄積済みの公開知見のみでご案内します（運営機能は通常どおり稼働中です）。';
  return knowledgeReply ? `${prefix}\n\n${knowledgeReply}` : prefix;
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
          (ch.parentId ? (client.channels.cache.get(ch.parentId) as PermissionCheckableChannel | undefined) : undefined))
      : ch;
  if (!target || typeof target.permissionsFor !== 'function') return 'unknown';

  const perms = target.permissionsFor(everyoneRole);
  if (!perms) return 'unknown';
  return perms.has(PermissionFlagsBits.ViewChannel) ? 'public' : 'limited';
}

function buildQuestionRuntime(
  settings: EnabledPhase2Settings,
  gateway: DiscordGateway,
  knowledge: KnowledgeService,
  governance: GovernanceService,
  llm: LlmClient | undefined,
  clock: Clock,
): QuestionRuntimeConfig {
  const recalledSourcesByMessage = new Map<string, QuestionSource[]>();
  const llmCallsByMessage = new Map<string, number>();

  const consumeQuestionLlmBudget = (messageId: string): boolean => {
    const used = llmCallsByMessage.get(messageId) ?? 0;
    if (used >= settings.research.maxRequestsPerQuestion) return false;
    if (!llmCallsByMessage.has(messageId) && llmCallsByMessage.size >= 512) {
      const oldest = llmCallsByMessage.keys().next().value;
      if (oldest !== undefined) llmCallsByMessage.delete(oldest);
    }
    llmCallsByMessage.set(messageId, used + 1);
    return true;
  };

  const querySources = async (req: QuestionRequest): Promise<QuestionSource[]> => {
    const cached = recalledSourcesByMessage.get(`${req.messageId}:${req.generation}`);
    if (cached) {
      recalledSourcesByMessage.delete(`${req.messageId}:${req.generation}`);
      return cached;
    }
    const query = extractKnowledgeQuery(req.question);
    if (!query) return [];
    const recalled = await knowledge.recall({
      guildId: req.guildId,
      channelId: req.channelId,
      userId: req.userId,
      query,
      mode: 'research',
      destination: 'public',
      allowedChannels: [],
      limit: settings.research.maxPrimarySources,
    });
    return recalled.externalEvidence.map((item, idx) => ({
      id: `k${idx + 1}`,
      url: item.sourceUrl,
      kind: 'practice' as const,
      body: item.text,
    }));
  };

  const answerWithMode = async (mode: 'explain' | 'research', req: QuestionRequest): Promise<QuestionAnswer> => {
    // 1. Governance bypass/violation screening on verified Discord metadata (never escalates from text)
    const govCheck = await governance.post(
      { guildId: req.guildId, userId: req.userId, roles: [], verified: true },
      { eventId: req.messageId, text: req.question },
    );
    if (!govCheck.allowed && !govCheck.duplicate) {
      return { body: govCheck.message };
    }
    if (govCheck.duplicate && govCheck.caseId) {
      return { body: '承認を省略する操作はできません。' };
    }

    // 2. Explicit natural-language knowledge save with effective channel scope
    if (SAVE_HINT_RE.test(req.question) && /https:\/\//i.test(req.question)) {
      const trustedScope = resolveTrustedChannelScope(gateway, req.guildId, req.channelId);
      if (trustedScope === 'unknown') {
        return { body: 'このチャンネルの公開区分を確認できなかったため、保存を見送りました。' };
      }
      const saved = await knowledge.save({
        guildId: req.guildId,
        channelId: req.channelId,
        userId: req.userId,
        text: req.question,
        scope: trustedScope,
      });
      if (saved.status === 'saved') {
        return {
          body:
            trustedScope === 'public'
              ? '公開資料の本文を取得・検証して知見へ保存しました。'
              : 'このチャンネル限定の資料として保存しました（公開チャンネルへは引用されません）。',
        };
      }
      return { body: '公開資料の取得または検証に失敗したため、保存を見送りました。' };
    }

    // 3. Recall public knowledge only (never pass limited/private content to LLM or public replies)
    const query = extractKnowledgeQuery(req.question);
    if (mode === 'research') {
      await req.progress('サーバー内の公開知見を確認しています');
    }
    const recalled = query
      ? await knowledge.recall({
          guildId: req.guildId,
          channelId: req.channelId,
          userId: req.userId,
          query,
          mode: mode === 'research' ? 'research' : 'named',
          destination: 'public',
          allowedChannels: [],
          limit: settings.research.maxPrimarySources,
        })
      : { total: 0, sources: [], reply: '', externalEvidence: [] };

    const researchSources: QuestionSource[] = recalled.externalEvidence.map((item, idx) => ({
      id: `k${idx + 1}`,
      url: item.sourceUrl,
      kind: 'practice' as const,
      body: item.text,
    }));
    const researchClaims =
      mode === 'research'
        ? researchSources
            .map((src) => ({
              text: (src.body ?? '').replace(/[\r\n]+/gu, ' ').trim().slice(0, 120),
              source: src.id,
            }))
            .filter((c) => c.text.length > 0)
        : [];
    if (researchClaims.length > 0) {
      if (recalledSourcesByMessage.size >= 128) {
        const oldest = recalledSourcesByMessage.keys().next().value;
        if (oldest !== undefined) recalledSourcesByMessage.delete(oldest);
      }
      recalledSourcesByMessage.set(`${req.messageId}:${req.generation}`, researchSources);
    }

    if (!llm) {
      return {
        body: buildDegradedMessage('config_missing', mode === 'research' ? '' : recalled.reply),
        ...(researchClaims.length > 0 ? { claims: researchClaims } : {}),
      };
    }

    // Enforce cumulative per-question LLM request ceiling across /workflow-switch generations
    if (!consumeQuestionLlmBudget(req.messageId)) {
      return {
        body: buildDegradedMessage('budget_exhausted', mode === 'research' ? '' : recalled.reply),
        ...(researchClaims.length > 0 ? { claims: researchClaims } : {}),
      };
    }

    const systemPrompt =
      mode === 'research'
        ? 'あなたは VRChat-AI集会 の調査補助担当です。与えられた公開知見の範囲で、確認済みの事実と未確認事項を区別して日本語で簡潔に回答してください。'
        : 'あなたは VRChat-AI集会 の質問解説担当です。初心者にもわかる自然な日本語で簡潔に回答してください。';
    const userPrompt = recalled.reply
      ? `質問:\n${req.question}\n\nサーバー内の公開知見:\n${recalled.reply}`
      : `質問:\n${req.question}`;

    const completion = await llm.complete({
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt },
      ],
      temperature: mode === 'research' ? 0.3 : 0.6,
      maxTokens: 900,
    });
    if (!completion.ok) {
      return {
        body: buildDegradedMessage(completion.error, mode === 'research' ? '' : recalled.reply),
        ...(researchClaims.length > 0 ? { claims: researchClaims } : {}),
      };
    }
    return {
      body: completion.value.content.trim() || buildDegradedMessage('empty', recalled.reply),
      ...(researchClaims.length > 0 ? { claims: researchClaims } : {}),
    };
  };

  return {
    channelIds: settings.questionChannelIds,
    now: () => clock.now().getTime(),
    progressIntervalMs: settings.research.progressIntervalMs,
    classify: async (question: string) => {
      if (RESEARCH_HINT_RE.test(question)) return 'research';
      if (
        !llm ||
        settings.classification.ambiguity === 'explain_then_switch' ||
        settings.research.maxRequestsPerQuestion < 2
      ) {
        return 'explain';
      }
      const result = await llm.complete({
        messages: [
          {
            role: 'system',
            content: '質問を explain または research の1単語だけで分類してください。',
          },
          { role: 'user', content: question },
        ],
        temperature: 0,
        maxTokens: 8,
      });
      if (result.ok && result.value.content.trim().toLowerCase().includes('research')) {
        return 'research';
      }
      return 'explain';
    },
    explain: (req) => answerWithMode('explain', req),
    research: (req) => answerWithMode('research', req),
    sources: querySources,
    send: async (packet) => {
      const sent = await gateway.sendSafeChannelMessage(packet.channelId as ChannelId, packet.content, {
        parse: [],
        repliedUser: false,
        roles: [],
        users: [],
      });
      if (!sent.ok) throw new Error(sent.error);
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

    const governanceStore = new SqliteGovernanceStore(services.db);
    const governance = createGovernance({
      now: () => clock.now().getTime(),
      operatorRoles: phase2Settings.maintenance.roleIds,
      reviewThreshold: phase2Settings.moderation.reviewThreshold,
      store: governanceStore,
    });

    let llm: LlmClient | undefined;
    const apiKey = env.OPENROUTER_API_KEY?.trim() ?? '';
    const freeModel = env.OPENROUTER_FREE_MODEL?.trim() ?? '';
    if (apiKey) {
      if (isPlaceholderSecret(apiKey)) {
        logger.warn('[Phase2] OPENROUTER_API_KEY is a placeholder value; LLM disabled (ops core unaffected)');
      } else if (!freeModel) {
        logger.warn('[Phase2] OPENROUTER_FREE_MODEL is missing while OPENROUTER_API_KEY is set; LLM disabled');
      } else {
        const modelCheck = validateFreeModel(freeModel);
        if (!modelCheck.ok) {
          logger.warn(`[Phase2] LLM disabled: ${modelCheck.error}`);
        } else {
          const rpmLimit = parseBoundedPositiveInt(env.OPENROUTER_RPM_LIMIT, 20, 60, 'OPENROUTER_RPM_LIMIT', logger);
          const rpdLimit = parseBoundedPositiveInt(env.OPENROUTER_RPD_LIMIT, 50, 1000, 'OPENROUTER_RPD_LIMIT', logger);
          const sharedSqliteBudget = createSqliteRequestBudget(services.db.getDatabase(), {
            clock,
            rpmLimit,
            rpdLimit,
          });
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
    } else {
      logger.info('[Phase2] OPENROUTER_API_KEY not set; running with ops core + local knowledge only');
    }

    const phase2Ui = createPhase2GovernanceUiHandler({
      guildId,
      maintenanceRoleIds: phase2Settings.maintenance.roleIds,
      draftTtlMs: phase2Settings.maintenance.draftTtlMs,
      governance,
      clock,
    });

    const questions = buildQuestionRuntime(phase2Settings, gateway, knowledge, governance, llm, clock);
    const runtime: Runtime = {
      gateway,
      applicationId: config.applicationId,
      guildId,
      handle: createHandler(config.schedule, gateway, services, config.testChannelId, clock, logger, phase2Ui),
      tick: () => services.publication.tick(),
      close: services.close,
      questions,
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
  } catch (error) {
    services.close();
    throw error;
  }
}
