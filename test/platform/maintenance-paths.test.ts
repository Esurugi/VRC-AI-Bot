import assert from 'node:assert/strict';
import { test } from 'node:test';
import { copyFileSync, readFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { SqliteClient } from '../../src/platform/storage/sqlite-client.js';
import { receiveApproved } from '../../src/maintenance-receive.js';

// VRC.06.01-02 前提 承認済み1件 もし 保存できない・送信元と同じ場所への指定 ならば 受領を報告せず、送信元を変えない
for (const testCase of ['memory','trailing', 'sourceTrailing']) {
  test('送信元と別のファイルにのみ受領する '+testCase, () => {
    const dir=mkdtempSync(join(tmpdir(),'inbox-file-'));
    const path=join(dir,'sender.sqlite');
    const guild='100000000000000001';
    try {
      const source=new Database(path);
      try {
        source.exec('CREATE TABLE governance_approvals (guild_id TEXT, draft_id TEXT, version INTEGER, body TEXT, approved_at_ms INTEGER)');
        source.prepare('INSERT INTO governance_approvals VALUES (?,?,?,?,?)').run(guild,'issue',1,'私的な例',100);
      } finally {source.close()}
      const destination=testCase==='memory'?':memory:':testCase==='trailing'?path+'\u3000':join(dir,'inbox.sqlite');
      const result=receiveApproved(testCase==='sourceTrailing'?path+'\u3000':path,destination,guild);
      assert.equal(result.ok,false);
      const check=new Database(path,{readonly:true,fileMustExist:true});
      try{assert.equal(check.prepare("SELECT name FROM sqlite_master WHERE name='received_requests'").get(),undefined)}
      finally{check.close()}
    }finally{rmSync(dir,{recursive:true,maxRetries:4,retryDelay:100})}
  });
}

// VRC.06.01-02 受領済みの原文と、移行前に承認した版のどちらも変えない。
test('旧010で承認した本文は更新後も保持し、型の異なる受取先への書込を拒む', () => {
  const dir = mkdtempSync(join(tmpdir(), 'approval-upgrade-'));
  const path = join(dir, 'source.db');
  const inbox = join(dir, 'inbox.db');
  const guild = '100000000000000001';
  try {
    const migrationsDir = join(dir, 'old');
    mkdirSync(migrationsDir);
    for (const file of readdirSync('migrations').filter(name => /^00[1-9]_.+\.sql$/u.test(name))) {
      copyFileSync(join('migrations', file), join(migrationsDir, file));
    }
    writeFileSync(join(migrationsDir, '010_maintenance_body.sql'), `-- Existing ID-only approvals remain records. They never enter the receiver inbox.
ALTER TABLE governance_drafts ADD COLUMN body TEXT CHECK(body IS NULL OR length(body) BETWEEN 1 AND 1200);
ALTER TABLE governance_approvals ADD COLUMN body TEXT CHECK(body IS NULL OR length(body) BETWEEN 1 AND 1200);
`);
    const old = new SqliteClient({ path, migrationsDir });
    try {
      assert.ok(old.applyMigrations().ok);
      old.prepare(`INSERT INTO governance_approvals
        (guild_id,draft_id,version,event_id,actor_id,approved_at_ms,body) VALUES (?,'x',1,'event','reviewer',1,'00123')`).run(guild);
    } finally { old.close(); }
    const updated = new SqliteClient({ path });
    try {
      assert.ok(updated.applyMigrations().ok);
      assert.deepEqual(updated.prepare('SELECT body FROM governance_approvals').get(), { body: '00123' });
    } finally { updated.close(); }
    const changed = new Database(inbox);
    try {
      changed.exec(`CREATE TABLE received_requests (
        guild_id TEXT, draft_id TEXT, version INTEGER, body INTEGER, approved_at_ms INTEGER,
        received_at_ms INTEGER, PRIMARY KEY (guild_id,draft_id,version)) STRICT`);
    } finally { changed.close(); }
    assert.equal(receiveApproved(path, inbox, guild).ok, false);
    const check = new Database(inbox, { readonly: true });
    try { assert.deepEqual(check.prepare('SELECT * FROM received_requests').all(), []); }
    finally { check.close(); }
    assert.equal(receiveApproved(path, join(dir, 'isolated.db'), guild).ok, true);
  } finally { rmSync(dir, { recursive: true, maxRetries: 4, retryDelay: 100 }); }
});

// VRC.06.01-03 An empty target path may still be reserved for the journal
// or one of SQLite's own files. Refuse it before creating or opening anything.
test('本体・保留記録・両方のSQLite付随ファイルは受取先にしない',()=>{
  const dir=mkdtempSync(join(tmpdir(),'reserved-db-'));
  const source=join(dir,'ops.sqlite');
  const guild='100000000000000001';
  try {
    const db=new Database(source);
    try {
      db.exec('CREATE TABLE governance_approvals(guild_id TEXT, draft_id TEXT, version INTEGER, body TEXT, approved_at_ms INTEGER)');
      db.prepare('INSERT INTO governance_approvals VALUES (?,?,?,?,?)').run(guild,'sample',1,'010',1);
    } finally { db.close(); }
    const before=readFileSync(source);
    for (const base of [source,source+'.revocations.sqlite']) {
      for(const suffix of ['', '-journal', '-wal', '-shm']) {
        const destination=base+suffix;
        const result=receiveApproved(source,destination,guild);
        assert.equal(result.ok,false,destination);
        assert.deepEqual(readFileSync(source),before);
        assert.deepEqual(readdirSync(dir),['ops.sqlite']);
      }
    }
    const reserved=source+'.revocations.sqlite';
    writeFileSync(reserved,'');
    assert.equal(receiveApproved(source,reserved,guild).ok,false);
    assert.equal(readFileSync(reserved).length,0);
    assert.ok(receiveApproved(source,join(dir,'inbox.sqlite'),guild).ok);
  }finally{rmSync(dir,{recursive:true,maxRetries:4,retryDelay:130})}
});
