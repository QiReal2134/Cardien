#!/usr/bin/env node
/**
 * Cardien 本地一键自检脚本（typecheck + test + build）
 *
 * 用法：
 *   npm run check             # 完整检查：typecheck + test + build
 *   npm run check -- --quick  # 快速检查：typecheck + test（跳过 build）
 */

import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runChecks } from './run-checks.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const args = new Set(process.argv.slice(2));

if (args.has('--help') || args.has('-h')) {
  console.log(
    [
      '用法: node scripts/check.mjs [选项]',
      '',
      '选项:',
      '  --quick        跳过前端 build，仅执行 typecheck 与 test',
      '  --no-test      跳过 vitest 测试',
      '  --no-build     跳过前端 build',
      '  --serial       串行执行各阶段',
      '  -h, --help     显示此帮助信息',
    ].join('\n'),
  );
  process.exit(0);
}

process.exitCode = await runChecks({
  cwd: ROOT,
  test: !args.has('--no-test'),
  build: !args.has('--quick') && !args.has('--no-build'),
  serial: args.has('--serial'),
});
