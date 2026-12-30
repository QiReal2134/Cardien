#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { checked, componentState, composedLink, copyCore, copyGamePlugin, copyPlugin, pluginSpecs, validateGamePlugin, digest, entries, fail, validatePlugin } from './component-files.mjs';

// Resolve relative input against the operator's cwd, but always modify the core containing this script.
const root = fs.realpathSync(fileURLToPath(new URL('..', import.meta.url)));
const game = process.argv[2] === '--game';
const key = game ? 'game' : 'gxsc';
const spec = pluginSpecs[key];
const extension = checked(root, spec.dir);
const receipt = checked(root, spec.receipt);
const validate = game ? validateGamePlugin : validatePlugin;
const copyPackage = game ? copyGamePlugin : copyPlugin;
const exists = fs.existsSync;
const json = target => JSON.parse(fs.readFileSync(target, 'utf8'));
const removeStage = p => fs.rmSync(p, { recursive: true, force: true });

function state(migrateGxsc = false) {
  const current = componentState(root, { migrateGxsc: !game && migrateGxsc });
  return exists(extension) ? current : 'core';
}
class IncompleteRollback extends Error {}

// Rename a completed stage into place. On ordinary I/O failure undo all completed renames.
function transaction(operations) {
  const done = [];
  try {
    for (const [from,to] of operations) {
      if (exists(to)) fail('目标已存在：' + to);
      fs.renameSync(from,to);
      done.push([from,to]);
    }
  } catch (error) {
    const rollbackErrors = [];
    for (const [from,to] of done.reverse()) {
      try {
        fs.renameSync(to,from);
      } catch (rollbackErr) {
        rollbackErrors.push(`${to} -> ${from}: ${rollbackErr.message}`);
      }
    }
    if (rollbackErrors.length > 0) {
      throw new IncompleteRollback(`${error.message}（部分回滚失败：${rollbackErrors.join('; ')}）`);
    }
    throw error;
  }
}
function stageAt(parent, task) {
  const tmp = fs.mkdtempSync(path.join(parent, '.cardien-stage-'));
  let keep = false;
  try { return task(tmp); }
  catch (err) {
    if (err instanceof IncompleteRollback) {
      keep = true;
      err.message += '。恢复文件已保留在 ' + tmp;
    }
    throw err;
  } finally { if (!keep) removeStage(tmp); }
}
function replaceEntries(tmp, enabling) {
  const moves = [];
  for (const [id, [rel]] of Object.entries(entries)) {
    const dest = checked(root, rel);
    const next = path.join(tmp,id+'.new');
    fs.writeFileSync(next, composedLink(root, id, { [key]: enabling }));
    moves.push([dest,path.join(tmp,id+'.old')],[next,dest]);
  }
  return moves;
}

// Restore only a verified installation after a core checkout resets its tracked entries.
function relink() {
  if (!exists(receipt)) fail('缺少安装回执：' + spec.receipt);
  componentState(root, { allowResetEntries: true });
  stageAt(root, tmp => transaction(replaceEntries(tmp,true)));
}

function install(raw, replace = false) {
  if (!raw) fail('请提供扩展目录：npm run ' + key + ':install -- ../' + spec.id);
  const src = fs.realpathSync(path.resolve(raw));
  const current = state(replace);
  validate(src);
  if (replace && current !== 'installed') fail('只能更新已安装的扩展');
  const cmp = p => (process.platform === 'win32' ? p.toLowerCase() : p);
  if (current === 'core' && componentState(root) === 'source') fail('请先将源码集成组件安装到独立核心包');
  if (current === 'source') {
    if (cmp(src) !== cmp(extension) && digest(src) !== digest(extension)) fail('当前为源码集成，拒绝替换仓库扩展目录');
    return console.log(`${spec.id} 已随源码集成`);
  }
  if (cmp(src) === cmp(root) || cmp(root).startsWith(cmp(src) + path.sep)) fail('不能从核心目录或其祖先安装');
  stageAt(root,tmp => {
    const pkg = path.join(tmp,'new-package');
    copyPackage(src,pkg);
    const checksum = digest(pkg);
    if (current === 'installed' && !replace) {
      if (checksum !== json(receipt).digest) fail('已安装另一份扩展，请先卸载');
      return console.log(`${spec.id} 已安装`);
    }
    const rec = path.join(tmp,'receipt');
    fs.writeFileSync(rec,JSON.stringify({ digest: checksum })+'\n');
    if (replace) {
      transaction([[extension,path.join(tmp,'old')],[receipt,path.join(tmp,'old-receipt')],[pkg,extension],...replaceEntries(tmp,true),[rec,receipt]]);
    } else {
      transaction([[pkg,extension],...replaceEntries(tmp,true),[rec,receipt]]);
    }
    console.log(`已安装 ${spec.id}；请重新构建前端并重启服务`);
  });
}
function uninstall() {
  const current = state(true);
  if (current === 'source') fail(`源码集成模式；不会删除仓库内 ${spec.id}。请在独立核心包中操作`);
  if (current === 'core') return console.log(`${spec.id} 未安装`);
  stageAt(root,tmp => {
    transaction([...replaceEntries(tmp,false),[extension,path.join(tmp,'old-package')],[receipt,path.join(tmp,'receipt')]]);
    console.log(`已卸载 ${spec.id}；保留数据库，请重新构建前端并重启服务`);
  });
}

function pack() {
  if (componentState(root) === 'core') fail('请先安装要打包的组件');
  const active = Object.values(pluginSpecs).filter(s => exists(checked(root,s.dir)));
  const dist = checked(root,'dist');
  fs.mkdirSync(dist,{ recursive:true });
  const outputReceipt = checked(dist,'.cardien-components.json');
  const previous = exists(outputReceipt) ? json(outputReceipt) : {};
  const outputs = ['Cardien', ...active.map(s => s.dir)];
  for (const name of outputs) {
    const dest = checked(dist,name);
    if (exists(dest) && previous[name] !== digest(dest)) fail('输出目录已修改或非本工具生成，请先另存：' + dest);
  }
  stageAt(dist,tmp => {
    copyCore(root,path.join(tmp,'Cardien'));
    for (const s of active) {
      const copy = s === pluginSpecs.game ? copyGamePlugin : copyPlugin;
      copy(checked(root,s.dir),path.join(tmp,s.dir));
    }
    const hashes = Object.fromEntries(outputs.map(name => [name,digest(path.join(tmp,name))]));
    for (const s of Object.values(pluginSpecs)) {
      if (!outputs.includes(s.dir) && exists(checked(dist,s.dir)) && previous[s.dir]) hashes[s.dir] = previous[s.dir];
    }
    fs.writeFileSync(path.join(tmp,'manifest'),JSON.stringify(hashes,null,2)+'\n');
    const moves = [];
    for (const name of outputs) {
      const dest = checked(dist,name);
      if (exists(dest)) moves.push([dest,path.join(tmp,name+'.previous')]);
      moves.push([path.join(tmp,name),dest]);
    }
    if (exists(outputReceipt)) moves.push([outputReceipt,path.join(tmp,'previous-receipt')]);
    moves.push([path.join(tmp,'manifest'),outputReceipt]);
    transaction(moves);
    for (const name of outputs) console.log(path.join(dist,name));
  });
}

function acquireLock(lockDir) {
  const ownerFile = path.join(lockDir, 'owner.json');
  const isProcessAlive = (pid) => {
    if (!Number.isInteger(pid) || pid <= 0) return false;
    try {
      process.kill(pid, 0);
      return true;
    } catch (err) {
      return err?.code === 'EPERM';
    }
  };
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      fs.mkdirSync(lockDir);
      fs.writeFileSync(ownerFile, JSON.stringify({ pid: process.pid, startedAt: Date.now() }) + '\n');
      return () => {
        fs.rmSync(ownerFile, { force: true });
        try { fs.rmdirSync(lockDir); } catch { /* ignore */ }
      };
    } catch (err) {
      if (err?.code !== 'EEXIST' || attempt === 1) throw err;
      try {
        const meta = json(ownerFile);
        const staleByPid = meta?.pid && !isProcessAlive(Number(meta.pid));
        const staleByAge = Number.isFinite(meta?.startedAt) && Date.now() - meta.startedAt > 10 * 60_000;
        if (staleByPid || (!meta?.pid && staleByAge)) {
          fs.rmSync(lockDir, { recursive: true, force: true });
          continue;
        }
      } catch {
        // If owner.json is missing/corrupted and directory is old, clear it; otherwise fail safely.
        const stat = fs.statSync(lockDir, { throwIfNoEntry: false });
        if (stat && Date.now() - stat.mtimeMs > 10 * 60_000) {
          fs.rmSync(lockDir, { recursive: true, force: true });
          continue;
        }
      }
      fail('另一个组件操作正在进行中：' + lockDir);
    }
  }
  fail('无法获取组件操作锁：' + lockDir);
}

const [cmd,...args] = process.argv.slice(game ? 3 : 2);
try {
  if (!['status','install','replace','relink','uninstall','pack'].includes(cmd) || args.length !== (['install','replace'].includes(cmd) ? 1 : 0)) {
    fail('用法：node scripts/components.mjs status | install <扩展目录> | uninstall | pack');
  }
  if (cmd === 'status') console.log({core:`未安装 ${spec.id}`,installed:`已安装 ${spec.id}`,source:`${spec.id} 已随源码集成`}[state()]);
  else {
    const lock = checked(root,'.cardien-components.lock');
    const releaseLock = acquireLock(lock);
    try {
      if (cmd === 'install') install(args[0]);
      else if (cmd === 'replace') install(args[0],true);
      else if (cmd === 'relink') relink();
      else if (cmd === 'uninstall') uninstall();
      else pack();
    } finally { releaseLock(); }
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
