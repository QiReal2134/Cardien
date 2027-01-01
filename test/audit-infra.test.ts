import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';

const ROOT = process.cwd();
const DEPLOY_DIR = resolve(ROOT, 'deploy');

const { checkTarballEntries } = await vi.importActual<{
  checkTarballEntries: (names: string[]) => { problems: string[]; indexHtml: number; assets: number };
}>('../scripts/release.mjs');

const tempDirs: string[] = [];
async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterAll(async () => {
  await Promise.all(tempDirs.map((d) => rm(d, { recursive: true, force: true }).catch(() => {})));
});

function toBashPath(p: string): string {
  if (process.platform !== 'win32') return p;
  return p.replace(/\\/g, '/').replace(/^([A-Za-z]):/, (_, drive: string) => `/${drive.toLowerCase()}`);
}

function findRunnableBash(): string | null {
  const candidates =
    process.platform === 'win32'
      ? ['C:\\Program Files\\Git\\bin\\bash.exe', 'C:\\Program Files\\Git\\usr\\bin\\bash.exe']
      : ['bash'];
  for (const bin of candidates) {
    if (process.platform === 'win32' && !existsSync(bin)) continue;
    const probe = spawnSync(bin, ['-c', 'echo ok'], { encoding: 'utf8' });
    if (probe.status === 0 && probe.stdout.trim() === 'ok') return bin;
  }
  return null;
}

const RUNNABLE_BASH = findRunnableBash();

describe('audit-infra: INF-1..INF-12 regression suite', () => {
  it('INF-1: install-update-units.sh rejects symlinks on STATE_DIR and every path component and avoids root install -d -o', () => {
    const src = readFileSync(resolve(DEPLOY_DIR, 'install-update-units.sh'), 'utf8');
    expect(src).not.toMatch(/install\s+-d[^\n]*\$STATE_DIR/);
    expect(src).toContain('verify_no_symlink_components');
    expect(src).toContain('if [ -L "$cur" ]; then');
    expect(src).toContain('stat -c \'%F\' "$target"');
    expect(src).toContain('realpath -e "$target"');
    expect(src).toContain('chown -h "${owner}:${group}" "$target"');
    expect(src).toContain('mkdir -m "$mode" "$cur"');
  });

  it('INF-2: deploy/install-update-units.sh is 100755 in Git index and update.sh ignores fileMode-only diffs', () => {
    expect(existsSync(resolve(DEPLOY_DIR, 'install-update-units.sh'))).toBe(true);
    if (existsSync(resolve(ROOT, '.git'))) {
      const stage = spawnSync('git', ['ls-files', '--stage', 'deploy/install-update-units.sh'], {
        cwd: ROOT,
        encoding: 'utf8',
      });
      expect(stage.status, stage.stderr).toBe(0);
      expect(stage.stdout.trim()).toMatch(/^100755\s+[0-9a-f]+\s+0\s+deploy\/install-update-units\.sh$/);
    }

    const updateSh = readFileSync(resolve(DEPLOY_DIR, 'update.sh'), 'utf8');
    expect(updateSh).toContain(
      "git -c core.fileMode=false diff --quiet HEAD -- . ':!server/installed.ts' ':!shared/installed.ts' ':!web/src/installed.ts'",
    );
  });

  it('INF-3: update.sh downloads/verifies tarball & Game asset parity before mutating core, and uses offline/skip-if-unchanged npm ci on rollback', () => {
    const src = readFileSync(resolve(DEPLOY_DIR, 'update.sh'), 'utf8');

    const downloadIdx = src.indexOf('"$TMP_DIR/dist.tar.gz" "$ASSET_URL"');
    const shaVerifyIdx = src.indexOf('校验产物 SHA-256');
    const tarListIdx = src.indexOf('tar -tvzf "$TMP_DIR/dist.tar.gz"');
    const coreGameDiffIdx = src.indexOf('if [ "$COMPONENT" = core ] && [ -n "$GAME_VERSION" ]; then');
    const resetIdx = src.indexOf('git reset --hard "$TARGET_SHA"');
    const preStepsIdx = src.indexOf('run_update_steps "pre"');
    const npmCiIdx = src.indexOf('npm ci --omit=dev --no-audit --no-fund');

    expect(downloadIdx).toBeGreaterThan(0);
    expect(shaVerifyIdx).toBeGreaterThan(downloadIdx);
    expect(tarListIdx).toBeGreaterThan(shaVerifyIdx);
    expect(coreGameDiffIdx).toBeGreaterThan(tarListIdx);
    expect(resetIdx).toBeGreaterThan(coreGameDiffIdx);
    expect(preStepsIdx).toBeGreaterThan(resetIdx);
    expect(npmCiIdx).toBeGreaterThan(preStepsIdx);

    // Core version is derived from TAG_VERSION resolved prior to reset
    expect(src).toMatch(/if \[ "\$COMPONENT" = core \]; then\s+CORE_VERSION="\$TAG_VERSION"/);

    // Lockfile blob SHA comparison + rollback uses --prefer-offline and skips when unchanged
    expect(src).toContain('PREV_LOCK_BLOB="$(git rev-parse --verify "${PREV_SHA}:package-lock.json"');
    expect(src).toContain('TARGET_LOCK_BLOB="$(git rev-parse --verify "${TARGET_SHA}:package-lock.json"');
    expect(src).toContain('LOCKFILE_CHANGED=0');
    expect(src).toContain('if [ "$DEPS_INSTALLED" -eq 1 ] && [ "$LOCKFILE_CHANGED" -eq 0 ]; then');
    expect(src).toContain('npm --prefix "$APP_DIR" ci --omit=dev --prefer-offline --no-audit --no-fund');
  });

  it('INF-4: nginx-security-headers.conf sets media-src in CSP and documents IMG_CDN_ORIGIN/S3_PUBLIC_ORIGIN/S3_ENDPOINT', () => {
    const src = readFileSync(resolve(DEPLOY_DIR, 'nginx-security-headers.conf'), 'utf8');
    const cspMatch = src.match(/Content-Security-Policy\s+"([^"]+)"\s+always;/);
    expect(cspMatch).toBeTruthy();
    const csp = cspMatch![1];
    expect(csp).toContain("media-src 'self' https://<account_id>.r2.cloudflarestorage.com;");
    expect(src).toContain('IMG_CDN_ORIGIN');
    expect(src).toContain('S3_PUBLIC_ORIGIN');
    expect(src).toContain('S3_ENDPOINT');
    expect(src).toContain('media-src');
  });

  it('INF-5 & INF-11: nginx.conf disables proxy_buffering on local-private/local-public, raises local-put timeouts to 3600s, and scopes open_file_cache with errors off', () => {
    const raw = readFileSync(resolve(DEPLOY_DIR, 'nginx.conf'), 'utf8');
    const conf = raw.replace(/#.*$/gm, '');

    // INF-5
    const api = conf.match(/location\s+\/api\/\s*\{((?:[^{}]|\{[^{}]*\})*)\}/)?.[1] ?? '';
    const localPut = api.match(/location\s+\^~\s+\/api\/upload\/local-put\/\s*\{([^{}]*)\}/)?.[1] ?? '';
    const localPrivate = api.match(/location\s+\^~\s+\/api\/upload\/local-private\/\s*\{([^{}]*)\}/)?.[1] ?? '';
    const localPublic = api.match(/location\s+\^~\s+\/api\/upload\/local-public\/\s*\{([^{}]*)\}/)?.[1] ?? '';

    expect(localPut).toContain('client_body_timeout 3600s;');
    expect(localPut).toMatch(/proxy_send_timeout\s+3600s;/);
    expect(localPut).toMatch(/proxy_read_timeout\s+3600s;/);
    expect(localPut).toContain('proxy_request_buffering off;');
    expect(localPut).toContain('client_max_body_size 1g;');

    expect(localPrivate).toContain('proxy_buffering off;');
    expect(localPrivate).toContain('access_log off;');
    expect(localPrivate).toContain('proxy_pass http://cardien_api;');

    expect(localPublic).toContain('proxy_buffering off;');
    expect(localPublic).toContain('proxy_pass http://cardien_api;');

    // INF-11
    expect(conf).not.toMatch(/open_file_cache_errors\s+on\s*;/);
    const assetsBlock = conf.match(/location\s+\/assets\/\s*\{([^{}]*)\}/)?.[1] ?? '';
    expect(assetsBlock).toContain('open_file_cache max=1000 inactive=20s;');
    expect(assetsBlock).toContain('open_file_cache_errors off;');
    // Server-level open_file_cache removed (only appears inside /assets/)
    expect(conf.replace(assetsBlock, '')).not.toMatch(/\bopen_file_cache\b/);
  });

  it('INF-6: update-runner.sh forwards required env vars and update.sh resolves REPO from UPDATE_CHECK_REPO / ENV_FILE', async () => {
    const runner = readFileSync(resolve(DEPLOY_DIR, 'update-runner.sh'), 'utf8');
    const startBlock = runner.slice(runner.indexOf('start_update() {'), runner.indexOf('# The worker cannot'));

    for (const key of [
      'UPDATE_STATE_DIR',
      'ENV_FILE',
      'REPO',
      'UPDATE_CHECK_REPO',
      'VERIFY_GIT_TAG',
      'ASSET_SIG_PUBKEY',
      'ALLOW_UNSIGNED_ASSET',
      'UPDATE_STEPS_FILE',
      'UPDATE_STEPS_STATE_FILE',
      'UPDATE_STEPS_FORCE',
      'HTTP_PROXY',
      'HTTPS_PROXY',
      'NO_PROXY',
    ]) {
      expect(startBlock, `missing env forwarding for ${key}`).toContain(key);
    }

    const updateSh = readFileSync(resolve(DEPLOY_DIR, 'update.sh'), 'utf8');
    expect(updateSh).toContain('REPO="${REPO:-${UPDATE_CHECK_REPO:-QiReal2134/Cardien}}"');

    // Extract and run the exact inline Node parser in update.sh against real fixture env files
    const parserMatch = updateSh.match(/ENV_UPDATE_REPO="\$\(ENV_PATH="\$ENV_FILE" node -e '([\s\S]*?)' 2>\/dev\/null/);
    expect(parserMatch).toBeTruthy();
    const parserCode = parserMatch![1];

    const dir = await makeTempDir('cardien-env-parse-');
    const runParser = (content: string) => {
      const p = join(dir, 'api.env');
      writeFileSync(p, content, 'utf8');
      const res = spawnSync(process.execPath, ['-e', parserCode], {
        encoding: 'utf8',
        env: { ...process.env, ENV_PATH: p },
      });
      expect(res.status, res.stderr).toBe(0);
      return res.stdout;
    };

    expect(runParser('# UPDATE_CHECK_REPO=ignored/repo\nUPDATE_CHECK_REPO=ForkOwner/Cardien-Fork\n')).toBe(
      'ForkOwner/Cardien-Fork',
    );
    expect(runParser('export UPDATE_CHECK_REPO="QuotedOrg/Cardien"\n')).toBe('QuotedOrg/Cardien');
    expect(runParser("UPDATE_CHECK_REPO='First/Repo'\nUPDATE_CHECK_REPO='Second/Repo'\n")).toBe('Second/Repo');
    expect(runParser('UPDATE_CHECK_REPO=\nNODE_ENV=production\n')).toBe('');
  });

  it('INF-7: install-update-units.sh supports separate API_GROUP with 0770 $RUN_AS:$API_GROUP and api.env group checks', () => {
    const src = readFileSync(resolve(DEPLOY_DIR, 'install-update-units.sh'), 'utf8');
    expect(src).toContain('API_GROUP="${API_GROUP:-cardien}"');
    expect(src).toContain('STATE_GROUP="$API_GROUP"');
    expect(src).toContain('STATE_MODE="0770"');
    expect(src).toContain('usermod -aG $API_GROUP $RUN_AS');
    expect(src).toContain('0640 root:$API_GROUP');
    expect(src).toContain('RUN_AS=cardien-deploy');
  });

  it('INF-8: .github/workflows/ci.yml tests [core, gxsc, game, both] with game_ref / GAME_PLUGIN_REF and npm run game:install', () => {
    const yml = readFileSync(resolve(ROOT, '.github/workflows/ci.yml'), 'utf8');
    expect(yml).toMatch(/mode:\s*\[core,\s*gxsc,\s*game,\s*both\]/);
    expect(yml).toContain('game_ref:');
    expect(yml).toContain("inputs.game_ref || vars.GAME_PLUGIN_REF || 'main'");
    expect(yml).toContain("if: matrix.mode == 'gxsc' || matrix.mode == 'both'");
    expect(yml).toContain("if: matrix.mode == 'game' || matrix.mode == 'both'");
    expect(yml).toContain('repository: QiReal2134/Game-plugin');
    expect(yml).toContain('npm --prefix core run game:install -- ../game');
    expect(yml).toContain('npm --prefix core run game:status');
  });

  it('INF-9: update-runner.sh uses atomic flock -n 9 locking and closes lock fd on privilege drop', () => {
    const src = readFileSync(resolve(DEPLOY_DIR, 'update-runner.sh'), 'utf8');
    expect(src).toContain('flock -n 9');
    expect(src).toContain('exec 9<>"$LOCK_FILE"');
    expect(src).toContain('flock -u 9');
    expect(src).toContain('9>&-');
    expect(src).not.toContain('mkdir "$LOCK_DIR"');
  });

  it('INF-10: README.md warns operators to exclude .workbuddy during manual copy deployment', () => {
    const readme = readFileSync(resolve(ROOT, 'README.md'), 'utf8');
    expect(readme).toContain('.workbuddy');
    expect(readme).toContain('--exclude=.workbuddy');
  });

  it('INF-12: .env.example documents /var/lib/cardien/uploads, architecture-v2.md aligns 0640 root:cardien, and release.mjs rejects /.. traversal', () => {
    const envExample = readFileSync(resolve(ROOT, '.env.example'), 'utf8');
    expect(envExample).toContain('/var/lib/cardien/uploads');
    expect(envExample).toContain('ProtectSystem=strict');

    const archDoc = readFileSync(resolve(ROOT, 'docs/architecture-v2.md'), 'utf8');
    expect(archDoc).toContain('权限设为 `0640`，属主 `root:cardien`');
    expect(archDoc).not.toContain('权限设为 `600`，属主 `cardien`');

    // Direct runtime tests of scripts/release.mjs checkTarballEntries
    const valid = checkTarballEntries(['dist', 'dist/index.html', 'dist/assets/app-abc123.js']);
    expect(valid.problems).toEqual([]);
    expect(valid.indexHtml).toBe(1);
    expect(valid.assets).toBe(1);

    for (const badEntry of [
      'dist/..',
      'dist/assets/..',
      '..',
      '../dist/index.html',
      'dist/../etc/passwd',
    ]) {
      const res = checkTarballEntries(['dist/index.html', 'dist/assets/app.js', badEntry]);
      expect(res.problems.some((p: string) => p.includes('条目路径穿越')), `expected traversal error for ${badEntry}`).toBe(
        true,
      );
    }

    const slashRes = checkTarballEntries(['dist/index.html', 'dist/assets/app.js', '/etc/passwd']);
    expect(slashRes.problems.some((p: string) => p.includes('绝对路径'))).toBe(true);

    const backslashRes = checkTarballEntries(['dist/index.html', 'dist/assets/app.js', 'dist\\evil.js']);
    expect(backslashRes.problems.some((p: string) => p.includes('反斜杠'))).toBe(true);

    // Syntax check scripts/release.mjs with Node
    const syntax = spawnSync(process.execPath, ['--check', resolve(ROOT, 'scripts/release.mjs')], {
      encoding: 'utf8',
    });
    expect(syntax.status, syntax.stderr).toBe(0);
  });

  it.skipIf(!RUNNABLE_BASH)('all modified deploy/*.sh scripts pass bash -n syntax check', () => {
    for (const name of ['install-update-units.sh', 'update.sh', 'update-runner.sh', 'update-steps.sh']) {
      const res = spawnSync(RUNNABLE_BASH!, ['-n', resolve(DEPLOY_DIR, name)], { encoding: 'utf8' });
      expect(res.status, `${name}: ${res.stderr}`).toBe(0);
    }
  });

  it.skipIf(!RUNNABLE_BASH)('INF-1 live bash: verify_no_symlink_components rejects symlink/junction and non-dir path components', async () => {
    const src = readFileSync(resolve(DEPLOY_DIR, 'install-update-units.sh'), 'utf8').replace(/\r/g, '');
    const fnStart = src.indexOf('verify_no_symlink_components() {');
    const fnEnd = src.indexOf('if [ "$RUN_AS" = "$API_GROUP" ]; then');
    expect(fnStart).toBeGreaterThan(0);
    expect(fnEnd).toBeGreaterThan(fnStart);
    const helpers = src.slice(fnStart, fnEnd);

    const dir = await makeTempDir('cardien-inf1-');
    const realTarget = join(dir, 'real-target');
    const fakeParent = join(dir, 'parent');
    const symUpdate = join(fakeParent, 'update');
    const fileBlocker = join(dir, 'not-a-dir');
    mkdirSync(realTarget, { recursive: true });
    mkdirSync(fakeParent, { recursive: true });
    writeFileSync(fileBlocker, 'plain file', 'utf8');
    symlinkSync(realTarget, symUpdate, process.platform === 'win32' ? 'junction' : 'dir');

    const resSymlink = spawnSync(
      RUNNABLE_BASH!,
      [
        '-c',
        `set -Eeuo pipefail
fail() { echo "FAIL:$*" >&2; exit 42; }
${helpers}
verify_no_symlink_components "$TARGET"`,
      ],
      { encoding: 'utf8', env: { ...process.env, TARGET: toBashPath(symUpdate) } },
    );
    expect(resSymlink.status, resSymlink.stdout + resSymlink.stderr).toBe(42);
    expect(resSymlink.stderr).toContain('符号链接');

    const resNonDir = spawnSync(
      RUNNABLE_BASH!,
      [
        '-c',
        `set -Eeuo pipefail
fail() { echo "FAIL:$*" >&2; exit 43; }
${helpers}
verify_no_symlink_components "$TARGET"`,
      ],
      { encoding: 'utf8', env: { ...process.env, TARGET: toBashPath(join(fileBlocker, 'update')) } },
    );
    expect(resNonDir.status, resNonDir.stdout + resNonDir.stderr).toBe(43);
    expect(resNonDir.stderr).toContain('不是目录');

    const resValid = spawnSync(
      RUNNABLE_BASH!,
      [
        '-c',
        `set -Eeuo pipefail
fail() { echo "FAIL:$*" >&2; exit 44; }
${helpers}
verify_no_symlink_components "$TARGET"`,
      ],
      { encoding: 'utf8', env: { ...process.env, TARGET: toBashPath(join(fakeParent, 'clean-subdir')) } },
    );
    expect(resValid.status, resValid.stderr).toBe(0);
  });

  it.skipIf(!RUNNABLE_BASH)('INF-6 live bash: update-runner.sh start_update forwards UPDATE_STATE_DIR and optional supply-chain/proxy env vars', () => {
    const runner = readFileSync(resolve(DEPLOY_DIR, 'update-runner.sh'), 'utf8').replace(/\r/g, '');
    const startFn = runner.slice(runner.indexOf('start_update() {'), runner.indexOf('# The worker cannot'));
    const res = spawnSync(
      RUNNABLE_BASH!,
      [
        '-c',
        `set -Eeuo pipefail
APP_DIR=/var/www/cardien
SERVICE=cardien-api
STATE_DIR=/srv/cardien/update-state
COMPONENT=core
TARGET_TAG=v2.26.0
STATUS_FILE=/srv/cardien/update-state/status.json
LOG_FILE=/srv/cardien/update-state/update.log
ENV_FILE=/etc/cardien/custom.env
REPO=ForkOrg/Cardien
UPDATE_CHECK_REPO=ForkOrg/Cardien-Check
VERIFY_GIT_TAG=1
ASSET_SIG_PUBKEY=/etc/cardien/pub.pem
ALLOW_UNSIGNED_ASSET=1
UPDATE_STEPS_FILE=/var/www/cardien/deploy/update-steps.json
UPDATE_STEPS_STATE_FILE=/srv/cardien/steps.json
UPDATE_STEPS_FORCE=1
HTTP_PROXY=http://127.0.0.1:7890
HTTPS_PROXY=http://127.0.0.1:7890
NO_PROXY=127.0.0.1,localhost
run_as_cardien() {
  for arg in "$@"; do
    if [ "$arg" = "node" ]; then break; fi
    printf '%s\\n' "$arg"
  done
}
${startFn}
start_update`,
      ],
      { encoding: 'utf8' },
    );
    expect(res.status, res.stderr).toBe(0);
    const lines = res.stdout.trim().split(/\r?\n/);
    expect(lines).toContain('UPDATE_STATE_DIR=/srv/cardien/update-state');
    expect(lines).toContain('ENV_FILE=/etc/cardien/custom.env');
    expect(lines).toContain('REPO=ForkOrg/Cardien');
    expect(lines).toContain('UPDATE_CHECK_REPO=ForkOrg/Cardien-Check');
    expect(lines).toContain('VERIFY_GIT_TAG=1');
    expect(lines).toContain('ASSET_SIG_PUBKEY=/etc/cardien/pub.pem');
    expect(lines).toContain('ALLOW_UNSIGNED_ASSET=1');
    expect(lines).toContain('UPDATE_STEPS_FILE=/var/www/cardien/deploy/update-steps.json');
    expect(lines).toContain('UPDATE_STEPS_STATE_FILE=/srv/cardien/steps.json');
    expect(lines).toContain('UPDATE_STEPS_FORCE=1');
    expect(lines).toContain('HTTP_PROXY=http://127.0.0.1:7890');
    expect(lines).toContain('HTTPS_PROXY=http://127.0.0.1:7890');
    expect(lines).toContain('NO_PROXY=127.0.0.1,localhost');
  });

  it.skipIf(!RUNNABLE_BASH)('INF-9 live bash: update-runner.sh acquire_lock blocks concurrent acquisition and protects empty fresh lock files', async () => {
    const runner = readFileSync(resolve(DEPLOY_DIR, 'update-runner.sh'), 'utf8').replace(/\r/g, '');
    const lockFns = runner.slice(runner.indexOf('acquire_lock() {'), runner.indexOf('if ! acquire_lock; then'));
    const dir = await makeTempDir('cardien-inf9-');

    const res = spawnSync(
      RUNNABLE_BASH!,
      [
        '-c',
        `set -Eeuo pipefail
LOCK_FILE="$SANDBOX/update.lock"
LOCK_MODE=""
${lockFns}
acquire_lock || { echo "first-acquire-failed" >&2; exit 10; }
# Concurrent second invocation must fail while lock is held
if bash -c 'set -Eeuo pipefail; LOCK_FILE="$1"; LOCK_MODE=""; '"$LOCK_FNS"'; acquire_lock' _ "$LOCK_FILE"; then
  echo "concurrent-acquire-should-have-failed" >&2
  exit 11
fi
release_lock
# Re-acquiring after release must succeed
acquire_lock || { echo "reacquire-failed" >&2; exit 12; }
release_lock

# Test fallback branch with empty fresh lock file (TOCTOU guard)
rm -rf "$LOCK_FILE"
: > "$LOCK_FILE"
if (
  command() { if [ "\${1:-}" = "-v" ] && [ "\${2:-}" = "flock" ]; then return 1; fi; builtin command "$@"; }
  acquire_lock
); then
  echo "fresh-empty-lock-should-not-be-stolen" >&2
  exit 13
fi
echo "LOCK_OK"`,
      ],
      {
        encoding: 'utf8',
        env: { ...process.env, SANDBOX: toBashPath(dir), LOCK_FNS: lockFns },
      },
    );
    expect(res.status, res.stdout + res.stderr).toBe(0);
    expect(res.stdout.trim()).toBe('LOCK_OK');
  });
});
