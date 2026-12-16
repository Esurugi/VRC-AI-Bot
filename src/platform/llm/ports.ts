// src/platform/llm/ports.ts
// LLM platform ports (interfaces)
// Dependencies: shared only

import { Result } from '../../shared/types.js';
import type { Clock } from '../../shared/types.js';

export interface LlmRequest {
  messages: Array<{ role: 'system' | 'user' | 'assistant'; content: string }>;
  temperature?: number;
  maxTokens?: number;
  model?: string;
  responseFormat?: { readonly type: 'json_object' };
  signal?: AbortSignal;
}

export interface LlmResponse {
  content: string;
  model: string;
  usage?: {
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
  } | undefined;
  finishReason: 'stop' | 'length' | 'content_filter' | 'tool_calls' | 'error';
  latencyMs: number;
}

export interface LlmClient {
  complete(request: LlmRequest): Promise<Result<LlmResponse, string>>;
  getModel(): string;
  healthCheck(): Promise<{ available: boolean; model: string; degraded: boolean; reason?: string }>;
}

export interface RateBudgetGuard {
  checkBudget(): Promise<Result<void, 'rate_limited' | 'budget_exhausted'>>;
  recordRequest(outcome: 'ok' | 'rate_limited' | 'error'): Promise<void>;
  getStatus(): Promise<{
    remainingMinute: number;
    remainingDay: number;
    degraded: boolean;
    degradationReason?: 'rate_limited' | 'budget_exhausted';
  }>;
  reset(): Promise<void>;
}

export interface RateBudgetGuardConfig {
  rpmLimit: number;
  rpdLimit: number;
  clock: Clock;
}

export type { Clock };

export interface OpenRouterClientConfig {
  apiKey: string;
  model: string; // Must be :free tagged
  rpmLimit: number;
  rpdLimit: number;
  baseUrl?: string;
  clock: Clock;
  fetchImpl?: typeof fetch;
}

export function validateFreeModel(model: string): Result<void, string> {
  if (!(/^[^\s:]+:free$/.test(model) || model === 'openrouter/free')) {
    return Result.err('Model must be a free model (ending with :free or openrouter/free)');
  }
  return Result.ok(undefined);
}
