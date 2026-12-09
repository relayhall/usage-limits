import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Pool, PoolClient } from 'pg';

export type Queryable = Pick<Pool, 'query'> | PoolClient;

export class CoreDatabaseForbiddenError extends Error {
  readonly code = 'CORE_DATABASE_FORBIDDEN';
  constructor(message: string) {
    super(message);
    this.name = 'CoreDatabaseForbiddenError';
  }
}

export class MigrationIntegrityError extends Error {
  readonly code = 'MIGRATION_CHECKSUM_MISMATCH';
  constructor(message: string) {
    super(message);
    this.name = 'MigrationIntegrityError';
  }
}

const DEFAULT_MIGRATIONS_DIR = fileURLToPath(new URL('../../migrations', import.meta.url));
const MIGRATION_ADVISORY_LOCK_KEY = 492_2085759;

/**
 * Choice C5 (Budgets design §4.1): the plugin owns its own isolated PostgreSQL
 * database and NEVER touches RelayHall Core's schema (`principals`, `connector_holds`).
 */
export async function assertIsolatedPluginDatabase(db: Queryable): Promise<void> {
  const res = await db.query<{ core_principals: string | null; core_holds: string | null }>(
    `SELECT to_regclass('public.principals')::text AS core_principals,
            to_regclass('public.connector_holds')::text AS core_holds`,
  );
  const row = res.rows[0];
  if (row && (row.core_principals !== null || row.core_holds !== null)) {
    throw new CoreDatabaseForbiddenError(
      'Refusing to operate on RelayHall Core database (choice C5): Budgets requires its own isolated PostgreSQL database',
    );
  }
}

export async function runMigrations(
  pool: Pool,
  migrationsDir: string = DEFAULT_MIGRATIONS_DIR,
): Promise<{ applied: string[]; skipped: string[] }> {
  await assertIsolatedPluginDatabase(pool);

  const entries = await fs.readdir(migrationsDir);
  const files = entries.filter((f) => /^\d+_[a-z0-9_]+\.sql$/.test(f)).sort();

  const client = await pool.connect();
  const applied: string[] = [];
  const skipped: string[] = [];
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock($1)', [MIGRATION_ADVISORY_LOCK_KEY]);
    await assertIsolatedPluginDatabase(client);

    await client.query(`
      CREATE TABLE IF NOT EXISTS budgets_schema_migrations (
        version TEXT PRIMARY KEY,
        checksum_sha256 TEXT NOT NULL,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )
    `);

    const existingRows = await client.query<{ version: string; checksum_sha256: string }>(
      'SELECT version, checksum_sha256 FROM budgets_schema_migrations ORDER BY version',
    );
    const existing = new Map(existingRows.rows.map((r) => [r.version, r.checksum_sha256]));

    for (const file of files) {
      const sql = await fs.readFile(path.join(migrationsDir, file), 'utf8');
      const checksum = crypto.createHash('sha256').update(sql, 'utf8').digest('hex');
      const recorded = existing.get(file);
      if (recorded !== undefined) {
        if (recorded !== checksum) {
          throw new MigrationIntegrityError(`Checksum mismatch on already-applied migration ${file}`);
        }
        skipped.push(file);
        continue;
      }
      await client.query(sql);
      await client.query(
        'INSERT INTO budgets_schema_migrations (version, checksum_sha256) VALUES ($1, $2)',
        [file, checksum],
      );
      applied.push(file);
    }

    await client.query('COMMIT');
    return { applied, skipped };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}
