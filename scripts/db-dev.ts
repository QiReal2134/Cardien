#!/usr/bin/env tsx
/**
 * Cardien 本地开发数据库辅助工具（seed / reset）
 *
 * 用法：
 *   npm run db:seed               # 为当前开发库填充演示数据（已初始化则幂等跳过）
 *   npm run db:reset              # 清空本地 .pglite-data 并重新初始化空库 schema
 *   npm run db:reset -- --seed    # 清空本地 .pglite-data 后重新初始化并填充演示数据
 */

import { existsSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, isAbsolute, join, parse, relative, resolve } from 'node:path';
import { createPgDb, createPgliteDb, type DbHandle } from '../server/db/client.js';
import { ensureSeeded } from '../server/db/seed.js';
import { loadLocalEnvFiles, parseEnv, type RawEnvInput } from '../server/env.js';

async function openDevDb(databaseUrl: string, pgliteDir: string): Promise<DbHandle> {
  if (databaseUrl) {
    return createPgDb(databaseUrl, { max: 2 });
  }
  return createPgliteDb({
    dataDir: pgliteDir,
    applySchema: true,
  });
}

const seedSummary = '已填充本地演示数据。演示账号：admin、lin_stu、zhou_stu。';

async function runSeedCommand(databaseUrl: string, pgliteDir: string): Promise<void> {
  const handle = await openDevDb(databaseUrl, pgliteDir);
  try {
    const seeded = await ensureSeeded(handle.db, { force: true, env: process.env });
    if (seeded) {
      console.info(`[db:seed] ${seedSummary} (driver=${handle.driver})`);
    } else {
      console.info(`[db:seed] 站点已初始化，跳过演示数据填充 (driver=${handle.driver})。`);
    }
  } finally {
    await handle.close();
  }
}

function assertSafePgliteResetDir(resolvedDir: string, cwd: string): void {
  const root = parse(resolvedDir).root;
  if (resolvedDir === root) {
    throw new Error(`拒绝删除文件系统根目录: ${resolvedDir}`);
  }
  const relFromDirToCwd = relative(resolvedDir, cwd);
  if (relFromDirToCwd === '' || (!relFromDirToCwd.startsWith('..') && !isAbsolute(relFromDirToCwd))) {
    throw new Error(`拒绝删除当前工作目录或其父目录: ${resolvedDir}`);
  }
  const home = homedir();
  if (home && resolvedDir === resolve(home)) {
    throw new Error(`拒绝删除用户主目录: ${resolvedDir}`);
  }
  if (existsSync(join(resolvedDir, '.git')) || existsSync(join(resolvedDir, 'package.json'))) {
    throw new Error(`目标目录疑似项目仓库，已拒绝删除: ${resolvedDir}`);
  }
  const looksLikePglite =
    /pglite/i.test(basename(resolvedDir)) || existsSync(join(resolvedDir, 'PG_VERSION'));
  if (!looksLikePglite) {
    throw new Error(
      `目标目录名不含 pglite 且缺少 PG_VERSION 标记，为防误删已拒绝重置: ${resolvedDir}`,
    );
  }
}

async function runResetCommand(databaseUrl: string, pgliteDir: string, withSeed: boolean): Promise<void> {
  if (databaseUrl) {
    console.error('[db:reset] 当前已配置 DATABASE_URL（PostgreSQL），为避免误删外部数据库已拒绝重置。');
    console.error('[db:reset] 如需重置本地 PGlite，请先取消 DATABASE_URL 环境变量。');
    process.exit(1);
  }

  const resolvedDir = resolve(process.cwd(), pgliteDir);
  if (existsSync(resolvedDir)) {
    assertSafePgliteResetDir(resolvedDir, resolve(process.cwd()));
    rmSync(resolvedDir, { recursive: true, force: true });
    console.info(`[db:reset] 已删除本地 PGlite 数据目录: ${pgliteDir}`);
  } else {
    assertSafePgliteResetDir(resolvedDir, resolve(process.cwd()));
    console.info(`[db:reset] 本地 PGlite 数据目录不存在，将直接初始化: ${pgliteDir}`);
  }

  const handle = await createPgliteDb({
    dataDir: pgliteDir,
    applySchema: true,
  });
  try {
    console.info('[db:reset] 已重新初始化 PGlite schema。');
    if (withSeed) {
      await ensureSeeded(handle.db, { force: true, env: process.env });
      console.info(`[db:reset] ${seedSummary}`);
    }
  } finally {
    await handle.close();
  }
}

async function main(): Promise<void> {
  loadLocalEnvFiles();
  const env = parseEnv(process.env as RawEnvInput);
  if (env.NODE_ENV === 'production') {
    console.error('[db-dev] 禁止在 NODE_ENV=production 下执行开发数据库脚本。');
    process.exit(1);
  }

  const args = process.argv.slice(2);
  const command = args.find((a) => !a.startsWith('-'));
  const withSeed = args.includes('--seed');
  const pgliteDir = process.env.PGLITE_DATA_DIR || './.pglite-data';

  if (command === 'seed') {
    await runSeedCommand(env.DATABASE_URL, pgliteDir);
    return;
  }
  if (command === 'reset') {
    await runResetCommand(env.DATABASE_URL, pgliteDir, withSeed);
    return;
  }

  console.log(
    [
      '用法: tsx scripts/db-dev.ts <seed|reset> [--seed]',
      '',
      '命令:',
      '  seed            填充本地演示数据（已初始化则幂等跳过）',
      '  reset [--seed]  清空本地 .pglite-data 并重建 schema（可选 --seed）',
    ].join('\n'),
  );
  if (command) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error('[db-dev] 执行失败:', err instanceof Error ? err.message : String(err));
  process.exit(1);
});
