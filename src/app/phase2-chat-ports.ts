// src/app/phase2-chat-ports.ts
// Factory helpers for Phase 2 v2 DecisionPort, SearchProvider, and VisibleFtsPort

import {
  JevDecisionAdapter,
  detectTypesafeEnvConfig,
} from '../platform/decision/jev-decision-adapter.js';
import {
  DEFAULT_FREE_DECISION_MODEL,
  OpenRouterFreeDecisionAdapter,
} from '../platform/decision/openrouter-free-decision-adapter.js';
import { OpenRouterClient } from '../platform/llm/openrouter-client.js';
import {
  validateFreeModel,
  type LlmClient,
  type OpenRouterProviderPreferences,
  type OpenRouterReasoningConfig,
} from '../platform/llm/ports.js';
import type { RequestBudget } from '../platform/llm/request-budget.js';
import {
  classifySourceKind,
  extractConditionFootnotes,
} from '../platform/search/evidence-reader.js';
import {
  RustXngSearchProvider,
  validateRustXngEndpoint,
} from '../platform/search/rustxng-search-provider.js';
import type { DecisionPort, JevBudgetStore, SearchProvider, VisibleFtsPort } from '../ports/chat-search.js';
import { Result, type Clock } from '../shared/types.js';
import { matchPublicArticle } from './public-article.js';
import type { KnowledgeService } from './phase2-knowledge.js';
import type { EnabledPhase2Settings } from './phase2-settings.js';

export interface PortLogger {
  info(message: string): void;
  warn(message: string): void;
}

export function buildDecisionPort(
  settings: EnabledPhase2Settings,
  env: NodeJS.ProcessEnv,
  llm: LlmClient | undefined,
  clock: Clock,
  fetchImpl: typeof fetch | undefined,
  logger: PortLogger,
  jevBudgetStore?: JevBudgetStore,
): DecisionPort {
  const mode = settings.chatSearch.decisionProvider;
  if (mode === 'off') {
    return { decide: async () => Result.err('disabled') };
  }
  if (mode === 'mock') {
    return {
      decide: async (req) =>
        Result.ok({
          route: req.candidates.length === 1 ? 'open_fact' : 'ambiguous',
          referent: req.candidates.length === 1 ? req.candidates[0]!.id : 'none',
          focus: 'official_rule',
          confidence: req.candidates.length === 1 ? 0.9 : 0.4,
          provider: 'mock',
          latencyMs: 1,
        }),
    };
  }
  if (mode === 'openrouter_free') {
    if (!llm) {
      logger.warn('[Phase2] decisionProvider=openrouter_free requested but OPENROUTER_API_KEY is inactive');
      return { decide: async () => Result.err('disabled') };
    }
    const freeDecisionModel = env.OPENROUTER_FREE_DECISION_MODEL?.trim() || DEFAULT_FREE_DECISION_MODEL;
    const valid = validateFreeModel(freeDecisionModel);
    const chosenModel = valid.ok ? freeDecisionModel : llm.getModel();
    logger.info(`[Phase2] Decision adapter: OpenRouterFreeDecisionAdapter (${chosenModel})`);
    return new OpenRouterFreeDecisionAdapter({
      llm,
      model: chosenModel,
      nowMs: () => clock.now().getTime(),
    });
  }

  const ts = detectTypesafeEnvConfig(env);
  if (!ts.apiKey) {
    logger.warn('[Phase2] decisionProvider=jev configured but no TYPESAFE_* / JEV_API_KEY env var found');
    return { decide: async () => Result.err('disabled') };
  }
  logger.info(
    `[Phase2] Decision adapter: JevDecisionAdapter (env=${ts.apiKeyVarName}, model=${ts.model}, budget=$${settings.chatSearch.jevMonthlyBudgetUsd})`,
  );
  return new JevDecisionAdapter({
    apiKey: ts.apiKey,
    baseUrl: ts.baseUrl,
    model: ts.model,
    maxBudgetUsd: settings.chatSearch.jevMonthlyBudgetUsd,
    ...(jevBudgetStore ? { budgetStore: jevBudgetStore } : {}),
    nowMs: () => clock.now().getTime(),
    ...(fetchImpl ? { fetchImpl } : {}),
  });
}

export function buildSearchProvider(
  settings: EnabledPhase2Settings,
  env: NodeJS.ProcessEnv,
  clock: Clock,
  fetchImpl: typeof fetch | undefined,
  logger: PortLogger,
): SearchProvider {
  const endpoint =
    env.RUSTXNG_ENDPOINT?.trim() ||
    env.SEARXNG_ENDPOINT?.trim() ||
    settings.chatSearch.rustxngEndpoint?.trim();
  if (!endpoint) {
    return { search: async () => Result.err('empty_results') };
  }
  const check = validateRustXngEndpoint(endpoint);
  if (!check.ok) {
    logger.warn(`[Phase2] Invalid RustXNG endpoint; live search disabled (${check.error})`);
    return { search: async () => Result.err('invalid_response') };
  }
  const rawEngines = env.RUSTXNG_ENGINES?.trim();
  const engines = rawEngines
    ? rawEngines
        .split(',')
        .map((e) => e.trim())
        .filter(Boolean)
    : undefined;
  if (engines?.some((e) => /google/i.test(e))) {
    logger.warn('[Phase2] RUSTXNG_ENGINES contains prohibited Google engine; live search disabled');
    return { search: async () => Result.err('invalid_response') };
  }
  logger.info(`[Phase2] SearchProvider: RustXngSearchProvider (${check.value})`);
  return new RustXngSearchProvider({
    endpoint: check.value,
    ...(engines && engines.length > 0 ? { engines } : {}),
    nowMs: () => clock.now().getTime(),
    ...(fetchImpl ? { fetchImpl } : {}),
  });
}

export function buildAnswerLlmClient(
  env: NodeJS.ProcessEnv,
  apiKey: string,
  fallbackLlm: LlmClient | undefined,
  options: {
    readonly rpmLimit: number;
    readonly rpdLimit: number;
    readonly clock: Clock;
    readonly budget?: RequestBudget;
    readonly fetchImpl?: typeof fetch;
    readonly logger: PortLogger;
  },
): LlmClient | undefined {
  const answerModel = env.OPENROUTER_ANSWER_MODEL?.trim();
  if (!answerModel || !apiKey) return fallbackLlm;
  const freeCheck = validateFreeModel(answerModel);
  const allowPaid = /^(1|true|yes)$/iu.test(env.OPENROUTER_ANSWER_ALLOW_PAID?.trim() ?? '');
  if (!freeCheck.ok && !allowPaid) {
    options.logger.warn(
      `[Phase2] OPENROUTER_ANSWER_MODEL (${answerModel}) requires OPENROUTER_ANSWER_ALLOW_PAID=true; falling back to default LLM`,
    );
    return fallbackLlm;
  }
  const rawMaxCost = env.OPENROUTER_ANSWER_MAX_COST_USD?.trim();
  const parsedMaxCost = rawMaxCost ? Number(rawMaxCost) : undefined;
  if (!freeCheck.ok && (parsedMaxCost === undefined || !Number.isFinite(parsedMaxCost) || parsedMaxCost <= 0)) {
    options.logger.warn(
      '[Phase2] Paid OPENROUTER_ANSWER_MODEL requires positive OPENROUTER_ANSWER_MAX_COST_USD; falling back to default LLM',
    );
    return fallbackLlm;
  }
  const rawProviders = env.OPENROUTER_ANSWER_PROVIDER?.trim();
  const providerOrder = rawProviders ? rawProviders.split(',').map((s) => s.trim()).filter(Boolean) : [];
  const provider: OpenRouterProviderPreferences | undefined =
    providerOrder.length > 0 ? { order: providerOrder, allowFallbacks: false } : undefined;
  const disableReasoning = /^(1|true|yes)$/iu.test(env.OPENROUTER_ANSWER_DISABLE_REASONING?.trim() ?? '');
  const reasoning: OpenRouterReasoningConfig | undefined = disableReasoning ? { enabled: false } : undefined;
  options.logger.info(
    `[Phase2] Dedicated answer LLM configured (model=${answerModel}, paid=${!freeCheck.ok}, provider=${providerOrder.join(',') || 'auto'}, thinkingOff=${disableReasoning})`,
  );
  return new OpenRouterClient(
    {
      apiKey,
      model: answerModel,
      ...(allowPaid && !freeCheck.ok ? { allowPaidModel: true } : {}),
      ...(parsedMaxCost !== undefined && Number.isFinite(parsedMaxCost) && parsedMaxCost > 0
        ? { maxCostUsd: parsedMaxCost }
        : {}),
      ...(provider ? { provider } : {}),
      ...(reasoning ? { reasoning } : {}),
      rpmLimit: options.rpmLimit,
      rpdLimit: options.rpdLimit,
      clock: options.clock,
      ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
    },
    options.budget,
  );
}

export function buildVisibleFtsPort(knowledge: KnowledgeService): VisibleFtsPort {
  return {
    findArticle: (event, now, maxAge) => matchPublicArticle(knowledge, event, now, maxAge),
    lookup: async ({ guildId, channelId, query, platform, version, nowMs, maxAgeMs }) => {
      const recalled = await knowledge.recall({
        guildId,
        channelId,
        userId: 'system-fts',
        query: query.replace(/\((llama\.cpp) Q[0-9]_K(?:_[MSL])?\)/iu, '$1 ' + (version ?? 'Q4_K_M')),
        ...(platform ? { platform } : {}),
        ...(version ? { version } : {}),
        accept(text, fetchedAt) {
          if (/physbones/iu.test(query) && !/physbones|show\s+avatar|揺れ物|\bPB\b/iu.test(text)) return false;
          if (platform && /(?:人数|会場|来場者|講演|勉強会|大会|発表会|参加者|駐車場|写真の保存).{0,16}(?:上限|制限|定員)/u.test(text)) return false;
          const age = nowMs - Date.parse(fetchedAt);
          return age >= 0 && age <= maxAgeMs && extractConditionFootnotes(text).length > 0;
        },
        mode: 'research',
        destination: 'public',
        allowedChannels: [],
        limit: 20,
      });
      return recalled.externalEvidence.map((ev) => ({
        url: ev.sourceUrl,
        ...(ev.isCurrent ? { isCurrent: (clock: number) => ev.isCurrent!(clock, maxAgeMs) } : {}),
        title: ev.title ?? '保存済み公開知見',
        body: ev.text,
        fetchedAt: ev.fetchedAt ?? new Date(0).toISOString(),
        footnotes: extractConditionFootnotes(ev.text).map(note => note.replace(/[\uD800-\uDBFF]$/u, '')),
        kind: classifySourceKind(ev.sourceUrl),
      }));
    },
  };
}
