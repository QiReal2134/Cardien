import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { componentState } from '../scripts/component-files.mjs';

let root: string;
let cli: string;
function write(rel: string, content: string) {
  const path = join(root, rel);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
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
  for (const name of ['server/index.ts','shared/index.ts','web/index.ts','web/views/game/GameView.vue',
    'web/views/admin/PluginsView.vue', ...['audio','engine','sprites-inline','renderer','worlds'].map(k => 'public/game/js/' + k + '.js')]) {
    write('input/' + name, 'original');
  }
});
afterEach(() => { rmSync(root, { recursive:true, force:true }); });

it('agrees on core, installed, updated, relinked and uninstalled states', () => {
  expect(componentState(root)).toBe('core');
  expect(run('install','input').status).toBe(0);
  expect(componentState(root)).toBe('installed');
  write('input/shared/index.ts', 'replacement');
  expect(run('replace','input').status).toBe(0);
  expect(readFileSync(join(root,'GXSC-plugin/shared/index.ts'),'utf8')).toBe('replacement');
  write('server/installed.ts', readFileSync('scripts/cardien-stubs/server.txt','utf8'));
  expect(() => componentState(root)).toThrow(/server\/installed.ts=core.*摘要=一致/);
  expect(run('relink').status).toBe(0);
  expect(run('uninstall').status).toBe(0);
  expect(componentState(root)).toBe('core');
});

it('refuses to overwrite a modified installation, including after resetting an entry', () => {
  expect(run('install','input').status).toBe(0);
  write('GXSC-plugin/shared/index.ts', 'uncommitted');
  write('web/src/installed.ts', 'modified');
  expect(() => componentState(root)).toThrow(/web\/src\/installed.ts=modified.*摘要=不一致/);
  for (const cmd of ['status','relink','uninstall','pack','replace']) {
    expect(run(cmd, ...(cmd === 'replace' ? ['input'] : [])).status).not.toBe(0);
  }
  expect(readFileSync(join(root,'GXSC-plugin/shared/index.ts'),'utf8')).toBe('uncommitted');
});

it('retains recoverable files after a second rename error during rollback', () => {
  expect(run('install','input').status).toBe(0);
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
