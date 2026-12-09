#!/usr/bin/env node
/**
 * Cardien 本地一键自检脚本（typecheck + test + build）
 *
 * 用法：
 *   npm run check             # 完整检查：typecheck -> test -> build
 *   npm run check -- --quick  # 快速检查：typecheck -> test（跳过 build）
 */

import { spawnSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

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
      '  -h, --help     显示此帮助信息',
    ].join('\n'),
  );
  process.exit(0);
}

const steps = [
  {
    name: 'typecheck',
    bin: resolve(ROOT, 'node_modules/typescript/bin/tsc'),
    args: ['--noEmit'],
  },
];

if (!args.has('--no-test')) {
  steps.push({
    name: 'test',
    bin: resolve(ROOT, 'node_modules/vitest/vitest.mjs'),
    args: ['run'],
  });
}

if (!args.has('--quick') && !args.has('--no-build')) {
  steps.push({
    name: 'build',
    bin: resolve(ROOT, 'node_modules/vite/bin/vite.js'),
    args: ['build', '--config', 'web/vite.config.ts', 'web'],
  });
}

const summary = [];
for (const step of steps) {
  console.log(`\n==> [check] Running ${step.name}...`);
  const startedAt = performance.now();
  const res = spawnSync(process.execPath, [step.bin, ...step.args], {
    cwd: ROOT,
    stdio: 'inherit',
  });
  const sec = ((performance.now() - startedAt) / 1000).toFixed(2);
  const ok = res.status === 0;
  summary.push({ name: step.name, ok, sec });
  if (!ok) {
    console.error(`\n[check] Failed at "${step.name}" (${sec}s)`);
    process.exit(res.status ?? 1);
  }
}

console.log('\n==> [check] All checks passed:');
for (const item of summary) {
  console.log(`  ✓ ${item.name.padEnd(10)} ${item.sec}s`);
}
