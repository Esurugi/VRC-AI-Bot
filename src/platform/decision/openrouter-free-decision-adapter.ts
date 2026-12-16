// src/platform/decision/openrouter-free-decision-adapter.ts
// Test/verification DecisionPort backed exclusively by OpenRouter :free models (zero Jev spend)

import type {
  DecisionErrorCode,
  DecisionFocus,
  DecisionPort,
  DecisionRequest,
  DecisionResponse,
  DecisionRoute,
  TopicCandidateId,
} from '../../ports/chat-search.js';
import { Result } from '../../shared/types.js';
import { validateFreeModel, type LlmClient } from '../llm/ports.js';

export const DEFAULT_FREE_DECISION_MODEL = 'liquid/lfm-3-1.7b:free';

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

export interface OpenRouterFreeDecisionOptions {
  readonly llm: LlmClient;
  readonly model?: string;
  readonly nowMs?: () => number;
}

function extractFirstJsonObject(raw: string): Record<string, unknown> | undefined {
  const trimmed = raw.trim();
  try {
    const direct = JSON.parse(trimmed) as unknown;
    if (direct && typeof direct === 'object' && !Array.isArray(direct)) {
      return direct as Record<string, unknown>;
    }
  } catch {
    // fallback to brace extraction
  }
  const start = trimmed.indexOf('{');
  const end = trimmed.lastIndexOf('}');
  if (start === -1 || end <= start) return undefined;
  try {
    const parsed = JSON.parse(trimmed.slice(start, end + 1)) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

export class OpenRouterFreeDecisionAdapter implements DecisionPort {
  private readonly model: string;
  private readonly nowMs: () => number;

  constructor(private readonly options: OpenRouterFreeDecisionOptions) {
    const model = options.model?.trim() || options.llm.getModel();
    const check = validateFreeModel(model);
    if (!check.ok) {
      throw new Error(`OpenRouterFreeDecisionAdapter requires a :free model: ${check.error}`);
    }
    this.model = model;
    this.nowMs = options.nowMs ?? (() => Date.now());
  }

  async decide(request: DecisionRequest): Promise<Result<DecisionResponse, DecisionErrorCode>> {
    const startedAt = this.nowMs();
    const validReferents = new Set<string>(['none', ...request.candidates.map((c) => c.id)]);
    const candidateLines = request.candidates
      .map(
        (c) =>
          `- ${c.id}: ${c.entity}${c.platform ? ` (platform=${c.platform})` : ''}${c.version ? ` (version=${c.version})` : ''}`,
      )
      .join('\n');

    const systemPrompt = [
      'You are a strict JSON classifier for a VRChat & AI Discord chat assistant.',
      'Return ONLY a single JSON object with keys: route, referent, focus, confidence, resolvesPending.',
      'Allowed route: "open_fact" | "already_resolved" | "addressed_to_person" | "social" | "ambiguous".',
      `Allowed referent: ${[...validReferents].map((r) => `"${r}"`).join(' | ')}.`,
      'Allowed focus: "official_rule" | "exception" | "version" | "original_paper" | "none".',
      'confidence must be a number between 0 and 1. resolvesPending must be boolean.',
      'Rules: Choose "open_fact" ONLY for concrete, verifiable factual/technical questions or uncertain factual claims.',
      'Choose "social" for reactions/jokes/impressions, "addressed_to_person" for questions directed to a specific person, "ambiguous" if multiple candidates could equally apply or the referent is unknown.',
    ].join('\n');

    const userPrompt = [
      'Conversation excerpt (anonymized):',
      request.sanitizedExcerpt || '(none)',
      '',
      `Latest message: ${request.latestText}`,
      '',
      'Finite topic candidates:',
      candidateLines || '(none)',
    ].join('\n');

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.max(100, request.deadlineMs));

    try {
      // Omit response_format: json_object because several :free upstream providers stall or reject it;
      // enforce strict JSON extraction & schema validation on the host side instead.
      const res = await this.options.llm.complete({
        model: this.model,
        temperature: 0,
        signal: controller.signal,
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: userPrompt },
        ],
      });

      const latencyMs = Math.max(0, this.nowMs() - startedAt);
      if (!res.ok) {
        if (res.error === 'rate_limited') return Result.err('rate_limited_429');
        if (res.error === 'budget_exhausted') return Result.err('budget_exhausted');
        if (res.error.toLowerCase().includes('abort')) return Result.err('timeout');
        return Result.err('transport_error');
      }

      const obj = extractFirstJsonObject(res.value.content);
      if (!obj) return Result.err('invalid_response');

      const route = typeof obj.route === 'string' ? obj.route.trim() : '';
      const referent = typeof obj.referent === 'string' ? obj.referent.trim() : '';
      const focus = typeof obj.focus === 'string' ? obj.focus.trim() : '';
      const confidence = typeof obj.confidence === 'number' ? obj.confidence : Number(obj.confidence);
      const resolvesPending = typeof obj.resolvesPending === 'boolean' ? obj.resolvesPending : undefined;

      if (
        !VALID_ROUTES.has(route as DecisionRoute) ||
        !validReferents.has(referent) ||
        !VALID_FOCUSES.has(focus as DecisionFocus) ||
        !Number.isFinite(confidence) ||
        confidence < 0 ||
        confidence > 1
      ) {
        return Result.err('invalid_response');
      }

      return Result.ok({
        route: route as DecisionRoute,
        referent: referent as TopicCandidateId | 'none',
        focus: focus as DecisionFocus,
        ...(resolvesPending !== undefined ? { resolvesPending } : {}),
        confidence,
        provider: 'openrouter_free',
        model: res.value.model,
        ...(res.value.usage?.promptTokens !== undefined ? { inputTokens: res.value.usage.promptTokens } : {}),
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
