/* ==========================================================================
   DB Client Factory — Production PostgreSQL (Supabase Transaction Pooler)
   + Injectable PGlite for Hermetic Unit & Integration Tests
   ========================================================================== */

import { readdir, readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sql, type ExtractTablesWithRelations } from 'drizzle-orm';
import type { PgDatabase, PgQueryResultHKT, PgTransaction } from 'drizzle-orm/pg-core';
import { drizzle as drizzlePostgres } from 'drizzle-orm/postgres-js';
import postgres, { type Options as PostgresOptions, type Sql as PostgresSql } from 'postgres';
import type { PGlite } from '@electric-sql/pglite';
import { schema, type Schema } from './schema.js';

export type DbClient = PgDatabase<PgQueryResultHKT, Schema, ExtractTablesWithRelations<Schema>>;
export type DbTransaction = PgTransaction<PgQueryResultHKT, Schema, ExtractTablesWithRelations<Schema>>;
export type DbExecutor = DbClient | DbTransaction;

export interface PgDbHandle {
  db: DbClient;
  client: PostgresSql;
  driver: 'postgres';
  close: () => Promise<void>;
}

export interface PgliteDbHandle {
  db: DbClient;
  client: PGlite;
  driver: 'pglite';
  applySchema: () => Promise<void>;
  close: () => Promise<void>;
}

export type DbHandle = PgDbHandle | PgliteDbHandle;

export interface CreatePgDbOptions {
  /** Max pooled connections; tune for Supabase Transaction Pooler / EdgeOne Node Functions (default: 10). */
  max?: number;
  /** Idle timeout in seconds (default: 20). */
  idleTimeoutSec?: number;
  /** Connect timeout in seconds (default: 10). */
  connectTimeoutSec?: number;
  /** Maximum lifetime of a pooled connection in seconds (default: 1800). */
  maxLifetimeSec?: number;
  /**
   * Supabase Transaction Pooler (PgBouncer port 6543) requires `prepare: false`.
   * Defaults to `false` for safety.
   */
  prepare?: boolean;
  /** SSL setting passed through to postgres.js (auto-enabled for Supabase URLs if omitted). */
  ssl?: PostgresOptions<Record<string, never>>['ssl'];
}

export interface CreatePgliteDbOptions {
  /** Optional existing PGlite instance (otherwise creates an in-memory PGlite). */
  pglite?: PGlite;
  /** Data directory (`memory://` by default). Ignored if `pglite` is provided. */
  dataDir?: string;
  /** Automatically apply `drizzle/0001_initial_pg.sql` after connecting (default: false). */
  applySchema?: boolean;
}

let cachedInitialSql: string | null = null;
let cachedAllMigrationSql: string | null = null;

function getDrizzleMigrationsDir(): string {
  const currentDir = dirname(fileURLToPath(import.meta.url));
  return resolve(currentDir, '../../drizzle');
}

export async function readInitialMigrationSql(): Promise<string> {
  if (cachedInitialSql === null) {
    cachedInitialSql = await readFile(
      resolve(getDrizzleMigrationsDir(), '0001_initial_pg.sql'),
      'utf8',
    );
  }
  return cachedInitialSql;
}

export async function readAllMigrationSql(): Promise<string> {
  if (cachedAllMigrationSql === null) {
    const dir = getDrizzleMigrationsDir();
    const entries = await readdir(dir);
    const sqlFiles = entries.filter((name) => name.endsWith('.sql')).sort();
    const chunks = await Promise.all(
      sqlFiles.map((file) => readFile(resolve(dir, file), 'utf8')),
    );
    cachedAllMigrationSql = chunks.join('\n');
  }
  return cachedAllMigrationSql;
}

function resolveSslOption(
  databaseUrl: string,
): PostgresOptions<Record<string, never>>['ssl'] | undefined {
  try {
    const parsed = new URL(databaseUrl);
    const sslmode = parsed.searchParams.get('sslmode')?.trim().toLowerCase();
    if (sslmode === 'disable') return false;
    if (sslmode === 'verify-full' || sslmode === 'verify-ca') {
      return { rejectUnauthorized: true };
    }
    if (sslmode === 'require' || sslmode === 'prefer' || sslmode === 'allow') {
      return 'require';
    }
    const host = parsed.hostname.toLowerCase();
    if (host === 'localhost' || host === '127.0.0.1' || host === '::1') return undefined;
    if (host.endsWith('.supabase.co') || host.endsWith('.supabase.com')) {
      return 'require';
    }
    return undefined;
  } catch {
    return undefined;
  }
}

/**
 * Creates a production Drizzle client backed by `postgres` (postgres.js).
 * Configured with `prepare: false` by default for Supabase Transaction Pooler compatibility.
 */
export function createPgDb(databaseUrl: string, options: CreatePgDbOptions = {}): PgDbHandle {
  const url = String(databaseUrl || '').trim();
  if (!url) {
    throw new Error('DATABASE_URL is required to create a PostgreSQL client');
  }

  const ssl = options.ssl !== undefined ? options.ssl : resolveSslOption(url);

  const client = postgres(url, {
    prepare: options.prepare ?? false,
    max: options.max ?? 10,
    idle_timeout: options.idleTimeoutSec ?? 20,
    connect_timeout: options.connectTimeoutSec ?? 10,
    max_lifetime: options.maxLifetimeSec ?? 1800,
    ...(ssl !== undefined ? { ssl } : {}),
  });

  const db = drizzlePostgres(client, { schema }) as unknown as DbClient;

  return {
    db,
    client,
    driver: 'postgres',
    close: async () => {
      await client.end({ timeout: 5 });
    },
  };
}

/**
 * Applies all idempotent PostgreSQL DDL migrations atomically inside a transaction on a PGlite instance.
 */
export async function applyInitialSchemaToPglite(pglite: PGlite): Promise<void> {
  const ddl = await readAllMigrationSql();
  try {
    await pglite.exec(`BEGIN;\n${ddl}\nCOMMIT;`);
  } catch (err) {
    await pglite.exec('ROLLBACK;').catch(() => {});
    throw err;
  }
}

/**
 * Applies the initial idempotent PostgreSQL DDL migration on a postgres.js client.
 */
export async function applyInitialSchemaToPg(client: PostgresSql): Promise<void> {
  const ddl = await readAllMigrationSql();
  await client.begin(async (tx) => {
    await tx.unsafe(ddl);
  });
}

/**
 * Creates a hermetic Drizzle client backed by PGlite (lazy-imported so production
 * serverless bundles do not eagerly load PGlite WASM).
 */
export async function createPgliteDb(
  pgliteOrOptions?: PGlite | CreatePgliteDbOptions,
): Promise<PgliteDbHandle> {
  const isPgliteInstance =
    pgliteOrOptions !== undefined &&
    pgliteOrOptions !== null &&
    typeof (pgliteOrOptions as PGlite).exec === 'function' &&
    typeof (pgliteOrOptions as PGlite).query === 'function';

  const opts: CreatePgliteDbOptions = isPgliteInstance
    ? { pglite: pgliteOrOptions as PGlite }
    : (pgliteOrOptions ?? {});

  let client = opts.pglite;
  let ownsClient = false;

  if (!client) {
    const { PGlite: PGliteCtor } = await import('@electric-sql/pglite');
    client = opts.dataDir ? new PGliteCtor(opts.dataDir) : new PGliteCtor();
    ownsClient = true;
  }

  const { drizzle: drizzlePglite } = await import('drizzle-orm/pglite');
  const db = drizzlePglite(client, { schema }) as unknown as DbClient;

  const applySchema = async () => {
    await applyInitialSchemaToPglite(client);
  };

  if (opts.applySchema) {
    await applySchema();
  }

  return {
    db,
    client,
    driver: 'pglite',
    applySchema,
    close: async () => {
      if (ownsClient && !client.closed) {
        await client.close();
      }
    },
  };
}

/**
 * Normalizes raw `db.execute(...)` results across both `postgres-js` (returns Row[])
 * and `PGlite` (returns `{ rows: Row[] }`).
 */
export function extractRows<T = Record<string, unknown>>(result: unknown): T[] {
  if (Array.isArray(result)) {
    return result as T[];
  }
  if (result && typeof result === 'object' && 'rows' in result && Array.isArray((result as { rows: unknown }).rows)) {
    return (result as { rows: T[] }).rows;
  }
  return [];
}

/**
 * Checks whether a PostgreSQL / PGlite error is a unique constraint violation (SQLSTATE 23505).
 */
export function isPgUniqueViolation(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { code?: unknown; cause?: { code?: unknown; message?: unknown }; message?: unknown };
  if (e.code === '23505' || e.cause?.code === '23505') return true;
  const msg = String(e.cause?.message ?? e.message ?? '');
  return /duplicate key value violates unique constraint/i.test(msg);
}

/**
 * Quick database health probe (`SELECT 1`).
 */
export async function checkDbHealth(db: DbExecutor): Promise<boolean> {
  const res = await db.execute(sql`SELECT 1 AS ok`);
  const rows = extractRows<{ ok?: number }>(res);
  return rows.length > 0 && Number(rows[0]?.ok) === 1;
}
