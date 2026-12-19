import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { SqliteClient } from '../../src/platform/storage/sqlite-client.js';
import { SqliteGovernanceStore } from '../../src/platform/storage/repositories/sqlite-governance-store.js';

// VRC.06.01-03 区別するのは本体反映前の競合と、反映済みの保留を片付ける競合。
for (const mode of ['approve','register','cleanup']) {
  test('保守書き込みの競合 '+mode, () => {
    const dir = mkdtempSync(join(tmpdir(),'maintenance-lock-'));
    const path = join(dir,'test.db');
    const client = new SqliteClient({path});
    let peer: Database.Database | undefined;
    let reader: Database.Database | undefined;
    try {
      assert.ok(client.applyMigrations().ok);
      const db = client.getDatabase();
      db.pragma('busy_timeout = 120');
      const store = new SqliteGovernanceStore(client);
      const draft = { guildId:'alpha', id:'one', version:1, authorId:'first', body:'synthetic', expiresAt:60000, scope:'private-draft' } as const;
      const approval = { guildId:'alpha', draftId:'one', version:1, actorId:'reviewer', reviewedBody:draft.body,
        scope:'private-draft', nowMs:10, eventId:'event' };
      store.registerDraft(draft,1);
      store.registerDraft({...draft,id:'two',authorId:'second'},2);
      peer = new Database(path);
      peer.exec('BEGIN IMMEDIATE');
      if (mode !== 'cleanup') {
        const start = performance.now();
        assert.throws(() => mode==='approve' ? store.recordApproval(approval) :
          store.registerDraft({...draft,version:2},3), /再操作/u);
        assert.ok(performance.now()-start < 300);
        assert.equal(db.pragma('busy_timeout',{simple:true}),120);
        assert.deepEqual(db.prepare('SELECT * FROM governance_approvals').all(),[]);
        assert.deepEqual(db.prepare("SELECT version FROM governance_drafts WHERE draft_id='one'").get(), {version:1});
        peer.exec('ROLLBACK');
        assert.equal(store.recordApproval(approval).status,'approved');
        assert.equal(store.recordApproval(approval).status,'duplicate');
        return;
      }
      store.revokePending('alpha','first');
      // A validated pending denial covers one immutable version. The other
      // draft stays readable even while the same writer retains its lock.
      const blocked = store.listDrafts('alpha',{kind:'review',id:'one',version:1});
      const readable = store.listDrafts('alpha',{kind:'review',id:'two',version:1});
      assert.equal(blocked[0]?.revoked,true);
      assert.equal(blocked[0]?.body,undefined);
      assert.equal(readable[0]?.body,draft.body);
      assert.equal(db.pragma('busy_timeout',{simple:true}),120);
      peer.exec('ROLLBACK');
      reader = new Database(path+'.revocations.sqlite',{readonly:true,fileMustExist:true});
      reader.exec('BEGIN');
      assert.equal(reader.prepare('SELECT count(*) FROM pending_revocations').pluck().get(),1);
      assert.equal(store.recordApproval({...approval,draftId:'two'}).status,'approved');
      assert.equal(store.recordApproval({...approval,eventId:'other'}).status,'denied');
      store.registerDraft({...draft,version:2},4);
      assert.equal(store.recordApproval({...approval,version:2,eventId:'later'}).status,'approved');
      reader.exec('ROLLBACK');
      assert.equal(store.listDrafts('alpha').length,2);
      assert.equal(reader.prepare('SELECT count(*) FROM pending_revocations').pluck().get(),0);
      assert.equal(db.pragma('busy_timeout',{simple:true}),120);
    } finally {
      try { reader?.close(); peer?.close(); client.close(); }
      finally { rmSync(dir,{recursive:true,maxRetries:4,retryDelay:120}); }
    }
  });
}
