import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { runComponentCommand } from '../scripts/component-command.mjs';
import { componentState, copyCore, digest } from '../scripts/component-files.mjs';

let root: string;
let cli: string;
function write(rel: string, content: string) {
  const path = join(root, rel);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}
function command(...args: string[]) {
  runComponentCommand(root, args, root, () => {});
}
function run(...args: string[]) {
  return spawnSync(process.execPath, [cli, ...args], { cwd: root, encoding: 'utf8' });
}
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'cardien-install-'));
  cli = join(root, 'scripts/components.mjs');
  cpSync('scripts', join(root, 'scripts'), { recursive: true });
  for (const [id, file] of [['server','server/installed.ts'],['shared','shared/installed.ts'],['web','web/src/installed.ts']]) {
    write(file, readFileSync('scripts/cardien-stubs/' + id + '.txt', 'utf8'));
  }
  write('input/manifest.json', JSON.stringify({
    id:'GXSC-plugin', version:'1.3.0', cardienApi:1,
    entries:{ server:'server/index.ts', web:'web/index.ts', shared:'shared/index.ts' },
  }));
  for (const name of ['server/index.ts','shared/index.ts','web/index.ts','web/views/admin/PluginsView.vue']) {
    write('input/' + name, 'original');
  }
  write('game/manifest.json', JSON.stringify({
    id: 'Game-plugin', version: '1.0.0', cardienApi: 1,
    entries: { server: 'server/index.ts', web: 'web/index.ts', shared: 'shared/index.ts' },
  }));
  for (const name of ['server/index.ts', 'shared/index.ts', 'shared/game.ts', 'web/index.ts', 'web/game-api.ts',
    'server/routes/game.ts', 'server/services/game-matchmaker.ts', 'web/play-links.ts', 'web/components/GamePlayLinks.vue',
    ...['GameView.vue', 'gamePeer.ts', 'gameRelay.ts', 'levelDevilController.ts', 'progressStore.ts'].map(k => 'web/views/game/' + k),
    ...['audio','engine','sprites-inline','renderer','worlds'].map(k => 'public/game/js/' + k + '.js'),
    ...['ch1','ch2','ch3','versus'].map(k => 'public/game/data/' + k + '.json')]) write('game/' + name, 'original');
});
afterEach(() => { rmSync(root, { recursive:true, force:true }); });

it('ships the workflow required by the packed core infrastructure tests', () => {
  const packed = join(root, 'packed');
  copyCore(process.cwd(), packed);
  const workflow = '.github/workflows/ci.yml';
  expect(readFileSync(join(packed, workflow), 'utf8')).toBe(readFileSync(workflow, 'utf8'));
  expect(componentState(packed)).toBe('core');
  const result = spawnSync(process.execPath, [join(packed, 'scripts/components.mjs'), 'status'], { cwd: root, encoding: 'utf8' });
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toContain('未安装 GXSC-plugin');
});

it('matches legacy receipts across multiple reads, a partial block and an empty file', () => {
  const dir = join(root, 'digest');
  mkdirSync(join(dir, 'assets'), { recursive: true });
  writeFileSync(join(dir, 'assets/asset.bin'), Buffer.alloc(128 * 1024 + 1, 0xff));
  writeFileSync(join(dir, 'empty'), '');
  expect(digest(dir)).toBe('7ddbc6237ed3a0158c813b278a7fe74106e8c5b00cbc389b76016e905eacc105');
});

it('agrees on core, installed, updated, relinked and uninstalled states', () => {
  expect(componentState(root)).toBe('core');
  expect(run('install','input').status).toBe(0);
  expect(componentState(root)).toBe('installed');
  write('input/shared/index.ts', 'replacement');
  expect(run('replace','input').status).toBe(0);
  expect(readFileSync(join(root,'GXSC-plugin/shared/index.ts'),'utf8')).toBe('replacement');
  write('server/installed.ts', readFileSync('scripts/cardien-stubs/server.txt','utf8'));
  expect(() => componentState(root)).toThrow(/server\/installed.ts=core.*摘要=一致/);
  expect(run('uninstall').status).not.toBe(0);
  expect(run('relink').status).toBe(0);
  expect(run('uninstall').status).toBe(0);
  expect(componentState(root)).toBe('core');
});

it('refuses to overwrite a modified installation, including after resetting an entry', () => {
  command('install', 'input');
  write('GXSC-plugin/shared/index.ts', 'uncommitted');
  write('web/src/installed.ts', 'modified');
  expect(() => componentState(root)).toThrow(/web\/src\/installed.ts=modified.*摘要=不一致/);
  for (const cmd of ['status','relink','uninstall','pack','replace']) {
    expect(() => command(cmd, ...(cmd === 'replace' ? ['input'] : []))).toThrow('摘要=不一致');
  }
  expect(readFileSync(join(root,'GXSC-plugin/shared/index.ts'),'utf8')).toBe('uncommitted');
});

it('retains recoverable files after a second rename error during rollback', () => {
  command('install', 'input');
  write('fault.cjs', `
    const fs = require('node:fs');
    const rename = fs.renameSync;
    let n = 0;
    fs.renameSync = (...args) => {
      if (++n === 2 || n === 3) throw Error('test rename failure');
      return rename(...args);
    };
  `);
  const result = spawnSync(process.execPath, ['--require','./fault.cjs',cli,'replace','input'], { cwd:root, encoding:'utf8' });
  expect(result.status).not.toBe(0);
  const stage = readdirSync(root).find(name => name.startsWith('.cardien-stage-'));
  expect(stage).toBeTruthy();
  expect(result.stderr).toContain(stage);
  expect(existsSync(join(root, stage!, 'old/manifest.json'))).toBe(true);
  expect(existsSync(join(root, '.gxsc-install.json'))).toBe(true);
});

it.each([true, false])('installs and removes both plugins independently (game first: %s)', gameFirst => {
  const [first, second] = gameFirst ? [['--game'], []] : [[], ['--game']];
  command(...first, 'install', gameFirst ? 'game' : 'input');
  command(...second, 'uninstall');
  expect(componentState(root)).toBe('installed');
  command(...second, 'install', gameFirst ? 'input' : 'game');
  const entry = () => readFileSync(join(root, 'server/installed.ts'), 'utf8');
  expect(entry()).toContain('Game-plugin/server');
  expect(entry()).toContain('GXSC-plugin/server');
  command(...first, 'uninstall');
  expect(entry()).toContain(gameFirst ? 'GXSC-plugin/server' : 'Game-plugin/server');
  expect(entry()).not.toContain(gameFirst ? 'Game-plugin/server' : 'GXSC-plugin/server');
  command(...second, 'uninstall');
  expect(componentState(root)).toBe('core');
});

it('protects both plugins, modified entries and orphan receipts during Game operations', () => {
  // Exercise the game-specific executable and its argument forwarding, including failure.
  const game = (...args: string[]) => spawnSync(process.execPath, ['scripts/game-components.mjs', ...args], { cwd: root });
  expect(game('install', 'game').status).toBe(0);
  write('game/web/views/game/gamePeer.ts', 'next');
  expect(game('install', 'game').status).toBe(1);
  command('--game', 'replace', 'game');
  write('web/src/installed.ts', 'custom');
  expect(() => command('--game', 'relink')).toThrow('web/src/installed.ts=modified');
  expect(readFileSync(join(root, 'web/src/installed.ts'), 'utf8')).toBe('custom');
  write('web/src/installed.ts', readFileSync('scripts/cardien-stubs/web.txt', 'utf8'));
  command('--game', 'relink');
  write('.gxsc-install.json', '{}');
  expect(() => command('--game', 'uninstall')).toThrow('插件目录缺失');
  rmSync(join(root, '.gxsc-install.json'));
  write('Game-plugin/web/views/game/gamePeer.ts', 'local edits');
  expect(() => command('--game', 'replace', 'game')).toThrow('摘要=不一致');
  expect(() => command('--game', 'uninstall')).toThrow('摘要=不一致');
  expect(() => command('install', 'input')).toThrow('摘要=不一致');
});

it('upgrades a verified pre-split GXSC checkout without mixing game providers', () => {
  command('install', 'input');
  for (const [file, ref] of [['server/installed.ts', '../GXSC-plugin/server/index'],
    ['shared/installed.ts', '../GXSC-plugin/shared/index'], ['web/src/installed.ts', '../../GXSC-plugin/web/index']]) {
    write(file, `export * from '${ref}';\n`);
  }
  write('GXSC-plugin/public/game/js/engine.js', 'legacy');
  write('.gxsc-install.json', JSON.stringify({ digest: digest(join(root, 'GXSC-plugin')) }));
  expect(() => command('--game', 'install', 'game')).toThrow('旧版 GXSC');
  command('replace', 'input');
  expect(existsSync(join(root, 'GXSC-plugin/public/game'))).toBe(false);
  command('--game', 'install', 'game');
  expect(componentState(root)).toBe('installed');
});
