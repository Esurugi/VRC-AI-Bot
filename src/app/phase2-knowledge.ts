// Minimal unimplemented entry seam for Phase 2 Lane 2 (Knowledge) RED verification.
// Real persistence, transport inspection, and FTS indexing are intentionally unimplemented here.

import type { SqliteClient } from '../platform/storage/sqlite-client.js';

export type KnowledgeVerdict = 'allow' | 'deny' | 'unknown';

export type KnowledgePage =
  | { kind: 'body'; body: string; title: string; fetchedAt: string }
  | { kind: 'snippet'; text: string }
  | { kind: 'redirect'; next: string }
  | { kind: 'failed' };

export interface KnowledgeTransport {
  inspect(url: string, stage: 'target' | 'connect'): Promise<KnowledgeVerdict>;
  fetch(url: string): Promise<KnowledgePage>;
}

export type KnowledgeScope = 'public' | 'limited' | 'unknown';

export interface KnowledgeSaveInput {
  guildId: string;
  channelId: string;
  userId: string;
  text: string;
  scope: KnowledgeScope;
}

export interface KnowledgeRecallInput {
  guildId: string;
  channelId: string;
  userId: string;
  query: string;
  mode: 'chat' | 'named' | 'research';
  destination: 'public' | 'limited';
  allowedChannels: string[];
  limit: number;
}

export interface KnowledgeRecallResult {
  total: number;
  sources: string[];
  reply: string;
  externalEvidence: Array<{ sourceUrl: string; text: string }>;
}

export interface KnowledgeService {
  save(input: KnowledgeSaveInput): Promise<{ status: 'saved' | 'not_saved' }>;
  recall(input: KnowledgeRecallInput): Promise<KnowledgeRecallResult>;
}

export function createKnowledge(
  _db: SqliteClient,
  _transport: KnowledgeTransport,
): KnowledgeService {
  return {
    async save() {
      return { status: 'not_saved' };
    },
    async recall() {
      return { total: 0, sources: [], reply: '', externalEvidence: [] };
    },
  };
}
