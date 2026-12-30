import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';

const { canReuseDependencies, remoteTagCommit } = await vi.importActual<{
  canReuseDependencies: (root: string, checkout: string) => boolean;
  remoteTagCommit: (output: string, tag: string) => string | undefined;
}>('../scripts/release-inputs.mjs');

it('resolves lightweight and annotated plugin tags from git ls-remote', () => {
  const ref = 'refs/tags/v1.3.6';
  const direct = `other\t${ref}0\r\nobject\t${ref}\r\n`;
  expect(remoteTagCommit(direct, 'v1.3.6')).toBe('object');
  expect(remoteTagCommit(direct + `commit\t${ref}^{}\n`, 'v1.3.6')).toBe('commit');
  expect(remoteTagCommit(direct, 'v1.3')).toBeUndefined();
});

it('requires a matching lock and installed build tools before reusing node_modules', () => {
  const root = mkdtempSync(join(tmpdir(), 'cardien-deps-'));
  const checkout = join(root, 'checkout');
  const modules = join(root, 'node_modules');
  try {
    mkdirSync(checkout);
    const tool = { version: '1.0.0', integrity: 'original' };
    const packages = { 'node_modules/vite': tool, 'node_modules/other-platform': { optional: true } };
    const lock = JSON.stringify({ packages });
    writeFileSync(join(root, 'package-lock.json'), lock);
    writeFileSync(join(checkout, 'package-lock.json'), lock);
    expect(canReuseDependencies(root, checkout)).toBe(false);
    for (const pkg of ['vue-tsc', 'vitest', 'vite']) {
      mkdirSync(join(modules, pkg), { recursive: true });
      writeFileSync(join(modules, pkg, 'package.json'), '{}');
    }
    const installed = join(modules, '.package-lock.json');
    writeFileSync(installed, JSON.stringify({ packages: { 'node_modules/vite': tool } }));
    expect(canReuseDependencies(root, checkout)).toBe(true);
    writeFileSync(installed, JSON.stringify({ packages: { 'node_modules/vite': { ...tool, integrity: 'different' } } }));
    expect(canReuseDependencies(root, checkout)).toBe(false);
    writeFileSync(installed, lock);
    writeFileSync(join(checkout, 'package-lock.json'), '{}');
    expect(canReuseDependencies(root, checkout)).toBe(false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
