import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { join } from 'node:path';

function resolvePackageBin(cwd, pkgName, binName, fallbackRelPath) {
  const pkgJsonPath = join(cwd, 'node_modules', pkgName, 'package.json');
  if (existsSync(pkgJsonPath)) {
    try {
      const pkg = JSON.parse(readFileSync(pkgJsonPath, 'utf8'));
      const rawBin = typeof pkg.bin === 'string' ? pkg.bin : pkg.bin?.[binName];
      if (typeof rawBin === 'string' && rawBin.trim()) {
        return join(cwd, 'node_modules', pkgName, rawBin);
      }
    } catch {
      /* 回退到默认路径 */
    }
  }
  return join(cwd, 'node_modules', fallbackRelPath);
}

function runStep(cwd, { name, pkg, binName, fallbackBin, args }) {
  console.log(`\n==> [check] Running ${name}...`);
  const start = performance.now();
  const binPath = resolvePackageBin(cwd, pkg, binName, fallbackBin);
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [binPath, ...args], {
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

export async function runChecks({ cwd, test = true, build = true, serial = false, testFiles = [] }) {
  // 为 vue-tsc、Vite 和系统预留资源；多个 PGlite WASM 测试进程同时启动时会争抢 CPU 缓存，
  // 实测 16 核机器上 11 workers 总 CPU 耗时反而飙升近 4 倍，上限收紧到 6 更稳更快。
  const cores = availableParallelism();
  const memoryGiB = Math.floor(process.availableMemory() / 2 ** 30);
  const parallel = !serial && cores >= 4 && memoryGiB >= 5 && (test || build);
  const cpuBudget = cores - (parallel ? 2 : 1);
  const memoryBudget = memoryGiB - (parallel ? 3 : 1);
  const workers = Math.max(1, Math.min(6, cpuBudget, memoryBudget));
  const steps = [
    { name: 'typecheck', pkg: 'vue-tsc', binName: 'vue-tsc', fallbackBin: 'vue-tsc/bin/vue-tsc.js', args: ['--noEmit'] },
  ];
  if (test) {
    steps.push({
      name: 'test',
      pkg: 'vitest',
      binName: 'vitest',
      fallbackBin: 'vitest/vitest.mjs',
      args: ['run', '--minWorkers=1', `--maxWorkers=${workers}`, ...testFiles],
    });
  }
  if (build) {
    steps.push({
      name: 'build',
      pkg: 'vite',
      binName: 'vite',
      fallbackBin: 'vite/bin/vite.js',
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
