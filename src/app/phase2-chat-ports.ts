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
import { validateFreeModel, type LlmClient } from '../platform/llm/ports.js';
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
  logger.info(`[Phase2] SearchProvider: RustXngSearchProvider (${check.value})`);
  return new RustXngSearchProvider({
    endpoint: check.value,
    nowMs: () => clock.now().getTime(),
    ...(fetchImpl ? { fetchImpl } : {}),
  });
}

export function buildVisibleFtsPort(knowledge: KnowledgeService): VisibleFtsPort {
  return {
    lookup: async ({ guildId, channelId, query }) => {
      const recalled = await knowledge.recall({
        guildId,
        channelId,
        userId: 'system-fts',
        query,
        mode: 'research',
        destination: 'public',
        allowedChannels: [],
        limit: 3,
      });
      return recalled.externalEvidence.map((ev) => ({
        url: ev.sourceUrl,
        title: ev.title ?? '保存済み公開知見',
        body: ev.text,
        fetchedAt: ev.fetchedAt ?? new Date(0).toISOString(),
        footnotes: extractConditionFootnotes(ev.text),
        kind: classifySourceKind(ev.sourceUrl),
      }));
    },
  };
}
