import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { SqliteClient } from '../../src/platform/storage/sqlite-client.js';
import { createSqliteRequestBudget } from '../../src/platform/llm/request-budget.js';
import { OpenRouterClient } from '../../src/platform/llm/openrouter-client.js';

test('異なるSQLite接続から同時送信しても予約は1件、再起動・日付境界を経ても上限を守る', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'vrc-budget-'));
  const path = join(dir, 'budget.sqlite');
  const connections: SqliteClient[] = [];
  const open = () => {
    const db = new SqliteClient({ path });
    connections.push(db);
    return db;
  };
  let at = '2026-12-14T14:58:00.000Z';
  const clock = { now: () => new Date(at) };
  let calls = 0;
  const config = {
    apiKey: 'fixture', model: 'openrouter/free', rpmLimit: 20, rpdLimit: 1, clock,
    fetchImpl: (async () => {
      calls++;
      return Response.json({ model: 'openrouter/free', choices: [
        { message: { role: 'assistant', content: 'ダミー' }, finish_reason: 'stop' },
      ] });
    }) satisfies typeof fetch,
  };
  const send = (db: SqliteClient) => new OpenRouterClient(
    config, createSqliteRequestBudget(db.getDatabase(), config),
  ).complete({ messages: [{ role: 'user', content: '質問' }] });
  try {
    const first = open();
    assert.equal(first.applyMigrations().ok, true);
    const second = open();
    const pair = await Promise.all([send(first), send(second)]);
    assert.equal(pair.filter(result => result.ok).length, 1);
    assert.equal(calls, 1);
    first.close();
    second.close();
    const reopened = open();
    at = '2026-12-14T14:59:59.999Z';
    const denied = await send(reopened);
    assert.equal(denied.ok ? 'allowed' : denied.error, 'budget_exhausted');
    assert.equal(calls, 1);
    at = '2026-12-14T15:00:00.000Z';
    assert.equal((await send(reopened)).ok, true);
    assert.equal(calls, 2);
    const total = reopened.prepare('SELECT COUNT(*) AS n FROM llm_request_reservations').get();
    assert.deepEqual(total, { n: 2 });
  } finally {
    for (const db of connections) if (db.isOpen()) db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
