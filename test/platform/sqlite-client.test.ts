import { test } from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { SqliteClient } from '../../src/platform/storage/sqlite-client.js';

const migration = '001_initial_v2.sql';

test('空DBに一度だけ適用され、再接続してもデータと適用時刻が残る', () => {
  const dir = mkdtempSync(join(tmpdir(), 'vrc-sqlite-test-'));
  const path = join(dir, 'db.sqlite');
  let client: SqliteClient | undefined;
  try {
    client = new SqliteClient({ path, clock: { now: () => new Date('2026-01-01T00:00:00Z') } });
    const started = client.applyMigrations();
    if (!started.ok) assert.fail(started.error);
    client.prepare('INSERT INTO meetup_occurrences(event_date, meetup_number, updated_at) VALUES (?, ?, ?)')
      .run('2026-01-05', 4, '2026-01-01T00:00:00.000Z');
    const applied = client.prepare('SELECT filename, checksum, applied_at FROM schema_migrations').all();
    assert.deepEqual(applied.map(row => (row as { filename: string }).filename).sort(),
      readdirSync(resolve('migrations')).filter(name => name.endsWith('.sql')).sort());
    assert.ok(applied.length > 0);
    for (const row of applied) assert.match(String((row as { checksum: string }).checksum), /^sha256:[0-9a-f]{64}$/);
    assert.equal(client.applyMigrations().ok, true);
    client.close();
    client = new SqliteClient({ path, clock: { now: () => new Date('2026-02-01T00:00:00Z') } });
    assert.equal(client.applyMigrations().ok, true);
    assert.deepEqual(client.prepare('SELECT filename, checksum, applied_at FROM schema_migrations').all(), applied);
    assert.deepEqual(client.prepare('SELECT event_date, meetup_number FROM meetup_occurrences').all(),
      [{ event_date: '2026-01-05', meetup_number: 4 }]);
  } finally {
    if (client?.isOpen()) client.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('同じ長さのマイグレーション変更でも検出し、適用済み台帳を変更しない', () => {
  const dir = mkdtempSync(join(tmpdir(), 'vrc-sqlite-test-'));
  const migrationsDir = join(dir, 'migrations');
  let client: SqliteClient | undefined;
  try {
    mkdirSync(migrationsDir);
    const copy = join(migrationsDir, migration);
    copyFileSync(resolve('migrations', migration), copy);
    client = new SqliteClient({ path: join(dir, 'db.sqlite'), migrationsDir });
    assert.equal(client.applyMigrations().ok, true);
    const before = client.prepare('SELECT * FROM schema_migrations').all();
    const initial = readFileSync(copy, 'utf8');
    const changed = initial.replace('title_override', 'title_overridX');
    assert.notEqual(changed, initial);
    assert.equal(changed.length, initial.length);
    writeFileSync(copy, changed, 'utf8');
    const result = client.applyMigrations();
    if (result.ok) assert.fail('差分を検出しなかった');
    assert.match(result.error, /Migration checksum mismatch/);
    assert.deepEqual(client.prepare('SELECT * FROM schema_migrations').all(), before);
  } finally {
    if (client?.isOpen()) client.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('後続SQLが失敗すると先行DDLと適用記録の両方を巻き戻す', () => {
  const dir = mkdtempSync(join(tmpdir(), 'vrc-sqlite-test-'));
  const migrationsDir = join(dir, 'migrations');
  let client: SqliteClient | undefined;
  try {
    mkdirSync(migrationsDir);
    writeFileSync(join(migrationsDir, '001_first.sql'), 'CREATE TABLE proof(value TEXT);', 'utf8');
    writeFileSync(join(migrationsDir, '002_second.sql'), 'CREATE TABLE proof(value TEXT);', 'utf8');
    client = new SqliteClient({ path: join(dir, 'db.sqlite'), migrationsDir });
    assert.equal(client.applyMigrations().ok, false);
    assert.deepEqual(client.prepare("SELECT name FROM sqlite_master WHERE name = 'proof'").all(), []);
    assert.deepEqual(client.prepare('SELECT filename FROM schema_migrations').all(), []);
  } finally {
    if (client?.isOpen()) client.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
