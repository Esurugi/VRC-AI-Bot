import { randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import { z } from 'zod';
import type { Clock } from '../shared/types.js';

const identity = z.object({
  job: z.string().min(1), generation: z.number().int().positive().safe(), target: z.string().min(1),
});
export type DeliveryKey = z.infer<typeof identity>;
const interval = z.number().int().positive().safe();
const settings = z.object({ delaysMs: z.array(interval), timeoutMs: interval }).strict();
const displays = {
  queued: '受付済み', sending: '送信中', scheduled: '未送信・再試行予定',
  manual: '未送信・手動対応が必要', unknown: '送信結果不明・照合が必要',
  sent: '送信済み', permanent: '再試行不可・設定を確認',
};
type Row = { state: keyof typeof displays; attempts: number; due: number | null };
type Outcome = 'sent' | 'unknown' | 'permanent' | 'confirmed_unsent';

// Caller keeps the immutable payload by key. Only a proven absence of external
// effects is confirmed_unsent; transport failure alone is always unknown.
export class RetryLedger {
  private readonly policy: z.infer<typeof settings> | undefined;
  constructor(private readonly db: Database.Database, private readonly clock: Clock, policy: unknown) {
    const parsed = settings.safeParse(policy);
    this.policy = parsed.success ? parsed.data : undefined;
  }

  register(key: DeliveryKey): boolean {
    return this.db.prepare(`INSERT INTO retry_ledger(job,generation,target,state)
      VALUES (@job,@generation,@target,'queued') ON CONFLICT(job,generation,target) DO NOTHING`)
      .run(identity.parse(key)).changes === 1;
  }

  read(key: DeliveryKey) {
    const row = this.db.prepare(`SELECT state,attempts,due FROM retry_ledger
      WHERE job=@job AND generation=@generation AND target=@target`).get(identity.parse(key)) as Row | undefined;
    return row && { ...row, display: displays[row.state] };
  }

  // Commit before any effect. A crash after this point requires reconciliation.
  begin(key: DeliveryKey): string | null {
    if (this.db.inTransaction) throw new Error('delivery requires committed reservation');
    const token = randomUUID();
    const now = this.clock.now().getTime();
    const due = z.number().int().safe().parse(now + (this.policy?.timeoutMs ?? 0));
    const result = this.db.prepare(`UPDATE retry_ledger SET state='sending',attempts=attempts+1,
      token=@token,due=@due WHERE job=@job AND generation=@generation AND target=@target
      AND (state='queued' OR (state='scheduled' AND due<=@now AND attempts<=@limit))`)
      .run({ ...identity.parse(key), token, due, now, limit: this.policy?.delaysMs.length ?? 0 });
    return result.changes === 1 ? token : null;
  }

  finish(key: DeliveryKey, token: string, outcome: Outcome): boolean {
    return this.db.transaction(() => {
      const row = this.read(key);
      if (!row || row.state !== 'sending') return false;
      const delay = this.policy?.delaysMs[row.attempts - 1];
      const retry = outcome === 'confirmed_unsent';
      const state = retry ? (delay === undefined ? 'manual' : 'scheduled') : outcome;
      const due = retry && delay !== undefined
        ? z.number().int().safe().parse(this.clock.now().getTime() + delay) : null;
      return this.db.prepare(`UPDATE retry_ledger SET state=@state,token=NULL,due=@due
        WHERE job=@job AND generation=@generation AND target=@target
        AND state='sending' AND token=@token`)
        .run({ ...identity.parse(key), state, due, token }).changes === 1;
    }).immediate();
  }

  /** Scan committed work without claiming it; begin() arbitrates competing consumers. */
  ready(limit: number): DeliveryKey[] {
    const cap = z.number().int().min(1).max(100).parse(limit);
    return this.db.prepare(`SELECT job,generation,target FROM retry_ledger
      WHERE state='queued' OR (state='scheduled' AND due<=? AND attempts<=?)
      ORDER BY COALESCE(due, 0),job,generation,target LIMIT ?`)
      .all(this.clock.now().getTime(), this.policy?.delaysMs.length ?? 0, cap) as DeliveryKey[];
  }

  recover(): number {
    return this.db.prepare(`UPDATE retry_ledger SET
      state=CASE WHEN state='sending' THEN 'unknown' ELSE 'manual' END,token=NULL,due=NULL
      WHERE (state='sending' AND due<=?) OR (state='scheduled' AND attempts>?)`)
      .run(this.clock.now().getTime(), this.policy?.delaysMs.length ?? 0).changes;
  }
}
