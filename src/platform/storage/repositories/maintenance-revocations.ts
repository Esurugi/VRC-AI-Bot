import Database from 'better-sqlite3';
import { lstatSync } from 'node:fs';
import { resolve } from 'node:path';

type Key = { guild_id: string; draft_id: string; version: number };

const TABLE = `CREATE TABLE pending_revocations(
  guild_id TEXT NOT NULL, draft_id TEXT NOT NULL, version INTEGER NOT NULL CHECK(version>0),
  PRIMARY KEY(guild_id,draft_id,version)) STRICT`;
const revokeOne = `UPDATE governance_drafts AS d SET revoked=1
  WHERE d.guild_id=@guild_id AND d.draft_id=@draft_id AND d.version=@version AND d.revoked=0
    AND NOT EXISTS (SELECT 1 FROM governance_approvals a WHERE a.guild_id=d.guild_id
      AND a.draft_id=d.draft_id AND a.version=d.version)`;

export class MaintenancePaused extends Error {
  constructor() {
    super('保守承認を一時停止しました。運営が失効記録と本体の保存先を確認し、書き込みを復旧してから再操作してください。');
    this.name = 'MaintenancePaused';
  }
}

// A separate local journal can accept a denial while the main writer is busy.
// No body, author, or permission history is stored. A committed approval is final.
class SourceBusy extends MaintenancePaused {}

export class RevocationJournal {
  private readonly path: string | undefined;
  private readonly unsaved = new Map<string, Key>();
  private unreadable = false;

  constructor(private readonly db: Database.Database) {
    this.path = db.memory ? undefined : resolve(db.name + '.revocations.sqlite');
    try { this.reconcile(); }
    catch { console.warn('[保守] 失効記録を照合できません。承認を再開する前に保存先を確認してください。'); }
  }

  revoke(guild: string, author: string) {
    try {
      const keys = this.db.prepare(`SELECT guild_id,draft_id,version FROM governance_drafts AS d
        WHERE guild_id=? AND author_id=? AND revoked=0 AND NOT EXISTS
        (SELECT 1 FROM governance_approvals a WHERE a.guild_id=d.guild_id
          AND a.draft_id=d.draft_id AND a.version=d.version)`).all(guild, author) as Key[];
      for (const key of keys) this.unsaved.set(JSON.stringify(key), key);
    } catch {
      this.unreadable = true;
      throw new MaintenancePaused();
    }
    this.reconcile(true);
  }

  // Call before reading a draft or authorizing a write. Never sleep on a
  // different SQLite writer in the Discord interaction handler.
  reconcile(recording = false, reading = false): readonly Key[] | undefined {
    if (this.unreadable) throw new MaintenancePaused();
    if (!this.path) {
      this.apply([...this.unsaved.values()]);
      this.unsaved.clear();
      return;
    }
    try {
      const file = lstatSync(this.path, { throwIfNoEntry: false });
      if (!file && this.unsaved.size === 0) return;
      if (file && (!file.isFile() || file.isSymbolicLink() || file.nlink !== 1)) throw new MaintenancePaused();
      const journal = new Database(this.path, {timeout: 0});
      try {
        journal.pragma('synchronous = FULL');
        if (!file) journal.exec(TABLE);
        const schema = journal.prepare('SELECT sql FROM sqlite_master WHERE sql IS NOT NULL').pluck().all();
        if (schema.length !== 1 || schema[0] !== TABLE) throw new MaintenancePaused();
        if (this.unsaved.size) {
          const append = journal.prepare('INSERT OR IGNORE INTO pending_revocations VALUES(@guild_id,@draft_id,@version)');
          journal.transaction(() => { for (const key of this.unsaved.values()) append.run(key); }).immediate();
          this.unsaved.clear();
        }
        const pending = journal.prepare('SELECT guild_id,draft_id,version FROM pending_revocations').all() as Key[];
        if (!pending.length) return;
        try { this.apply(pending); }
        catch (error) {
          if (reading && error instanceof SourceBusy) return pending;
          if (!recording) throw error;
          // The pending version is durable. A future read must finish the update.
          console.warn('[保守] 失効を保留記録に保存しました。次の照合時に反映します。');
          return;
        }
        // The main transaction committed first. A crash here can only cause an idempotent replay.
        const done = journal.prepare('DELETE FROM pending_revocations WHERE guild_id=@guild_id AND draft_id=@draft_id AND version=@version');
        try {
          journal.transaction(() => { for (const key of pending) done.run(key); }).immediate();
        } catch (error) {
          if (!(error instanceof Database.SqliteError) || error.code !== 'SQLITE_BUSY') throw error;
          // Cleanup can wait. Every version in this snapshot was already reconciled.
          console.warn('[保守] 本体への反映済み。保留記録の整理は次の照合時に行います。');
        }
      } finally { journal.close(); }
    } catch {
      // If only the journal is unavailable, persist the observed denials in the
      // primary database as well. A damaged journal still prevents approval.
      if (this.unsaved.size) this.apply([...this.unsaved.values()]);
      throw new MaintenancePaused();
    }
  }

  // The caller owns the source write reservation here. A competing connection
  // may already have recorded the loss after our pre-transaction reconciliation.
  isPending(guild: string, id: string, version: number) {
    if (!this.path || !lstatSync(this.path, { throwIfNoEntry: false })) return false;
    try {
      const journal = new Database(this.path, { readonly:true, fileMustExist:true, timeout:0 });
      try {
        return Boolean(journal.prepare('SELECT 1 FROM pending_revocations WHERE guild_id=? AND draft_id=? AND version=?')
          .get(guild, id, version));
      } finally { journal.close(); }
    } catch { throw new MaintenancePaused(); }
  }

  private apply(keys: Key[]) {
    if (!keys.length) return;
    const wait = this.db.pragma('busy_timeout', {simple:true}) as number;
    this.db.pragma('busy_timeout = 0');
    try {
      const revoke = this.db.prepare(revokeOne);
      this.db.transaction(() => { for (const key of keys) revoke.run(key); }).immediate();
    } catch (error) {
      if (error instanceof Database.SqliteError && error.code === 'SQLITE_BUSY') throw new SourceBusy();
      throw new MaintenancePaused();
    } finally {
      this.db.pragma('busy_timeout = ' + wait);
    }
  }
}
