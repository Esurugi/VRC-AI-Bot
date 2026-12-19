// src/core/qa/chat-search-reservations.ts
// In-memory reservation store and URL/evidence helpers for chat search engine (zero external deps)

import type {
  PublishReservationKey,
  PublishReservationStore,
  PublishReserveStatus,
  TopicCandidate,
} from '../../ports/chat-search.js';

export function formatJstDateFromMs(nowMs: number): string {
  return new Date(nowMs + 9 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

export class InMemoryPublishReservationStore implements PublishReservationStore {
  private readonly sources = new Map<
    string,
    { state: 'reserved' | 'sent' | 'uncertain' | 'cancelled'; topicScopeKey: string; triggerMode: 'mention' | 'non_mention' }
  >();
  private readonly topicCooldowns = new Map<string, number>();
  private readonly dailyNonMentionCounts = new Map<string, number>();

  private sourceKey(guildId: string, channelId: string, sourceMessageId: string, version: number): string {
    return `${guildId}:${channelId}:${sourceMessageId}:${version}`;
  }

  private topicKey(guildId: string, scopeId: string, topicKey: string): string {
    return `${guildId}:${scopeId}:${topicKey}`;
  }

  checkSourceState(
    guildId: string,
    channelId: string,
    sourceMessageId: string,
    version: number,
  ): 'none' | 'reserved' | 'sent' | 'uncertain' {
    const s = this.sources.get(this.sourceKey(guildId, channelId, sourceMessageId, version))?.state;
    if (s === 'reserved' || s === 'sent' || s === 'uncertain') return s;
    return 'none';
  }

  isTopicInCooldown(guildId: string, scopeId: string, topicKey: string, nowMs: number): boolean {
    const tk = this.topicKey(guildId, scopeId, topicKey);
    const until = this.topicCooldowns.get(tk);
    if (until !== undefined && nowMs < until) return true;
    // Also block concurrent in-flight non-mention reservations for the same topic (TOCTOU guard)
    for (const rec of this.sources.values()) {
      if (rec.triggerMode === 'non_mention' && rec.topicScopeKey === tk && (rec.state === 'reserved' || rec.state === 'uncertain')) {
        return true;
      }
    }
    return false;
  }

  isNonMentionDailyCapReached(nowMs: number, nonMentionDailyCap: number): boolean {
    if (nonMentionDailyCap <= 0) return true;
    const day = formatJstDateFromMs(nowMs);
    return (this.dailyNonMentionCounts.get(day) ?? 0) >= nonMentionDailyCap;
  }

  reserve(
    key: PublishReservationKey,
    nowMs: number,
    _cooldownMs: number,
    nonMentionDailyCap?: number,
  ): PublishReserveStatus {
    const sk = this.sourceKey(key.guildId, key.channelId, key.sourceMessageId, key.version);
    const existing = this.sources.get(sk)?.state;
    if (existing === 'sent' || existing === 'reserved') return 'already_sent';
    if (existing === 'uncertain') return 'uncertain_pending';

    const scopeId = key.threadId ?? key.channelId;
    const tk = this.topicKey(key.guildId, scopeId, key.topicKey);
    if (key.triggerMode === 'non_mention') {
      if (nonMentionDailyCap !== undefined && this.isNonMentionDailyCapReached(nowMs, nonMentionDailyCap)) {
        return 'daily_cap_reached';
      }
      if (this.isTopicInCooldown(key.guildId, scopeId, key.topicKey, nowMs)) {
        return 'topic_cooldown';
      }
    }
    this.sources.set(sk, { state: 'reserved', topicScopeKey: tk, triggerMode: key.triggerMode });
    return 'reserved';
  }

  markSent(key: PublishReservationKey, _messageId: string, nowMs: number, cooldownMs: number): void {
    const sk = this.sourceKey(key.guildId, key.channelId, key.sourceMessageId, key.version);
    const scopeId = key.threadId ?? key.channelId;
    const tk = this.topicKey(key.guildId, scopeId, key.topicKey);
    this.sources.set(sk, { state: 'sent', topicScopeKey: tk, triggerMode: key.triggerMode });
    this.topicCooldowns.set(tk, nowMs + cooldownMs);
    if (key.triggerMode === 'non_mention') {
      const day = formatJstDateFromMs(nowMs);
      this.dailyNonMentionCounts.set(day, (this.dailyNonMentionCounts.get(day) ?? 0) + 1);
    }
  }

  markUncertain(key: PublishReservationKey, nowMs: number): void {
    const sk = this.sourceKey(key.guildId, key.channelId, key.sourceMessageId, key.version);
    const scopeId = key.threadId ?? key.channelId;
    const tk = this.topicKey(key.guildId, scopeId, key.topicKey);
    if (this.sources.get(sk)?.state !== 'reserved') return;
    if (key.triggerMode === 'non_mention') {
      const day = formatJstDateFromMs(nowMs);
      this.dailyNonMentionCounts.set(day, (this.dailyNonMentionCounts.get(day) ?? 0) + 1);
    }
    this.sources.set(sk, { state: 'uncertain', topicScopeKey: tk, triggerMode: key.triggerMode });
  }

  markCancelled(key: PublishReservationKey, _nowMs: number): void {
    const sk = this.sourceKey(key.guildId, key.channelId, key.sourceMessageId, key.version);
    if (this.sources.get(sk)?.state === 'reserved') {
      this.sources.delete(sk);
    }
  }
}

export function isSafeHttpsUrl(raw: string): boolean {
  try {
    const u = new URL(raw);
    return u.protocol === 'https:' && !u.username && !u.password && !/[\s<>]/u.test(raw);
  } catch (error) {
    if (error instanceof TypeError) return false;
    throw error;
  }
}

export function makeClarificationQuestion(candidates: readonly TopicCandidate[]): string {
  const a = candidates[0]?.entity.replace(/\s*\([^)]*\)/gu, '') ?? '候補1';
  const b = candidates[1]?.entity.replace(/\s*\([^)]*\)/gu, '') ?? '候補2';
  return `${a}と${b}、どっちのこと？`;
}

export function extractPublishedDate(text: string): string | undefined {
  const m = text.match(/\b(20\d{2}-\d{2}(?:-\d{2})?)\b/);
  return m?.[1];
}
