import { createHash, randomUUID } from 'node:crypto';
import { readFile, rename, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { getEnvironmentData, setEnvironmentData } from 'node:worker_threads';
import type { PGlite } from '@electric-sql/pglite';
import { applyInitialSchemaToPglite, readAllMigrationSql } from './migrations.js';

type Snapshot = {
  path: string;
  engineKey: string;
  blob: Blob;
  engine?: { fsBundle?: Blob; wasmModule?: WebAssembly.Module };
};
let snapshotPromise: Promise<Snapshot> | undefined;

// Vitest only. Store the checksum and tar together so a concurrent reader
// always sees a complete generation, including during cache replacement.
async function loadOrBuildPgliteSnapshot(prepareEngine = false): Promise<Snapshot> {
  const ddl = await readAllMigrationSql();
  const dir = dirname(createRequire(import.meta.url).resolve('@electric-sql/pglite'));
  const { version } = JSON.parse(await readFile(resolve(dir, '../package.json'), 'utf8'));
  const key = createHash('sha256').update('v2:' + version + ':').update(ddl).digest('hex');
  const path = join(tmpdir(), 'cardien-pglite-snap-' + key + '.bin');
  // Share immutable engine assets across temporary directories, keeping each database isolated.
  const engineKey = `cardien:pglite:${dir}:${version}`;
  const shared = getEnvironmentData(path) as Snapshot | undefined;
  if (shared?.engineKey === engineKey && shared.blob instanceof Blob) return shared;
  const inputs = { path, engineKey, engine: getEnvironmentData(engineKey) as Snapshot['engine'] };
  if (prepareEngine && !inputs.engine) {
    const [fsBundle, wasmModule] = await Promise.all([
      readFile(join(dir, 'postgres.data')).then(bytes => new Blob([bytes])).catch(() => undefined),
      readFile(join(dir, 'postgres.wasm')).then(bytes => WebAssembly.compile(bytes)).catch(() => undefined),
    ]);
    inputs.engine = { fsBundle, wasmModule };
  }
  const digest = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest();
  try {
    const cached = await readFile(path);
    const bytes = cached.subarray(32);
    if (bytes.length && cached.subarray(0, 32).equals(digest(bytes))) return { ...inputs, blob: new Blob([bytes]) };
  } catch { /* cache miss */ }

  const { PGlite } = await import('@electric-sql/pglite');
  const seed = new PGlite(inputs.engine);
  try {
    await applyInitialSchemaToPglite(seed);
    const blob = await seed.dumpDataDir('none');
    const bytes = new Uint8Array(await blob.arrayBuffer());
    const temp = path + '.' + randomUUID() + '.tmp';
    try {
      await writeFile(temp, [digest(bytes), bytes]);
      await rename(temp, path);
    } catch {
      await rm(temp, { force: true }).catch(() => {});
    }
    return { ...inputs, blob };
  } finally {
    await seed.close().catch(() => {});
  }
}

// Thread workers inherit the immutable Blob without copying its bytes. The
// key includes the temporary directory, migration contents and engine version.
export async function setup() {
  const snapshot = await loadOrBuildPgliteSnapshot(true).catch(() => undefined);
  if (!snapshot) return;
  const { path, engineKey, engine } = snapshot;
  const previous = getEnvironmentData(path);
  const previousEngine = getEnvironmentData(engineKey);
  setEnvironmentData(engineKey, engine);
  setEnvironmentData(path, snapshot);
  return () => {
    setEnvironmentData(path, previous);
    setEnvironmentData(engineKey, previousEngine);
  };
}

export async function openTestDatabase(PGliteCtor: typeof PGlite) {
  const pending = snapshotPromise ??= loadOrBuildPgliteSnapshot();
  let client: PGlite | undefined;
  let snapshot: Snapshot | undefined;
  try {
    snapshot = await pending;
    client = new PGliteCtor({ loadDataDir: snapshot.blob, ...snapshot.engine });
    await client.waitReady;
    await client.query('SELECT 1 FROM posts LIMIT 0');
    return client;
  } catch {
    if (snapshotPromise === pending) {
      snapshotPromise = undefined;
      if (snapshot) {
        setEnvironmentData(snapshot.path, undefined);
        await rm(snapshot.path, { force: true }).catch(() => {});
      }
    }
    await client?.close().catch(() => {});
    return undefined;
  }
}
