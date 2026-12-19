// Read only an offline rehearsal snapshot, never a database named by production settings.
import assert from 'node:assert/strict';
import { readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import Database from 'better-sqlite3';

const root = process.argv[2];
if (!root) throw new Error('Supply the rehearsal evidence directory');
const [latest] = readdirSync(root, { withFileTypes: true })
  .filter(item => item.isDirectory() && /^sample-[a-zA-Z0-9]+$/.test(item.name))
  .map(item => join(root, item.name, 'room.sqlite'))
  .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs);
assert.ok(latest);
const db = new Database(latest, { readonly: true, fileMustExist: true });
try {
  const receipts = db.prepare('SELECT state, trigger_mode FROM chat_search_reservations ORDER BY updated_at').all();
  const tickets = db.prepare('SELECT status FROM lt_tickets').all();
  const announcements = db.prepare('SELECT state, occurrence_date FROM delivery_attempts').all();
  assert.deepEqual(receipts, Array.from({ length: 2 }, () => ({ state: 'sent', trigger_mode: 'mention' })));
  assert.deepEqual(tickets, [{ status: 'open' }]);
  assert.deepEqual(announcements, [{ state: 'sent', occurrence_date: '2026-12-14' }]);
  console.log(JSON.stringify({ latest, receipts, tickets, announcements }));
} finally {
  db.close();
}
