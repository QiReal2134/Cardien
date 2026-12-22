import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';

export const entries = {
  server: ['server/installed.ts', '../GXSC-plugin/server/index'],
  shared: ['shared/installed.ts', '../GXSC-plugin/shared/index'],
  web: ['web/src/installed.ts', '../../GXSC-plugin/web/index'],
};
export const link = (id) => `export * from '${entries[id][1]}';\n`;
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
    'web/views/game/GameView.vue', 'web/views/admin/PluginsView.vue',
    'public/game/js/audio.js', 'public/game/js/worlds.js', 'public/game/js/engine.js',
    'public/game/js/sprites-inline.js', 'public/game/js/renderer.js']) {
    if (!fs.statSync(checked(root, name)).isFile()) fail('扩展文件缺失：' + name);
  }
  return json;
}

// The CLI, Vite and Vitest must agree on which routes actually exist.
export function componentState(root) {
  const extension = checked(root, 'GXSC-plugin');
  const receipt = checked(root, '.gxsc-install.json');
  const normalize = s => s.replace(/\r\n/g, '\n');
  const states = Object.entries(entries).map(([id, [rel]]) => {
    const file = checked(root, rel);
    if (!fs.existsSync(file)) return [rel, 'missing'];
    const text = normalize(fs.readFileSync(file, 'utf8'));
    return [rel, text === normalize(stub(root, id)) ? 'core' : text === link(id) ? 'extension' : 'modified'];
  });
  const present = fs.existsSync(extension);
  const managed = fs.existsSync(receipt);
  if (!present && !managed && states.every(([, value]) => value === 'core')) return 'core';
  let checksum = managed ? '缺少插件' : '无回执';
  if (present && managed) {
    const hash = digest(extension);
    try {
      checksum = JSON.parse(fs.readFileSync(receipt, 'utf8')).digest === hash ? '一致' : '不一致';
    } catch { checksum = '回执不可读'; }
  }
  const detail = states.map(pair => pair.join('=')).join(', ') + '，摘要=' + checksum;
  if (present && states.every(([, value]) => value === 'extension')) {
    validatePlugin(extension);
    if (!managed) return 'source';
    if (checksum === '一致') return 'installed';
  }
  fail('扩展安装状态异常，已保留现有文件。请先备份，再在干净目录重新安装。' + detail);
}

export function copyPlugin(root, out) {
  validatePlugin(root);
  fs.mkdirSync(out);
  for (const name of ['manifest.json','README.md','LICENSE']) {
    if (fs.existsSync(checked(root,name))) copy(root,out,name);
  }
  for (const dir of ['server','shared','web']) sourceTree(root,out,dir,/\.(?:ts|vue|css)$/);
  if (fs.existsSync(checked(root,'web/christmas'))) sourceTree(root,out,'web/christmas',/\.(?:jpg|png)$/);
  if (fs.existsSync(checked(root,'test'))) sourceTree(root,out,'test',/\.test\.ts$/);
  sourceTree(root,out,'public/game',/\.(?:js|json|png|ogg)$/);
  validatePlugin(out);
}

export function copyCore(root, out) {
  fs.mkdirSync(out);
  for (const name of [
    'package.json','package-lock.json','tsconfig.json','vitest.config.ts','drizzle.config.ts',
    'README.md','RELEASE.md','.env.example','.gitignore','.gitattributes',
    'web/index.html','web/vite.config.ts',
    ...['components.mjs','component-files.mjs','component-files.d.mts','check.mjs','db-dev.ts','dev.mjs','migrate-from-v1.ts','migrate-runtime.ts','release.mjs','run-checks.mjs'].map(n=>'scripts/'+n),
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
