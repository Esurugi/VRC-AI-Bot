// src/platform/llm/rate-budget-guard.ts
// Rate and budget guard with in-memory and SQLite backends
// Dependencies: better-sqlite3 (optional), shared, ports

import Database from 'better-sqlite3';
import { Result } from '../../shared/types.js';
import type { Clock, IsoDateTime, IsoDate } from '../../shared/types.js';
import { RateBudgetGuard, RateBudgetGuardConfig } from './ports.js';

interface UsageRecord {
  requested_at: string;
  jst_date: string;
  outcome: 'ok' | 'rate_limited' | 'error';
  model: string;
}

export class InMemoryRateBudgetGuard implements RateBudgetGuard {
  private minuteWindow: Array<{ timestamp: number; outcome: 'ok' | 'rate_limited' | 'error' }> = [];
  private dayWindow: Array<{ date: string; count: number }> = [];

  constructor(
    private readonly config: RateBudgetGuardConfig
  ) {}

  async checkBudget(): Promise<Result<void, 'rate_limited' | 'budget_exhausted'>> {
    this.cleanup();

    const now = this.config.clock.now();
    const minuteAgo = now.getTime() - 60 * 1000;
    const minuteCount = this.minuteWindow.filter(r => r.timestamp > minuteAgo).length;

    if (minuteCount >= this.config.rpmLimit) {
      return Result.err('rate_limited');
    }

    const jstDate = this.getJstDateString(now);
    const dayRecord = this.dayWindow.find(r => r.date === jstDate);
    const dayCount = dayRecord?.count ?? 0;

    if (dayCount >= this.config.rpdLimit) {
      return Result.err('budget_exhausted');
    }

    return Result.ok(undefined);
  }

  async recordRequest(outcome: 'ok' | 'rate_limited' | 'error', model: string = 'free-model'): Promise<void> {
    const now = this.config.clock.now();
    this.minuteWindow.push({ timestamp: now.getTime(), outcome });

    const jstDate = this.getJstDateString(now);
    const dayRecord = this.dayWindow.find(r => r.date === jstDate);
    if (dayRecord) {
      dayRecord.count++;
    } else {
      this.dayWindow.push({ date: jstDate, count: 1 });
    }
  }

  async getStatus(): Promise<{
    remainingMinute: number;
    remainingDay: number;
    degraded: boolean;
    degradationReason?: 'rate_limited' | 'budget_exhausted';
  }> {
    this.cleanup();

    const now = this.config.clock.now();
    const minuteAgo = now.getTime() - 60 * 1000;
    const minuteCount = this.minuteWindow.filter(r => r.timestamp > minuteAgo).length;

    const jstDate = this.getJstDateString(now);
    const dayRecord = this.dayWindow.find(r => r.date === jstDate);
    const dayCount = dayRecord?.count ?? 0;

    const degraded = minuteCount >= this.config.rpmLimit || dayCount >= this.config.rpdLimit;

    const result: {
      remainingMinute: number;
      remainingDay: number;
      degraded: boolean;
      degradationReason?: 'rate_limited' | 'budget_exhausted';
    } = {
      remainingMinute: Math.max(0, this.config.rpmLimit - minuteCount),
      remainingDay: Math.max(0, this.config.rpdLimit - dayCount),
      degraded,
    };
    if (minuteCount >= this.config.rpmLimit) {
      result.degradationReason = 'rate_limited';
    } else if (dayCount >= this.config.rpdLimit) {
      result.degradationReason = 'budget_exhausted';
    }
    return result;
  }

  async reset(): Promise<void> {
    this.minuteWindow = [];
    this.dayWindow = [];
  }

  private cleanup(): void {
    const now = this.config.clock.now();
    const minuteAgo = now.getTime() - 60 * 1000;
    this.minuteWindow = this.minuteWindow.filter(r => r.timestamp > minuteAgo);

    const jstDate = this.getJstDateString(now);
    const cutoffDate = this.addDays(jstDate, -2); // Keep last 2 days
    this.dayWindow = this.dayWindow.filter(r => r.date >= cutoffDate);
  }

  private getJstDateString(date: Date): IsoDate {
    const offset = 9 * 60 * 60 * 1000;
    const jst = new Date(date.getTime() + offset);
    return `${jst.getUTCFullYear()}-${String(jst.getUTCMonth() + 1).padStart(2, '0')}-${String(jst.getUTCDate()).padStart(2, '0')}` as IsoDate;
  }

  private addDays(isoDate: IsoDate, days: number): IsoDate {
    const parts = isoDate.split('-');
    const year = Number(parts[0]);
    const month = Number(parts[1]);
    const day = Number(parts[2]);
    const date = new Date(Date.UTC(year, month - 1, day));
    date.setUTCDate(date.getUTCDate() + days);
    return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, '0')}-${String(date.getUTCDate()).padStart(2, '0')}` as IsoDate;
  }
}

export class SqliteRateBudgetGuard implements RateBudgetGuard {
  constructor(
    private readonly db: Database.Database,
    private readonly config: RateBudgetGuardConfig
  ) {
    this.ensureTable();
  }

  private ensureTable(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS llm_budget_usage (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        provider TEXT NOT NULL,
        model TEXT NOT NULL,
        requested_at TEXT NOT NULL,
        jst_date TEXT NOT NULL,
        outcome TEXT NOT NULL CHECK (outcome IN ('ok', 'rate_limited', 'error'))
      );
      CREATE INDEX IF NOT EXISTS idx_llm_budget_usage_requested_at ON llm_budget_usage(requested_at);
      CREATE INDEX IF NOT EXISTS idx_llm_budget_usage_jst_date ON llm_budget_usage(jst_date);
    `);
  }

  async checkBudget(): Promise<Result<void, 'rate_limited' | 'budget_exhausted'>> {
    const now = this.config.clock.now();
    const minuteAgo = new Date(now.getTime() - 60 * 1000).toISOString();
    const jstDate = this.getJstDateString(now);

    const minuteCount = this.db
      .prepare('SELECT COUNT(*) as count FROM llm_budget_usage WHERE requested_at > ?')
      .get(minuteAgo) as { count: number };

    if (minuteCount.count >= this.config.rpmLimit) {
      return Result.err('rate_limited');
    }

    const dayCount = this.db
      .prepare('SELECT COUNT(*) as count FROM llm_budget_usage WHERE jst_date = ?')
      .get(jstDate) as { count: number };

    if (dayCount.count >= this.config.rpdLimit) {
      return Result.err('budget_exhausted');
    }

    return Result.ok(undefined);
  }

  async recordRequest(outcome: 'ok' | 'rate_limited' | 'error', model: string = 'free-model'): Promise<void> {
    const now = this.config.clock.now();
    const jstDate = this.getJstDateString(now);

    this.db
      .prepare('INSERT INTO llm_budget_usage (provider, model, requested_at, jst_date, outcome) VALUES (?, ?, ?, ?, ?)')
      .run('openrouter', model, now.toISOString(), jstDate, outcome);
  }

  async getStatus(): Promise<{
    remainingMinute: number;
    remainingDay: number;
    degraded: boolean;
    degradationReason?: 'rate_limited' | 'budget_exhausted';
  }> {
    const now = this.config.clock.now();
    const minuteAgo = new Date(now.getTime() - 60 * 1000).toISOString();
    const jstDate = this.getJstDateString(now);

    const minuteCount = this.db
      .prepare('SELECT COUNT(*) as count FROM llm_budget_usage WHERE requested_at > ?')
      .get(minuteAgo) as { count: number };

    const dayCount = this.db
      .prepare('SELECT COUNT(*) as count FROM llm_budget_usage WHERE jst_date = ?')
      .get(jstDate) as { count: number };

    const degraded = minuteCount.count >= this.config.rpmLimit || dayCount.count >= this.config.rpdLimit;

    const result: {
      remainingMinute: number;
      remainingDay: number;
      degraded: boolean;
      degradationReason?: 'rate_limited' | 'budget_exhausted';
    } = {
      remainingMinute: Math.max(0, this.config.rpmLimit - minuteCount.count),
      remainingDay: Math.max(0, this.config.rpdLimit - dayCount.count),
      degraded,
    };
    if (minuteCount.count >= this.config.rpmLimit) {
      result.degradationReason = 'rate_limited';
    } else if (dayCount.count >= this.config.rpdLimit) {
      result.degradationReason = 'budget_exhausted';
    }
    return result;
  }

  async reset(): Promise<void> {
    this.db.prepare('DELETE FROM llm_budget_usage').run();
  }

  private getJstDateString(date: Date): IsoDate {
    const offset = 9 * 60 * 60 * 1000;
    const jst = new Date(date.getTime() + offset);
    return `${jst.getUTCFullYear()}-${String(jst.getUTCMonth() + 1).padStart(2, '0')}-${String(jst.getUTCDate()).padStart(2, '0')}` as IsoDate;
  }
}

export function createRateBudgetGuard(
  type: 'memory' | 'sqlite',
  config: RateBudgetGuardConfig,
  db?: Database.Database
): RateBudgetGuard {
  if (type === 'memory') {
    return new InMemoryRateBudgetGuard(config);
  }
  if (!db) throw new Error('SQLite database required for sqlite rate budget guard');
  return new SqliteRateBudgetGuard(db, config);
}
