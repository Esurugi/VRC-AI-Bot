// src/platform/llm/openrouter-client.ts
// OpenRouter API client with free model enforcement
// Dependencies: fetch, shared, ports

import { Result } from '../../shared/types.js';
import { createLocalRequestBudget, type RequestBudget } from './request-budget.js';
import {
  LlmClient,
  LlmRequest,
  LlmResponse,
  OpenRouterClientConfig,
  validateFreeModel,
} from './ports.js';

interface OpenRouterResponse {
  id: string;
  provider?: string;
  choices: Array<{
    message: { role: string; content: string };
    finish_reason: string;
    index: number;
  }>;
  usage?: {
    prompt_tokens: number;
    completion_tokens: number;
    total_tokens: number;
    cost?: number;
    completion_tokens_details?: {
      reasoning_tokens?: number;
    };
  };
  model: string;
  error?: {
    message: string;
    type: string;
    code: number;
  };
}

export class OpenRouterClient implements LlmClient {
  private readonly config: OpenRouterClientConfig;
  private available = true;
  private lastError: string | undefined = undefined;
  private lastSuccessAt: string | undefined = undefined;
  private spentCostUsd = 0;

  private readonly budget: RequestBudget;

  constructor(config: OpenRouterClientConfig, budget?: RequestBudget) {
    if (!config.allowPaidModel) {
      const validation = validateFreeModel(config.model);
      if (!validation.ok) {
        throw new Error(validation.error);
      }
    } else if (!config.model.trim() || /\s/u.test(config.model.trim())) {
      throw new Error('Model ID must be a non-empty identifier without whitespace');
    }
    this.config = config;
    this.budget = budget ?? createLocalRequestBudget(config);
  }

  // The default free endpoint accepted this option in paired, short chat trials.
  // Unknown routes and models (including those requiring reasoning) retain their defaults.
  get canSkipChatReasoning(): boolean {
    return this.config.model === 'nvidia/nemotron-3.5-lightning:free'
      && this.config.baseUrl === undefined && !this.config.provider && !this.config.reasoning;
  }

  getEstimatedSpentUsd(): number {
    return this.spentCostUsd;
  }

  async complete(request: LlmRequest): Promise<Result<LlmResponse, string>> {
    if (!this.config.apiKey) {
      this.available = false;
      return Result.err('OpenRouter API key not configured');
    }

    const startTime = Date.now();
    const model = request.model ?? this.config.model;
    if (!this.config.allowPaidModel) {
      const modelValidation = validateFreeModel(model);
      if (!modelValidation.ok) {
        return Result.err(modelValidation.error);
      }
    }
    if (this.config.maxCostUsd !== undefined && this.spentCostUsd >= this.config.maxCostUsd) {
      this.available = false;
      this.lastError = 'budget_exhausted';
      return Result.err('budget_exhausted');
    }

    try {
      const denied = this.budget.reserve(model);
      if (denied) {
        this.available = false;
        this.lastError = denied;
        return Result.err(denied);
      }
      const fetchFn = this.config.fetchImpl ?? fetch;
      const payload: Record<string, unknown> = {
        model,
        messages: request.messages,
        temperature: request.temperature ?? 0.7,
      };
      // Do not impose an artificial default max_tokens cap (only forward when explicitly requested)
      if (request.maxTokens !== undefined) {
        payload.max_tokens = request.maxTokens;
      }
      if (request.responseFormat) {
        payload.response_format = request.responseFormat;
      }
      const prov = request.provider ?? this.config.provider;
      if (prov && (prov.order?.length || prov.allowFallbacks !== undefined)) {
        payload.provider = {
          ...(prov.order?.length ? { order: [...prov.order] } : {}),
          ...(prov.allowFallbacks !== undefined ? { allow_fallbacks: prov.allowFallbacks } : {}),
        };
      }
      const reasoning = request.reasoning ?? this.config.reasoning;
      if (reasoning) {
        payload.reasoning = {
          ...(reasoning.enabled !== undefined ? { enabled: reasoning.enabled } : {}),
          ...(reasoning.effort !== undefined ? { effort: reasoning.effort } : {}),
          ...(reasoning.exclude !== undefined ? { exclude: reasoning.exclude } : {}),
        };
      }
      const response = await fetchFn('https://openrouter.ai/api/v1/chat/completions', {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${this.config.apiKey}`,
          'Content-Type': 'application/json',
          'HTTP-Referer': 'https://github.com/vrc-ai-bot',
          'X-Title': 'VRC-AI-Bot',
        },
        body: JSON.stringify(payload),
        ...(request.signal ? { signal: request.signal } : {}),
      });

      const latencyMs = Date.now() - startTime;
      const redact = (s: string) => (this.config.apiKey ? s.split(this.config.apiKey).join('[REDACTED]') : s);

      if (response.status === 429) {
        await response.body?.cancel().catch(() => {
          console.warn('[OpenRouter] 応答の読み取りを中止できませんでした。');
        });
        this.lastError = 'rate_limited';
        return Result.err('rate_limited');
      }

      const data = (await response.json()) as OpenRouterResponse;

      if (!response.ok || data.error) {
        const errorMsg = redact(data.error?.message ?? `HTTP ${response.status}`);
        this.lastError = errorMsg;
        return Result.err(`OpenRouter API error: ${errorMsg}`);
      }

      const choice = Array.isArray(data.choices) ? data.choices[0] : undefined;
      if (!choice) {
        return Result.err('No response choices from OpenRouter');
      }

      this.available = true;
      this.lastSuccessAt = new Date().toISOString();
      this.lastError = undefined as string | undefined;

      const reportedCost =
        typeof data.usage?.cost === 'number' && Number.isFinite(data.usage.cost) && data.usage.cost >= 0
          ? data.usage.cost
          : undefined;
      if (reportedCost !== undefined) {
        this.spentCostUsd += reportedCost;
      }
      const reasoningTokens =
        typeof data.usage?.completion_tokens_details?.reasoning_tokens === 'number'
          ? data.usage.completion_tokens_details.reasoning_tokens
          : undefined;

      return Result.ok({
        content: choice.message.content,
        model: data.model,
        ...(typeof data.provider === 'string' && data.provider ? { provider: data.provider } : {}),
        usage: data.usage ? {
          promptTokens: data.usage.prompt_tokens,
          completionTokens: data.usage.completion_tokens,
          totalTokens: data.usage.total_tokens,
          ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
          ...(reportedCost !== undefined ? { costUsd: reportedCost } : {}),
        } : undefined,
        finishReason: this.mapFinishReason(choice.finish_reason),
        latencyMs,
      });
    } catch (error) {
      const raw = error instanceof Error ? error.message : String(error);
      this.lastError = this.config.apiKey ? raw.split(this.config.apiKey).join('[REDACTED]') : raw;
      return Result.err(`OpenRouter request failed: ${this.lastError}`);
    }
  }

  getModel(): string {
    return this.config.model;
  }

  async healthCheck(): Promise<{ available: boolean; model: string; degraded: boolean; reason?: string }> {
    if (!this.config.apiKey) {
      return { available: false, model: this.config.model, degraded: true, reason: 'config_missing' };
    }
    const result: { available: boolean; model: string; degraded: boolean; reason?: string } = {
      available: this.available,
      model: this.config.model,
      degraded: !this.available,
    };
    if (this.lastError !== undefined) {
      result.reason = this.lastError;
    }
    return result;
  }

  private mapFinishReason(reason: string): LlmResponse['finishReason'] {
    switch (reason) {
      case 'stop': return 'stop';
      case 'length': return 'length';
      case 'content_filter': return 'content_filter';
      case 'tool_calls': return 'tool_calls';
      default: return 'error';
    }
  }
}
