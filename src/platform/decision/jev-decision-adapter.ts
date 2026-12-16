// src/platform/decision/jev-decision-adapter.ts
// TypeSafe AI Jev (/v1/systemone) production DecisionPort adapter
// Durable monthly JST budget, safe fallback cost estimate, 402 circuit breaker, zero retries, zero secret logging.

import type {
  DecisionErrorCode,
  DecisionFocus,
  DecisionPort,
  DecisionRequest,
  DecisionResponse,
  DecisionRoute,
  JevBudgetStore,
  TopicCandidateId,
} from '../../ports/chat-search.js';
import { Result } from '../../shared/types.js';

export interface TypesafeEnvDetection {
  readonly apiKeyVarName?: string;
  readonly apiKey?: string;
  readonly baseUrl: string;
  readonly model: string;
}

const PLACEHOLDER_RE = /^(replace-me|your[_-]|changeme|example|dummy)/i;
const DEFAULT_TYPESAFE_BASE_URL = 'https://api.typesafe.ai';
const DEFAULT_TYPESAFE_MODEL = 'jev-latest';
const JEV_INPUT_USD_PER_MILLION = 0.042;
const CONSERVATIVE_FALLBACK_INPUT_TOKENS = 1000;

function jstMonthFromMs(nowMs: number): string {
  return new Date(nowMs + 9 * 60 * 60 * 1000).toISOString().slice(0, 7);
}

class InMemoryJevBudgetStore implements JevBudgetStore {
  private readonly months = new Map<string, { spentUsd: number; circuitOpen: boolean }>();

  getMonthState(jstMonth: string): { readonly spentUsd: number; readonly circuitOpen: boolean } {
    return this.months.get(jstMonth) ?? { spentUsd: 0, circuitOpen: false };
  }

  canSpend(jstMonth: string, maxBudgetUsd: number, estimatedUsd: number): 'ok' | 'budget_exhausted' | 'circuit_open' {
    const s = this.getMonthState(jstMonth);
    if (s.circuitOpen) return 'circuit_open';
    if (maxBudgetUsd <= 0 || s.spentUsd + estimatedUsd > maxBudgetUsd) return 'budget_exhausted';
    return 'ok';
  }

  recordSpend(jstMonth: string, actualUsd: number): void {
    const prev = this.getMonthState(jstMonth);
    this.months.set(jstMonth, { spentUsd: prev.spentUsd + Math.max(0, actualUsd), circuitOpen: prev.circuitOpen });
  }

  tripCircuit(jstMonth: string): void {
    const prev = this.getMonthState(jstMonth);
    this.months.set(jstMonth, { spentUsd: prev.spentUsd, circuitOpen: true });
  }
}

export function detectTypesafeEnvConfig(env: NodeJS.ProcessEnv = process.env): TypesafeEnvDetection {
  const candidates = [
    'TYPESAFE_API_KEY',
    'TYPESAFE_KEY',
    'TYPESAFE_JEV_API_KEY',
    ...Object.keys(env)
      .filter((k) => /^TYPESAFE_[A-Z0-9_]*KEY$/i.test(k) && !['TYPESAFE_API_KEY', 'TYPESAFE_KEY', 'TYPESAFE_JEV_API_KEY'].includes(k))
      .sort(),
    'JEV_API_KEY',
  ];

  let apiKeyVarName: string | undefined;
  let apiKey: string | undefined;
  for (const name of candidates) {
    const val = env[name]?.trim();
    if (val && !PLACEHOLDER_RE.test(val)) {
      apiKeyVarName = name;
      apiKey = val;
      break;
    }
  }

  const rawBase = (env.TYPESAFE_BASE_URL ?? env.TYPESAFE_API_BASE_URL ?? DEFAULT_TYPESAFE_BASE_URL).trim();
  const baseUrl = rawBase.replace(/\/+$/u, '');
  const model = (env.TYPESAFE_MODEL ?? env.TYPESAFE_JEV_MODEL ?? DEFAULT_TYPESAFE_MODEL).trim() || DEFAULT_TYPESAFE_MODEL;

  return {
    ...(apiKeyVarName ? { apiKeyVarName } : {}),
    ...(apiKey ? { apiKey } : {}),
    baseUrl,
    model,
  };
}

export interface JevDecisionAdapterConfig {
  readonly apiKey: string;
  readonly baseUrl?: string;
  readonly model?: string;
  readonly maxBudgetUsd?: number;
  readonly budgetStore?: JevBudgetStore;
  readonly fetchImpl?: typeof fetch;
  readonly nowMs?: () => number;
}

const VALID_ROUTES = new Set<DecisionRoute>([
  'open_fact',
  'already_resolved',
  'addressed_to_person',
  'social',
  'ambiguous',
]);

const VALID_FOCUSES = new Set<DecisionFocus>([
  'official_rule',
  'exception',
  'version',
  'original_paper',
  'none',
]);

interface SystemOneChoiceAnswer {
  readonly type: 'choice';
  readonly choice: string;
  readonly confidence: number;
  readonly probabilities?: Record<string, number>;
}

interface SystemOneNoulAnswer {
  readonly type: 'noul';
  readonly noul: number;
}

interface SystemOneResponseBody {
  readonly model?: string;
  readonly answers?: Record<string, SystemOneChoiceAnswer | SystemOneNoulAnswer | unknown>;
  readonly usage?: { readonly input_tokens?: number; readonly output_tokens?: number };
}

function secondHighestProbability(probs: Record<string, number> | undefined, topKey: string): number | undefined {
  if (!probs) return undefined;
  let second = -1;
  for (const [k, v] of Object.entries(probs)) {
    if (k === topKey) continue;
    if (typeof v === 'number' && Number.isFinite(v) && v > second) second = v;
  }
  return second >= 0 ? second : undefined;
}

export class JevDecisionAdapter implements DecisionPort {
  private readonly baseUrl: string;
  private readonly model: string;
  private readonly maxBudgetUsd: number;
  private readonly budgetStore: JevBudgetStore;
  private readonly fetchImpl: typeof fetch;
  private readonly nowMs: () => number;

  constructor(private readonly config: JevDecisionAdapterConfig) {
    const rawBase = (config.baseUrl ?? DEFAULT_TYPESAFE_BASE_URL).trim().replace(/\/+$/u, '');
    const parsed = new URL(rawBase);
    if (parsed.protocol !== 'https:' && parsed.hostname !== '127.0.0.1' && parsed.hostname !== 'localhost') {
      throw new Error('TYPESAFE_BASE_URL must be https:// or loopback');
    }
    this.baseUrl = rawBase;
    this.model = config.model?.trim() || DEFAULT_TYPESAFE_MODEL;
    this.maxBudgetUsd = config.maxBudgetUsd ?? 1.0;
    this.budgetStore = config.budgetStore ?? new InMemoryJevBudgetStore();
    this.fetchImpl = config.fetchImpl ?? fetch;
    this.nowMs = config.nowMs ?? (() => Date.now());
  }

  getEstimatedSpentUsd(): number {
    return this.budgetStore.getMonthState(jstMonthFromMs(this.nowMs())).spentUsd;
  }

  async decide(request: DecisionRequest): Promise<Result<DecisionResponse, DecisionErrorCode>> {
    if (!this.config.apiKey || PLACEHOLDER_RE.test(this.config.apiKey)) {
      return Result.err('disabled');
    }

    const now = this.nowMs();
    const month = jstMonthFromMs(now);
    const estimatedInputTokens = Math.max(
      400,
      Math.ceil((request.sanitizedExcerpt.length + request.latestText.length + 500) / 2),
    );
    const estimatedUsd = (estimatedInputTokens * JEV_INPUT_USD_PER_MILLION) / 1_000_000;
    const budgetStatus = this.budgetStore.canSpend(month, this.maxBudgetUsd, estimatedUsd);
    if (budgetStatus === 'circuit_open') return Result.err('payment_required_402');
    if (budgetStatus === 'budget_exhausted') return Result.err('budget_exhausted');

    const validReferents = new Set<string>(['none', ...request.candidates.map((c) => c.id)]);
    const referentCriteria: Record<string, string> = {
      none: 'None of the listed topic candidates clearly applies or it is ambiguous.',
    };
    for (const c of request.candidates) {
      referentCriteria[c.id] = `${c.entity}${c.platform ? ` (${c.platform})` : ''}${c.version ? ` [${c.version}]` : ''}`;
    }

    const questions: Record<string, unknown> = {
      route: {
        type: 'choice',
        instructions: 'Classify the latest chat message for whether a bot should quietly fact-check it.',
        criteria: {
          open_fact: 'An unresolved concrete factual/technical question or uncertain claim that can be verified.',
          already_resolved: 'Another participant has already answered or resolved the question.',
          addressed_to_person: 'Directed to a specific human participant, not a general factual question.',
          social: 'Casual reaction, joke, emotion, or backchannel.',
          ambiguous: 'Unclear subject or multiple possible referents.',
        },
      },
      referent: {
        type: 'choice',
        instructions: 'Select which topic candidate the latest message refers to.',
        criteria: referentCriteria,
      },
      focus: {
        type: 'choice',
        instructions: 'Select what aspect of primary evidence is needed.',
        criteria: {
          official_rule: 'Official documentation specification or standard rule.',
          exception: 'Edge case, hard limit, footnote, or exception condition.',
          version: 'Platform/version/model-specific difference.',
          original_paper: 'Original research paper or benchmark with date.',
          none: 'No evidence lookup needed.',
        },
      },
    };

    if (request.hasPendingFollowup && request.followupExcerpt) {
      questions.resolvesPending = {
        type: 'noul',
        instructions: 'Does the follow-up message already answer the pending factual question?',
        criteria: {
          true: 'The follow-up gives a concrete answer to the question.',
          false: 'The follow-up does not resolve the question.',
        },
      };
    }

    const state = {
      excerpt: request.sanitizedExcerpt,
      latest: request.latestText,
      ...(request.followupExcerpt ? { followup: request.followupExcerpt } : {}),
      candidates: request.candidates.map((c) => ({
        id: c.id,
        entity: c.entity,
        ...(c.platform ? { platform: c.platform } : {}),
        ...(c.version ? { version: c.version } : {}),
      })),
    };

    const startedAt = this.nowMs();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.max(50, request.deadlineMs));

    try {
      const response = await this.fetchImpl(`${this.baseUrl}/v1/systemone`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${this.config.apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ model: this.model, state, questions }),
        signal: controller.signal,
      });

      const latencyMs = Math.max(0, this.nowMs() - startedAt);
      if (response.status === 402) {
        this.budgetStore.tripCircuit(month, this.nowMs());
        return Result.err('payment_required_402');
      }
      if (response.status === 429) return Result.err('rate_limited_429');
      if (!response.ok) return Result.err('transport_error');

      const data = (await response.json()) as SystemOneResponseBody;
      const reportedTokens =
        typeof data.usage?.input_tokens === 'number' && Number.isFinite(data.usage.input_tokens) && data.usage.input_tokens > 0
          ? data.usage.input_tokens
          : Math.max(CONSERVATIVE_FALLBACK_INPUT_TOKENS, estimatedInputTokens);
      this.budgetStore.recordSpend(month, (reportedTokens * JEV_INPUT_USD_PER_MILLION) / 1_000_000, this.nowMs());

      const routeAns = data.answers?.route as SystemOneChoiceAnswer | undefined;
      const refAns = data.answers?.referent as SystemOneChoiceAnswer | undefined;
      const focusAns = data.answers?.focus as SystemOneChoiceAnswer | undefined;
      const noulAns = data.answers?.resolvesPending as SystemOneNoulAnswer | undefined;

      if (
        !routeAns ||
        routeAns.type !== 'choice' ||
        !VALID_ROUTES.has(routeAns.choice as DecisionRoute) ||
        typeof routeAns.confidence !== 'number' ||
        !Number.isFinite(routeAns.confidence)
      ) {
        return Result.err('invalid_response');
      }
      if (!refAns || refAns.type !== 'choice' || !validReferents.has(refAns.choice)) {
        return Result.err('invalid_response');
      }
      if (!focusAns || focusAns.type !== 'choice' || !VALID_FOCUSES.has(focusAns.choice as DecisionFocus)) {
        return Result.err('invalid_response');
      }

      const secondConf = secondHighestProbability(routeAns.probabilities, routeAns.choice);
      const resolvesPending =
        noulAns && noulAns.type === 'noul' && typeof noulAns.noul === 'number' && Number.isFinite(noulAns.noul)
          ? noulAns.noul >= 0.65
          : undefined;

      return Result.ok({
        route: routeAns.choice as DecisionRoute,
        referent: refAns.choice as TopicCandidateId | 'none',
        focus: focusAns.choice as DecisionFocus,
        ...(resolvesPending !== undefined ? { resolvesPending } : {}),
        confidence: Math.min(routeAns.confidence, typeof refAns.confidence === 'number' ? refAns.confidence : 1),
        ...(secondConf !== undefined ? { secondConfidence: secondConf } : {}),
        provider: 'jev',
        model: data.model ?? this.model,
        inputTokens: reportedTokens,
        latencyMs,
      });
    } catch (error) {
      if (error instanceof Error && error.name === 'AbortError') return Result.err('timeout');
      return Result.err('transport_error');
    } finally {
      clearTimeout(timer);
    }
  }
}
