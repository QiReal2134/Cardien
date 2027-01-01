import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';

it('rebuilds a corrupted test snapshot before returning a usable database', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cardien-snapshot-test-'));
  try {
    for (const key of ['TEMP', 'TMP', 'TMPDIR']) vi.stubEnv(key, dir);
    const open = async () => {
      vi.resetModules();
      const { createPgliteDb } = await import('@server/db/client');
      const handle = await createPgliteDb({ applySchema: true });
      try {
        expect((await handle.client.query('SELECT 1 FROM posts LIMIT 1')).rows).toEqual([]);
        // A second client must not inherit tables created by the first.
        await handle.client.exec('CREATE TABLE private_probe (id int)');
      } finally {
        await handle.close();
      }
    };
    await open();
    const name = (await readdir(dir)).find(f => f.startsWith('cardien-pglite-snap-'))!;
    const path = join(dir, name);
    await writeFile(path, new Uint8Array(1024));
    await open();
    expect((await readFile(path)).length).toBeGreaterThan(1024);
    await open();
    const { setup } = await import('@server/db/test-snapshot');
    const teardown = await setup();
    expect(teardown).toBeTypeOf('function');
    try {
      await rm(path);
      await open();
      await open();
      expect(await readdir(dir)).not.toContain(name);
    } finally {
      teardown?.();
    }
  } finally {
    vi.unstubAllEnvs();
    await rm(dir, { recursive: true, force: true });
  }
});
