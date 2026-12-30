import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';

export const entries = {
  server: ['server/installed.ts', '../GXSC-plugin/server/index'],
  shared: ['shared/installed.ts', '../GXSC-plugin/shared/index'],
  web: ['web/src/installed.ts', '../../GXSC-plugin/web/index'],
};
export const pluginSpecs = {
  gxsc: {
    id: 'GXSC-plugin',
    dir: 'GXSC-plugin',
    receipt: '.gxsc-install.json',
    refs: {
      server: '../GXSC-plugin/server/index',
      shared: '../GXSC-plugin/shared/index',
      web: '../../GXSC-plugin/web/index',
    },
  },
  game: {
    id: 'Game-plugin',
    dir: 'Game-plugin',
    receipt: '.game-install.json',
    refs: {
      server: '../Game-plugin/server/index',
      shared: '../Game-plugin/shared/index',
      web: '../../Game-plugin/web/index',
    },
  },
};
export function composedLink(root, id, enabled = {}) {
  const gxsc = enabled.gxsc ?? fs.existsSync(checked(root, pluginSpecs.gxsc.dir));
  const game = enabled.game ?? fs.existsSync(checked(root, pluginSpecs.game.dir));
  if (!gxsc && !game) return stub(root, id);
  const gx = pluginSpecs.gxsc.refs[id];
  const gm = pluginSpecs.game.refs[id];
  if (id === 'server') {
    if (!game) return `export * from '${gx}';\n`;
    if (!gxsc) return `export * from './extension-fallbacks';
export { createExtensionRoutes } from '${gm}';
`;
    // Live re-exports also work when a GXSC query imports a core service during startup.
    return `import { Hono } from 'hono';
import type { AppDeps, AppHonoEnv } from './routes/context';
import { createExtensionRoutes as gxscRoutes } from '${gx}';
import { createExtensionRoutes as gameRoutes } from '${gm}';
export * from '${gx}';

export function createExtensionRoutes(deps: AppDeps) {
  return new Hono<AppHonoEnv>().route('/', gxscRoutes(deps)).route('/', gameRoutes(deps));
}
`;
  }
  if (id === 'shared') {
    if (!gxsc || !game) return `export * from '${gxsc ? gx : gm}';
export const ${gxsc ? 'GAME' : 'GXSC'}_INSTALLED = false;
export const EXTENSIONS_INSTALLED = true;
`;
    return `import type { PluginDefinition, PluginFlags } from './plugins';
import * as gxsc from '${gx}';
import * as game from '${gm}';

export { GXSC_INSTALLED } from '${gx}';
export { GAME_INSTALLED } from '${gm}';
export const EXTENSIONS_INSTALLED = true;
export const PLUGIN_DEFINITIONS: readonly PluginDefinition[] = [...game.PLUGIN_DEFINITIONS, ...gxsc.PLUGIN_DEFINITIONS];
export const FORUM_PLUGINS: Readonly<PluginFlags> = { ...gxsc.FORUM_PLUGINS, game: game.FORUM_PLUGINS.game };
export const LEGACY_PLUGINS: Readonly<PluginFlags> = { ...gxsc.LEGACY_PLUGINS, game: game.LEGACY_PLUGINS.game };
`;
  }
  if (!game) return `export * from '${gx}';
export const hasGamePlugin = false;
export const preloadGameAssets = () => {};
`;
  if (!gxsc) return `export * from './extension-fallbacks';
export { hasGamePlugin, extensionRoutes, extensionAdminRoutes, getVisiblePlayLinks, preloadGameAssets, GamePlayLinks as PlayLinks } from '${gm}';
`;
  return `import * as gxsc from '${gx}';
import * as game from '${gm}';
export * from '${gx}';
export { hasGamePlugin, preloadGameAssets } from '${gm}';
export const extensionRoutes = [...game.extensionRoutes, ...gxsc.extensionRoutes];
export const extensionAdminRoutes = [...gxsc.extensionAdminRoutes, ...game.extensionAdminRoutes];
export const getVisiblePlayLinks = (config: Parameters<typeof gxsc.getVisiblePlayLinks>[0]) => [
  ...game.getVisiblePlayLinks(config), ...gxsc.getVisiblePlayLinks(config),
];
`;
}
export const stub = (root, id) => fs.readFileSync(checked(root, `scripts/cardien-stubs/${id}.txt`), 'utf8');
export const fail = (message) => { throw new Error(message); };

// Every destination is constructed from internal relative names; reject ancestor symlinks/junctions.
export function checked(root, rel) {
  if (typeof rel !== 'string' || path.isAbsolute(rel)) fail('无效路径：' + rel);
  const normalized = rel.replace(/\\/g, '/');
  const parts = normalized.split('/');
  if (parts.some(p => !p || p === '.' || p === '..')) fail('无效路径：' + rel);
  const resolvedRoot = path.resolve(root);
  let p = resolvedRoot;
  for (const part of parts) {
    p = path.join(p, part);
    const relativeToRoot = path.relative(resolvedRoot, p);
    if (!relativeToRoot || relativeToRoot.startsWith('..') || path.isAbsolute(relativeToRoot)) {
      fail('路径越界：' + p);
    }
    if (fs.lstatSync(p, { throwIfNoEntry: false })?.isSymbolicLink()) fail('不允许的链接：' + p);
  }
  return p;
}

export function walk(root, callback, allowDir = () => true, prefix = '') {
  for (const item of fs.readdirSync(prefix ? checked(root, prefix) : root, { withFileTypes: true })
    .sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0)) {
    const rel = prefix ? prefix + '/' + item.name : item.name;
    if (item.isDirectory()) {
      if (allowDir(rel)) walk(root, callback, allowDir, rel);
    } else if (item.isFile()) callback(rel);
    else fail('不允许的特殊文件：' + rel);
  }
}
export function digest(root) {
  const hash = createHash('sha256');
  walk(root, rel => {
    hash.update(JSON.stringify(rel)).update(':').update(createHash('sha256').update(fs.readFileSync(checked(root, rel))).digest());
  }, dir => { hash.update('dir:' + JSON.stringify(dir)); return true; });
  return hash.digest('hex');
}

function copy(root, out, rel) {
  const dest = checked(out, rel);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.copyFileSync(checked(root, rel), dest, fs.constants.COPYFILE_EXCL);
}
function sourceTree(root, out, dir, allowed) {
  const base = checked(root, dir);
  if (!fs.existsSync(base)) fail('缺少源码目录：' + dir);
  walk(base, name => {
    if (!name.split('/').some(p => p.startsWith('.') || /(?:~|\.bak)$/i.test(p)) && allowed.test(name)) copy(root, out, dir + '/' + name);
  }, p => !p.split('/').some(n => n.startsWith('.') || ['node_modules', 'coverage', 'dist', 'build', '__MACOSX'].includes(n)));
}

export function validatePlugin(root) {
  const json = JSON.parse(fs.readFileSync(checked(root, 'manifest.json'), 'utf8'));
  if (json.id !== 'GXSC-plugin' || json.cardienApi !== 1 || !/^\d+\.\d+\.\d+$/.test(json.version)) fail('GXSC-plugin 标识或接口版本不兼容');
  for (const id of Object.keys(entries)) {
    if (json.entries?.[id] !== id + '/index.ts') fail('扩展入口不符：' + id);
  }
  for (const name of ['server/index.ts', 'web/index.ts', 'shared/index.ts',
    'web/views/admin/PluginsView.vue']) {
    if (!fs.statSync(checked(root, name)).isFile()) fail('扩展文件缺失：' + name);
  }
  return json;
}

export function validateGamePlugin(root) {
  const json = JSON.parse(fs.readFileSync(checked(root, 'manifest.json'), 'utf8'));
  if (json.id !== 'Game-plugin' || json.cardienApi !== 1 || !/^\d+\.\d+\.\d+$/.test(json.version)) {
    fail('Game-plugin 标识或接口版本不兼容');
  }
  for (const id of Object.keys(entries)) {
    if (json.entries?.[id] !== id + '/index.ts') fail('Game-plugin 扩展入口不符：' + id);
  }
  for (const name of [
    'server/index.ts',
    'server/routes/game.ts',
    'server/services/game-matchmaker.ts',
    'shared/index.ts',
    'web/index.ts',
    'web/views/game/GameView.vue',
    'web/views/game/gamePeer.ts',
    'web/views/game/gameRelay.ts',
    'web/views/game/progressStore.ts',
    'web/game-api.ts',
    'shared/game.ts',
    'web/components/GamePlayLinks.vue',
    'web/play-links.ts',
    ...['ch1','ch2','ch3','versus'].map(name => 'public/game/data/' + name + '.json'),
    'web/views/game/levelDevilController.ts',
    'public/game/js/audio.js',
    'public/game/js/worlds.js',
    'public/game/js/engine.js',
    'public/game/js/sprites-inline.js',
    'public/game/js/renderer.js',
  ]) {
    if (!fs.statSync(checked(root, name), { throwIfNoEntry: false })?.isFile()) {
      fail('Game-plugin 文件缺失：' + name);
    }
  }
  return json;
}

// The CLI, Vite and Vitest must agree on which routes actually exist.
export function componentState(root, { allowResetEntries = false, migrateGxsc = false } = {}) {
  const normalize = s => s.replace(/\r\n/g, '\n');
  const active = Object.values(pluginSpecs).filter(spec => fs.existsSync(checked(root, spec.dir)));
  const embeddedGame = active.includes(pluginSpecs.gxsc) && fs.existsSync(checked(root, 'GXSC-plugin/public/game'));
  const legacy = migrateGxsc && embeddedGame && active.length === 1;
  if (embeddedGame && !legacy) fail('旧版 GXSC 已包含游戏，请先用 gxsc:replace 更新为拆分版');
  const states = Object.entries(entries).map(([id, [rel]]) => {
    const file = checked(root, rel);
    if (!fs.existsSync(file)) return [rel, 'missing'];
    const text = normalize(fs.readFileSync(file, 'utf8'));
    const expected = legacy ? `export * from '${pluginSpecs.gxsc.refs[id]}';\n` : composedLink(root, id);
    return [rel, text === normalize(stub(root, id)) ? 'core' : text === normalize(expected) ? 'extension' : 'modified'];
  });
  const receipts = Object.values(pluginSpecs).filter(spec => fs.existsSync(checked(root, spec.receipt)));
  const managed = receipts.length === active.length && receipts.every(s => active.includes(s));
  if (active.length === 0 && receipts.length === 0 &&
      states.every(([, value]) => value === 'core')) return 'core';
  let checksum = managed ? '一致' : '缺少插件回执';
  for (const spec of active) {
    const receipt = checked(root, spec.receipt);
    if (!fs.existsSync(receipt)) continue;
    try {
      if (JSON.parse(fs.readFileSync(receipt, 'utf8')).digest !== digest(checked(root, spec.dir))) checksum = '不一致';
    } catch { checksum = '回执不可读'; }
  }
  if (receipts.some(spec => !active.includes(spec))) checksum = '插件目录缺失';
  const detail = states.map(pair => pair.join('=')).join(', ') + '，摘要=' + checksum;
  if (active.length > 0 && states.every(([, value]) => value === 'extension' || ((allowResetEntries || legacy) && value === 'core'))) {
    for (const spec of active) {
      if (spec.id === 'GXSC-plugin') validatePlugin(checked(root, spec.dir));
      else validateGamePlugin(checked(root, spec.dir));
    }
    if (!receipts.length) return 'source';
    if (checksum === '一致') return 'installed';
  }
  fail('扩展安装状态异常，已保留现有文件。请先备份，再在干净目录重新安装。' + detail);
}

export function copyPlugin(root, out) {
  validatePlugin(root);
  if (fs.existsSync(checked(root, 'public/game'))) fail('请使用已拆分游戏的 GXSC-plugin');
  fs.mkdirSync(out);
  for (const name of ['manifest.json','README.md','LICENSE']) {
    if (fs.existsSync(checked(root,name))) copy(root,out,name);
  }
  for (const dir of ['server','shared','web']) sourceTree(root,out,dir,/\.(?:ts|vue|css)$/);
  if (fs.existsSync(checked(root,'web/christmas'))) sourceTree(root,out,'web/christmas',/\.(?:jpg|png)$/);
  if (fs.existsSync(checked(root,'test'))) sourceTree(root,out,'test',/\.test\.ts$/);
  validatePlugin(out);
}

export function copyGamePlugin(root, out) {
  validateGamePlugin(root);
  fs.mkdirSync(out);
  for (const name of ['manifest.json', 'README.md', 'LICENSE']) {
    if (fs.existsSync(checked(root, name))) copy(root, out, name);
  }
  for (const dir of ['server', 'shared', 'web']) sourceTree(root, out, dir, /\.(?:ts|vue|css)$/);
  if (fs.existsSync(checked(root, 'test'))) sourceTree(root, out, 'test', /\.test\.ts$/);
  sourceTree(root, out, 'public/game', /\.(?:js|json|png|ogg)$/);
  validateGamePlugin(out);
}

export function copyCore(root, out) {
  fs.mkdirSync(out);
  for (const name of [
    'package.json','package-lock.json','tsconfig.json','vitest.config.ts','drizzle.config.ts',
    'README.md','RELEASE.md','.env.example','.gitignore','.gitattributes',
    'web/index.html','web/vite.config.ts',
    ...['components.mjs','game-components.mjs','component-files.mjs','component-files.d.mts','check.mjs','db-dev.ts','dev.mjs','migrate-from-v1.ts','migrate-runtime.ts','release.mjs','release-inputs.mjs','run-checks.mjs'].map(n=>'scripts/'+n),
    ...Object.keys(entries).map(n=>'scripts/cardien-stubs/'+n+'.txt'),
    ...['nginx.conf','nginx-security-headers.conf','cardien-api.service','cardien-update.path','cardien-update.service','install-update-units.sh','update-runner.sh','update-steps.json','update-steps.sh','update.sh'].map(n=>'deploy/'+n),
    ...['architecture-v2.md','community-guidelines.md','plugins.md','privacy-policy.md','ui-guidelines.md'].map(n=>'docs/'+n),
    ...['apple-touch-icon.png','favicon-32x32.png','favicon-48x48.png','favicon.ico','icon-192.png','icon-512.png','logo.svg','manifest.webmanifest','me-bg-default.jpg','poster-default.png','sw.js','theme-init.js'].map(n=>'web/public/'+n),
  ]) copy(root,out,name);
  sourceTree(root,out,'test',/\.(?:test\.ts|md)$/);
  for (const dir of ['server','shared']) sourceTree(root,out,dir,/\.ts$/);
  sourceTree(root,out,'web/src',/\.(?:ts|vue|css)$/);
  sourceTree(root,out,'drizzle',/^(?:\d+_[\w-]+\.sql|meta\/[\w-]+\.json)$/);
  for (const [id, [rel]] of Object.entries(entries)) fs.writeFileSync(checked(out,rel),stub(root,id));
}
