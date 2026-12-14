// src/ports/governance.ts
// Extension port for Governance/Moderation module (Phase 2/3)
// Depends on: shared only

import type { Result } from '../shared/types.js';

export interface GovernanceCheckRequest {
  content: string;
  guildId: string;
  channelId: string;
  userId: string;
  messageId?: string;
}

export interface GovernanceViolation {
  ruleId: string;
  severity: 'warn' | 'mute' | 'kick' | 'ban';
  reason: string;
  matchedContent: string;
}

export interface GovernanceCheckResponse {
  allowed: boolean;
  violations: GovernanceViolation[];
  actionTaken?: 'none' | 'warned' | 'muted' | 'kicked' | 'banned';
}

export interface GovernanceConfig {
  enabled: boolean;
  rules: GovernanceRule[];
}

export interface GovernanceRule {
  id: string;
  name: string;
  pattern: string; // Regex pattern
  severity: 'warn' | 'mute' | 'kick' | 'ban';
  enabled: boolean;
}

export interface GovernancePort {
  check(request: GovernanceCheckRequest): Promise<Result<GovernanceCheckResponse, string>>;
  updateConfig(config: GovernanceConfig): Promise<Result<void, string>>;
  getConfig(): Promise<GovernanceConfig>;
  healthCheck(): Promise<{ healthy: boolean; details?: string }>;
}
