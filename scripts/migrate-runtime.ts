/* ==========================================================================
   Cardien · 生产环境数据库迁移（运行时，不依赖 drizzle-kit）
   --------------------------------------------------------------------------
   为什么需要这个脚本：
     `npm ci --omit=dev` 之后 node_modules 里没有 drizzle-kit（devDependency），
     因此 `npm run db:migrate`（= drizzle-kit migrate）在生产服务器上必然失败。
     而 `server/db/client.ts` 的 `applyInitialSchemaToPg()` 会把【全部】迁移 SQL
     无条件重放一遍——`0007_custom_titles_and_handle.sql` 的存量回填循环不是
     幂等的（会把用户已改过的 @handle 覆盖回昵称衍生值），因此不能用于增量更新。

   本脚本改用 drizzle-orm 运行时自带的 `migrate()`：
     - drizzle-orm / postgres / tsx 均在 `dependencies`，`--omit=dev` 后依然可用；
     - 严格按 `drizzle/meta/_journal.json` 的 entries 顺序执行；
     - 以 `drizzle.__drizzle_migrations`（id / hash / created_at）记录已应用项，
       仅当 `created_at < journal.when` 时才应用，与 `drizzle-kit migrate` 写入的
       记录格式完全一致，可无缝接管既有生产库（不会重放历史迁移）；
     - 每个迁移在单事务内执行，失败自动回滚。

   用法：
     npx tsx scripts/migrate-runtime.ts
     （DATABASE_URL 由调用方从 /etc/cardien/api.env 导出，或直接传 --pg <url>）
   ========================================================================== */

import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { drizzle } from 'drizzle-orm/postgres-js';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import { parseEnv, type RawEnvInput } from '../server/env.js';
import { createPgDb } from '../server/db/client.js';
import { schema } from '../server/db/schema.js';

function resolveMigrationsFolder(): string {
  const currentDir = dirname(fileURLToPath(import.meta.url));
  return resolve(currentDir, '../drizzle');
}

function readDatabaseUrlArg(argv: string[]): string | null {
  const idx = argv.indexOf('--pg');
  if (idx >= 0 && argv[idx + 1]) return argv[idx + 1].trim();
  return null;
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const explicitUrl = readDatabaseUrlArg(argv);
  const databaseUrl = explicitUrl || parseEnv(process.env as RawEnvInput).DATABASE_URL;

  if (!databaseUrl) {
    console.error(
      '[migrate][FATAL] 未配置 DATABASE_URL。请在 /etc/cardien/api.env 中配置，或传入 --pg <url>。'
    );
    process.exit(1);
  }

  const folder = resolveMigrationsFolder();
  const handle = createPgDb(databaseUrl, { max: 1, idleTimeoutSec: 5, connectTimeoutSec: 15 });

  try {
    console.info(`[migrate] 应用迁移（journal 顺序）：${folder}`);
    /* migrate() 的签名要求具体的 PostgresJsDatabase，createPgDb 返回的是抽象
       DbClient（PgDatabase），因此这里用同一底层 postgres.js 客户端再建一个实例。
       复用同一连接池，避免额外连接开销。 */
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

main().catch((err) => {
  console.error('[migrate][FATAL]', err instanceof Error ? err.message : String(err));
  process.exit(1);
});
