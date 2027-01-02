/* ==========================================================================
   Cardien · 生产环境数据库迁移（运行时，不依赖 drizzle-kit）
   --------------------------------------------------------------------------
   为什么需要这个脚本：
     `npm ci --omit=dev` 之后 node_modules 里没有 drizzle-kit（devDependency），
     因此 `npm run db:migrate`（= drizzle-kit migrate）在生产服务器上必然失败。

   本脚本使用 drizzle-orm 运行时自带的 `migrate()`，并在执行前自动校准
   `drizzle.__drizzle_migrations` 基线：
     - 全新空库：直接按 `drizzle/meta/_journal.json` 顺序完整执行全部迁移；
     - 已由 drizzle-kit / 本脚本维护的库：按 `created_at < journal.when` 增量执行；
     - 曾由 `applyInitialSchemaToPg()` / `migrate-from-v1.ts` 初始化、尚未建立
       `drizzle.__drizzle_migrations` 的存量库：按 schema 特征探测已应用的连续前缀并
       补录基线记录，避免重放 `0001`/`0007` 触发历史列错误或覆盖存量 `@handle`；
     - 支持 `--env-file /etc/cardien/api.env` 安全键值解析，绝不通过 shell `source` 执行。

   用法：
     npx --no-install tsx scripts/migrate-runtime.ts --env-file /etc/cardien/api.env
     npx --no-install tsx scripts/migrate-runtime.ts --pg <DATABASE_URL>
   ========================================================================== */

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/postgres-js';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import { createPgDb, extractRows, type DbClient, type DbExecutor } from '../server/db/client.js';
import { schema } from '../server/db/schema.js';

export function resolveMigrationsFolder(): string {
  const currentDir = dirname(fileURLToPath(import.meta.url));
  return resolve(currentDir, '../drizzle');
}

/**
 * 安全解析 KEY=VALUE 格式的 .env / systemd EnvironmentFile，不执行任何 shell 展开。
 */
export function parseEnvContent(raw: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const withoutExport = line.startsWith('export ') ? line.slice(7).trim() : line;
    const eqIdx = withoutExport.indexOf('=');
    if (eqIdx <= 0) continue;
    const key = withoutExport.slice(0, eqIdx).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    let value = withoutExport.slice(eqIdx + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
      (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
    ) {
      value = value.slice(1, -1);
    }
    out[key] = value;
  }
  return out;
}

export function parseEnvFile(filePath: string): Record<string, string> {
  return parseEnvContent(readFileSync(filePath, 'utf8'));
}

function readCliFlag(argv: readonly string[], flag: string): string | null {
  const idx = argv.indexOf(flag);
  if (idx >= 0 && argv[idx + 1]) return argv[idx + 1]!.trim();
  const prefix = `${flag}=`;
  const eqArg = argv.find((a) => a.startsWith(prefix));
  if (eqArg) return eqArg.slice(prefix.length).trim();
  return null;
}

interface JournalEntry {
  idx: number;
  tag: string;
  when: number;
}

const MIGRATION_BASELINE_LOCK_ID = 72839105;

async function tableExists(db: DbExecutor, tableName: string): Promise<boolean> {
  const res = await db.execute(
    sql`SELECT 1 AS ok FROM information_schema.tables WHERE table_schema = 'public' AND table_name = ${tableName} LIMIT 1`
  );
  return extractRows(res).length > 0;
}

async function columnExists(db: DbExecutor, tableName: string, columnName: string): Promise<boolean> {
  const res = await db.execute(
    sql`SELECT 1 AS ok FROM information_schema.columns WHERE table_schema = 'public' AND table_name = ${tableName} AND column_name = ${columnName} LIMIT 1`
  );
  return extractRows(res).length > 0;
}

async function indexExists(db: DbExecutor, indexName: string): Promise<boolean> {
  const res = await db.execute(
    sql`SELECT 1 AS ok FROM pg_indexes WHERE schemaname = 'public' AND indexname = ${indexName} LIMIT 1`
  );
  return extractRows(res).length > 0;
}

async function constraintExists(db: DbExecutor, constraintName: string): Promise<boolean> {
  const res = await db.execute(
    sql`SELECT 1 AS ok FROM pg_constraint WHERE conname = ${constraintName} LIMIT 1`
  );
  return extractRows(res).length > 0;
}

export async function isKnownMigrationApplied(db: DbExecutor, tag: string): Promise<boolean> {
  switch (tag) {
    case '0001_initial_pg':
      return tableExists(db, 'users');
    case '0002_phone_verification':
      return tableExists(db, 'phone_verification_codes');
    case '0003_owner_only_caps': {
      // 无独立 DDL 对象的幂等数据迁移：若后续 0004 索引已存在，或库中已无越权非站长行，则视为已应用
      if (await indexExists(db, 'idx_posts_live_root_created')) return true;
      const res = await db.execute(
        sql`SELECT 1 AS ok FROM users WHERE role <> 'super_admin' AND (permissions & (65536::bigint | 268435456::bigint)) <> 0 LIMIT 1`
      );
      return extractRows(res).length === 0;
    }
    case '0004_perf_indexes':
      return indexExists(db, 'idx_posts_live_root_created');
    case '0004_review_hardening':
      return constraintExists(db, 'chk_follows_not_self');
    case '0005_poll_vote_option':
      return columnExists(db, 'post_likes', 'option_index');
    case '0006_drop_student_identity':
      return (await columnExists(db, 'users', 'username')) && !(await columnExists(db, 'users', 'student_id'));
    case '0007_aliyun_moderation_stages': {
      const res = await db.execute(
        sql`SELECT 1 AS ok FROM pg_constraint WHERE conname = 'chk_moderation_logs_stage' AND pg_get_constraintdef(oid) LIKE '%aliyun_text%' LIMIT 1`
      );
      return extractRows(res).length > 0;
    }
    case '0007_custom_titles_and_handle':
    case '0009_custom_titles_and_handle':
      return (await tableExists(db, 'custom_titles')) && (await columnExists(db, 'users', 'username_changed_at'));
    case '0008_comment_reply':
    case '0010_comment_reply':
      return columnExists(db, 'posts', 'reply_to_id');
    case '0009_audit_hardening':
    case '0011_audit_hardening':
      return (
        (await columnExists(db, 'chat_messages', 'recalled_at')) &&
        (await columnExists(db, 'posts', 'root_comment_id'))
      );
    case '0012_manage_title_cap': {
      // 幂等数据迁移：无独立 DDL 对象；若后续 0013 列已存在，或已无缺失 MANAGE_TITLE 的账号，则视为已应用
      if (await columnExists(db, 'users', 'avatar_url')) return true;
      const res = await db.execute(
        sql`SELECT 1 AS ok FROM users
             WHERE (role IN ('admin', 'super_admin') OR (permissions & 1048576::bigint) <> 0)
               AND (permissions & 4294967296::bigint) = 0
             LIMIT 1`
      );
      return extractRows(res).length === 0;
    }
    case '0013_user_avatar':
      return columnExists(db, 'users', 'avatar_url');
    case '0014_toys_section':
      return (
        (await tableExists(db, 'toy_transfers')) &&
        (await tableExists(db, 'toy_quizzes')) &&
        (await tableExists(db, 'toy_quiz_attempts')) &&
        (await tableExists(db, 'toy_challenges')) &&
        (await tableExists(db, 'toy_challenge_questions'))
      );
    case '0015_perf_user_follow_indexes':
      return (
        (await indexExists(db, 'idx_users_name_created')) &&
        (await indexExists(db, 'idx_follows_follower_created')) &&
        (await indexExists(db, 'idx_follows_following_created'))
      );
    case '0016_student_verify_and_ban_until':
      return (
        (await columnExists(db, 'users', 'is_verified')) &&
        (await columnExists(db, 'users', 'banned_until'))
      );
    case '0017_audit_remediation':
      return (
        (await constraintExists(db, 'chk_toy_transfers_file_size_nonneg')) &&
        (await constraintExists(db, 'chk_toy_quizzes_attempt_count_nonneg')) &&
        (await constraintExists(db, 'chk_toy_quiz_attempts_counts_nonneg')) &&
        (await constraintExists(db, 'chk_toy_challenges_counts_nonneg')) &&
        (await indexExists(db, 'idx_chat_messages_reply_to')) &&
        (await indexExists(db, 'idx_users_invited_by')) &&
        (await indexExists(db, 'idx_pinned_items_created_at'))
      );
    case '0018_reply_fk_set_null': {
      const res = await db.execute(
        sql`SELECT 1 AS ok
              FROM pg_constraint c
              JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = ANY(c.conkey)
             WHERE c.conrelid = 'posts'::regclass
               AND c.contype = 'f'
               AND a.attname = 'reply_to_id'
               AND c.confdeltype = 'n'
             LIMIT 1`
      );
      return extractRows(res).length > 0;
    }
    case '0019_game_level_devil':
      return (
        (await tableExists(db, 'game_level_devil_stats')) &&
        (await tableExists(db, 'game_level_devil_matches')) &&
        (await indexExists(db, 'idx_game_ld_stats_campaign')) &&
        (await indexExists(db, 'idx_game_ld_stats_versus')) &&
        (await indexExists(db, 'idx_game_ld_matches_created_at'))
      );
    case '0020_christmas':
      return (
        (await tableExists(db, 'toy_trees')) &&
        (await tableExists(db, 'toy_wishes')) &&
        (await indexExists(db, 'toy_tree_owner_year')) &&
        (await indexExists(db, 'toy_wish_sender'))
      );
    case '0021_tree_guests': {
      if (
        !(await columnExists(db, 'toy_trees', 'decor')) ||
        !(await columnExists(db, 'toy_wishes', 'guest_key')) ||
        !(await columnExists(db, 'toy_wishes', 'nickname')) ||
        !(await columnExists(db, 'toy_wishes', 'avatar')) ||
        !(await indexExists(db, 'toy_wish_guest'))
      ) {
        return false;
      }
      const res = await db.execute(
        sql`SELECT is_nullable FROM information_schema.columns
             WHERE table_schema = 'public' AND table_name = 'toy_wishes' AND column_name = 'sender_id'
             LIMIT 1`
      );
      return extractRows<{ is_nullable?: string }>(res)[0]?.is_nullable === 'YES';
    }
    case '0026_post_kind':
      return (await columnExists(db, 'posts', 'post_kind')) &&
        (await constraintExists(db, 'chk_posts_kind')) &&
        (await indexExists(db, 'idx_posts_kind_feed'));
    case '0025_user_return_date':
      return columnExists(db, 'users', 'last_return_date');
    case '0024_publication_feed_tags':
      return (await indexExists(db, 'idx_tags_lower_name')) &&
        (await indexExists(db, 'idx_posts_publication_feed'));
    case '0023_publication_outbox':
      return (await columnExists(db, 'publication_outbox', 'progress')) &&
        (await indexExists(db, 'idx_publication_outbox_due'));
    case '0022_blog_platform_features': {
      if (
        !(await columnExists(db, 'users', 'email')) ||
        !(await columnExists(db, 'posts', 'slug')) ||
        !(await columnExists(db, 'posts', 'series_name')) ||
        !(await columnExists(db, 'posts', 'scheduled_at')) ||
        !(await columnExists(db, 'posts', 'custom_seo')) ||
        !(await columnExists(db, 'media_assets', 'media_kind')) ||
        !(await tableExists(db, 'tags')) ||
        !(await tableExists(db, 'post_tags')) ||
        !(await tableExists(db, 'post_revisions')) ||
        !(await tableExists(db, 'custom_pages')) ||
        !(await tableExists(db, 'user_oauth_accounts')) ||
        !(await tableExists(db, 'email_verification_codes')) ||
        !(await tableExists(db, 'email_subscriptions')) ||
        !(await tableExists(db, 'runtime_extensions'))
      ) {
        return false;
      }
      const res = await db.execute(
        sql`SELECT 1 AS ok FROM pg_constraint WHERE conname = 'chk_posts_status' AND pg_get_constraintdef(oid) LIKE '%draft%' AND pg_get_constraintdef(oid) LIKE '%scheduled%' LIMIT 1`
      );
      return extractRows(res).length > 0;
    }
    default:
      return false;
  }
}

/**
 * 为尚未记录 `drizzle.__drizzle_migrations` 的存量库补录已应用迁移基线，
 * 避免 `drizzle-orm` `migrate()` 重放历史迁移。
 */
export async function reconcileBaselineMigrations(
  db: DbClient,
  migrationsFolder = resolveMigrationsFolder()
): Promise<{ baselined: number; tags: string[] }> {
  return db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(${MIGRATION_BASELINE_LOCK_ID})`);
    await tx.execute(sql`CREATE SCHEMA IF NOT EXISTS "drizzle"`);
    await tx.execute(sql`
      CREATE TABLE IF NOT EXISTS "drizzle"."__drizzle_migrations" (
        id SERIAL PRIMARY KEY,
        hash text NOT NULL,
        created_at bigint
      )
    `);

    const existing = extractRows<{ cnt?: number }>(
      await tx.execute(sql`SELECT COUNT(*)::int AS cnt FROM "drizzle"."__drizzle_migrations"`)
    );
    if (Number(existing[0]?.cnt ?? 0) > 0) {
      return { baselined: 0, tags: [] };
    }

    // 全新空库：无需基线校准，交由 migrate() 从 0001 完整执行
    if (!(await tableExists(tx, 'users'))) {
      return { baselined: 0, tags: [] };
    }

    const journalRaw = readFileSync(resolve(migrationsFolder, 'meta/_journal.json'), 'utf8');
    const parsed = JSON.parse(journalRaw) as { entries?: JournalEntry[] };
    const entries = (Array.isArray(parsed.entries) ? parsed.entries : [])
      .slice()
      .sort((a, b) => a.idx - b.idx);

    const toRecord: Array<{ tag: string; hash: string; when: number }> = [];
    for (const entry of entries) {
      const applied = await isKnownMigrationApplied(tx, entry.tag);
      if (!applied) break;
      const sqlContent = readFileSync(resolve(migrationsFolder, `${entry.tag}.sql`), 'utf8');
      const hash = createHash('sha256').update(sqlContent).digest('hex');
      toRecord.push({ tag: entry.tag, hash, when: Number(entry.when) });
    }

    if (toRecord.length === 0) {
      return { baselined: 0, tags: [] };
    }

    for (const item of toRecord) {
      await tx.execute(
        sql`INSERT INTO "drizzle"."__drizzle_migrations" ("hash", "created_at") VALUES (${item.hash}, ${item.when})`
      );
    }

    return { baselined: toRecord.length, tags: toRecord.map((i) => i.tag) };
  });
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const explicitUrl = readCliFlag(argv, '--pg');
  const envFile = readCliFlag(argv, '--env-file');

  let databaseUrl = explicitUrl || '';
  if (!databaseUrl && envFile) {
    const parsed = parseEnvFile(envFile);
    databaseUrl = (parsed.DATABASE_URL || '').trim();
  }
  if (!databaseUrl) {
    databaseUrl = (process.env.DATABASE_URL || '').trim();
  }

  if (!databaseUrl) {
    console.error(
      '[migrate][FATAL] 未配置 DATABASE_URL。请传入 --env-file /etc/cardien/api.env、--pg <url>，或导出 DATABASE_URL。'
    );
    process.exit(1);
  }

  const folder = resolveMigrationsFolder();
  const handle = createPgDb(databaseUrl, { max: 1, idleTimeoutSec: 5, connectTimeoutSec: 15 });

  try {
    const baseline = await reconcileBaselineMigrations(handle.db, folder);
    if (baseline.baselined > 0) {
      console.info(
        `[migrate] 已为存量库校准 ${baseline.baselined} 条迁移基线（${baseline.tags[0]} .. ${baseline.tags[baseline.tags.length - 1]}）`
      );
    }
    console.info(`[migrate] 应用迁移（journal 顺序）：${folder}`);
    const migrateDb = drizzle(handle.client, { schema });
    await migrate(migrateDb, { migrationsFolder: folder });
    console.info('[migrate] 迁移完成');
  } catch (err) {
    console.error(
      '[migrate][FATAL] 迁移失败：',
      err instanceof Error ? err.message : String(err)
    );
    process.exitCode = 1;
  } finally {
    await handle.close().catch(() => {});
  }
}

const isDirectExecution =
  typeof process !== 'undefined' &&
  Boolean(process.argv[1]) &&
  resolve(process.argv[1]!) === resolve(fileURLToPath(import.meta.url));

if (isDirectExecution) {
  main().catch((err) => {
    console.error('[migrate][FATAL]', err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
