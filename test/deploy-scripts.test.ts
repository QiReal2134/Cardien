import { execFile, execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, type TestContext } from 'vitest';
import { componentState } from '../scripts/component-files.mjs';
import { runComponentCommand } from '../scripts/component-command.mjs';

const ROOT = process.cwd();
const DEPLOY_DIR = resolve(ROOT, 'deploy');

function findBashBinary(): string | null {
  if (process.platform === 'win32') {
    const candidates = [
      'C:\\Program Files\\Git\\bin\\bash.exe',
      'C:\\Program Files\\Git\\usr\\bin\\bash.exe',
    ];
    return candidates.find(p => existsSync(p)) ?? null;
  }
  const probe = spawnSync('bash', ['--version'], { encoding: 'utf8' });
  return probe.status === 0 ? 'bash' : null;
}

const BASH = findBashBinary();

function toBashPath(p: string): string {
  if (process.platform !== 'win32') return p;
  return p.replace(/\\/g, '/').replace(/^([A-Za-z]):/, (_, drive: string) => `/${drive.toLowerCase()}`);
}

function runBash(ctx: TestContext, script: string | string[], env: Record<string, string> = {}) {
  if (!BASH) throw new Error('bash not available');
  ctx.signal.throwIfAborted();
  const run = new Promise<{ status: number; stdout: string; stderr: string }>((resolve, reject) => {
    execFile(BASH, typeof script === 'string' ? ['-c', script] : script, { cwd: ROOT, env: { ...process.env, ...env } }, (error, stdout, stderr) => {
      if (error && typeof error.code !== 'number') return reject(error);
      resolve({ status: Number(error?.code ?? 0), stdout, stderr });
    });
  });
  // Vitest can time out before Bash exits. Drain it before the next case or fixture cleanup.
  ctx.onTestFinished(async () => { await Promise.allSettled([run]); });
  return run;
}

const tempDirs: string[] = [];
function makeTempDir(prefix: string) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function write(dir: string, name: string, data = '') {
  const file = join(dir, name);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, data);
}

// The mock server is read-only. The worker still downloads into its own staging
// directory and verifies the checksum, archive entries and extracted contents.
function download(file: string) {
  return { FIXTURE_ARCHIVE: toBashPath(file), FIXTURE_SHA: createHash('sha256').update(readFileSync(file)).digest('hex') };
}
const curl = `
  curl() {
    echo "curl $*" >> trace
    while [ "$#" -gt 0 ] && [ "$1" != -o ]; do shift; done
    if [ "$#" = 0 ]; then return 0; fi
    if [ "$MODE" = download-failed ]; then return 1; fi
    if [[ "$3" = *.sha256 ]]; then
      if [ "$MODE" = missing-sha ]; then return 1; fi
      printf '%s\\n' "$FIXTURE_SHA" > "$2"
    else cp "$FIXTURE_ARCHIVE" "$2"; fi
  }
`;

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
  it.concurrent.for(['healthy', 'restart-failed', 'probe-failed'])('retains rollback state until restart handshake: %s', async (mode, ctx) => {
    const worker = readFileSync(resolve(DEPLOY_DIR, 'update.sh'), 'utf8').replace(/\r/g, '');
    const runner = readFileSync(resolve(DEPLOY_DIR, 'update-runner.sh'), 'utf8').replace(/\r/g, '');
    const dir = makeTempDir('cardien-restart-');
    const script = `
      set -Eeuo pipefail
      cd "$SANDBOX"
      export APP_DIR="$PWD" SKIP_RESTART=1 RESTART_PROTOCOL=1 UPDATE_STATUS_FILE=""
      ${worker.slice(0,worker.indexOf('STEPS_LIB='))}
      ${worker.slice(worker.indexOf('on_exit() {'),worker.indexOf('validate_semver_tag()'))}
      steps_discard_snapshot() { :; }
      OLD_DIR="$PWD/web/old"
      TMP_DIR="$PWD/web/stage"
      INCOMPLETE_MARKER="$PWD/.update-incomplete"
      DIST_SWAPPED=1
      PREV_SHORT=old TARGET_SHORT=new
      ${worker.slice(worker.indexOf('# ---- 5. 重启 API'))}
    `;
    mkdirSync(join(dir, 'web/stage'), { recursive: true });
    for (const f of ['web/dist/new', 'web/old/previous', '.update-incomplete', 'trace']) write(dir, f);
    write(dir, 'deploy/update.sh', script);
    // Git Bash cannot pass Unix descriptors through Windows node.exe. Use bash
    // directly there. Linux CI also exercises the actual privilege-drop wrapper.
    const start = process.platform === 'win32'
      ? 'start_update() { bash deploy/update.sh 3>&1 4<&0 >trace 2>&1; }'
      : runner.slice(runner.indexOf('start_update() {'), runner.indexOf('# The worker cannot'));
    const result = await runBash(ctx, `
      set -Eeuo pipefail
      cd "$SANDBOX"
      APP_DIR="$PWD" LOG_FILE="$PWD/trace" STATUS_FILE="" SERVICE=mock COMPONENT=core TARGET_TAG=v1.2.3
      run_as_cardien() { "$@"; }
      sleep() { :; }
      systemctl() { test -f web/old/previous && test -f web/dist/new && test "$MODE" != restart-failed; }
      curl() { echo probe >> probes; test "$MODE" = healthy; }
      write_status() { :; }
      ${runner.slice(runner.indexOf('restart_healthy() {'), runner.indexOf('start_update() {'))}
      ${start}
      ${runner.slice(runner.indexOf('coproc WORKER'), runner.indexOf('TO_VERSION="$(read_version)"'))}
      echo "$decision-$restored-$UPDATE_EXIT"
    `, { SANDBOX: toBashPath(dir), MODE: mode });
    expect(result.status, result.stderr).toBe(0);
    const ok = mode === 'healthy';
    expect(result.stdout.trim()).toBe(ok ? 'commit--0' : 'abort-restored-1');
    expect(existsSync(join(dir,'web/dist/new'))).toBe(ok);
    expect(existsSync(join(dir,'web/dist/previous'))).toBe(!ok);
    expect(existsSync(join(dir,'.update-incomplete'))).toBe(!ok);
    if (mode === 'probe-failed') expect(readFileSync(join(dir,'probes'),'utf8').trim().split('\n')).toHaveLength(30);
  });

  let coreBundle: ReturnType<typeof download> | undefined;
  async function failedCoreUpdate(ctx: TestContext, lockState: string) {
    const src = readFileSync(resolve(DEPLOY_DIR, 'update.sh'), 'utf8').replace(/\r/g, '');
    const dir = makeTempDir(`cardien-rollback-${lockState}-`);
    for (const name of ['.git', 'web']) mkdirSync(join(dir, name));
    for (const file of ['fixture', 'package-lock.json', 'scripts/components.mjs']) write(dir, file);
    if (lockState !== 'download-failed') {
      write(dir, 'web/dist/index.html', 'old\n');
      write(dir, 'scripts/migrate-runtime.ts');
      if (!coreBundle) {
        const staging = makeTempDir('cardien-core-bundle-');
        for (const file of ['dist/index.html', 'dist/assets/app.js']) write(staging, file, 'new\n');
        execFileSync(BASH!, ['-c', 'tar -czf bundle.tar.gz dist'], { cwd: staging });
        coreBundle = download(join(staging, 'bundle.tar.gz'));
      }
    }
    await writeFile(join(dir, 'simulate.sh'), `
      set -eu
      cd "$SANDBOX"
      export APP_DIR="$PWD" ENV_FILE="$PWD/fixture" RELEASE_TAG=v2.1.0 UPDATE_STATUS_FILE=""
      git() {
        echo "git $*" >> trace
        case "$1" in
          rev-parse)
            case "$*" in
              *oldcommit:package-lock.json*) echo 1111111111111111111111111111111111111111 ;;
              *newcommit:package-lock.json*)
                if [ "$MODE" = unchanged ]; then echo 1111111111111111111111111111111111111111
                else echo 2222222222222222222222222222222222222222; fi ;;
              *FETCH_HEAD*|*newcommit*) echo newcommit ;;
              *) echo oldcommit ;;
            esac ;;
          show) echo '{"version":"2.1.0"}' ;;
        esac
      }
      npm() { echo "npm $*" >> trace; }
      npx() { echo "npx $*" >> trace; return 1; }
      ${curl}
      resolve_steps_paths() { :; }
      steps_snapshot_state() { :; }
      steps_discard_snapshot() { :; }
      run_update_steps() { :; }
      (
        ${src.slice(0, src.indexOf('STEPS_LIB='))}
        ${src.slice(src.indexOf('relink_plugins() {'))}
      )
    `);
    const result = await runBash(ctx, [toBashPath(join(dir, 'simulate.sh'))], { SANDBOX: toBashPath(dir), MODE: lockState, ...coreBundle });
    expect(result.status).not.toBe(0);
    expect(existsSync(join(dir, 'trace')), result.stderr).toBe(true);
    return { dir, stderr: result.stderr, trace: readFileSync(join(dir, 'trace'), 'utf8') };
  }

  it('requires the exact index.html entry before extracting a release', async ctx => {
    const src = readFileSync(resolve(DEPLOY_DIR, 'update.sh'), 'utf8').replace(/\r/g, '');
    const dir = makeTempDir('cardien-release-entry-');
    write(dir, 'entries.txt', 'dist/index-html\ndist/assets/app.js\n');
    const result = await runBash(ctx, `
      set -eu
      fail() { echo "$1" >&2; exit 1; }
      ${src.slice(src.indexOf('has_index=0'), src.indexOf('tar --no-same-owner'))}
    `, { TMP_DIR: toBashPath(dir) });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('产物缺少 dist/index.html');
  });

  it('pins the release commit and avoids mutating git or node_modules when download fails', async ctx => {
    const { stderr, trace } = await failedCoreUpdate(ctx, 'download-failed');
    expect(stderr).toContain('下载失败');
    expect(trace).toContain('git fetch --no-tags origin refs/tags/v2.1.0');
    expect(trace).toContain('download/v2.1.0/cardien-core-web-dist-v2.1.0.tar.gz');
    expect(trace).not.toContain('git reset --hard');
    expect(trace).not.toContain('npm ');
  });

  it.concurrent.for(['changed', 'unchanged'])('rolls back core on migration failure with lockfile %s', async (lockState, ctx) => {
    const { dir, stderr, trace } = await failedCoreUpdate(ctx, lockState);
    expect(stderr).toContain('数据库迁移失败');
    expect(trace).toContain('git reset --hard newcommit');
    expect(trace).toContain('reset --hard oldcommit');
    if (lockState === 'changed') {
      expect(trace).toMatch(/reset --hard oldcommit[\s\S]*npm --prefix .* ci --omit=dev --prefer-offline/);
    } else {
      expect(trace).not.toMatch(/reset --hard oldcommit[\s\S]*npm --prefix .* ci --omit=dev/);
    }
    expect(readFileSync(join(dir, 'web/dist/index.html'), 'utf8').trim()).toBe('old');
  });

  it('accepts Game requests and reads its manifest in the runner', async ctx => {
    const runner = readFileSync(resolve(DEPLOY_DIR, 'update-runner.sh'), 'utf8');
    const dir = makeTempDir('cardien-game-request-');
    write(dir, 'Game-plugin/manifest.json', '{"version":"1.0.0"}\n');
    const result = await runBash(ctx, `
      set -eu
      cd "$SANDBOX"
      APP_DIR="$PWD"
      REQUEST_FILE=request.json
      run_as_cardien() { "$@"; }
      ${runner.slice(runner.indexOf('read_request() {'), runner.indexOf('reset_log_file() {'))}
      echo '{"id":"test","component":"invalid"}' > request.json
      if read_request; then exit 1; fi
      echo '{"id":"test","component":"game","targetTag":"v1.0.1"}' > request.json
      read -r id COMPONENT tag <<< "$(read_request)"
      echo "$id $COMPONENT $tag $(read_version)"
    `, { SANDBOX: toBashPath(dir) });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout.trim()).toBe('test game v1.0.1 1.0.0');
  });

  it('all deploy/*.sh scripts pass bash -n syntax check', () => {
    for (const name of ['update.sh', 'update-runner.sh', 'update-steps.sh', 'install-update-units.sh']) {
      const p = toBashPath(resolve(DEPLOY_DIR, name));
      const res = spawnSync(BASH!, ['-n', p], { encoding: 'utf8' });
      expect(res.status, `${name}: ${res.stderr}`).toBe(0);
    }
  });

  it('update.sh validate_semver_tag & validate_repo and update-runner.sh validate_target_tag reject multiline bypasses', async ctx => {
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

    const res = await runBash(ctx, checkScript);
    expect(res.status, res.stderr).toBe(0);
  });

  it('update-steps.sh enforces schema, idempotency, requiresRoot non-execution, corrupt-state fail-closed, and rollback', async ctx => {
    const dir = makeTempDir('cardien-steps-test-');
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

    const runSteps = (script: string, file = stepsFile, state = stateFile) => runBash(ctx, `
      set -Eeuo pipefail
      log() { :; }
      fail() { echo "FAIL:$*" >&2; exit 1; }
      status_step() { :; }
      start_heartbeat() { :; }
      stop_heartbeat() { :; }
      APP_DIR="$SANDBOX"
      STEPS_FILE="$FIXTURE_STEPS"
      STEPS_STATE_FILE="\${FIXTURE_STATE:-}"
      . "$STEPS_LIB"
      resolve_steps_paths
      ${script}
    `, {
      SANDBOX: toBashPath(dir), STEPS_LIB: toBashPath(resolve(DEPLOY_DIR, 'update-steps.sh')),
      FIXTURE_STEPS: toBashPath(file), FIXTURE_STATE: toBashPath(state),
    });

    const res = await runSteps(`
      steps_snapshot_state
      run_update_steps "pre"
      # Run a second time: step-one must NOT run again; root-only must NOT run
      run_update_steps "pre"
      echo "APPLIED=$STEPS_APPLIED_COUNT MANUAL=$STEPS_MANUAL_COUNT"
      # Test snapshot restore rolls back newly recorded state
      steps_restore_state
    `);
    expect(res.status, res.stderr).toBe(0);
    expect(res.stdout).toContain('APPLIED=1 MANUAL=2');
    expect(readFileSync(markerFile, 'utf8')).toBe('x');
    expect(existsSync(rootMarkerFile)).toBe(false);
    // State file did not exist before snapshot, so restore removes it
    expect(existsSync(stateFile)).toBe(false);

    // Corrupt state file must fail-closed
    await writeFile(stateFile, '{corrupt json', 'utf8');
    const corruptRes = await runSteps('steps_list_pending "pre"');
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
    const badSchemaRes = await runSteps('steps_list_pending ""', badStepsFile, '');
    expect(badSchemaRes.status).not.toBe(0);
  }, 60_000);
});

describe.skipIf(!BASH)('deploy/update.sh with installed components', () => {
  let solo: string, both: string, source: string;
  const bundles = new Map<string, ReturnType<typeof download>>();
  beforeAll(() => {
    const dir = makeTempDir('cardien-game-base-');
    source = makeTempDir('cardien-sources-');
    const entries = { server: 'server/index.ts', shared: 'shared/index.ts', web: 'web/index.ts' };
    const manifest = (id: string, version: string) =>
      write(source, `${id}/manifest.json`, JSON.stringify({ id, version, entries, cardienApi: 1 }));
    function plugin(id: string, version: string, files: string[]) {
      manifest(id, version);
      for (const file of [...Object.values(entries), ...files]) write(source, `${id}/${file}`, 'old');
    }
    // Only the component CLI, its implementation and its stubs are part of this fixture.
    for (const file of ['components.mjs', 'component-command.mjs', 'component-files.mjs', 'cardien-stubs']) {
      cpSync(join('scripts', file), join(dir, 'scripts', file), { recursive: true });
    }
    for (const [id, dest] of [['server', 'server'], ['shared', 'shared'], ['web', 'web/src']]) {
      write(dir, `${dest}/installed.ts`, readFileSync(`scripts/cardien-stubs/${id}.txt`, 'utf8'));
    }
    write(dir, 'package.json', '{"version":"2.24.0"}');
    write(dir, 'web/dist/index.html', 'old');
    plugin('GXSC-plugin', '1.5.0', ['web/views/admin/PluginsView.vue']);
    plugin('Game-plugin', '1.0.0', [
      'shared/game.ts', 'web/game-api.ts', 'server/routes/game.ts', 'server/services/game-matchmaker.ts',
      'web/play-links.ts', 'web/components/GamePlayLinks.vue',
      ...['GameView.vue', 'gamePeer.ts', 'gameRelay.ts', 'levelDevilController.ts', 'progressStore.ts']
        .map(name => 'web/views/game/' + name),
      ...['audio', 'engine', 'sprites-inline', 'renderer', 'worlds'].map(name => `public/game/js/${name}.js`),
      ...['ch1', 'ch2', 'ch3', 'versus'].map(name => `public/game/data/${name}.json`),
    ]);
    const install = (...args: string[]) => runComponentCommand(dir, args, dir, () => {});
    install('--game', 'install', join(source, 'Game-plugin'));
    mkdirSync(join(dir, '.git'));
    for (const f of ['fixture', 'package-lock.json', 'scripts/migrate-runtime.ts']) write(dir, f);
    // Snapshot the first installation before adding GXSC. No case updates these trees.
    solo = makeTempDir('cardien-game-solo-');
    cpSync(dir, solo, { recursive: true });
    install('install', join(source, 'GXSC-plugin'));
    both = dir;

    const archives = makeTempDir('cardien-bundles-');
    for (const file of ['dist/index.html', 'dist/assets/app.js']) write(archives, file, 'new\n');
    cpSync(join(source, 'Game-plugin/public/game'), join(archives, 'dist/game'), { recursive: true });
    execFileSync(BASH!, ['-c', `
      set -eu
      tar -czf old.tar.gz dist
      for version in new stale; do
        echo "$version" > dist/game/js/engine.js
        tar -czf "$version.tar.gz" dist
      done
    `], { cwd: archives });
    for (const key of ['old', 'new', 'stale']) bundles.set(key, download(join(archives, key + '.tar.gz')));
    // Publish the simulated tag only after installing the old versions. Each
    // mock checkout copies the selected plugin into the worker's private tree.
    for (const id of ['Game-plugin', 'GXSC-plugin']) manifest(id, '9.0.0');
    write(source, 'Game-plugin/public/game/js/engine.js', 'new\n');
  });

  it.concurrent.for([
    ['game', 'solo', 'success'],
    ['game', 'both', 'success'],
    ['game', 'both', 'missing-sha'],
    ['game', 'both', 'wrong-assets'],
    ['game', 'both', 'restart-failed'],
    ['gxsc', 'both', 'success'],
    ['core', 'solo', 'success'],
    ['core', 'both', 'download-failed'],
  ])('updates %s with Game (%s, %s) while preserving installed components', { timeout: 30_000 }, async ([target, layout, mode], ctx) => {
    const dir = makeTempDir('cardien-game-update-');
    cpSync(layout === 'solo' ? solo : both, dir, { recursive: true });
    // The three possible archives differ only by their bundled Game engine.
    const key = mode === 'wrong-assets' ? 'stale' : target === 'game' ? 'new' : 'old';
    const result = await runBash(ctx, `
      set -eu
      cd "$SANDBOX"
      export APP_DIR="$PWD" ENV_FILE="$PWD/fixture" UPDATE_STATUS_FILE="" RELEASE_TAG=v9.0.0
      git() {
        echo "git $*" >> trace
        case "$1" in
          rev-parse) if [[ "$*" = *FETCH_HEAD* ]]; then echo new; else echo old; fi ;;
          show) echo '{"version":"9.0.0"}' ;;
          reset|-C)
            if [[ "$*" = *"reset --hard"* ]]; then
              cp scripts/cardien-stubs/server.txt server/installed.ts
              cp scripts/cardien-stubs/shared.txt shared/installed.ts
              cp scripts/cardien-stubs/web.txt web/src/installed.ts
              if [[ "$*" = *"reset --hard new" ]]; then echo '{"version":"9.0.0"}' > package.json
              else echo '{"version":"2.24.0"}' > package.json; fi
            elif [[ "$*" = *checkout* ]]; then
              cp -r "$FIXTURE_SOURCE/$PLUGIN_DIR" "$2"
            fi ;;
        esac
      }
      npm() { :; }
      npx() { :; }
      systemctl() { test "$MODE" != restart-failed; }
      ${curl}
      . "$WORKER"
    `, {
      SANDBOX: toBashPath(dir), WORKER: toBashPath(resolve(DEPLOY_DIR, 'update.sh')),
      UPDATE_COMPONENT: target, MODE: mode, FIXTURE_SOURCE: toBashPath(source), ...bundles.get(key),
    });
    const ok = mode === 'success';
    const trace = readFileSync(join(dir, 'trace'), 'utf8');
    const repo = target === 'game' ? 'Game-plugin' : target === 'gxsc' ? 'GXSC-plugin' : 'Cardien';
    const core = target === 'core' ? '9.0.0' : '2.24.0';
    const gxsc = target === 'gxsc' ? '9.0.0' : '1.5.0';
    const game = target === 'game' ? '9.0.0' : '1.0.0';
    const asset = `cardien-web-dist-v${core}${layout === 'both' ? '-gxsc-v' + gxsc : ''}-game-v${game}.tar.gz`;
    expect(trace).toContain(`QiReal2134/${repo}/releases/download/v9.0.0/${asset}`);
    expect(result.status, result.stderr + result.stdout).toBe(ok ? 0 : 1);
    if (mode === 'missing-sha') {
      expect(result.stderr).toContain('缺少产物校验文件');
      expect(trace).not.toContain('git init');
    }
    if (mode === 'download-failed' && target === 'core') {
      expect(trace).not.toContain('reset --hard');
    }
    if (mode === 'wrong-assets') expect(result.stderr).toContain('游戏资源与 Game-plugin 不匹配');
    if (ok && target !== 'core') expect(trace).toContain(`QiReal2134/${repo}.git refs/tags/v9.0.0`);
    expect(componentState(dir)).toBe('installed');
    const version = (name: string) => JSON.parse(readFileSync(join(dir, name), 'utf8')).version;
    expect(version('package.json')).toBe(ok ? core : '2.24.0');
    expect(version('Game-plugin/manifest.json')).toBe(ok ? game : '1.0.0');
    if (layout === 'both') expect(version('GXSC-plugin/manifest.json')).toBe(ok ? gxsc : '1.5.0');
    expect(readFileSync(join(dir, 'web/dist/index.html'), 'utf8').trim()).toBe(ok ? 'new' : 'old');
  });
});
