// src/platform/storage/sqlite-client.ts
// better-sqlite3 adapter with WAL mode, migrations, and immediate transactions
// Dependencies: better-sqlite3, shared

import Database from 'better-sqlite3';
import { createHash } from 'node:crypto';
import { mkdirSync, existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Result } from '../../shared/types.js';
import type { Clock, IsoDateTime } from '../../shared/types.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

export interface Migration {
  filename: string;
  sql: string;
  checksum: string;
}

export interface MigrationRecord {
  filename: string;
  checksum: string;
  applied_at: string;
}

export interface SqliteClientOptions {
  path: string;
  readonly?: boolean;
  clock?: Clock;
  migrationsDir?: string;
}

export class SqliteClient {
  private db: Database.Database;
  private readonly clock: Clock;
  private readonly migrationsDir: string;

  constructor(options: SqliteClientOptions) {
    this.clock = options.clock ?? {
      now(): Date {
        return new Date();
      },
    };
    // migrations/ is at repo root, 3 levels up from src/platform/storage/
    this.migrationsDir = options.migrationsDir ?? resolve(__dirname, '../../../migrations');

    // Ensure directory exists (skip for :memory:)
    if (options.path !== ':memory:') {
      const dbDir = dirname(options.path);
      if (!existsSync(dbDir)) {
        mkdirSync(dbDir, { recursive: true });
      }
    }

    this.db = new Database(options.path, {
      readonly: options.readonly ?? false,
      fileMustExist: false,
    });

    // Configure pragmas
    this.db.pragma('journal_mode = WAL');
    this.db.pragma('foreign_keys = ON');
    this.db.pragma('busy_timeout = 5000');
    this.db.pragma('synchronous = NORMAL');

    // Ensure schema_migrations table exists
    this.ensureMigrationsTable();
  }

  private ensureMigrationsTable(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        filename TEXT PRIMARY KEY,
        checksum TEXT NOT NULL,
        applied_at TEXT NOT NULL
      );
    `);
  }

  /**
   * Apply migrations from the migrations directory
   * Runs in a single transaction for atomicity
   */
  applyMigrations(): Result<void, string> {
    try {
      // Read migration files
      const files = readdirSync(this.migrationsDir)
        .filter((f: string) => f.endsWith('.sql'))
        .sort();

      // Acquire the writer reservation before observing the migration ledger.
      const applyTx = this.db.transaction(() => {
        const applied = new Map<string, MigrationRecord>();
        const rows = this.db.prepare('SELECT filename, checksum, applied_at FROM schema_migrations').all() as MigrationRecord[];
        for (const row of rows) {
          applied.set(row.filename, row);
        }

        for (const filename of files) {
          const filepath = resolve(this.migrationsDir, filename);
          const sql = readFileSync(filepath, 'utf-8');
          const checksum = this.computeChecksum(sql);

          const existing = applied.get(filename);
          if (existing) {
            if (existing.checksum !== checksum) {
              throw new Error(`Migration checksum mismatch for ${filename}: expected ${existing.checksum}, got ${checksum}`);
            }
            continue; // Already applied
          }

          // Execute migration
          this.db.exec(sql);

          // Record migration
          const appliedAt = this.clock.now().toISOString();
          this.db.prepare(
            'INSERT INTO schema_migrations (filename, checksum, applied_at) VALUES (?, ?, ?)'
          ).run(filename, checksum, appliedAt);
        }
      });

      applyTx.immediate();
      return Result.ok(undefined);
    } catch (error) {
      return Result.err(`Migration failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private computeChecksum(sql: string): string {
    // Only normalize Windows line endings. SQL whitespace can be significant.
    return 'sha256:' + createHash('sha256').update(sql.replace(/\r\n/g, '\n'), 'utf8').digest('hex');
  }

  /**
   * Run a function inside an IMMEDIATE transaction (exclusive lock)
   * Retries on SQLITE_BUSY up to 3 times
   */
  runImmediateTransaction<T>(fn: (db: Database.Database) => T): Result<T, string> {
    const maxRetries = 3;
    let lastError: Error | null = null;

    for (let attempt = 0; attempt < maxRetries; attempt++) {
      try {
        const transaction = this.db.transaction(() => fn(this.db));
        const result = transaction.immediate();
        return Result.ok(result);
      } catch (error) {
        lastError = error instanceof Error ? error : new Error(String(error));

        // Check if it's a busy error
        const msg = lastError.message.toLowerCase();
        if (msg.includes('busy') || msg.includes('locked') || msg.includes('sqlite_busy')) {
          // Small delay before retry
          if (attempt < maxRetries - 1) {
            const delay = 50 * (attempt + 1);
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delay);
            continue;
          }
        }
        break; // Non-retryable error or max retries
      }
    }

    return Result.err(`Transaction failed after ${maxRetries} attempts: ${lastError?.message}`);
  }

  /**
   * Run a read-only operation (no transaction needed for reads in WAL mode)
   */
  read<T>(fn: (db: Database.Database) => T): T {
    return fn(this.db);
  }

  /**
   * Execute a raw SQL statement (for DDL, etc.)
   */
  exec(sql: string): Result<void, string> {
    try {
      this.db.exec(sql);
      return Result.ok(undefined);
    } catch (error) {
      return Result.err(`Exec failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /**
   * Prepare a statement for reuse
   */
  prepare(sql: string): Database.Statement {
    return this.db.prepare(sql);
  }

  /**
   * Get the underlying database instance (for advanced use)
   */
  getDatabase(): Database.Database {
    return this.db;
  }

  /**
   * Close the database connection
   */
  close(): void {
    this.db.close();
  }

  /**
   * Check if database is open
   */
  isOpen(): boolean {
    return this.db.open;
  }

  /**
   * Create an in-memory database for testing
   */
  static createMemory(clock?: Clock): SqliteClient {
    const defaultClock: Clock = {
      now(): Date {
        return new Date();
      },
    };
    return new SqliteClient({ path: ':memory:', clock: clock ?? defaultClock });
  }

  /**
   * Create a file-based database
   */
  static createFile(path: string, clock?: Clock): SqliteClient {
    const defaultClock: Clock = {
      now(): Date {
        return new Date();
      },
    };
    return new SqliteClient({ path, clock: clock ?? defaultClock });
  }
}
