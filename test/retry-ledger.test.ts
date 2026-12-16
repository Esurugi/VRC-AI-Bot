import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { RetryLedger } from '../src/platform/retry-ledger.js';

test('R02 durable per-target handoff, restart and uncertain delivery', t => {
  const dir = mkdtempSync(join(tmpdir(), 'r02-'));
  const connections: Database.Database[] = [];
  t.after(() => {
    for (const db of connections) if (db.open) db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  let ms = Date.parse('2026-01-01T00:00:00Z');
  const policy = { delaysMs: [500], timeoutMs: 1000 };
  function open(first = false, config: unknown = policy) {
    const db = new Database(join(dir, 'ledger.sqlite'));
    connections.push(db);
    if (first) db.exec(readFileSync(new URL('../migrations/005_retry_ledger.sql', import.meta.url), 'utf8'));
    return new RetryLedger(db, { now: () => new Date(ms) }, config);
  }
  const a = open(true);
  const b = open();
  const key = { job: 'test', generation: 1, target: 'one' };
  const unknown = { ...key, target: 'two' };
  const sent = { ...key, target: 'three' };
  const queued = { ...key, target: 'four' };
  for (const k of [key, unknown, sent, queued]) {
    assert.equal(a.register(k), true);
    assert.equal(b.register(k), false);
  }
  const token = a.begin(key);
  assert.ok(token);
  assert.equal(b.begin(key), null);
  assert.equal(b.finish(key, 'wrong-token', 'sent'), false);
  assert.equal(a.finish(key, token, 'confirmed_unsent'), true);
  assert.equal(b.read(key)?.display, '未送信・再試行予定');
  const stale = b.begin(unknown);
  assert.ok(stale);
  const delivered = a.begin(sent);
  assert.ok(delivered);
  assert.equal(a.finish(sent, delivered, 'sent'), true);
  for (const db of connections) db.close();
  const c = open();
  ms += 499;
  assert.equal(c.begin(key), null);
  assert.deepEqual(c.ready(10), [queued]);
  ms += 1;
  assert.deepEqual(c.ready(10), [queued, key]);
  const retry = c.begin(key);
  assert.ok(retry);
  assert.equal(c.finish(key, token, 'sent'), false);
  assert.equal(c.finish(key, retry, 'confirmed_unsent'), true);
  assert.equal(c.read(key)?.display, '未送信・手動対応が必要');
  assert.equal(c.recover(), 0);
  ms += 500;
  assert.equal(c.recover(), 1);
  assert.equal(c.finish(unknown, stale, 'confirmed_unsent'), false);
  assert.equal(c.read(unknown)?.display, '送信結果不明・照合が必要');
  assert.equal(c.read(sent)?.display, '送信済み');
  for (const k of [key, unknown, sent]) {
    assert.equal(c.register(k), false);
    assert.equal(c.begin(k), null);
  }
  const first = c.begin(queued);
  assert.ok(first);
  assert.equal(c.finish(queued, first, 'permanent'), true);
  assert.equal(c.read(queued)?.display, '再試行不可・設定を確認');
  assert.equal(c.begin(queued), null);
  const d = open(false, { delaysMs: [-1], timeoutMs: 0 });
  const next = { ...key, generation: 2 };
  assert.ok(d.register(next));
  const started = d.begin(next);
  assert.ok(started);
  assert.ok(d.finish(next, started, 'confirmed_unsent'));
  assert.equal(d.read(next)?.state, 'manual');
  assert.equal(d.begin(next), null);
});
