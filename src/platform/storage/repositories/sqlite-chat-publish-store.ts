// src/platform/storage/repositories/sqlite-chat-publish-store.ts
// Durable SQLite atomic publish reservation, topic cooldown, daily cap, and Jev monthly budget store (migration 008)

import type {
  JevBudgetStore,
  PublishReservationKey,
  PublishReservationStore,
  PublishReserveStatus,
} from '../../../ports/chat-search.js';
import type { SqliteClient } from '../sqlite-client.js';

function jstDateFromMs(nowMs: number): string {
  return new Date(nowMs + 9 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

export class SqliteChatPublishStore implements PublishReservationStore {
  constructor(private readonly client: SqliteClient) {}

  checkSourceState(
    guildId: string,
    channelId: string,
    sourceMessageId: string,
    version: number,
  ): 'none' | 'reserved' | 'sent' | 'uncertain' {
    const db = this.client.getDatabase();
    const row = db
      .prepare(
        'SELECT state FROM chat_search_reservations WHERE guild_id = ? AND channel_id = ? AND source_message_id = ? AND version = ?',
      )
      .get(guildId, channelId, sourceMessageId, version) as { state: string } | undefined;
    if (row?.state === 'reserved' || row?.state === 'sent' || row?.state === 'uncertain') {
      return row.state;
    }
    return 'none';
  }

  isClarification(guild: string, channel: string, reference: string): boolean {
    return Boolean(this.client.prepare(`SELECT 1 FROM chat_search_reservations
      WHERE guild_id=? AND channel_id=? AND (source_message_id=? OR sent_message_id=?)
      AND topic_key LIKE 'clarify:%' AND state IN ('reserved','sent','uncertain') LIMIT 1`)
      .get(guild, channel, reference, reference));
  }

  isTopicInCooldown(guildId: string, scopeId: string, topicKey: string, nowMs: number): boolean {
    const db = this.client.getDatabase();
    const row = db
      .prepare(
        'SELECT cooldown_until FROM chat_search_topic_cooldowns WHERE guild_id = ? AND scope_id = ? AND topic_key = ?',
      )
      .get(guildId, scopeId, topicKey) as { cooldown_until: number } | undefined;
    if (row !== undefined && nowMs < row.cooldown_until) return true;
    const inflight = db
      .prepare(
        "SELECT 1 FROM chat_search_reservations WHERE guild_id = ? AND scope_id = ? AND topic_key = ? AND trigger_mode = 'non_mention' AND state IN ('reserved','uncertain') LIMIT 1",
      )
      .get(guildId, scopeId, topicKey);
    return inflight !== undefined;
  }

  isNonMentionDailyCapReached(nowMs: number, nonMentionDailyCap: number): boolean {
    if (nonMentionDailyCap <= 0) return true;
    const db = this.client.getDatabase();
    const day = jstDateFromMs(nowMs);
    const row = db
      .prepare('SELECT non_mention_count FROM chat_search_daily_usage WHERE jst_date = ?')
      .get(day) as { non_mention_count: number } | undefined;
    return (row?.non_mention_count ?? 0) >= nonMentionDailyCap;
  }

  reserve(
    key: PublishReservationKey,
    nowMs: number,
    _cooldownMs: number,
    nonMentionDailyCap?: number,
  ): PublishReserveStatus {
    const tx = this.client.runImmediateTransaction<PublishReserveStatus>((db) => {
      const existing = db
        .prepare(
          'SELECT state FROM chat_search_reservations WHERE guild_id = ? AND channel_id = ? AND source_message_id = ? AND version = ?',
        )
        .get(key.guildId, key.channelId, key.sourceMessageId, key.version) as { state: string } | undefined;

      if (existing?.state === 'sent' || existing?.state === 'reserved') return 'already_sent';
      if (existing?.state === 'uncertain') return 'uncertain_pending';

      const scopeId = key.threadId ?? key.channelId;
      if (key.triggerMode === 'non_mention') {
        if (nonMentionDailyCap !== undefined) {
          if (nonMentionDailyCap <= 0) return 'daily_cap_reached';
          const day = jstDateFromMs(nowMs);
          const usage = db
            .prepare('SELECT non_mention_count FROM chat_search_daily_usage WHERE jst_date = ?')
            .get(day) as { non_mention_count: number } | undefined;
          const inflightCount = (
            db
              .prepare(
                "SELECT COUNT(*) AS n FROM chat_search_reservations WHERE trigger_mode = 'non_mention' AND state = 'reserved'",
              )
              .get() as { n: number }
          ).n;
          if ((usage?.non_mention_count ?? 0) + inflightCount >= nonMentionDailyCap) {
            return 'daily_cap_reached';
          }
        }
        const cd = db
          .prepare(
            'SELECT cooldown_until FROM chat_search_topic_cooldowns WHERE guild_id = ? AND scope_id = ? AND topic_key = ?',
          )
          .get(key.guildId, scopeId, key.topicKey) as { cooldown_until: number } | undefined;
        if (cd !== undefined && nowMs < cd.cooldown_until) {
          return 'topic_cooldown';
        }
        // Atomic TOCTOU guard: reject if another non-mention message on the same topic is already reserved/uncertain
        const inflight = db
          .prepare(
            "SELECT 1 FROM chat_search_reservations WHERE guild_id = ? AND scope_id = ? AND topic_key = ? AND trigger_mode = 'non_mention' AND state IN ('reserved','uncertain') LIMIT 1",
          )
          .get(key.guildId, scopeId, key.topicKey);
        if (inflight !== undefined) {
          return 'topic_cooldown';
        }
      }

      db.prepare(
        'INSERT INTO chat_search_reservations (guild_id, channel_id, scope_id, source_message_id, version, topic_key, trigger_mode, state, updated_at) ' +
          "VALUES (?, ?, ?, ?, ?, ?, ?, 'reserved', ?) " +
          'ON CONFLICT(guild_id, channel_id, source_message_id, version) DO UPDATE SET ' +
          "scope_id = excluded.scope_id, state = 'reserved', topic_key = excluded.topic_key, trigger_mode = excluded.trigger_mode, updated_at = excluded.updated_at WHERE state = 'cancelled'",
      ).run(key.guildId, key.channelId, scopeId, key.sourceMessageId, key.version, key.topicKey, key.triggerMode, nowMs);

      return 'reserved';
    });

    if (!tx.ok) return 'already_sent';
    return tx.value;
  }

  markSent(key: PublishReservationKey, messageId: string, nowMs: number, cooldownMs: number): void {
    const scopeId = key.threadId ?? key.channelId;
    const tx = this.client.runImmediateTransaction((db) => {
      db.prepare(
        "UPDATE chat_search_reservations SET state = 'sent', sent_message_id = ?, updated_at = ? " +
          'WHERE guild_id = ? AND channel_id = ? AND source_message_id = ? AND version = ?',
      ).run(messageId, nowMs, key.guildId, key.channelId, key.sourceMessageId, key.version);

      db.prepare(
        'INSERT INTO chat_search_topic_cooldowns (guild_id, scope_id, topic_key, cooldown_until, updated_at) ' +
          'VALUES (?, ?, ?, ?, ?) ' +
          'ON CONFLICT(guild_id, scope_id, topic_key) DO UPDATE SET cooldown_until = excluded.cooldown_until, updated_at = excluded.updated_at',
      ).run(key.guildId, scopeId, key.topicKey, nowMs + cooldownMs, nowMs);

      if (key.triggerMode === 'non_mention') {
        const day = jstDateFromMs(nowMs);
        db.prepare(
          'INSERT INTO chat_search_daily_usage (jst_date, non_mention_count, updated_at) VALUES (?, 1, ?) ' +
            'ON CONFLICT(jst_date) DO UPDATE SET non_mention_count = non_mention_count + 1, updated_at = excluded.updated_at',
        ).run(day, nowMs);
      }
    });
    if (!tx.ok) console.error(`[SqliteChatPublishStore] markSent failed: ${tx.error}`);
  }

  markUncertain(key: PublishReservationKey, nowMs: number): void {
    const tx = this.client.runImmediateTransaction((db) => {
      const row = db.prepare(
        "UPDATE chat_search_reservations SET state = 'uncertain', updated_at = ? " +
          "WHERE guild_id = ? AND channel_id = ? AND source_message_id = ? AND version = ? AND state = 'reserved'",
      ).run(nowMs, key.guildId, key.channelId, key.sourceMessageId, key.version);
      // A missing ACK can still mean a delivery. Count that possibility exactly once.
      if (row.changes && key.triggerMode === 'non_mention') {
        db.prepare(
          'INSERT INTO chat_search_daily_usage (jst_date, non_mention_count, updated_at) VALUES (?, 1, ?) ' +
            'ON CONFLICT(jst_date) DO UPDATE SET non_mention_count = non_mention_count + 1, updated_at = excluded.updated_at',
        ).run(jstDateFromMs(nowMs), nowMs);
      }
    });
    if (!tx.ok) console.error(`[SqliteChatPublishStore] markUncertain failed: ${tx.error}`);
  }

  markCancelled(key: PublishReservationKey, nowMs: number): void {
    const tx = this.client.runImmediateTransaction((db) => {
      db.prepare(
        "UPDATE chat_search_reservations SET state = 'cancelled', updated_at = ? " +
          "WHERE guild_id = ? AND channel_id = ? AND source_message_id = ? AND version = ? AND state = 'reserved'",
      ).run(nowMs, key.guildId, key.channelId, key.sourceMessageId, key.version);
    });
    if (!tx.ok) console.error(`[SqliteChatPublishStore] markCancelled failed: ${tx.error}`);
  }
}

export class SqliteJevBudgetStore implements JevBudgetStore {
  constructor(private readonly client: SqliteClient) {}

  getMonthState(jstMonth: string): { readonly spentUsd: number; readonly circuitOpen: boolean } {
    const db = this.client.getDatabase();
    const row = db
      .prepare('SELECT spent_usd, circuit_open FROM jev_monthly_budget WHERE jst_month = ?')
      .get(jstMonth) as { spent_usd: number; circuit_open: number } | undefined;
    return {
      spentUsd: row?.spent_usd ?? 0,
      circuitOpen: (row?.circuit_open ?? 0) === 1,
    };
  }

  canSpend(jstMonth: string, maxBudgetUsd: number, estimatedUsd: number): 'ok' | 'budget_exhausted' | 'circuit_open' {
    const state = this.getMonthState(jstMonth);
    if (state.circuitOpen) return 'circuit_open';
    if (maxBudgetUsd <= 0 || state.spentUsd + estimatedUsd > maxBudgetUsd) return 'budget_exhausted';
    return 'ok';
  }

  recordSpend(jstMonth: string, actualUsd: number, nowMs: number): void {
    const safeUsd = Number.isFinite(actualUsd) && actualUsd > 0 ? actualUsd : 0;
    const tx = this.client.runImmediateTransaction((db) => {
      db.prepare(
        'INSERT INTO jev_monthly_budget (jst_month, spent_usd, circuit_open, updated_at) VALUES (?, ?, 0, ?) ' +
          'ON CONFLICT(jst_month) DO UPDATE SET spent_usd = spent_usd + excluded.spent_usd, updated_at = excluded.updated_at',
      ).run(jstMonth, safeUsd, nowMs);
    });
    if (!tx.ok) console.error(`[SqliteJevBudgetStore] recordSpend failed: ${tx.error}`);
  }

  tripCircuit(jstMonth: string, nowMs: number): void {
    const tx = this.client.runImmediateTransaction((db) => {
      db.prepare(
        'INSERT INTO jev_monthly_budget (jst_month, spent_usd, circuit_open, updated_at) VALUES (?, 0, 1, ?) ' +
          'ON CONFLICT(jst_month) DO UPDATE SET circuit_open = 1, updated_at = excluded.updated_at',
      ).run(jstMonth, nowMs);
    });
    if (!tx.ok) console.error(`[SqliteJevBudgetStore] tripCircuit failed: ${tx.error}`);
  }
}
