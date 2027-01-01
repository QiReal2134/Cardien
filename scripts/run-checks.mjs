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

function runStep(cwd, label, { name, pkg, binName, fallbackBin, args, env }) {
  console.log(`\n==> ${label} Running ${name}...`);
  const start = performance.now();
  const binPath = resolvePackageBin(cwd, pkg, binName, fallbackBin);
  return new Promise((finish) => {
    const child = spawn(process.execPath, [binPath, ...args], {
      cwd,
      stdio: 'inherit',
      ...(env ? { env: { ...process.env, ...env } } : {}),
    });
    child.on('error', (error) => console.error(`${label} ${name}: ${error.message}`));
    child.once('close', (code, signal) => {
      const seconds = ((performance.now() - start) / 1000).toFixed(2);
      console.log(`${label} ${name}: ${code === 0 ? 'OK' : `FAILED (${signal ?? code})`} · ${seconds}s`);
      finish(code ?? 1);
    });
  });
}

// Reserve 6 GiB for two typechecks, two Vite builds and the host. The small
// boundary suite only needs one worker. Two full suites need extra headroom
// because both can initialize many PGlite instances simultaneously.
export function pairBudget(serial, fullCoreTests) {
  const cpu = availableParallelism() - 4;
  const memoryGiB = process.availableMemory() / 2 ** 30;
  if (serial || cpu < 2 || memoryGiB < 8) return { parallel: false };
  const memory = Math.floor((memoryGiB - 6) / (fullCoreTests ? 0.75 : 0.5));
  const total = Math.min(15, cpu, memory);
  const core = fullCoreTests ? Math.floor(total / 2) : 1;
  return { parallel: true, core, combo: total - core };
}

// A synchronous spawn error can reject a step while its siblings are still
// writing to the worktree. Drain both levels before releasing any checkout.
async function runParallel(tasks) {
  const results = await Promise.allSettled(tasks.map(async (task) => task()));
  const failure = results.find((result) => result.status === 'rejected');
  if (failure) throw failure.reason;
  return results.map((result) => result.value);
}

export async function runPair(parallel, first, second) {
  if (parallel) return runParallel([first, second]);
  const result = await first();
  if (result !== 0 && !result?.ok) return [result];
  return [result, await second()];
}

export async function runChecks({
  cwd,
  test = true,
  build = true,
  serial = false,
  testFiles = [],
  maxWorkers: maxWorkersOverride,
  variant,
}) {
  const label = variant ? `[check:${variant}]` : '[check]';
  const cores = availableParallelism();
  const memoryGiB = Math.floor(process.availableMemory() / 2 ** 30);
  const parallel = !serial && cores >= 4 && memoryGiB >= 5 && (test || build);
  const cpuBudget = cores - (parallel ? 2 : 1);
  const memoryBudget = memoryGiB - (parallel ? 3 : 1);
  const autoWorkers = Math.max(1, Math.min(15, cpuBudget, memoryBudget));
  // A busy host can lower the Vitest limit for check and release without changing timeouts.
  const cap = Number(process.env.CARDIEN_MAX_WORKERS);
  const workers = Math.max(1, Math.min(autoWorkers, maxWorkersOverride ?? Infinity,
    Number.isSafeInteger(cap) && cap > 0 ? cap : Infinity));
  const uvPool = String(Math.max(4, Math.min(16, cores)));
  // Relative paths in tsbuildinfo stay valid across disposable checkouts. Each
  // variant needs its own file because both worktrees can share node_modules.
  const typeArgs = ['--noEmit'];
  if (variant) typeArgs.push('--incremental', '--tsBuildInfoFile', `node_modules/.cache/cardien/release-${variant}.tsbuildinfo`);
  const steps = [
    { name: 'typecheck', pkg: 'vue-tsc', binName: 'vue-tsc', fallbackBin: 'vue-tsc/bin/vue-tsc.js', args: typeArgs },
  ];
  if (test) {
    steps.push({
      name: 'test',
      pkg: 'vitest',
      binName: 'vitest',
      fallbackBin: 'vitest/vitest.mjs',
      args: ['run', '--pool=threads', '--minWorkers=1', `--maxWorkers=${workers}`, ...testFiles],
      env: {
        CARDIEN_SHARE_SNAPSHOT: testFiles.length ? '0' : '1',
        UV_THREADPOOL_SIZE: process.env.UV_THREADPOOL_SIZE || uvPool,
        // Reuse compiled dependencies across Vitest threads. Keep compiler and bundler caches separate.
        NODE_COMPILE_CACHE: process.env.NODE_COMPILE_CACHE ?? join(cwd, 'node_modules/.cache/cardien/node'),
      },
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
  console.log(`${label} ${parallel ? '并行' : '串行'}：${names}${limit}`);
  let status = 0;
  if (parallel) {
    const codes = await runParallel(steps.map((step) => () => runStep(cwd, label, step)));
    status = codes.find((code) => code !== 0) ?? 0;
  } else {
    for (const step of steps) {
      status = await runStep(cwd, label, step);
      if (status !== 0) break;
    }
  }
  console.log(`${label} ${status === 0 ? '全部通过' : '检查失败'}，总耗时 ${((performance.now() - start) / 1000).toFixed(2)}s`);
  return status;
}
