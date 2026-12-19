// Trusted offline bridge. The Discord process never imports this entry point.
// Only the bridge reads the source database. Give the maintainer only its private inbox.
import { existsSync, lstatSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import Database from 'better-sqlite3';
import { Result } from './shared/types.js';

interface Approved { draft_id: string; version: number; body: string; approved_at_ms: number }

function copyApproved(source: Database.Database, inbox: Database.Database, guildId: string) {
  const rows = source.prepare(`SELECT draft_id, version, body, approved_at_ms FROM governance_approvals
    WHERE guild_id = ? AND body IS NOT NULL ORDER BY approved_at_ms, draft_id, version`).all(guildId) as Approved[];
  return inbox.transaction(() => {
    const schema = `CREATE TABLE received_requests (
      guild_id TEXT NOT NULL, draft_id TEXT NOT NULL, version INTEGER NOT NULL,
      body TEXT NOT NULL, approved_at_ms INTEGER NOT NULL, received_at_ms INTEGER NOT NULL,
      PRIMARY KEY (guild_id, draft_id, version)
    ) STRICT`;
    const definitions = inbox.prepare("SELECT sql FROM sqlite_master WHERE sql IS NOT NULL").pluck().all();
    if (!definitions.length) inbox.exec(schema);
    else if (definitions.length !== 1 || typeof definitions[0] !== 'string' ||
        definitions[0].replace(/\s+/gu, ' ') !== schema.replace(/\s+/gu, ' ')) {
      // Never rely on CREATE IF NOT EXISTS: a different affinity can change the approved text.
      throw new Error('incompatible inbox');
    }
    const check = inbox.prepare('SELECT body FROM received_requests WHERE guild_id=? AND draft_id=? AND version=?');
    const insert = inbox.prepare(`INSERT INTO received_requests
      (guild_id,draft_id,version,body,approved_at_ms,received_at_ms) VALUES (?,?,?,?,?,?)`);
    let received = 0;
    for (const row of rows) {
      const prior = check.get(guildId, row.draft_id, row.version) as {body: string} | undefined;
      if (prior) {
        if (prior.body !== row.body) throw new Error('version mismatch');
        continue;
      }
      if (!row.body.trim() || row.body.length > 1200) throw new Error('invalid approval');
      insert.run(guildId, row.draft_id, row.version, row.body, row.approved_at_ms, Date.now());
      const stored = check.get(guildId, row.draft_id, row.version) as {body: string} | undefined;
      if (stored?.body !== row.body) throw new Error('receipt mismatch');
      received++;
    }
    return { received, alreadyReceived: rows.length - received };
  }).immediate();
}

// Compare names before creating a database. The journal may not yet exist,
// and an existing file might have more than one name.
function privatePathsOverlap(source: string, inbox: string): boolean {
  const paths = (name: string) => {
    const absolute = resolve(name);
    const primary = join(realpathSync(dirname(absolute)), basename(absolute));
    return [primary, primary + '.revocations.sqlite'].flatMap(file =>
      [file, file + '-journal', file + '-wal', file + '-shm']);
  };
  const normalize = (name: string) => process.platform === 'win32' ? name.toLowerCase() : name;
  const originals = new Set(paths(source).map(normalize));
  const targets = paths(inbox);
  if (targets.some(path => originals.has(normalize(path)))) return true;
  for (const path of [source, ...targets]) {
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (stat && (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1)) return true;
  }
  return false;
}

export function receiveApproved(sourcePath: string, inboxPath: string, guildId: string) {
  // The SQLite adapter trims file names. Reject aliases before either database is opened.
  const unsafe = (name: string) => !name || name !== name.trim() || name.includes('\0') ||
    /^(?::memory:|file:)/iu.test(name) || /[. ]$/u.test(name);
  if (unsafe(sourcePath) || unsafe(inboxPath) || !/^[1-9]\d{16,19}$/u.test(guildId) || resolve(sourcePath) === resolve(inboxPath)) {
    return Result.err('送信元・別の受取先・サーバーを指定してください。');
  }
  try {
    if (privatePathsOverlap(sourcePath, inboxPath)) return Result.err('送信元と受取先を分離してください。');
    const from = statSync(sourcePath, { bigint: true });
    if (existsSync(inboxPath)) {
      const to = statSync(inboxPath, { bigint: true });
      if (from.dev === to.dev && from.ino === to.ino) return Result.err('送信元と受取先を分離してください。');
    }
    const source = new Database(sourcePath, { readonly: true, fileMustExist: true });
    try {
      const inbox = new Database(inboxPath);
      try {
        return Result.ok(copyApproved(source, inbox, guildId));
      } finally { inbox.close(); }
    } finally { source.close(); }
  } catch {
    return Result.err('受領できませんでした。保存先の状態と版を確認し、再度実行してください。');
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  const options = new Map<string, string>();
  for (let index = 0; index < args.length; index += 2) {
    const flag = args[index]!;
    const value = args[index + 1];
    if (!['--guild', '--source', '--inbox'].includes(flag) || options.has(flag) ||
        !value || value.startsWith('--')) {
      console.error('送信元・受取先・サーバーをそれぞれ一度ずつ指定してください。');
      process.exit(1);
    }
    options.set(flag, value);
  }
  const option = (key: string) => options.get(key) ?? '';
  const result = receiveApproved(option('--source'), option('--inbox'), option('--guild'));
  if (result.ok) console.log(JSON.stringify(result.value));
  else { console.error(result.error); process.exitCode = 1; }
}
