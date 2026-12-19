import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import Database from 'better-sqlite3';

// VRC.06.01-02 A missing value must not turn another option into a private inbox path.
test('受取先を指定していないコマンドでは保守本文を書き出さない', () => {
  const dir = mkdtempSync(join(tmpdir(), 'receipt-args-'));
  try {
    const source = join(dir, 'source.db');
    const guild = '100000000000000001';
    const db = new Database(source);
    try {
      db.exec('CREATE TABLE governance_approvals(guild_id TEXT, draft_id TEXT, version INTEGER, body TEXT, approved_at_ms INTEGER)');
      db.prepare('INSERT INTO governance_approvals VALUES (?,?,?,?,?)').run(guild, 'example', 1, '非公開の例', 1);
    } finally { db.close(); }
    for (const args of [
      ['--source', source, '--inbox', '--guild', guild],
      ['--source', source, '--inbox', 'one.db', '--inbox', 'two.db', '--guild', guild],
    ]) {
      const result = spawnSync(process.execPath, ['--import', import.meta.resolve('tsx'),
        resolve('src/maintenance-receive.ts'), ...args], { cwd: dir, windowsHide: true, encoding: 'utf8' });
      assert.equal(result.error, undefined);
      assert.equal(result.status, 1);
      assert.match(result.stderr, /指定/u);
      assert.doesNotMatch(result.stdout + result.stderr, /非公開の例/u);
      assert.deepEqual(readdirSync(dir), ['source.db']);
    }
  } finally { rmSync(dir, { recursive: true, maxRetries: 4, retryDelay: 120 }); }
});
