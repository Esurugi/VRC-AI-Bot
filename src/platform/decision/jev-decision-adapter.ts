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

const VALID_FOCUSES = new Set<DecisionFocus>([
  'official_rule',
  'exception',
  'version',
  'original_paper',
  'none',
]);

interface SystemOneResponseBody {
  readonly model?: string;
  readonly answers?: Record<string, unknown>;
  readonly usage?: { readonly input_tokens?: number; readonly output_tokens?: number };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isProbability(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1;
}

function readNoul(answer: unknown): number | undefined {
  return isRecord(answer) && answer.type === 'noul' && isProbability(answer.noul)
    ? answer.noul
    : undefined;
}

function readChoice(answer: unknown, allowed: ReadonlySet<string>): string | undefined {
  return isRecord(answer) && answer.type === 'choice' && typeof answer.choice === 'string' && allowed.has(answer.choice)
    ? answer.choice
    : undefined;
}

function readReferent(answer: unknown, allowed: ReadonlySet<string>): {
  readonly id: TopicCandidateId | 'none';
  readonly probability: number;
  readonly runnerUp: number;
} | undefined {
  const choice = readChoice(answer, allowed);
  if (!choice || !isRecord(answer) || !isRecord(answer.probabilities)) return undefined;

  const entries = Object.entries(answer.probabilities);
  const chosen = answer.probabilities[choice];
  if (entries.length !== allowed.size || !isProbability(chosen)) return undefined;

  let sum = 0;
  let runnerUp = 0;
  for (const [id, value] of entries) {
    if (!allowed.has(id) || !isProbability(value) || value > chosen) return undefined;
    sum += value;
    if (id !== choice) runnerUp = Math.max(runnerUp, value);
  }
  if (Math.abs(sum - 1) > 1e-6) return undefined;
  return { id: choice as TopicCandidateId | 'none', probability: chosen, runnerUp };
}

// Guard bands calibrated from live Japanese chat traces (P02/P03/P06 vs non-intervention controls).
const SEEKING_INFORMATION_YES = 0.65;
const SEEKING_INFORMATION_NO = 0.3;
const PUBLICLY_VERIFIABLE_YES = 0.6;
const PERSONAL_KNOWLEDGE_YES = 0.7;
const PERSONAL_KNOWLEDGE_NO = 0.45;
const ALREADY_ANSWERED_YES = 0.7;
const ALREADY_ANSWERED_NO = 0.45;

function resolveRoute(seeking: number, publicFact: number, person: number, answered: number): DecisionRoute {
  if (person >= PERSONAL_KNOWLEDGE_YES) return 'addressed_to_person';
  if (answered >= ALREADY_ANSWERED_YES) return 'already_resolved';
  if (seeking <= SEEKING_INFORMATION_NO) return 'social';
  if (
    seeking >= SEEKING_INFORMATION_YES &&
    publicFact >= PUBLICLY_VERIFIABLE_YES &&
    person <= PERSONAL_KNOWLEDGE_NO &&
    answered <= ALREADY_ANSWERED_NO
  ) return 'open_fact';
  return 'ambiguous';
}

function hasPriorContext(request: DecisionRequest): boolean {
  const latest = request.latestText.trim();
  return request.sanitizedExcerpt.split('\n').some((line) => {
    const text = line.replace(/^\[M\d+(?: (?:本人|参加者|ティラピコ))?\]\s*/u, '').trim();
    return text !== '' && text !== latest;
  });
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
      seeksInformation: {
        type: 'noul',
        instructions: 'Does the latest message seek factual information or signal a concrete uncertainty the speaker wants resolved?',
        criteria: {
          true: 'An actual question or a concrete expression of uncertainty, including an implicit question without a question mark.',
          false: 'A greeting, joke, reaction, agreement, expression of taste, or rhetorical question with no information gap.',
        },
      },
      publiclyVerifiable: {
        type: 'noul',
        instructions: 'Could a public primary source answer or clarify the technical/factual gap in the latest message?',
        criteria: {
          true: 'A public specification, documentation, platform rule (e.g. PC/Link vs Quest), quantization/VRAM behavior, release, or study could address or clarify the gap—even if the speaker mentions their own setup ("my PC", "before buying") or refers to a previously shared official document.',
          false: 'The requested answer depends solely on private facts, personal taste, personal schedules, private local files, or an unobserved personal situation.',
        },
      },
      requiresPersonalKnowledge: {
        type: 'noul',
        instructions: 'Does answering require private knowledge, preferences, permission, or personal observation that only a particular human possesses?',
        criteria: {
          true: 'Only the particular person can report their own plans, private local files, personal measurements, preferences, or private circumstances.',
          false: 'The core answer is a public technical fact, software behavior, or official rule—even if the speaker replies to someone, mentions their own device or purchase decision, or refers to a previously shared official link.',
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

    const assessAlreadyAnswered = hasPriorContext(request);
    if (assessAlreadyAnswered) {
      questions.alreadyAnswered = {
        type: 'noul',
        instructions: 'Does earlier conversation already supply a verified, concrete answer to the exact gap in the latest message?',
        criteria: {
          true: 'An earlier message explicitly answers the same gap under the same material platform, version, and conditions.',
          false: 'It is a speaker\'s own unverified guess or assumption they now doubt, merely agrees, mentions the topic, asks a question, links a source without an answer, or answers for a different platform/condition.',
        },
      };
    }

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

      const raw: unknown = await response.json();
      const data = (isRecord(raw) ? raw : {}) as SystemOneResponseBody;
      const reportedTokens =
        typeof data.usage?.input_tokens === 'number' && Number.isFinite(data.usage.input_tokens) && data.usage.input_tokens > 0
          ? data.usage.input_tokens
          : Math.max(CONSERVATIVE_FALLBACK_INPUT_TOKENS, estimatedInputTokens);
      this.budgetStore.recordSpend(month, (reportedTokens * JEV_INPUT_USD_PER_MILLION) / 1_000_000, this.nowMs());

      const answers = data.answers;
      if (!isRecord(answers)) return Result.err('invalid_response');

      const seeksInformation = readNoul(answers.seeksInformation);
      const publiclyVerifiable = readNoul(answers.publiclyVerifiable);
      const requiresPersonalKnowledge = readNoul(answers.requiresPersonalKnowledge);
      const alreadyAnswered = assessAlreadyAnswered ? readNoul(answers.alreadyAnswered) : 0;
      const resolvesPending = request.hasPendingFollowup && request.followupExcerpt
        ? readNoul(answers.resolvesPending)
        : undefined;
      const referent = readReferent(answers.referent, validReferents);
      const focus = readChoice(answers.focus, VALID_FOCUSES);

      if (
        seeksInformation === undefined || publiclyVerifiable === undefined ||
        requiresPersonalKnowledge === undefined || alreadyAnswered === undefined ||
        (request.hasPendingFollowup && request.followupExcerpt && resolvesPending === undefined) ||
        !referent || !focus
      ) return Result.err('invalid_response');

      return Result.ok({
        route: resolveRoute(seeksInformation, publiclyVerifiable, requiresPersonalKnowledge, alreadyAnswered),
        referent: referent.id,
        focus: focus as DecisionFocus,
        ...(resolvesPending !== undefined ? { resolvesPending: resolvesPending >= 0.65 } : {}),
        // Both fields are probabilities for the same referent question, not auxiliary Choice confidence.
        confidence: referent.probability,
        secondConfidence: referent.runnerUp,
        provider: 'jev',
        model: typeof data.model === 'string' ? data.model : this.model,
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
