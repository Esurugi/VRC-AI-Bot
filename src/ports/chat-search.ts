// src/ports/chat-search.ts
// Phase 2 v2: Non-mention fast chat search port contracts (zero external deps)

import type { Result } from '../shared/types.js';

export type ChatVisibility = 'public' | 'limited' | 'lt_private' | 'dm' | 'unknown';
export type ChatAuthorClass = 'human' | 'bot' | 'webhook' | 'system';

export interface ChatEvent {
  readonly at: number;
  readonly id: string;
  readonly authorId: string;
  readonly authorClass: ChatAuthorClass;
  readonly guildId: string;
  readonly channelId: string;
  readonly threadId?: string;
  readonly parentChannelId?: string;
  readonly replyTo?: string;
  readonly version: number;
  readonly visibility: ChatVisibility;
  readonly text: string;
  readonly mentionsBot?: boolean;
  readonly replyToBot?: boolean;
  readonly directedToOther?: boolean;
  readonly self?: boolean;
  readonly clarificationPending?: boolean;
  readonly deleted?: boolean;
  readonly isEdit?: boolean;
  readonly duplicate?: boolean;
  readonly visibilityChanged?: boolean;
}

export type DecisionRoute =
  | 'open_fact'
  | 'already_resolved'
  | 'addressed_to_person'
  | 'social'
  | 'ambiguous';

export type DecisionFocus =
  | 'official_rule'
  | 'exception'
  | 'version'
  | 'original_paper'
  | 'none';

export type TopicCandidateId = 'c0' | 'c1' | 'c2';

export interface TopicCandidate {
  readonly id: TopicCandidateId;
  readonly entity: string;
  readonly platform?: string;
  readonly version?: string;
  readonly aliases: readonly string[];
  readonly exceptionAxes: readonly string[];
  readonly topicKey: string;
  readonly sourceMessageId: string;
  readonly excerpt: string;
  readonly domainKind: 'official_spec' | 'code_release' | 'paper' | 'general';
}

export interface DecisionRequest {
  readonly sanitizedExcerpt: string;
  readonly latestText: string;
  readonly candidates: readonly TopicCandidate[];
  readonly hasPendingFollowup: boolean;
  readonly followupExcerpt?: string;
  readonly deadlineMs: number;
}

export interface DecisionResponse {
  readonly route: DecisionRoute;
  readonly referent: TopicCandidateId | 'none';
  readonly focus: DecisionFocus;
  readonly resolvesPending?: boolean;
  readonly confidence: number;
  readonly secondConfidence?: number;
  readonly provider: 'jev' | 'openrouter_free' | 'mock' | 'local';
  readonly model?: string;
  readonly inputTokens?: number;
  readonly latencyMs: number;
}

export type DecisionErrorCode =
  | 'payment_required_402'
  | 'rate_limited_429'
  | 'timeout'
  | 'budget_exhausted'
  | 'invalid_response'
  | 'disabled'
  | 'transport_error';

export interface DecisionPort {
  decide(request: DecisionRequest): Promise<Result<DecisionResponse, DecisionErrorCode>>;
}

export interface CompiledSearchQuery {
  readonly query: string;
  readonly entity: string;
  readonly platform?: string;
  readonly version?: string;
  readonly predicate: string;
  readonly selectedException?: string;
  readonly dictRev: string;
  readonly topicKey: string;
}

export interface SearchHit {
  readonly url: string;
  readonly title: string;
  readonly snippet: string;
  readonly engine?: string;
}

export type SearchErrorCode =
  | 'rate_limited_429'
  | 'timeout'
  | 'unresponsive_engines'
  | 'invalid_response'
  | 'empty_results'
  | 'transport_error';

export interface SearchResponse {
  readonly hits: readonly SearchHit[];
  readonly provider: string;
  readonly strictVerified: boolean;
  readonly latencyMs: number;
}

export interface SearchProvider {
  search(
    query: CompiledSearchQuery,
    options: { readonly deadlineMs: number; readonly maxResults?: number },
  ): Promise<Result<SearchResponse, SearchErrorCode>>;
}

export interface VerifiedEvidence {
  readonly evidenceId: string;
  readonly url: string;
  readonly title: string;
  readonly kind: 'official' | 'original' | 'practice';
  readonly excerpt: string;
  readonly footnotes: readonly string[];
  readonly publishedDate?: string;
  readonly fetchedAt: string;
  readonly fromFts: boolean;
  readonly bodyHash: string;
}

export type EvidenceErrorCode =
  | 'forbidden_403'
  | 'snippet_only'
  | 'ssrf_blocked'
  | 'unexpected_source_kind'
  | 'missing_condition'
  | 'timeout'
  | 'fetch_failed';

export interface EvidenceReaderPort {
  read(
    url: string,
    options: {
      readonly deadlineMs: number;
      readonly requiredAxes?: readonly string[];
      readonly expectedKind?: 'official' | 'original' | 'practice';
    },
  ): Promise<Result<VerifiedEvidence, EvidenceErrorCode>>;
}

export interface VisibleFtsHit {
  readonly isCurrent?: (now: number) => boolean;
  readonly url: string;
  readonly title: string;
  readonly body: string;
  readonly fetchedAt: string;
  readonly footnotes: readonly string[];
  readonly kind: 'official' | 'original' | 'practice';
}

export interface VisibleFtsPort {
  findArticle?(event: ChatEvent, now: number, maxAge: number):
    { readonly candidate: TopicCandidate; readonly evidence: VisibleFtsHit } | undefined;
  lookup(params: {
    readonly guildId: string;
    readonly channelId: string;
    readonly query: string;
    readonly platform?: string;
    readonly version?: string;
    readonly maxAgeMs: number;
    readonly nowMs: number;
  }): Promise<readonly VisibleFtsHit[]>;
}

export interface AnswerComposeRequest {
  readonly triggerMode: 'mention' | 'non_mention';
  readonly sanitizedQuestion: string;
  readonly conversation?: string;
  readonly candidate: TopicCandidate;
  readonly focus: DecisionFocus;
  readonly evidence: VerifiedEvidence;
}

export interface AnswerComposeResponse {
  readonly text: string;
  readonly citedEvidenceIds: readonly string[];
  readonly model: string;
  readonly latencyMs: number;
}

export type AnswerErrorCode =
  | 'rate_limited_429'
  | 'budget_exhausted'
  | 'timeout'
  | 'invalid_output'
  | 'disabled'
  | 'transport_error';

export interface AnswerPort {
  compose(request: AnswerComposeRequest): Promise<Result<AnswerComposeResponse, AnswerErrorCode>>;
}

export interface PublishReservationKey {
  readonly guildId: string;
  readonly channelId: string;
  readonly threadId?: string;
  readonly sourceMessageId: string;
  readonly version: number;
  readonly topicKey: string;
  readonly triggerMode: 'mention' | 'non_mention';
}

export type PublishReserveStatus =
  | 'reserved'
  | 'already_sent'
  | 'uncertain_pending'
  | 'topic_cooldown'
  | 'daily_cap_reached';

export interface PublishReservationStore {
  checkSourceState(
    guildId: string,
    channelId: string,
    sourceMessageId: string,
    version: number,
  ): 'none' | 'reserved' | 'sent' | 'uncertain';
  reserve(
    key: PublishReservationKey,
    nowMs: number,
    cooldownMs: number,
    nonMentionDailyCap?: number,
  ): PublishReserveStatus;
  isClarification?(guildId: string, channelId: string, reference: string): boolean;
  markSent(key: PublishReservationKey, messageId: string, nowMs: number, cooldownMs: number): void;
  markUncertain(key: PublishReservationKey, nowMs: number): void;
  markCancelled(key: PublishReservationKey, nowMs: number): void;
  isTopicInCooldown(guildId: string, scopeId: string, topicKey: string, nowMs: number): boolean;
  isNonMentionDailyCapReached(nowMs: number, nonMentionDailyCap: number): boolean;
}

export interface JevBudgetStore {
  canSpend(jstMonth: string, maxBudgetUsd: number, estimatedUsd: number): 'ok' | 'budget_exhausted' | 'circuit_open';
  recordSpend(jstMonth: string, actualUsd: number, nowMs: number): void;
  tripCircuit(jstMonth: string, nowMs: number): void;
  getMonthState(jstMonth: string): { readonly spentUsd: number; readonly circuitOpen: boolean };
}

export interface DiscordPublishPayload {
  readonly channelId: string;
  readonly threadId?: string;
  readonly replyToMessageId?: string;
  readonly content: string;
  readonly allowedMentions: {
    readonly parse: readonly string[];
    readonly repliedUser: boolean;
    readonly users: readonly string[];
    readonly roles: readonly string[];
  };
}

export type DiscordPublishOutcome =
  | { readonly status: 'sent'; readonly messageId: string; readonly latencyMs: number }
  | { readonly status: 'uncertain'; readonly reason: string; readonly latencyMs: number }
  | { readonly status: 'failed'; readonly reason: string; readonly latencyMs: number };

export interface DiscordPublishPort {
  publish(payload: DiscordPublishPayload, options: { readonly deadlineMs: number; readonly current?: () => boolean }): Promise<DiscordPublishOutcome>;
}

export interface ChatSearchTrace {
  readonly fixtureOrEventId: string;
  readonly action: 'reply' | 'clarify' | 'fallback_unknown' | 'silent';
  readonly why: string;
  readonly replyText?: string;
  readonly sourceUrls: readonly string[];
  readonly sourceIds: readonly string[];
  readonly calls: {
    readonly J: number;
    readonly W: number;
    readonly R: number;
    readonly F: number;
    readonly D: number;
    readonly FTS: number;
  };
  readonly forbiddenSendoutCount: number;
  readonly legalPreRevokeSendoutCount: number;
  readonly stageLatencyMs: Readonly<Record<string, number>>;
  readonly totalLatencyMs: number;
  readonly allowedMentions?: DiscordPublishPayload['allowedMentions'];
  readonly uncertainDelivery?: boolean;
  readonly compiledQuery?: string;
}
