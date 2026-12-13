#!/usr/bin/env node
/**
 * Cardien 一键发布脚本
 *
 * 用法：
 *   node scripts/release.mjs --version 2.10.0            # 完整发布（含提交、打 tag、推送、创建 Release）
 *   node scripts/release.mjs --version 2.10.0 --dry-run  # 只做校验 + 构建 + 打包自检，不提交不发布
 *   node scripts/release.mjs --version 2.10.0 --no-publish  # 提交并推送，但不创建 GitHub Release
 *
 * 选项：
 *   --version <v>     目标版本号（语义化，可带 v 前缀）。省略则使用 package.json 当前版本。
 *   --dry-run         只执行校验/构建/打包/自检，不改 git、不发布。
 *   --clean-build     在临时 git worktree（HEAD 的干净检出）里装依赖、类型检查、测试、构建，
 *                     保证产物与 tag 指向的提交完全一致，不受工作区未提交改动影响。
 *   --no-publish      跳过 gh release create。
 *   --keep-artifacts  发布后保留根目录临时产物（.tar.gz 与 .sha256），默认自动清理。
 *   --serial          串行执行类型检查、测试及构建，默认按可用资源并行。
 *   --skip-tests      跳过 vitest（不推荐）。
 *   --allow-dirty     允许工作区有未提交改动（仅在配合 --clean-build 时安全）。
 *   --notes <file>    自定义 Release 说明文件；省略则按 git log 自动生成。
 *   --repo <owner/name>  GitHub 仓库（默认 QiReal2134/Cardien）。
 *
 * 铁律（见 RELEASE.md）：编译只在本地完成，服务器只解压产物。
 */

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { runChecks } from './run-checks.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SEMVER_RE = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/;
const ASSET_TEMPLATE = (version) => `cardien-core-web-dist-v${version}.tar.gz`;
const MIN_TAR_BYTES = 200 * 1024;
const MAX_TAR_BYTES = 12 * 1024 * 1024;

function parseArgs(argv) {
  const opts = {
    version: null,
    dryRun: false,
    cleanBuild: false,
    publish: true,
    keepArtifacts: false,
    serial: false,
    skipTests: false,
    allowDirty: false,
    notes: null,
    repo: 'QiReal2134/Cardien',
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--version') opts.version = argv[++i] ?? null;
    else if (arg === '--dry-run') opts.dryRun = true;
    else if (arg === '--clean-build') opts.cleanBuild = true;
    else if (arg === '--no-publish') opts.publish = false;
    else if (arg === '--keep-artifacts') opts.keepArtifacts = true;
    else if (arg === '--serial') opts.serial = true;
    else if (arg === '--skip-tests') opts.skipTests = true;
    else if (arg === '--allow-dirty') opts.allowDirty = true;
    else if (arg === '--notes') opts.notes = argv[++i] ?? null;
    else if (arg === '--repo') opts.repo = argv[++i] ?? opts.repo;
    else die(`未知参数：${arg}`);
  }
  return opts;
}

function die(message) {
  console.error(`\n[release][FATAL] ${message}`);
  process.exit(1);
}

function step(title) {
  console.log(`\n=== ${title} ===`);
}

const IS_WIN = process.platform === 'win32';

// Windows 下仅 npm 为 .cmd 批处理垫片，需要经由 shell 执行；git/node/tar/gh 均为原生可执行文件，
// 直接 shell:false 传参可彻底避免 cmd.exe 对双引号与元字符的二次解析风险。
function quoteCmdArg(arg) {
  const s = String(arg);
  if (/["\r\n\0]/.test(s)) {
    die(`Windows shell 参数包含非法字符（双引号/换行）：${s}`);
  }
  return /[\s^&|<>()%!]/.test(s) ? `"${s}"` : s;
}

function run(cmd, args, { capture = false, allowFail = false, cwd = ROOT } = {}) {
  const useShell = IS_WIN && cmd === 'npm';
  const finalArgs = useShell ? args.map(quoteCmdArg) : args.map(String);
  const res = spawnSync(cmd, finalArgs, {
    cwd,
    encoding: 'utf8',
    shell: useShell,
    maxBuffer: 64 * 1024 * 1024,
    stdio: capture ? ['ignore', 'pipe', 'pipe'] : 'inherit',
  });
  if (res.error) {
    if (allowFail) return { ok: false, stdout: '', stderr: String(res.error) };
    die(`执行失败：${cmd} ${args.join(' ')} → ${res.error.message}`);
  }
  const ok = res.status === 0;
  if (!ok && !allowFail) {
    if (capture) {
      console.error(res.stdout || '');
      console.error(res.stderr || '');
    }
    die(`命令退出码 ${res.status}：${cmd} ${args.join(' ')}`);
  }
  return { ok, stdout: res.stdout ?? '', stderr: res.stderr ?? '', status: res.status };
}

function requireCmd(cmd) {
  const res = run(cmd, ['--version'], { capture: true, allowFail: true });
  if (!res.ok) die(`缺少必需命令：${cmd}`);
}

function readPkg() {
  return JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
}

function git(args, opts = {}) {
  return run('git', args, { capture: true, ...opts });
}

function normalizeVersion(raw) {
  const m = SEMVER_RE.exec(String(raw || '').trim());
  if (!m) die(`非法版本号：${raw}`);
  return { version: `${m[1]}.${m[2]}.${m[3]}${m[4] ? `-${m[4]}` : ''}`, tag: `v${m[1]}.${m[2]}.${m[3]}${m[4] ? `-${m[4]}` : ''}` };
}

function compareSemver(a, b) {
  const pa = SEMVER_RE.exec(a);
  const pb = SEMVER_RE.exec(b);
  for (let i = 1; i <= 3; i += 1) {
    const d = Number(pa[i]) - Number(pb[i]);
    if (d !== 0) return d > 0 ? 1 : -1;
  }
  if (pa[4] && !pb[4]) return -1;
  if (!pa[4] && pb[4]) return 1;
  if (!pa[4] && !pb[4]) return 0;

  const idsA = pa[4].split('.');
  const idsB = pb[4].split('.');
  const len = Math.min(idsA.length, idsB.length);
  for (let i = 0; i < len; i += 1) {
    if (idsA[i] === idsB[i]) continue;
    const numA = /^\d+$/.test(idsA[i]);
    const numB = /^\d+$/.test(idsB[i]);
    if (numA && numB) return Number(idsA[i]) < Number(idsB[i]) ? -1 : 1;
    if (numA !== numB) return numA ? -1 : 1;
    return idsA[i] < idsB[i] ? -1 : 1;
  }
  if (idsA.length === idsB.length) return 0;
  return idsA.length < idsB.length ? -1 : 1;
}

function sha256File(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

function verifyTarball(tarName, cwd) {
  const problems = [];
  const listing = run('tar', ['-tvzf', tarName], { capture: true, allowFail: true, cwd });
  if (!listing.ok) die('产物不是有效的 tar.gz');

  for (const line of listing.stdout.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const type = line.trim()[0];
    if (type !== '-' && type !== 'd') problems.push(`存在非普通文件/目录条目：${line.trim()}`);
  }

  const entries = run('tar', ['-tzf', tarName], { capture: true, cwd });
  const names = entries.stdout.split(/\r?\n/).filter(Boolean);
  let indexHtml = 0;
  let assets = 0;
  for (const entry of names) {
    if (entry.includes('\\')) problems.push(`条目含反斜杠（zip 打包痕迹）：${entry}`);
    if (entry.startsWith('/')) problems.push(`条目为绝对路径：${entry}`);
    if (entry === '..' || entry.startsWith('../') || entry.includes('/../')) problems.push(`条目路径穿越：${entry}`);
    if (entry !== 'dist' && !entry.startsWith('dist/')) problems.push(`条目超出 dist/ 范围：${entry}`);
    if (entry === 'dist/index.html') indexHtml += 1;
    if (entry.startsWith('dist/assets/')) assets += 1;
  }
  if (indexHtml !== 1) problems.push(`dist/index.html 应恰好出现 1 次，实际 ${indexHtml} 次`);
  if (assets === 0) problems.push('缺少 dist/assets/ 目录');

  const size = statSync(join(cwd, tarName)).size;
  if (size < MIN_TAR_BYTES || size > MAX_TAR_BYTES) {
    problems.push(`产物体积异常：${size} B（期望 ${MIN_TAR_BYTES}~${MAX_TAR_BYTES} B）`);
  }

  if (problems.length > 0) {
    for (const p of problems) console.error(`  - ${p}`);
    die(`产物自检未通过（共 ${problems.length} 项）`);
  }
  console.log(`  条目 ${names.length} 个，assets ${assets} 个，体积 ${(size / 1024).toFixed(1)} KB`);
  return { entries: names.length, assets, size };
}

function buildNotes(version, tag, lastTag, notesFile) {
  if (notesFile) {
    if (!existsSync(notesFile)) die(`--notes 指定的文件不存在：${notesFile}`);
    return readFileSync(notesFile, 'utf8');
  }
  const range = lastTag ? `${lastTag}..HEAD` : 'HEAD';
  const log = git(['log', '--pretty=format:%s', range], { allowFail: true });
  const subjects = (log.stdout || '')
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);
  const lines = [
    `## Cardien v${version}`,
    '',
    lastTag ? `自 ${lastTag} 以来的变更：` : '本次发布变更：',
    '',
    ...(subjects.length > 0 ? subjects.map((s) => `- ${s}`) : ['- （无新增提交）']),
    '',
    '### 部署说明',
    '',
    '- 服务器端执行 `deploy/update.sh`（后台「立即更新」或 `sudo -u cardien /var/www/cardien/deploy/update.sh`）。',
    '- 步骤清单 `deploy/update-steps.json` 中的 `requiresRoot` 步骤需人工以 root 执行，详见更新日志中的 `[MANUAL]` 行。',
    '',
    '### 产物校验',
    '',
    `- \`${ASSET_TEMPLATE(version)}\` 与 \`.sha256\` 必须成对使用。`,
  ];
  return `${lines.join('\n')}\n`;
}

let activeWorktree = null;

// die() 走 process.exit()，不会执行 finally；这里用 exit 事件兜底清理临时 worktree
process.on('exit', () => {
  if (!activeWorktree) return;
  const opts = { cwd: ROOT, shell: IS_WIN };
  const target = IS_WIN ? `"${activeWorktree.replace(/"/g, '')}"` : activeWorktree;
  try {
    spawnSync('git', ['worktree', 'remove', '--force', target], opts);
    spawnSync('git', ['worktree', 'prune'], opts);
  } catch {
    /* 清理失败不阻断退出 */
  }
});

function createCleanWorktree() {
  const dir = join(tmpdir(), `cardien-release-wt-${process.pid}-${Date.now()}`);
  const res = git(['worktree', 'add', '--detach', dir, 'HEAD'], { allowFail: true });
  if (!res.ok) {
    console.error(res.stderr || '');
    die(`无法创建干净 worktree：${dir}`);
  }
  activeWorktree = dir;
  return dir;
}

function removeCleanWorktree(dir) {
  if (!dir) return;
  const res = git(['worktree', 'remove', '--force', dir], { allowFail: true });
  if (!res.ok) {
    console.error(res.stderr || '');
    console.error(`[release][WARN] worktree 清理失败，请手动执行：git worktree remove --force ${dir}`);
  }
  git(['worktree', 'prune'], { allowFail: true });
  activeWorktree = null;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const pkg = opts.cleanBuild ? JSON.parse(git(['show', 'HEAD:package.json']).stdout) : readPkg();
  const current = normalizeVersion(pkg.version);
  const target = opts.version ? normalizeVersion(opts.version) : current;

  console.log(`[release] 仓库：${ROOT}`);
  console.log(`[release] 当前版本：${current.version} → 目标版本：${target.version}`);
  console.log(`[release] 模式：${opts.dryRun ? 'dry-run（不提交不发布）' : opts.publish ? '完整发布' : '提交并推送（不创建 Release）'}`);
  console.log(`[release] 构建方式：${opts.cleanBuild ? '干净 worktree（HEAD 检出）' : '当前工作区'}`);

  step('环境与前置检查');
  requireCmd('git');
  if (opts.cleanBuild) requireCmd('npm');
  requireCmd('tar');
  if (opts.publish && !opts.dryRun) requireCmd('gh');

  const branch = git(['rev-parse', '--abbrev-ref', 'HEAD']).stdout.trim();
  if (branch !== 'main') die(`当前分支为 ${branch}，发布只在 main 上进行`);

  const dirty = git(['status', '--porcelain']).stdout.trim();
  if (dirty && !opts.allowDirty && !opts.cleanBuild) {
    console.error(dirty);
    die('工作区有未提交改动。请先提交，或使用 --clean-build（从 HEAD 干净检出构建，产物不受工作区影响）');
  }
  if (dirty && opts.cleanBuild) {
    console.log('[release] 工作区有未提交改动；--clean-build 将从 HEAD 干净检出构建，这些改动不会进入产物');
  } else if (dirty && opts.allowDirty) {
    console.log('[release][WARN] --allow-dirty：工作区改动会进入本次构建产物，但不会进入提交');
  }

  if (compareSemver(target.version, current.version) < 0) {
    die(`目标版本 ${target.version} 低于当前版本 ${current.version}`);
  }
  if (git(['rev-parse', '-q', '--verify', `refs/tags/${target.tag}`], { allowFail: true }).ok) {
    die(`本地已存在 tag ${target.tag}`);
  }
  const remoteTag = git(['ls-remote', '--tags', '--exit-code', 'origin', `refs/tags/${target.tag}`], { allowFail: true });
  if (remoteTag.ok && remoteTag.stdout.trim()) {
    const sha = remoteTag.stdout.trim().split(/\s+/)[0].slice(0, 7);
    die(`远端已存在 tag ${target.tag}（指向 ${sha}）。产物必须与 tag 指向的提交一致，请改用新的版本号`);
  }
  if (!remoteTag.ok && remoteTag.status !== 2 && !opts.dryRun) {
    die(`无法确认远端 tag 状态：${remoteTag.stderr.trim()}`);
  }

  const buildRoot = opts.cleanBuild ? createCleanWorktree() : ROOT;
  let tarPath = null;
  let shaPath = null;
  try {
    if (opts.cleanBuild) {
      step('干净 worktree 装依赖（npm ci）');
      console.log(`  worktree：${buildRoot}`);
      run('npm', ['ci', '--prefer-offline', '--no-audit', '--no-fund'], { cwd: buildRoot });
    }

    if (existsSync(join(buildRoot, 'GXSC-plugin'))) die('纯核心发布请使用干净检出；组合包按 RELEASE.md 分别构建');
    step('发布检查与前端构建');
    if (opts.skipTests) console.log('[release][WARN] 已按 --skip-tests 跳过测试');
    const status = await runChecks({ cwd: buildRoot, test: !opts.skipTests, serial: opts.serial });
    if (status !== 0) die('发布检查失败，未打包、未提交、未推送');
    if (!existsSync(join(buildRoot, 'web', 'dist', 'index.html'))) die('构建产物缺少 web/dist/index.html');

    step('打包产物 + SHA-256');
    const assetName = ASSET_TEMPLATE(target.version);
    tarPath = join(ROOT, assetName);
    shaPath = `${tarPath}.sha256`;
    // 注意：tar 参数一律用相对路径 + cwd。
    // Windows 下 GNU tar 会把 `C:\...` 当成 `host:file` 远程路径而报
    // "Cannot connect to C: resolve failed"。
    run('tar', ['-czf', assetName, '-C', 'web', 'dist'], { cwd: buildRoot });
    const digest = sha256File(join(buildRoot, assetName));
    writeFileSync(join(buildRoot, `${assetName}.sha256`), `${digest}  ${assetName}\n`, 'utf8');
    console.log(`  ${assetName}`);
    console.log(`  sha256 ${digest}`);

    step('产物自检（正斜杠 / dist 范围 / 无符号链接 / 体积）');
    verifyTarball(assetName, buildRoot);

    if (buildRoot !== ROOT) {
      rmSync(tarPath, { force: true });
      rmSync(shaPath, { force: true });
      copyFileSync(join(buildRoot, assetName), tarPath);
      copyFileSync(join(buildRoot, `${assetName}.sha256`), shaPath);
      console.log(`  已复制到仓库根目录：${tarPath}`);
    }

    if (opts.dryRun) {
      console.log('\n[release] dry-run 完成：未提交、未打 tag、未发布。');
      console.log(`[release] 产物已生成：${tarPath}`);
      return;
    }

    // ---- 校验/测试/构建全部通过后再提交版本号，避免失败时在 main 上留下 bump 提交 ----
    if (target.version !== current.version) {
      step('写入版本号并提交');
      // A clean build may coexist with unrelated staged work. Never include
      // that index in the release commit, or overwrite edited manifests.
      const files = ['package.json', 'package-lock.json'];
      if (git(['status', '--porcelain', '--', ...files]).stdout.trim()) {
        die('版本文件有本地修改，请先提交或另存 package.json 与 package-lock.json');
      }
      const pkg = readPkg();
      const lock = JSON.parse(readFileSync(join(ROOT, files[1]), 'utf8'));
      if (pkg.version !== current.version || !lock.packages?.['']) die('版本文件已变化或锁文件格式不兼容');
      pkg.version = lock.version = lock.packages[''].version = target.version;
      for (const [index, obj] of [pkg, lock].entries()) {
        writeFileSync(join(ROOT, files[index]), JSON.stringify(obj, null, 2) + '\n', 'utf8');
      }
      console.log(`  package.json / package-lock.json: ${current.version} → ${target.version}`);
      git(['commit', '--only', '-m', `chore(release): bump version to ${target.tag}`, '--', ...files]);
    }

    step('打 tag 并推送');
    git(['tag', '-a', target.tag, '-m', `Cardien ${target.tag}`]);
    git(['push', '--atomic', 'origin', 'refs/heads/main', `refs/tags/${target.tag}`]);
    console.log(`  已推送 main 与 ${target.tag}`);

    if (!opts.publish) {
      console.log('\n[release] --no-publish：已跳过 GitHub Release 创建。');
      return;
    }

    step('创建 GitHub Release 并上传产物');
    const lastTagRes = git(['describe', '--tags', '--abbrev=0', `${target.tag}^`], { allowFail: true });
    const lastTag = lastTagRes.ok ? lastTagRes.stdout.trim() : null;
    const notes = buildNotes(target.version, target.tag, lastTag, opts.notes);
    const notesPath = join(tmpdir(), `cardien-release-notes-${target.version}.md`);
    mkdirSync(tmpdir(), { recursive: true });
    writeFileSync(notesPath, notes, 'utf8');
    console.log(`  Release 说明：${notesPath}`);

    run('gh', [
      'release',
      'create',
      target.tag,
      '--repo',
      opts.repo,
      '--title',
      `Cardien ${target.tag}`,
      '--notes-file',
      notesPath,
      tarPath,
      shaPath,
    ]);

    step('发布后校验');
    const view = run('gh', ['release', 'view', target.tag, '--repo', opts.repo, '--json', 'assets,tagName'], { capture: true });
    const info = JSON.parse(view.stdout || '{}');
    const assetNames = (info.assets || []).map((a) => a.name);
    for (const expected of [assetName, `${assetName}.sha256`]) {
      if (!assetNames.includes(expected)) die(`Release 缺少资产：${expected}`);
    }
    console.log(`  ${info.tagName} 资产：${assetNames.join(', ')}`);
    if (!opts.keepArtifacts) {
      rmSync(tarPath, { force: true });
      rmSync(shaPath, { force: true });
      console.log(`  已清理临时产物：${assetName}、${assetName}.sha256`);
    }
    console.log(`\n[release] 发布完成：${target.tag}`);
    console.log(`[release] https://github.com/${opts.repo}/releases/tag/${target.tag}`);
  } finally {
    if (!opts.dryRun && opts.publish && !opts.keepArtifacts) {
      if (tarPath) rmSync(tarPath, { force: true });
      if (shaPath) rmSync(shaPath, { force: true });
    }
    if (opts.cleanBuild) removeCleanWorktree(buildRoot);
  }
}

await main();
