#!/usr/bin/env node
/**
 * Cardien 全栈本地开发启动器（并行启动 API + Web，支持 --debug / --seed）
 *
 * 用法：
 *   npm run dev                 # 同时启动 dev:api 与 dev:web
 *   npm run dev:debug           # 以 Node --inspect 模式启动 API + Web
 *   npm run dev -- --seed       # 启用 AUTO_SEED=true 并启动全栈
 *   npm run dev -- --api-only   # 仅启动 API
 *   npm run dev -- --web-only   # 仅启动 Web
 */

import { spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const USE_COLOR = process.stdout.isTTY && !process.env.NO_COLOR;

const COLOR = {
  reset: USE_COLOR ? '\x1b[0m' : '',
  cyan: USE_COLOR ? '\x1b[36m' : '',
  magenta: USE_COLOR ? '\x1b[35m' : '',
  green: USE_COLOR ? '\x1b[32m' : '',
  yellow: USE_COLOR ? '\x1b[33m' : '',
  red: USE_COLOR ? '\x1b[31m' : '',
};

function parseArgs(argv) {
  const opts = {
    debug: false,
    seed: false,
    apiOnly: false,
    webOnly: false,
    help: false,
  };
  for (const arg of argv) {
    if (arg === '--debug') opts.debug = true;
    else if (arg === '--seed') opts.seed = true;
    else if (arg === '--api-only') opts.apiOnly = true;
    else if (arg === '--web-only') opts.webOnly = true;
    else if (arg === '--help' || arg === '-h') opts.help = true;
  }
  return opts;
}

function pipePrefixed(stream, label, color, target) {
  let buffer = '';
  stream.on('data', (chunk) => {
    buffer += chunk.toString('utf8');
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop() ?? '';
    for (const line of lines) {
      target.write(`${color}[${label}]${COLOR.reset} ${line}\n`);
    }
  });
  stream.on('end', () => {
    if (buffer.length > 0) {
      target.write(`${color}[${label}]${COLOR.reset} ${buffer}\n`);
      buffer = '';
    }
  });
}

function terminateChild(child) {
  if (!child || child.killed || child.exitCode !== null) return;
  if (process.platform === 'win32' && child.pid) {
    spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
    return;
  }
  child.kill('SIGTERM');
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    console.log(
      [
        '用法: node scripts/dev.mjs [选项]',
        '',
        '选项:',
        '  --debug      为 API 进程启用 Node --inspect (127.0.0.1:9229)',
        '  --seed       设置 AUTO_SEED=true 自动填充本地演示数据',
        '  --api-only   仅启动后端 API 服务',
        '  --web-only   仅启动前端 Vite 服务',
        '  -h, --help   显示此帮助信息',
      ].join('\n'),
    );
    return;
  }

  const tsxCli = resolve(ROOT, 'node_modules/tsx/dist/cli.mjs');
  const viteCli = resolve(ROOT, 'node_modules/vite/bin/vite.js');

  const specs = [];
  if (!opts.webOnly) {
    if (!existsSync(tsxCli)) {
      console.error(`${COLOR.red}[dev]${COLOR.reset} 未找到 tsx，请先执行 npm install`);
      process.exit(1);
    }
    const apiArgs = [tsxCli, 'watch'];
    if (opts.debug) apiArgs.push('--inspect');
    apiArgs.push('server/local-dev.ts');
    specs.push({
      name: 'api',
      color: COLOR.cyan,
      args: apiArgs,
      env: {
        ...process.env,
        ...(opts.seed ? { AUTO_SEED: 'true' } : {}),
      },
    });
  }

  if (!opts.apiOnly) {
    if (!existsSync(viteCli)) {
      console.error(`${COLOR.red}[dev]${COLOR.reset} 未找到 vite，请先执行 npm install`);
      process.exit(1);
    }
    specs.push({
      name: 'web',
      color: COLOR.magenta,
      args: [viteCli, '--config', 'web/vite.config.ts', 'web'],
      env: { ...process.env },
    });
  }

  if (specs.length === 0) {
    console.error(`${COLOR.red}[dev]${COLOR.reset} --api-only 与 --web-only 不能同时指定`);
    process.exit(1);
  }

  const flags = [opts.debug ? 'debug(--inspect)' : null, opts.seed ? 'AUTO_SEED=true' : null]
    .filter(Boolean)
    .join(', ');
  console.log(
    `${COLOR.green}[dev]${COLOR.reset} Starting ${specs.map((s) => s.name).join(' + ')}${flags ? ` (${flags})` : ''}...`,
  );

  const children = [];
  let shuttingDown = false;

  const shutdown = (exitCode = 0) => {
    if (shuttingDown) return;
    shuttingDown = true;
    for (const child of children) {
      terminateChild(child);
    }
    setTimeout(() => process.exit(exitCode), 200).unref();
  };

  for (const spec of specs) {
    const child = spawn(process.execPath, spec.args, {
      cwd: ROOT,
      env: spec.env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    children.push(child);
    pipePrefixed(child.stdout, spec.name, spec.color, process.stdout);
    pipePrefixed(child.stderr, spec.name, spec.color, process.stderr);

    child.on('exit', (code, signal) => {
      if (shuttingDown) return;
      const reason = signal ? `signal ${signal}` : `code ${code ?? 0}`;
      const prefix = code && code !== 0 ? COLOR.red : COLOR.yellow;
      console.log(`${prefix}[dev]${COLOR.reset} ${spec.name} exited (${reason}), stopping all services...`);
      shutdown(code && code !== 0 ? code : 0);
    });
  }

  process.once('SIGINT', () => shutdown(0));
  process.once('SIGTERM', () => shutdown(0));
}

main();
