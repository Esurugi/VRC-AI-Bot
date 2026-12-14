import type Database from 'better-sqlite3';
import type { Clock } from '../../shared/types.js';

export type ReservationError = 'rate_limited' | 'budget_exhausted' | 'budget_unavailable';
export interface RequestBudget {
  reserve(model: string): ReservationError | undefined;
}
interface BudgetOptions {
  clock: Clock;
  rpmLimit: number;
  rpdLimit: number;
}
function valid(options: BudgetOptions): boolean {
  return [options.rpmLimit, options.rpdLimit].every(n => Number.isSafeInteger(n) && n > 0);
}
function jstDate(time: number): string {
  return new Date(time + 9 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

/** Process-local only. Live composition must inject a shared durable budget. */
export function createLocalRequestBudget(options: BudgetOptions): RequestBudget {
  let recent: number[] = [];
  let counts = new Map<string, number>();
  let last = -Infinity;
  return {
    reserve() {
      const now = options.clock.now().getTime();
      if (!valid(options) || !Number.isFinite(now) || now < last) return 'budget_unavailable';
      last = now;
      const day = jstDate(now);
      recent = recent.filter(t => t > now - 60_000);
      counts = new Map([...counts].filter(([key]) => key >= day));
      const count = counts.get(day) ?? 0;
      if (count >= options.rpdLimit) return 'budget_exhausted';
      if (recent.length >= options.rpmLimit) return 'rate_limited';
      recent.push(now);
      counts.set(day, count + 1);
      return undefined;
    },
  };
}

/** One shared SQLite file per provider budget. No network call inside the transaction. */
export function createSqliteRequestBudget(db: Database.Database, options: BudgetOptions): RequestBudget {
  const reserve = db.transaction((model: string): ReservationError | undefined => {
    const now = options.clock.now().getTime();
    if (!valid(options) || !Number.isFinite(now)) return 'budget_unavailable';
    const date = jstDate(now);
    const timestamp = new Date(now).toISOString();
    const minuteAgo = new Date(now - 60_000).toISOString();
    const count = (window: 'minute' | 'day', value: string) => {
      const filter = window === 'day' ? 'jst_date = ?' : 'requested_at > ?';
      return (db.prepare(`
        SELECT (SELECT COUNT(*) FROM llm_request_reservations WHERE ${filter})
          + (SELECT COUNT(*) FROM llm_budget_usage WHERE provider = 'openrouter' AND ${filter}) AS n
      `).get(value, value) as { n: number }).n;
    };
    if (count('day', date) >= options.rpdLimit) return 'budget_exhausted';
    if (count('minute', minuteAgo) >= options.rpmLimit) return 'rate_limited';
    db.prepare('INSERT INTO llm_request_reservations (requested_at, jst_date, model) VALUES (?, ?, ?)')
      .run(timestamp, date, model);
    return undefined;
  });
  return {
    reserve(model) {
      try { return reserve.immediate(model); }
      catch { return 'budget_unavailable'; }
    },
  };
}
