import { EventEmitter } from 'node:events';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const spawn = vi.hoisted(() => vi.fn(() => new EventEmitter()));
vi.mock('node:child_process', () => ({ spawn }));
vi.mock('node:os', () => ({ availableParallelism: () => 8 }));

const { runChecks } = await vi.importActual<{
  runChecks: (options: { cwd: string; serial?: boolean; test?: boolean; build?: boolean; testFiles?: string[] }) => Promise<number>;
}>('../scripts/run-checks.mjs');

beforeEach(() => {
  vi.spyOn(process, 'availableMemory').mockReturnValue(8 * 2 ** 30);
  vi.spyOn(console, 'log').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  spawn.mockClear();
});

function finish(index: number, code: number | null) {
  spawn.mock.results[index].value.emit('close', code, code === null ? 'SIGTERM' : null);
}

it('starts checks together in the selected worktree and waits for every child even on failure', async () => {
  const done = vi.fn();
  const checks = runChecks({ cwd: 'worktree' }).then(done);
  expect(spawn).toHaveBeenCalledTimes(3);
  expect(spawn).toHaveBeenNthCalledWith(2, process.execPath, [
    join('worktree', 'node_modules/vitest/vitest.mjs'), 'run', '--minWorkers=1', '--maxWorkers=5',
  ], { cwd: 'worktree', stdio: 'inherit' });
  finish(1, 7);
  finish(0, 0);
  await new Promise((resolve) => setImmediate(resolve));
  expect(done).not.toHaveBeenCalled();
  finish(2, 0);
  await checks;
  expect(done).toHaveBeenCalledWith(7);
});

it.each([true, false])('stops at the first failed stage in serial mode (explicit: %s)', async (serial) => {
  if (!serial) vi.mocked(process.availableMemory).mockReturnValue(2 * 2 ** 30);
  const checks = runChecks({ cwd: '.', serial });
  expect(spawn).toHaveBeenCalledTimes(1);
  finish(0, null);
  expect(await checks).not.toBe(0);
  expect(spawn).toHaveBeenCalledTimes(1);
});

it('keeps typechecking when tests and build are explicitly omitted', async () => {
  const checks = runChecks({ cwd: '.', test: false, build: false });
  expect(spawn).toHaveBeenCalledTimes(1);
  expect(spawn).toHaveBeenCalledWith(process.execPath, [join('node_modules', 'vue-tsc/bin/vue-tsc.js'), '--noEmit'], expect.anything());
  finish(0, 0);
  expect(await checks).toBe(0);
});

it('forwards testFiles and caps workers at 6 on high-memory machines', async () => {
  vi.spyOn(process, 'availableMemory').mockReturnValue(16 * 2 ** 30);
  const checks = runChecks({
    cwd: 'worktree',
    testFiles: ['test/cardien-core.integration.test.ts'],
  });
  expect(spawn).toHaveBeenCalledTimes(3);
  expect(spawn).toHaveBeenNthCalledWith(2, process.execPath, [
    join('worktree', 'node_modules/vitest/vitest.mjs'),
    'run', '--minWorkers=1', '--maxWorkers=6', 'test/cardien-core.integration.test.ts',
  ], { cwd: 'worktree', stdio: 'inherit' });
  finish(0, 0);
  finish(1, 0);
  finish(2, 0);
  expect(await checks).toBe(0);
});
