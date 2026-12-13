import { spawn } from 'node:child_process';
import { availableParallelism } from 'node:os';
import { join } from 'node:path';

function runStep(cwd, { name, bin, args }) {
  console.log(`\n==> [check] Running ${name}...`);
  const start = performance.now();
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [join(cwd, 'node_modules', bin), ...args], {
      cwd,
      stdio: 'inherit',
    });
    child.on('error', (error) => console.error(`[check] ${name}: ${error.message}`));
    child.once('close', (code, signal) => {
      const seconds = ((performance.now() - start) / 1000).toFixed(2);
      console.log(`[check] ${name}: ${code === 0 ? 'OK' : `FAILED (${signal ?? code})`} · ${seconds}s`);
      resolve(code ?? 1);
    });
  });
}

export async function runChecks({ cwd, test = true, build = true, serial = false }) {
  // 为 vue-tsc、Vite 和系统预留资源；多个 PGlite 测试进程同时启动时内存开销较大。
  const cores = availableParallelism();
  const memoryGiB = Math.floor(process.availableMemory() / 2 ** 30);
  const parallel = !serial && cores >= 4 && memoryGiB >= 5 && (test || build);
  const cpuBudget = cores - (parallel ? 2 : 1);
  const memoryBudget = memoryGiB - (parallel ? 3 : 1);
  const workers = Math.max(1, Math.min(12, cpuBudget, memoryBudget));
  const steps = [{ name: 'typecheck', bin: 'vue-tsc/bin/vue-tsc.js', args: ['--noEmit'] }];
  if (test) {
    steps.push({
      name: 'test',
      bin: 'vitest/vitest.mjs',
      args: ['run', '--minWorkers=1', `--maxWorkers=${workers}`],
    });
  }
  if (build) {
    steps.push({
      name: 'build',
      bin: 'vite/bin/vite.js',
      args: ['build', '--config', 'web/vite.config.ts', 'web'],
    });
  }

  const start = performance.now();
  const names = steps.map((s) => s.name).join(', ');
  const limit = test ? `（Vitest ≤ ${workers} workers）` : '';
  console.log(`[check] ${parallel ? '并行' : '串行'}：${names}${limit}`);
  let status = 0;
  if (parallel) {
    // 失败也等到所有子进程退出，避免清理 worktree 时还有构建或测试在写入。
    const codes = await Promise.all(steps.map((step) => runStep(cwd, step)));
    status = codes.find((code) => code !== 0) ?? 0;
  } else {
    for (const step of steps) {
      status = await runStep(cwd, step);
      if (status !== 0) break;
    }
  }
  console.log(`[check] ${status === 0 ? '全部通过' : '检查失败'}，总耗时 ${((performance.now() - start) / 1000).toFixed(2)}s`);
  return status;
}
