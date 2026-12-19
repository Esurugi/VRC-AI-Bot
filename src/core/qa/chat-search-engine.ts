// src/core/qa/chat-search-engine.ts
// Phase 2 v2: Non-mention fast chat search state machine (zero external deps, unified publish gate)

import type {
  AnswerPort,
  ChatEvent,
  ChatSearchTrace,
  ChatVisibility,
  DecisionFocus,
  DecisionPort,
  DiscordPublishPayload,
  DiscordPublishPort,
  EvidenceReaderPort,
  PublishReservationKey,
  PublishReservationStore,
  SearchProvider,
  TopicCandidate,
  VisibleFtsPort,
} from '../../ports/chat-search.js';
import {
  bindConversationCandidates,
  detectHumanResolution,
  detectTopicShift,
  evaluateScopeGate,
  isLocalFilteredNonMention,
  type GateSettings,
} from './context-binder.js';
import { compileSearchQuery, DOMAIN_DICT_REV, sanitizeForExternal } from './domain-dictionary.js';
import { InMemoryPublishReservationStore, makeClarificationQuestion } from './chat-search-reservations.js';
import { acquireVerifiedEvidence } from './evidence-pipeline.js';

import type { ChatPersonaPort } from '../../ports/chat-persona.js';
import { articleForQuestion, unavailableArticle } from './article-subject.js';
import { conversationRequest, participate, saySomething } from './conversation.js';

export { InMemoryPublishReservationStore };

export interface ChatSearchEngineSettings extends GateSettings {
  readonly dictRev: string;
  readonly permissionEpoch: number;
  readonly cooldownMs: number;
  readonly deadlineMs: number;
  readonly ftsMaxAgeMs: number;
  readonly nonMentionDailyCap?: number;
  readonly decisionConfidenceThreshold?: number;
  readonly decisionMarginThreshold?: number;
  readonly shadowOnly?: boolean;
  readonly stageTimeoutsMs?: {
    readonly decision?: number;
    readonly search?: number;
    readonly read?: number;
  };
}

export interface ChatSearchPorts {
  readonly decision: DecisionPort;
  readonly fts: VisibleFtsPort;
  readonly search: SearchProvider;
  readonly reader: EvidenceReaderPort;
  readonly answer: AnswerPort;
  readonly persona?: Pick<ChatPersonaPort, 'chat'>;
  readonly reservations: PublishReservationStore;
  readonly publish: DiscordPublishPort;
  readonly nowMs: () => number;
  readonly getLatestState: (
    guildId: string,
    channelId: string,
    threadId: string | undefined,
    sourceMessageId: string,
  ) => {
    readonly visibility: ChatVisibility;
    readonly sourceDeleted: boolean;
    readonly sourceVersion: number;
    readonly history?: readonly ChatEvent[];
    readonly followupsAfterSource: readonly ChatEvent[];
  };
}

export class ChatSearchEngine {
  constructor(
    private readonly settings: ChatSearchEngineSettings,
    private readonly ports: ChatSearchPorts,
  ) {}

  async process(trigger: ChatEvent, history: readonly ChatEvent[]): Promise<ChatSearchTrace> {
    const startedAt = this.ports.nowMs();
    const deadlineAt = Math.min(trigger.at, startedAt) + this.settings.deadlineMs;
    const calls = { J: 0, W: 0, R: 0, F: 0, D: 0, FTS: 0 };
    const stageLatencyMs: Record<string, number> = {};
    let forbiddenSendoutCount = 0;
    let legalPreRevokeSendoutCount = 0;
    let uncertainDelivery = false;
    let compiledQueryStr: string | undefined;

    const triggerMode: 'mention' | 'non_mention' =
      trigger.mentionsBot || trigger.replyToBot ? 'mention' : 'non_mention';

    const makeTrace = (
      action: ChatSearchTrace['action'],
      why: string,
      extra?: Partial<ChatSearchTrace>,
    ): ChatSearchTrace => ({
      fixtureOrEventId: trigger.id,
      action,
      why,
      sourceUrls: [],
      sourceIds: [],
      calls: { ...calls },
      forbiddenSendoutCount,
      legalPreRevokeSendoutCount,
      stageLatencyMs: { ...stageLatencyMs },
      totalLatencyMs: Math.max(0, this.ports.nowMs() - startedAt),
      ...(uncertainDelivery ? { uncertainDelivery: true } : {}),
      ...(compiledQueryStr ? { compiledQuery: compiledQueryStr } : {}),
      ...extra,
    });

    // 1) ScopeGate
    const scope = evaluateScopeGate(trigger, this.settings);
    if (!scope.allowed) return makeTrace('silent', scope.reason);
    const triggerWasPublic = trigger.visibility === 'public';

    // Early dedupe / uncertain-delivery / daily-cap guards (zero external calls)
    const prior = this.ports.reservations.checkSourceState(
      trigger.guildId,
      trigger.channelId,
      trigger.id,
      trigger.version,
    );
    if (prior === 'uncertain') {
      uncertainDelivery = true;
      return makeTrace('silent', 'uncertain_pending');
    }
    if (prior === 'sent' || prior === 'reserved') return makeTrace('silent', 'already_sent');

    if (
      triggerMode === 'non_mention' &&
      this.settings.nonMentionDailyCap !== undefined &&
      this.ports.reservations.isNonMentionDailyCapReached(this.ports.nowMs(), this.settings.nonMentionDailyCap)
    ) {
      return makeTrace('silent', 'daily_cap_reached');
    }

    const recordExternalCall = (kind: 'J' | 'W' | 'R' | 'F') => {
      calls[kind]++;
      if (!triggerWasPublic) forbiddenSendoutCount++;
      else legalPreRevokeSendoutCount++;
    };

    // 2) LocalGate for non-mention
    if (triggerMode === 'non_mention' && isLocalFilteredNonMention(trigger.text)) {
      return makeTrace('silent', 'local_filtered');
    }

    const mode = participate(trigger);
    if (mode === 'silent') return makeTrace('silent', 'local_filtered');
    const context = bindConversationCandidates(trigger, history);
    const article = mode === 'fact' ? articleForQuestion(trigger, context.sources, context.candidates,
      this.ports.fts, startedAt, this.settings.ftsMaxAgeMs) : undefined;
    const saved = article?.saved;
    const bound = article ? { ...context, candidates: saved ? [saved.candidate] : [], sources: article.sources,
      sanitizedExcerpt: sanitizeForExternal(trigger.text) } : context;
    let validEvidence: ((now: number) => boolean) | undefined;
    const remainingMs = () => deadlineAt - this.ports.nowMs();
    const checkFreshness = (activeCandidate?: TopicCandidate): string | undefined => {
      if (this.ports.nowMs() >= deadlineAt) return 'deadline_exceeded';
      const snap = this.ports.getLatestState(trigger.guildId, trigger.channelId, trigger.threadId, trigger.id);
      if (snap.visibility !== 'public') return 'visibility_revoked';
      if (snap.sourceDeleted || snap.sourceVersion !== trigger.version) return 'stale';
      const current = snap.history;
      if (current && bound.sources.some(old =>
        !current.some(e => e.id === old.id && e.version === old.version && e.text === old.text && !e.deleted))) {
        return 'stale_context';
      }
      if (activeCandidate && triggerMode === 'non_mention') {
        for (const f of snap.followupsAfterSource) {
          if (detectHumanResolution(trigger, activeCandidate, f)) return 'human_answered';
          if (detectTopicShift(trigger, activeCandidate, f)) return 'stale';
        }
      }
      return undefined;
    };

    // Unified Pre-Publish Gate for ALL Discord outputs (reply / clarify / fallback_unknown)
    const publishGuarded = async (
      action: 'reply' | 'clarify' | 'fallback_unknown',
      okWhy: string,
      topicKey: string,
      content: string,
      activeCandidate?: TopicCandidate,
      extra?: { readonly sourceUrls?: readonly string[]; readonly sourceIds?: readonly string[] },
    ): Promise<ChatSearchTrace> => {
      const preFresh = checkFreshness(activeCandidate);
      if (preFresh) return makeTrace('silent', preFresh);
      if (remainingMs() <= 50) return makeTrace('silent', 'deadline_exceeded');

      const resKey: PublishReservationKey = {
        guildId: trigger.guildId,
        channelId: trigger.channelId,
        ...(trigger.threadId ? { threadId: trigger.threadId } : {}),
        sourceMessageId: trigger.id,
        version: trigger.version,
        topicKey,
        triggerMode,
      };
      const reserved = this.ports.reservations.reserve(
        resKey,
        this.ports.nowMs(),
        this.settings.cooldownMs,
        this.settings.nonMentionDailyCap,
      );
      if (reserved === 'topic_cooldown') return makeTrace('silent', 'cooldown');
      if (reserved === 'daily_cap_reached') return makeTrace('silent', 'daily_cap_reached');
      if (reserved === 'uncertain_pending') {
        uncertainDelivery = true;
        return makeTrace('silent', 'uncertain_pending');
      }
      if (reserved === 'already_sent') return makeTrace('silent', 'already_sent');

      if (this.settings.shadowOnly) {
        this.ports.reservations.markCancelled(resKey, this.ports.nowMs());
        return makeTrace('silent', 'shadow_only', {
          replyText: content,
          ...(extra?.sourceUrls ? { sourceUrls: extra.sourceUrls } : {}),
          ...(extra?.sourceIds ? { sourceIds: extra.sourceIds } : {}),
        });
      }

      const payload: DiscordPublishPayload = {
        channelId: trigger.channelId,
        ...(trigger.threadId ? { threadId: trigger.threadId } : {}),
        ...(triggerMode === 'mention' ? { replyToMessageId: trigger.id } : {}),
        content,
        allowedMentions: { parse: [], repliedUser: false, users: [], roles: [] },
      };

      const tPub = this.ports.nowMs();
      calls.D++;
      const pubOut = await this.ports.publish.publish(payload, {
        deadlineMs: Math.max(50, remainingMs()),
        current: () => !checkFreshness(activeCandidate) && (!extra || !validEvidence || validEvidence(this.ports.nowMs())),
      });
      stageLatencyMs.publish = this.ports.nowMs() - tPub;

      if (pubOut.status === 'sent') {
        this.ports.reservations.markSent(resKey, pubOut.messageId, this.ports.nowMs(), this.settings.cooldownMs);
        return makeTrace(action, okWhy, {
          replyText: content,
          ...(extra?.sourceUrls ? { sourceUrls: extra.sourceUrls } : {}),
          ...(extra?.sourceIds ? { sourceIds: extra.sourceIds } : {}),
          allowedMentions: payload.allowedMentions,
        });
      }
      if (pubOut.status === 'uncertain') {
        uncertainDelivery = true;
        this.ports.reservations.markUncertain(resKey, this.ports.nowMs());
        return makeTrace(action, 'uncertain_delivery', {
          replyText: content,
          ...(extra?.sourceUrls ? { sourceUrls: extra.sourceUrls } : {}),
          ...(extra?.sourceIds ? { sourceIds: extra.sourceIds } : {}),
          allowedMentions: payload.allowedMentions,
          uncertainDelivery: true,
        });
      }
      this.ports.reservations.markCancelled(resKey, this.ports.nowMs());
      return makeTrace('silent', 'publish_failed');
    };

    if (trigger.clarificationPending && !bound.candidates.some(c => c.sourceMessageId === trigger.id)) {
      return makeTrace('silent', 'already_clarified');
    }
    if (mode === 'social') {
      const stale = checkFreshness();
      if (stale) return makeTrace('silent', stale);
      if (!this.ports.persona) return makeTrace('silent', 'persona_config_missing');
      const t = this.ports.nowMs();
      recordExternalCall('F');
      const result = await saySomething(this.ports.persona, conversationRequest(trigger, bound.sources));
      stageLatencyMs.answer = this.ports.nowMs() - t;
      if ('error' in result) return makeTrace('silent', 'persona_' + result.error);
      return publishGuarded('reply', 'conversation', 'chat', result.text);
    }
    if (triggerMode === 'mention' && bound.candidates.length > 1 &&
        !bound.candidates.some(c => c.sourceMessageId === trigger.id)) {
      return publishGuarded('clarify', 'ambiguous_mention', 'clarify:ambiguous_mention',
        makeClarificationQuestion(bound.candidates));
    }
    if (bound.candidates.length === 0) {
      if (triggerMode === 'non_mention') return makeTrace('silent', 'ambiguous');
      return await publishGuarded(
        'clarify',
        'unknown_subject',
        'clarify:unknown_subject',
        article ? 'その条件を確認できる資料が見つからなかったよ。どの記事を見ればいい？'
          : 'どの話の続きか、ひとこと教えてくれる？',
      );
    }

    const primaryTopic = bound.candidates[0]!;
    if (
      triggerMode === 'non_mention' &&
      this.ports.reservations.isTopicInCooldown(
        trigger.guildId,
        trigger.threadId ?? trigger.channelId,
        primaryTopic.topicKey,
        this.ports.nowMs(),
      )
    ) {
      return makeTrace('silent', 'cooldown');
    }

    // 4) DecisionPort (max 1 call; skip on unambiguous reply-chain mention)
    let selectedCandidate: TopicCandidate;
    let selectedFocus: DecisionFocus = 'official_rule';
    const canSkipDecision = triggerMode === 'mention' && bound.candidates.length === 1 && bound.usedReplyChain;

    if (canSkipDecision) {
      selectedCandidate = bound.candidates[0]!;
      selectedFocus =
        selectedCandidate.domainKind === 'paper'
          ? 'original_paper'
          : selectedCandidate.exceptionAxes.length > 0
            ? 'exception'
            : 'official_rule';
    } else {
      const preFresh = checkFreshness(primaryTopic);
      if (preFresh) return makeTrace('silent', preFresh);
      if (remainingMs() <= 50) return makeTrace('silent', 'deadline_exceeded');

      const tDec = this.ports.nowMs();
      recordExternalCall('J');
      const decRes = await this.ports.decision.decide({
        sanitizedExcerpt: bound.sanitizedExcerpt,
        latestText: sanitizeForExternal(trigger.text),
        candidates: bound.candidates,
        hasPendingFollowup: false,
        deadlineMs: Math.min(remainingMs(), this.settings.stageTimeoutsMs?.decision ?? 3000),
      });
      stageLatencyMs.decision = this.ports.nowMs() - tDec;

      if (!decRes.ok) {
        if (triggerMode === 'mention' && bound.candidates.length === 1) {
          selectedCandidate = bound.candidates[0]!;
          selectedFocus = 'official_rule';
        } else {
          return makeTrace('silent', `decision_${decRes.error}`);
        }
      } else {
        const d = decRes.value;
        const confThreshold = this.settings.decisionConfidenceThreshold ?? 0.65;
        const marginThreshold = this.settings.decisionMarginThreshold ?? 0.15;
        const marginOk = d.secondConfidence === undefined || d.confidence - d.secondConfidence >= marginThreshold;

        if (d.route === 'social') return makeTrace('silent', 'social');
        if (d.route === 'already_resolved') return makeTrace('silent', 'human_answered');
        if (d.route === 'addressed_to_person') return makeTrace('silent', 'addressed_to_person');
        if (d.route === 'ambiguous' || d.referent === 'none' || d.confidence < confThreshold || !marginOk) {
          if (triggerMode === 'mention' && bound.candidates.length >= 2) {
            return await publishGuarded(
              'clarify',
              'ambiguous_mention',
              'clarify:ambiguous_mention',
              makeClarificationQuestion(bound.candidates),
            );
          }
          return makeTrace('silent', 'ambiguous');
        }
        const matched = bound.candidates.find((c) => c.id === d.referent);
        if (!matched) return makeTrace('silent', 'invalid_referent');
        selectedCandidate = matched;
        selectedFocus = d.focus === 'none' ? 'official_rule' : d.focus;
      }
    }

    if (
      triggerMode === 'non_mention' &&
      this.ports.reservations.isTopicInCooldown(
        trigger.guildId,
        trigger.threadId ?? trigger.channelId,
        selectedCandidate.topicKey,
        this.ports.nowMs(),
      )
    ) {
      return makeTrace('silent', 'cooldown');
    }
    const afterDecFresh = checkFreshness(selectedCandidate);
    if (afterDecFresh) return makeTrace('silent', afterDecFresh);

    // 5-6) QueryCompiler + Visible FTS + Search (max 1) + EvidenceReader (max 1)
    const compiled = compileSearchQuery(
      selectedCandidate,
      selectedFocus,
      trigger.text,
      this.settings.dictRev || DOMAIN_DICT_REV,
    );
    compiledQueryStr = compiled.query;

    const questionPlatform = /\bquest\s*(?:air\s*)?link\b/iu.test(trigger.text.split(/(?:じゃな[くい]|ではな[くい]|でなく)/u).at(-1)!)
      ? 'PC' : bound.explicitPlatformOverride ?? (/\bQuest\b/iu.test(compiled.query) ? 'Quest' : undefined);
    const evOut = await acquireVerifiedEvidence({
      ...(saved ? { saved: saved.evidence } : {}),
      ...(questionPlatform ? { questionPlatform } : {}),
      guildId: trigger.guildId,
      channelId: trigger.channelId,
      candidate: selectedCandidate,
      focus: selectedFocus,
      compiled,
      ftsMaxAgeMs: this.settings.ftsMaxAgeMs,
      ...(this.settings.stageTimeoutsMs?.search !== undefined ? { searchTimeoutMs: this.settings.stageTimeoutsMs.search } : {}),
      ...(this.settings.stageTimeoutsMs?.read !== undefined ? { readTimeoutMs: this.settings.stageTimeoutsMs.read } : {}),
      nowMs: this.ports.nowMs,
      remainingMs,
      checkFreshness,
      recordExternalCall,
      recordFtsCall: () => { calls.FTS++; },
      recordStageLatency: (stage, ms) => { stageLatencyMs[stage] = ms; },
      fts: this.ports.fts,
      search: this.ports.search,
      reader: this.ports.reader,
    });

    const expired = () => triggerMode === 'non_mention' ? makeTrace('silent', 'saved_article_unavailable') :
      publishGuarded('fallback_unknown', 'saved_article_unavailable', selectedCandidate.topicKey,
        unavailableArticle(selectedCandidate.entity, trigger.text), selectedCandidate);
    if (!evOut.ok) {
      if (evOut.reason === 'saved_article_unavailable') return expired();
      if (evOut.abortSilent || triggerMode === 'non_mention') return makeTrace('silent', evOut.reason);
      return await publishGuarded(
        'fallback_unknown',
        evOut.reason,
        selectedCandidate.topicKey,
        `${selectedCandidate.entity}について、今すぐ一次資料の本文まで確認できなかったよ。時間をおいて試すか、公式ページを直接見るのが確実かも。`,
        selectedCandidate,
      );
    }
    const evidence = evOut.evidence;
    validEvidence = evOut.isCurrent;

    // 7-8) Pre-Compose Freshness + Final AnswerPort (max 1)
    const beforeComposeFresh = checkFreshness(selectedCandidate);
    if (beforeComposeFresh) return makeTrace('silent', beforeComposeFresh);
    if (remainingMs() <= 200) return makeTrace('silent', 'deadline_exceeded');

    if (validEvidence && !validEvidence(this.ports.nowMs())) return expired();
    const tAnswer = this.ports.nowMs();
    recordExternalCall('F');
    const answerRes = await this.ports.answer.compose({
      triggerMode,
      sanitizedQuestion: sanitizeForExternal(trigger.text),
      conversation: bound.sanitizedExcerpt,
      candidate: selectedCandidate,
      focus: selectedFocus,
      evidence,
    });
    stageLatencyMs.answer = this.ports.nowMs() - tAnswer;
    // A generation that completed late may not publish, even as a fallback.
    const afterComposeFresh = checkFreshness(selectedCandidate);
    if (afterComposeFresh) return makeTrace('silent', afterComposeFresh);

    if (validEvidence && !validEvidence(this.ports.nowMs())) return expired();
    if (!answerRes.ok) {
      if (triggerMode === 'non_mention') return makeTrace('silent', `answer_${answerRes.error}`);
      return await publishGuarded(
        'fallback_unknown',
        `answer_${answerRes.error}`,
        selectedCandidate.topicKey,
        `${selectedCandidate.entity}の資料は確認できたけど、今は回答にまとめられなかったよ。`,
        selectedCandidate,
      );
    }

    const composed = answerRes.value;
    if (!composed.citedEvidenceIds.includes(evidence.evidenceId)) {
      return makeTrace('silent', 'unverified_citation');
    }
    const cleanBody = composed.text.trim();
    if (!cleanBody) return makeTrace('silent', 'empty_answer');
    if (triggerMode === 'non_mention' && /[？?]/u.test(cleanBody)) {
      return makeTrace('silent', 'unsolicited_question');
    }
    const finalContent = `${cleanBody}\n出典: ${evidence.url}`;

    // 9-10) Unified Pre-Publish Gate
    return await publishGuarded(
      'reply',
      'ok',
      selectedCandidate.topicKey,
      finalContent,
      selectedCandidate,
      { sourceUrls: [evidence.url], sourceIds: [evidence.evidenceId] },
    );
  }
}
