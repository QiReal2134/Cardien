import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

// ls-remote prints "<object id>\t<ref>". Annotated tags have a second, peeled line.
export function remoteTagCommit(output, tag) {
  const ref = `refs/tags/${tag}`;
  let direct;
  for (const line of output.split(/\r?\n/)) {
    const [oid, name] = line.split(/\s+/);
    if (name === `${ref}^{}`) return oid;
    if (name === ref) direct = oid;
  }
  return direct;
}

// Comparing two checkouts alone cannot detect an old or production-only npm install.
export function canReuseDependencies(root, checkout) {
  try {
    const lock = readFileSync(join(checkout, 'package-lock.json'));
    if (!lock.equals(readFileSync(join(root, 'package-lock.json')))) return false;
    const expected = JSON.parse(lock.toString('utf8')).packages;
    const installed = JSON.parse(readFileSync(join(root, 'node_modules/.package-lock.json'), 'utf8')).packages;
    for (const [path, pkg] of Object.entries(expected)) {
      if (!path || (pkg.optional && !installed[path])) continue;
      if (!installed[path] || installed[path].version !== pkg.version || installed[path].integrity !== pkg.integrity) return false;
    }
    return ['vue-tsc', 'vitest', 'vite'].every(pkg => existsSync(join(root, 'node_modules', pkg, 'package.json')));
  } catch {
    return false;
  }
}
