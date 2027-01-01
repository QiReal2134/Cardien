import { readdir, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import type { PGlite } from '@electric-sql/pglite';

let cachedInitialSql: string | null = null;
let cachedAllMigrationSql: string | null = null;

const dir = resolve(import.meta.dirname, '../../drizzle');

export async function readInitialMigrationSql(): Promise<string> {
  return cachedInitialSql ??= await readFile(resolve(dir, '0001_initial_pg.sql'), 'utf8');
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
  const raw = await readFile(resolve(dir, 'meta/_journal.json'), 'utf8');
  const parsed = JSON.parse(raw) as { entries?: unknown };
  const entries = Array.isArray(parsed.entries) ? parsed.entries : [];
  return entries
    .map(({ idx, tag, when }) => ({
      idx: Number(idx ?? 0),
      tag: String(tag ?? ''),
      when: Number(when ?? 0),
    }))
    .filter((entry) => entry.tag.endsWith('.sql') === false && entry.tag.length > 0)
    .sort((a, b) => a.idx - b.idx);
}

export async function readAllMigrationSql(): Promise<string> {
  if (cachedAllMigrationSql === null) {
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
