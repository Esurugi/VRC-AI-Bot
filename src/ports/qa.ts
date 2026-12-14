// src/ports/qa.ts
// Extension port for Q&A module (Phase 2/3)
// Depends on: shared only

import type { Result } from '../shared/types.js';

export interface QaAskRequest {
  question: string;
  guildId: string;
  channelId: string;
  userId: string;
  contextKnowledgeIds?: string[];
}

export interface QaSource {
  knowledgeId: string;
  title: string;
  url: string;
  excerpt: string;
}

export interface QaAskResponse {
  answer: string;
  sources: QaSource[];
  confidence: number;
  model: string;
  tokensUsed?: number;
}

export interface QaPort {
  ask(request: QaAskRequest): Promise<Result<QaAskResponse, string>>;
  healthCheck(): Promise<{ healthy: boolean; details?: string; model?: string }>;
}
