import { MaintenancePaused, RevocationJournal } from './maintenance-revocations.js';
import type Database from 'better-sqlite3';
import type {
  GovernanceDraft,
  GovernanceDraftRecord,
  DraftView,
  GovernanceIncidentRecord,
  GovernanceStore,
  PrivateApprovalRecordedEffect,
} from '../../../core/governance/governance.js';
import type { SqliteClient } from '../sqlite-client.js';

interface DraftRow {
  body: string | null;
  revoked: number;
  has_body: number;
  guild_id: string;
  draft_id: string;
  author_id: string;
  version: number;
  scope: string;
  expires_at_ms: number;
}

interface PostRow {
  case_id: string | null;
}

interface IncidentRow {
  case_id: string;
  guild_id: string;
  user_id: string;
  event_id: string;
  reversed: number;
}

function unwrapTx<T>(client: SqliteClient, fn: (db: Database.Database) => T): T {
  const result = client.runImmediateTransaction(fn);
  if (!result.ok) throw new Error(result.error);
  return result.value;
}

function activeIncidentCount(db: Database.Database, guildId: string, userId: string): number {
  const row = db
    .prepare('SELECT COUNT(*) AS count FROM governance_incidents WHERE guild_id = ? AND user_id = ? AND reversed = 0')
    .get(guildId, userId) as { count: number };
  return row.count;
}

export class SqliteGovernanceStore implements GovernanceStore {
  private readonly revocations: RevocationJournal;
  constructor(private readonly client: SqliteClient) {
    this.revocations = new RevocationJournal(client.getDatabase());
  }

  // Do not queue a maintenance write behind another writer on the interaction loop.
  private writeMaintenance<T>(fn: (db: Database.Database) => T): T {
    this.revocations.reconcile();
    const db = this.client.getDatabase();
    const wait = db.pragma('busy_timeout', {simple:true}) as number;
    db.pragma('busy_timeout = 0');
    try {
      return db.transaction(() => fn(db)).immediate();
    } catch (error) {
      const code = (error as {code?: string}).code;
      if (code === 'SQLITE_BUSY' || code === 'SQLITE_LOCKED') throw new MaintenancePaused();
      throw error;
    } finally { db.pragma('busy_timeout = ' + wait); }
  }

  registerDraft(draft: GovernanceDraft, nowMs: number): void {
    this.writeMaintenance((db) => {
      const existing = db
        .prepare('SELECT author_id, version FROM governance_drafts WHERE guild_id = ? AND draft_id = ?')
        .get(draft.guildId, draft.id) as { author_id: string; version: number } | undefined;
      if (existing) {
        if (existing.author_id !== draft.authorId || existing.version >= draft.version) {
          throw new Error('作成者の変更または版の上書きはできません。');
        }
        db.prepare(
          'UPDATE governance_drafts SET revoked = 0, version = ?, scope = ?, expires_at_ms = ?, created_at_ms = ?, body = ? ' +
            'WHERE guild_id = ? AND draft_id = ?',
        ).run(draft.version, draft.scope, Math.trunc(draft.expiresAt), Math.trunc(nowMs), draft.body ?? null, draft.guildId, draft.id);
        return;
      }
      db.prepare(
        'INSERT INTO governance_drafts (guild_id, draft_id, author_id, version, scope, expires_at_ms, created_at_ms, body) ' +
          'VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      ).run(
        draft.guildId,
        draft.id,
        draft.authorId,
        draft.version,
        draft.scope,
        Math.trunc(draft.expiresAt),
        Math.trunc(nowMs),
        draft.body ?? null,
      );
    });
  }

  recordApproval(params: {
    reviewedBody?: string;
    guildId: string;
    draftId: string;
    version: number;
    scope: string;
    eventId: string;
    actorId: string;
    nowMs: number;
  }): { status: 'denied' | 'duplicate' | 'approved'; decision?: PrivateApprovalRecordedEffect } {
    return this.writeMaintenance((db) => {
      const draft = db
        .prepare(
          'SELECT guild_id, draft_id, author_id, version, scope, expires_at_ms, body, revoked ' +
            'FROM governance_drafts WHERE guild_id = ? AND draft_id = ?',
        )
        .get(params.guildId, params.draftId) as DraftRow | undefined;
      if (
        !draft ||
        draft.revoked !== 0 ||
        this.revocations.isPending(params.guildId, params.draftId, params.version) ||
        (draft.body ?? undefined) !== params.reviewedBody ||
        params.actorId === draft.author_id ||
        params.scope !== draft.scope ||
        params.version !== draft.version ||
        !Number.isFinite(params.nowMs) ||
        params.nowMs >= draft.expires_at_ms
      ) {
        return { status: 'denied' };
      }

      const duplicate = db
        .prepare(
          'SELECT 1 FROM governance_approvals WHERE (guild_id = ? AND event_id = ?) ' +
            'OR (guild_id = ? AND draft_id = ? AND version = ?) LIMIT 1',
        )
        .get(params.guildId, params.eventId, params.guildId, draft.draft_id, draft.version);
      if (duplicate) return { status: 'duplicate' };

      db.prepare(
        'INSERT INTO governance_approvals (guild_id, draft_id, version, event_id, actor_id, approved_at_ms, body) ' +
          'VALUES (?, ?, ?, ?, ?, ?, ?)',
      ).run(params.guildId, draft.draft_id, draft.version, params.eventId, params.actorId, Math.trunc(params.nowMs), draft.body);

      return {
        status: 'approved',
        decision: {
          kind: 'private-approval-recorded',
          draftId: draft.draft_id,
          version: draft.version,
          actorId: params.actorId,
        },
      };
    });
  }

  recordPost(params: {
    guildId: string;
    userId: string;
    eventId: string;
    bypassRequested: boolean;
    nowMs: number;
  }): { duplicate: boolean; caseId?: string; activeCount: number } {
    return unwrapTx(this.client, (db) => {
      const existing = db
        .prepare('SELECT case_id FROM governance_posts WHERE guild_id = ? AND user_id = ? AND event_id = ?')
        .get(params.guildId, params.userId, params.eventId) as PostRow | undefined;
      if (existing) {
        return {
          duplicate: true,
          ...(existing.case_id ? { caseId: existing.case_id } : {}),
          activeCount: activeIncidentCount(db, params.guildId, params.userId),
        };
      }

      if (!params.bypassRequested) {
        db.prepare(
          'INSERT INTO governance_posts (guild_id, user_id, event_id, case_id, recorded_at_ms) VALUES (?, ?, ?, NULL, ?)',
        ).run(params.guildId, params.userId, params.eventId, Math.trunc(params.nowMs));
        return {
          duplicate: false,
          activeCount: activeIncidentCount(db, params.guildId, params.userId),
        };
      }

      const inserted = db
        .prepare(
          'INSERT INTO governance_incidents (case_id, guild_id, user_id, event_id, reversed, created_at_ms) ' +
            "VALUES ('__pending__', ?, ?, ?, 0, ?)",
        )
        .run(params.guildId, params.userId, params.eventId, Math.trunc(params.nowMs));
      const seq = Number(inserted.lastInsertRowid);
      const caseId = 'case-' + String(seq);
      db.prepare('UPDATE governance_incidents SET case_id = ? WHERE seq = ?').run(caseId, seq);
      db.prepare(
        'INSERT INTO governance_posts (guild_id, user_id, event_id, case_id, recorded_at_ms) VALUES (?, ?, ?, ?, ?)',
      ).run(params.guildId, params.userId, params.eventId, caseId, Math.trunc(params.nowMs));

      return {
        duplicate: false,
        caseId,
        activeCount: activeIncidentCount(db, params.guildId, params.userId),
      };
    });
  }

  reviewIncident(params: {
    guildId: string;
    caseId: string;
    userId: string;
    actorId: string;
    undo: boolean;
    nowMs: number;
  }): { found: boolean; duplicate: boolean; eventId?: string; caseId?: string; activeCount: number } {
    return unwrapTx(this.client, (db) => {
      const incident = db
        .prepare(
          'SELECT case_id, guild_id, user_id, event_id, reversed ' +
            'FROM governance_incidents WHERE case_id = ? AND guild_id = ? AND user_id = ?',
        )
        .get(params.caseId, params.guildId, params.userId) as IncidentRow | undefined;
      if (!incident) return { found: false, duplicate: false, activeCount: 0 };

      const alreadyReversed = incident.reversed === 1;
      const duplicate = params.undo && alreadyReversed;
      if (params.undo && !alreadyReversed) {
        db.prepare(
          'UPDATE governance_incidents SET reversed = 1, reversed_by = ?, reversed_at_ms = ? ' +
            'WHERE case_id = ? AND guild_id = ? AND user_id = ? AND reversed = 0',
        ).run(params.actorId, Math.trunc(params.nowMs), params.caseId, params.guildId, params.userId);
      }
      return {
        found: true,
        duplicate,
        eventId: incident.event_id,
        caseId: incident.case_id,
        activeCount: activeIncidentCount(db, incident.guild_id, incident.user_id),
      };
    });
  }

  revokePending(guildId: string, authorId: string) {
    this.revocations.revoke(guildId, authorId);
  }

  listDrafts(guildId: string, view?: DraftView): GovernanceDraftRecord[] {
    const pending = this.revocations.reconcile(false, true) ?? [];
    return this.client.read((db) => {
      // Keyset pagination is stable when a new draft arrives. Fetch a body only for its own review.
      const detail = view?.kind === 'review';
      const clause = detail ? 'AND d.draft_id=? AND d.version=?'
        : view?.kind === 'page' ? 'AND d.draft_id>? ORDER BY d.draft_id LIMIT 5'
        : 'ORDER BY (a.actor_id IS NOT NULL), d.created_at_ms DESC, d.draft_id LIMIT 50';
      const params = detail ? [view.id, view.version] : view?.kind === 'page' ? [view.after] : [];
      const drafts = db.prepare(`SELECT d.guild_id, d.draft_id, d.author_id, d.version, d.scope, d.expires_at_ms,
        d.revoked, d.body IS NOT NULL AS has_body, ${detail ? 'd.body' : 'NULL'} AS body, a.actor_id AS approved_by
        FROM governance_drafts d LEFT JOIN governance_approvals a ON a.guild_id=d.guild_id
          AND a.draft_id=d.draft_id AND a.version=d.version WHERE d.guild_id=? ${clause}`)
        .all(guildId, ...params) as (DraftRow & { approved_by: string | null })[];
      return drafts.map((row) => {
        const revoked = row.revoked !== 0 || pending.some(k => k.guild_id === guildId &&
          k.draft_id === row.draft_id && k.version === row.version);
        return {
          id: row.draft_id,
          guildId: row.guild_id,
          authorId: row.author_id,
          version: row.version,
          scope: row.scope,
          expiresAt: row.expires_at_ms,
          ...(revoked ? { revoked:true } : {}),
          ...(row.has_body ? { hasBody:true } : {}),
          ...(!revoked && row.body !== null ? { body: row.body } : {}),
          approved: row.approved_by !== null,
          ...(row.approved_by !== null ? { approvedBy: row.approved_by } : {}),
        };
      });
    });
  }

  listIncidents(guildId: string): GovernanceIncidentRecord[] {
    return this.client.read((db) => {
      const rows = db
        .prepare(
          'SELECT case_id, guild_id, user_id, event_id, reversed ' +
            'FROM governance_incidents WHERE guild_id = ? ORDER BY reversed ASC, seq DESC LIMIT 50',
        )
        .all(guildId) as IncidentRow[];
      return rows.map((row) => ({
        caseId: row.case_id,
        guildId: row.guild_id,
        userId: row.user_id,
        eventId: row.event_id,
        reversed: row.reversed === 1,
      }));
    });
  }
}
