import { existsSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { SqliteClient } from '../platform/storage/sqlite-client.js';
import { Result } from '../shared/types.js';
import { loadEnvFile, parseEnvArg } from './env.js';

export interface ResetTestDbOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly confirm?: boolean;
  readonly allowNonLocal?: boolean;
}

export interface ResetTestDbSummary {
  readonly dbPath: string;
  readonly existingFiles: readonly string[];
  readonly deletedFiles: readonly string[];
  readonly reinitialized: boolean;
}

function isProductionLikePath(dbPath: string): boolean {
  const raw = dbPath.replaceAll('\\', '/').toLowerCase();
  const abs = resolve(dbPath).replaceAll('\\', '/').toLowerCase();
  const prodRe = /(^|[/._-])(prod|production)([/._-]|$)/;
  return raw.startsWith('/data/') || raw.startsWith('./data/') || raw === 'data' || raw.startsWith('data/') ||
    abs.includes('/data/') || prodRe.test(raw) || prodRe.test(abs);
}

export function resetTestDb(options: ResetTestDbOptions = {}): Result<ResetTestDbSummary, string> {
  const env = options.env ?? process.env;
  const dbPath = env.BOT_DB_PATH?.trim() ?? '';
  if (!dbPath) {
    return Result.err('BOT_DB_PATH is missing');
  }
  if (dbPath === ':memory:') {
    return Result.err('BOT_DB_PATH=:memory: does not use a file');
  }
  if (isProductionLikePath(dbPath) && !options.allowNonLocal) {
    return Result.err(
      `Safety block: refusing to reset production/non-local DB path (${dbPath}). Point BOT_DB_PATH to a local test file such as ./.tmp/test-guild.sqlite`,
    );
  }

  const candidates = [dbPath, `${dbPath}-wal`, `${dbPath}-shm`];
  const existingFiles = candidates.filter((file) => existsSync(file));

  if (!options.confirm) {
    return Result.ok({
      dbPath,
      existingFiles,
      deletedFiles: [],
      reinitialized: false,
    });
  }

  const deletedFiles: string[] = [];
  for (const file of existingFiles) {
    rmSync(file, { force: true });
    deletedFiles.push(file);
  }

  const db = new SqliteClient({ path: dbPath });
  try {
    const migrated = db.applyMigrations();
    if (!migrated.ok) {
      return Result.err(`DB recreated but migration failed: ${migrated.error}`);
    }
  } finally {
    db.close();
  }

  return Result.ok({
    dbPath,
    existingFiles,
    deletedFiles,
    reinitialized: true,
  });
}

function runCli(): void {
  const args = process.argv.slice(2);
  const envPath = parseEnvArg(args);
  const loaded = loadEnvFile(envPath ? { envPath } : {});
  if (!loaded.ok) {
    console.error(`Error: ${loaded.error}`);
    process.exitCode = 1;
    return;
  }

  const confirm = args.includes('--yes');
  const allowNonLocal = args.includes('--allow-non-local');
  const result = resetTestDb({ confirm, allowNonLocal });
  if (!result.ok) {
    console.error(`Error: ${result.error}`);
    process.exitCode = 1;
    return;
  }

  const s = result.value;
  if (!confirm) {
    console.log(`[DRY-RUN] Target test DB: ${s.dbPath}`);
    console.log(
      s.existingFiles.length > 0
        ? `Existing file(s) that would be removed: ${s.existingFiles.join(', ')}`
        : 'No existing DB files found; running with --yes will create a fresh migrated DB.',
    );
    console.log('Re-run with --yes to reset and re-apply migrations.');
    return;
  }

  console.log(`Reset test DB: ${s.dbPath}`);
  console.log(`Removed: ${s.deletedFiles.length > 0 ? s.deletedFiles.join(', ') : '(none)'}`);
  console.log('Fresh SQLite migrations applied successfully.');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runCli();
}
