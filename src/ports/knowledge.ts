// src/ports/knowledge.ts
// Extension port for Knowledge module (Phase 2/3)
// Depends on: shared only

import type { Result } from '../shared/types.js';

export interface KnowledgeIngestRequest {
  sourceUrl: string;
  guildId: string;
  channelId: string;
  userId: string;
  force?: boolean;
}

export interface KnowledgeIngestResponse {
  success: boolean;
  knowledgeId?: string;
  title?: string;
  summary?: string;
  error?: string;
}

export interface KnowledgeSearchRequest {
  query: string;
  guildId: string;
  limit?: number;
  minScore?: number;
}

export interface KnowledgeSearchResult {
  knowledgeId: string;
  title: string;
  summary: string;
  sourceUrl: string;
  score: number;
  updatedAt: string;
}

export interface KnowledgeSearchResponse {
  results: KnowledgeSearchResult[];
  total: number;
}

export interface KnowledgePort {
  ingest(request: KnowledgeIngestRequest): Promise<Result<KnowledgeIngestResponse, string>>;
  search(request: KnowledgeSearchRequest): Promise<Result<KnowledgeSearchResponse, string>>;
  healthCheck(): Promise<{ healthy: boolean; details?: string }>;
}
