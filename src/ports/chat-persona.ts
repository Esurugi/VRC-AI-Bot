// src/ports/chat-persona.ts
// Extension port for Chat Persona module (Phase 2/3)
// "ティラピコ" 口調 B 専用・雑談専用・他機能からマイクロサービス的に独立分離可能
// Depends on: shared only

import type { Result } from '../shared/types.js';

export interface ChatPersonaRequest {
  message: string;
  guildId: string;
  channelId: string;
  userId: string;
  threadId?: string;
  conversationHistory?: ChatPersonaHistoryEntry[];
  systemPromptOverride?: string;
}

export interface ChatPersonaHistoryEntry {
  role: 'user' | 'assistant';
  content: string;
  timestamp: string;
  userId?: string;
}

export interface ChatPersonaResponse {
  reply: string;
  model: string;
  tokensUsed?: number;
  latencyMs: number;
  finishReason: 'stop' | 'length' | 'content_filter' | 'tool_calls' | 'error';
}

export interface ChatPersonaHealthStatus {
  healthy: boolean;
  model: string;
  degraded: boolean;
  degradationReason?: 'rate_limited' | 'budget_exhausted' | 'api_error' | 'config_missing';
  requestsRemainingMinute?: number;
  requestsRemainingDay?: number;
  lastError?: string;
  lastSuccessAt?: string;
}

export interface ChatPersonaConfig {
  model: string; // Must be :free tagged
  systemPrompt: string;
  temperature: number;
  maxTokens: number;
  rpmLimit: number;
  rpdLimit: number;
}

export interface ChatPersonaPort {
  /**
   * Generate a chat reply from the persona
   * Pure chat function - no knowledge ingestion, no Q&A, no tool calls
   */
  chat(request: ChatPersonaRequest): Promise<Result<ChatPersonaResponse, string>>;

  /**
   * Get health/degradation status for observability
   * Used by gateway to decide fallback behavior
   */
  getHealthStatus(): Promise<ChatPersonaHealthStatus>;

  /**
   * Validate configuration at startup
   */
  validateConfig(config: ChatPersonaConfig): Result<void, string>;
}
