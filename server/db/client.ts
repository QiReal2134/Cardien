/* ==========================================================================
   DB Client Factory — Production PostgreSQL (Supabase Transaction Pooler)
   + Injectable PGlite for Hermetic Unit & Integration Tests
   ========================================================================== */

import { createHash, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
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
  /** Max pooled connections; tune for Supabase Transaction Pooler / 单机长驻进程（默认 10）. */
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
  /** Automatically apply all drizzle/*.sql migrations (via _journal.json) after connecting (default: false). */
  applySchema?: boolean;
}

let cachedInitialSql: string | null = null;
let cachedAllMigrationSql: string | null = null;
type Snapshot = { path: string; blob: Blob };
let snapshotPromise: Promise<Snapshot> | undefined;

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

export interface MigrationJournalEntry {
  idx: number;
  tag: string;
  when: number;
}

/**
 * 读取 `drizzle/meta/_journal.json` 的 entries，作为迁移执行顺序的【唯一权威】。
 *
 * 为什么不按文件名 `.sort()`：`0007_custom_titles_and_handle` 与 `0007_comment_reply`
 * 曾前缀重复，ASCII 排序（`'o' < 'u'`）会得到与 journal 相反的顺序，两条执行路径
 * （drizzle-kit / 本文件）就会产生不同的 schema 结果。统一以 journal 为准后，
 * 新增迁移即使前缀重复也不会静默错序。
 */
export async function readMigrationJournal(): Promise<MigrationJournalEntry[]> {
  const dir = getDrizzleMigrationsDir();
  const raw = await readFile(resolve(dir, 'meta/_journal.json'), 'utf8');
  const parsed = JSON.parse(raw) as { entries?: unknown };
  const entries = Array.isArray(parsed.entries) ? parsed.entries : [];
  return entries
    .map((entry) => {
      const e = entry as { idx?: unknown; tag?: unknown; when?: unknown };
      return {
        idx: Number(e.idx ?? 0),
        tag: String(e.tag ?? ''),
        when: Number(e.when ?? 0),
      };
    })
    .filter((entry) => entry.tag.endsWith('.sql') === false && entry.tag.length > 0)
    .sort((a, b) => a.idx - b.idx);
}

export async function readAllMigrationSql(): Promise<string> {
  if (cachedAllMigrationSql === null) {
    const dir = getDrizzleMigrationsDir();
    const journal = await readMigrationJournal();
    /* journal 缺失时回退到文件名排序，保证旧环境与测试夹具不被硬性打断 */
    const tags =
      journal.length > 0
        ? journal.map((entry) => `${entry.tag}.sql`)
        : (await readdir(dir)).filter((name) => name.endsWith('.sql')).sort();
    const chunks = await Promise.all(
      tags.map((file) => readFile(resolve(dir, file), 'utf8')),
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

// Vitest only. Store the checksum and tar together so a concurrent reader
// always sees a complete generation, including during cache replacement.
async function loadOrBuildPgliteSnapshot(PGliteCtor: typeof PGlite): Promise<Snapshot> {
  const ddl = await readAllMigrationSql();
  const entry = createRequire(import.meta.url).resolve('@electric-sql/pglite');
  const engine = JSON.parse(await readFile(resolve(dirname(entry), '../package.json'), 'utf8'));
  const key = createHash('sha256').update('v2:' + engine.version + ':').update(ddl).digest('hex');
  const path = join(tmpdir(), 'cardien-pglite-snap-' + key + '.bin');
  const digest = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest();
  try {
    const cached = await readFile(path);
    const bytes = cached.subarray(32);
    if (bytes.length && cached.subarray(0, 32).equals(digest(bytes))) return { path, blob: new Blob([bytes]) };
  } catch { /* cache miss */ }

  const seed = new PGliteCtor();
  try {
    await applyInitialSchemaToPglite(seed);
    const blob = await seed.dumpDataDir('none');
    const bytes = new Uint8Array(await blob.arrayBuffer());
    const temp = path + '.' + randomUUID() + '.tmp';
    try {
      await writeFile(temp, Buffer.concat([digest(bytes), bytes]));
      await rename(temp, path);
    } catch {
      await rm(temp, { force: true }).catch(() => {});
    }
    return { path, blob };
  } finally {
    await seed.close().catch(() => {});
  }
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
  let schemaLoadedFromSnapshot = false;

  if (!client) {
    const { PGlite: PGliteCtor } = await import('@electric-sql/pglite');
    if (opts.applySchema && !opts.dataDir && process.env.VITEST) {
      const pending = snapshotPromise ??= loadOrBuildPgliteSnapshot(PGliteCtor);
      let snapshot: Snapshot | undefined;
      try {
        snapshot = await pending;
        // The snapshot is immutable. Only the PGlite instance is private to each test.
        client = new PGliteCtor({ loadDataDir: snapshot.blob });
        await client.waitReady;
        await client.query('SELECT 1 FROM posts LIMIT 0');
        schemaLoadedFromSnapshot = true;
      } catch {
        if (snapshotPromise === pending) {
          snapshotPromise = undefined;
          if (snapshot) await rm(snapshot.path, { force: true }).catch(() => {});
        }
        await client?.close().catch(() => {});
        client = undefined;
      }
    }
    if (!client) {
      client = opts.dataDir ? new PGliteCtor(opts.dataDir) : new PGliteCtor();
    }
    ownsClient = true;
  }

  const { drizzle: drizzlePglite } = await import('drizzle-orm/pglite');
  const db = drizzlePglite(client, { schema }) as unknown as DbClient;

  const applySchema = async () => {
    await applyInitialSchemaToPglite(client);
  };

  if (opts.applySchema && !schemaLoadedFromSnapshot) {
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
