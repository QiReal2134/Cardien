import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

const ROOT = process.cwd();
const DEPLOY_DIR = resolve(ROOT, 'deploy');

function findBashBinary(): string | null {
  if (process.platform === 'win32') {
    const candidates = [
      'C:\\Program Files\\Git\\bin\\bash.exe',
      'C:\\Program Files\\Git\\usr\\bin\\bash.exe',
    ];
    for (const p of candidates) {
      if (existsSync(p)) return p;
    }
    return null;
  }
  const probe = spawnSync('bash', ['--version'], { encoding: 'utf8' });
  return probe.status === 0 ? 'bash' : null;
}

const BASH = findBashBinary();

function toBashPath(p: string): string {
  if (process.platform !== 'win32') return p;
  return p.replace(/\\/g, '/').replace(/^([A-Za-z]):/, (_, drive: string) => `/${drive.toLowerCase()}`);
}

function runBash(script: string, env: Record<string, string> = {}) {
  if (!BASH) throw new Error('bash not available');
  return spawnSync(BASH, ['-c', script], {
    cwd: ROOT,
    encoding: 'utf8',
    env: { ...process.env, ...env },
  });
}

const tempDirs: string[] = [];
async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterAll(async () => {
  await Promise.all(tempDirs.map((d) => rm(d, { recursive: true, force: true }).catch(() => {})));
});

describe('deploy/* static security & reliability invariants', () => {
  it('install-update-units.sh verifies unit templates and configures ReadWritePaths for custom UPDATE_STATE_DIR', () => {
    const src = readFileSync(resolve(DEPLOY_DIR, 'install-update-units.sh'), 'utf8');
    expect(src).toContain('verify_repo_file "$RUNNER_SRC"');
    expect(src).toContain('verify_repo_file "$src" "systemd 单元模板 $unit"');
    expect(src).toContain('[ ! -L "$src" ]');
    expect(src).toContain('diff -u "$dst" "$tmp"');
    expect(src).toContain('ReadWritePaths=$STATE_DIR');
  });

  it('update.sh stages web/dist on same filesystem and removes INCOMPLETE_MARKER after post steps', () => {
    const src = readFileSync(resolve(DEPLOY_DIR, 'update.sh'), 'utf8');
    expect(src).toContain('mktemp -d "$APP_DIR/web/.dist-stage.XXXXXX"');
    const postIdx = src.indexOf('run_update_steps "post"');
    const rmMarkerIdx = src.lastIndexOf('rm -f "$INCOMPLETE_MARKER"');
    expect(postIdx).toBeGreaterThan(0);
    expect(rmMarkerIdx).toBeGreaterThan(postIdx);
  });

  it('nginx-security-headers.conf avoids wildcard R2 bucket CSP and nginx.conf serves /sw.js with no-cache', () => {
    const headers = readFileSync(resolve(DEPLOY_DIR, 'nginx-security-headers.conf'), 'utf8');
    const nginx = readFileSync(resolve(DEPLOY_DIR, 'nginx.conf'), 'utf8');
    expect(headers).not.toContain('https://*.r2.cloudflarestorage.com');
    expect(headers).toContain('https://<account_id>.r2.cloudflarestorage.com');
    expect(nginx).toMatch(/location\s+=\s+\/sw\.js\s*\{[\s\S]*?cardien-security-headers\.conf[\s\S]*?Cache-Control\s+"no-cache"\s+always/);
  });
});

describe.skipIf(!BASH)('deploy/*.sh bash execution tests', () => {
  it('pins the release commit and restores the old lockfile after a later download failure', async () => {
    const src = readFileSync(resolve(DEPLOY_DIR, 'update.sh'), 'utf8').replace(/\r/g, '');
    const dir = await makeTempDir('cardien-release-');
    const mockScript = join(dir, 'simulate.sh');
    await writeFile(mockScript, `
      set -eu
      cd "$SANDBOX"
      export APP_DIR="$PWD" ENV_FILE="$PWD/fixture" RELEASE_TAG=v2.1.0 UPDATE_STATUS_FILE=""
      mkdir .git web
      touch fixture package-lock.json
      git() {
        echo "git $*" >> trace
        case "$1" in
          rev-parse)
            case "$*" in
              *FETCH_HEAD*|*newcommit*) echo newcommit ;;
              *) echo oldcommit ;;
            esac ;;
          show) echo '{"version":"2.1.0"}' ;;
        esac
      }
      npm() { echo "npm $*" >> trace; }
      curl() { echo "curl $*" >> trace; return 1; }
      resolve_steps_paths() { :; }
      steps_snapshot_state() { :; }
      steps_discard_snapshot() { :; }
      run_update_steps() { :; }
      (
        ${src.slice(0, src.indexOf('STEPS_LIB='))}
        ${src.slice(src.indexOf('on_exit() {'))}
      )
    `, 'utf8');
    const result = spawnSync(BASH!, [toBashPath(mockScript)], {
      cwd: dir, encoding: 'utf8', env: { ...process.env, SANDBOX: toBashPath(dir) },
    });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('下载失败');
    const trace = readFileSync(join(dir, 'trace'), 'utf8');
    expect(trace).toContain('git fetch --no-tags origin refs/tags/v2.1.0');
    expect(trace).toContain('git reset --hard newcommit');
    expect(trace).toContain('download/v2.1.0/cardien-core-web-dist-v2.1.0.tar.gz');
    expect(trace).toMatch(/reset --hard oldcommit\s+npm --prefix .* ci --omit=dev/);
  });

  it('routes the plugin through a pinned checkout after verifying the paired asset', () => {
    const runner = readFileSync(resolve(DEPLOY_DIR, 'update-runner.sh'), 'utf8');
    const update = readFileSync(resolve(DEPLOY_DIR, 'update.sh'), 'utf8');
    expect(runner).toContain('UPDATE_COMPONENT="$COMPONENT"');
    expect(update).toContain('gxsc) REPO=QiReal2134/GXSC-plugin');
    expect(update).toContain('cardien-web-dist-v${CORE_VERSION}-gxsc-v${GXSC_VERSION}.tar.gz');
    expect(update.indexOf('node scripts/components.mjs replace "$TMP_DIR/plugin"')).toBeGreaterThan(update.indexOf('校验产物 SHA-256'));
    expect(update).toContain('node scripts/components.mjs relink');
  });

  it('all deploy/*.sh scripts pass bash -n syntax check', () => {
    for (const name of ['update.sh', 'update-runner.sh', 'update-steps.sh', 'install-update-units.sh']) {
      const p = toBashPath(resolve(DEPLOY_DIR, name));
      const res = spawnSync(BASH!, ['-n', p], { encoding: 'utf8' });
      expect(res.status, `${name}: ${res.stderr}`).toBe(0);
    }
  });

  it('update.sh validate_semver_tag & validate_repo and update-runner.sh validate_target_tag reject multiline bypasses', () => {
    const updateSh = readFileSync(resolve(DEPLOY_DIR, 'update.sh'), 'utf8');
    const runnerSh = readFileSync(resolve(DEPLOY_DIR, 'update-runner.sh'), 'utf8');

    const extractFn = (src: string, fnName: string): string => {
      const m = src.match(new RegExp(`${fnName}\\(\\)\\s*\\{[\\s\\S]*?\\n\\}`));
      expect(m, `missing ${fnName}`).toBeTruthy();
      return m![0];
    };

    const fns = [
      extractFn(updateSh, 'validate_semver_tag'),
      extractFn(updateSh, 'validate_repo'),
      extractFn(runnerSh, 'validate_target_tag'),
    ].join('\n');

    const checkScript = `
      set -euo pipefail
      ${fns}

      # Valid inputs
      validate_semver_tag "v2.13.3"
      validate_semver_tag "2.13.3-rc.1"
      validate_target_tag "v2.13.3"
      validate_repo "QiReal2134/Cardien"

      # Multiline injection must fail
      if validate_semver_tag $'v1.0.0\\nmalicious'; then exit 11; fi
      if validate_semver_tag $'v1.0.0\\rmalicious'; then exit 12; fi
      if validate_target_tag $'v1.0.0\\nmalicious'; then exit 13; fi
      if validate_repo $'owner/repo\\nmalicious'; then exit 14; fi

      # Traversal / metacharacters / length > 64 must fail
      if validate_semver_tag "v1.0.0-..1"; then exit 15; fi
      if validate_target_tag "v1.0.0;id"; then exit 16; fi
      if validate_target_tag "v1.0.0-$(printf 'a%.0s' {1..70})"; then exit 17; fi
      if validate_repo "../evil"; then exit 18; fi
    `;

    const res = runBash(checkScript);
    expect(res.status, res.stderr).toBe(0);
  });

  it('update-steps.sh enforces schema, idempotency, requiresRoot non-execution, corrupt-state fail-closed, and rollback', async () => {
    const dir = await makeTempDir('cardien-steps-test-');
    const stepsFile = join(dir, 'steps.json');
    const stateFile = join(dir, 'state.json');
    const markerFile = join(dir, 'ran.txt');
    const rootMarkerFile = join(dir, 'root-ran.txt');

    await writeFile(join(dir, 'package.json'), JSON.stringify({ version: '2.13.3' }), 'utf8');
    await writeFile(
      stepsFile,
      JSON.stringify({
        schemaVersion: 1,
        steps: [
          {
            id: '2026-12-10-step-one',
            since: '2.13.3',
            phase: 'pre',
            description: 'append marker once',
            command: 'printf "x" >> ran.txt',
            timeoutSec: 15,
          },
          {
            id: '2026-12-10-root-only',
            since: '2.13.3',
            phase: 'pre',
            requiresRoot: true,
            description: 'manual root step',
            command: 'printf "root" >> root-ran.txt',
          },
        ],
      }),
      'utf8',
    );

    const stepsLibBash = toBashPath(resolve(DEPLOY_DIR, 'update-steps.sh'));
    const appDirBash = toBashPath(dir);
    const stepsFileBash = toBashPath(stepsFile);
    const stateFileBash = toBashPath(stateFile);

    const runStepsScript = `
      set -Eeuo pipefail
      log() { :; }
      fail() { echo "FAIL:$*" >&2; exit 1; }
      status_step() { :; }
      start_heartbeat() { :; }
      stop_heartbeat() { :; }
      APP_DIR="${appDirBash}"
      STEPS_FILE="${stepsFileBash}"
      STEPS_STATE_FILE="${stateFileBash}"
      . "${stepsLibBash}"
      resolve_steps_paths
      steps_snapshot_state
      run_update_steps "pre"
      # Run a second time: step-one must NOT run again; root-only must NOT run
      run_update_steps "pre"
      echo "APPLIED=$STEPS_APPLIED_COUNT MANUAL=$STEPS_MANUAL_COUNT"
      # Test snapshot restore rolls back newly recorded state
      steps_restore_state
    `;

    const res = runBash(runStepsScript);
    expect(res.status, res.stderr).toBe(0);
    expect(res.stdout).toContain('APPLIED=1 MANUAL=2');
    expect(readFileSync(markerFile, 'utf8')).toBe('x');
    expect(existsSync(rootMarkerFile)).toBe(false);
    // State file did not exist before snapshot, so restore removes it
    expect(existsSync(stateFile)).toBe(false);

    // Corrupt state file must fail-closed
    await writeFile(stateFile, '{corrupt json', 'utf8');
    const corruptRes = runBash(`
      set -Eeuo pipefail
      log() { :; }
      fail() { echo "FAIL:$*" >&2; exit 1; }
      status_step() { :; }
      start_heartbeat() { :; }
      stop_heartbeat() { :; }
      APP_DIR="${appDirBash}"
      STEPS_FILE="${stepsFileBash}"
      STEPS_STATE_FILE="${stateFileBash}"
      . "${stepsLibBash}"
      resolve_steps_paths
      steps_list_pending "pre"
    `);
    expect(corruptRes.status).not.toBe(0);

    // Invalid schema (unknown key) must fail-closed
    const badStepsFile = join(dir, 'bad-steps.json');
    await writeFile(
      badStepsFile,
      JSON.stringify({
        schemaVersion: 1,
        steps: [
          {
            id: '2026-12-10-bad',
            since: '2.13.3',
            description: 'bad',
            command: 'echo ok',
            unknownKey: true,
          },
        ],
      }),
      'utf8',
    );
    const badSchemaRes = runBash(`
      set -Eeuo pipefail
      log() { :; }
      fail() { echo "FAIL:$*" >&2; exit 1; }
      status_step() { :; }
      start_heartbeat() { :; }
      stop_heartbeat() { :; }
      APP_DIR="${appDirBash}"
      STEPS_FILE="${toBashPath(badStepsFile)}"
      STEPS_STATE_FILE=""
      . "${stepsLibBash}"
      resolve_steps_paths
      steps_list_pending ""
    `);
    expect(badSchemaRes.status).not.toBe(0);
  }, 60_000);
});
