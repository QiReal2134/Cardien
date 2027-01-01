import { EventEmitter } from 'node:events';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const spawn = vi.hoisted(() => vi.fn(() => new EventEmitter()));
vi.mock('node:child_process', () => ({ spawn }));
vi.mock('node:os', () => ({ availableParallelism: () => 8 }));

const { runChecks, pairBudget, runPair } = await vi.importActual<{
  pairBudget: (serial: boolean, full: boolean) => {parallel: boolean; core?: number; combo?: number};
  runPair: (parallel: boolean, first: () => Promise<number>, second: () => Promise<number>) => Promise<number[]>;
  runChecks: (options: { cwd: string; serial?: boolean; test?: boolean; build?: boolean; testFiles?: string[]; maxWorkers?: number; variant?: string }) => Promise<number>;
}>('../scripts/run-checks.mjs');

beforeEach(() => {
  vi.stubEnv('CARDIEN_MAX_WORKERS', undefined);
  vi.stubEnv('UV_THREADPOOL_SIZE', undefined);
  vi.stubEnv('NODE_COMPILE_CACHE', undefined);
  vi.spyOn(process, 'availableMemory').mockReturnValue(8 * 2 ** 30);
  vi.spyOn(console, 'log').mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllEnvs();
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
    join('worktree', 'node_modules/vitest/vitest.mjs'), 'run', '--pool=threads', '--minWorkers=1', '--maxWorkers=5',
  ], expect.objectContaining({
    cwd: 'worktree',
    stdio: 'inherit',
    env: expect.objectContaining({
      CARDIEN_SHARE_SNAPSHOT: '1',
      NODE_COMPILE_CACHE: join('worktree', 'node_modules/.cache/cardien/node'),
      UV_THREADPOOL_SIZE: '8',
    }),
  }));
  finish(1, 7);
  finish(0, 0);
  await new Promise((resolve) => setImmediate(resolve));
  expect(done).not.toHaveBeenCalled();
  finish(2, 0);
  await checks;
  expect(done).toHaveBeenCalledWith(7);
});

it('drains running checks when another child throws during spawn', async () => {
  const error = new Error('spawn failed');
  spawn.mockImplementationOnce(() => new EventEmitter()).mockImplementationOnce(() => { throw error; });
  const failed = vi.fn();
  const checks = runChecks({ cwd: 'worktree' }).catch(failed);
  expect(spawn).toHaveBeenCalledTimes(3);
  finish(0, 0);
  await new Promise((resolve) => setImmediate(resolve));
  expect(failed).not.toHaveBeenCalled();
  finish(2, 0);
  await checks;
  expect(failed).toHaveBeenCalledWith(error);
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

it('forwards testFiles, uses threads pool, sets UV_THREADPOOL_SIZE, and honors maxWorkers override', async () => {
  vi.spyOn(process, 'availableMemory').mockReturnValue(16 * 2 ** 30);
  const checks = runChecks({
    cwd: 'worktree',
    testFiles: ['test/cardien-core.integration.test.ts'],
    maxWorkers: 2,
  });
  expect(spawn).toHaveBeenCalledTimes(3);
  expect(spawn).toHaveBeenNthCalledWith(2, process.execPath, [
    join('worktree', 'node_modules/vitest/vitest.mjs'),
    'run', '--pool=threads', '--minWorkers=1', '--maxWorkers=2', 'test/cardien-core.integration.test.ts',
  ], expect.objectContaining({
    cwd: 'worktree',
    stdio: 'inherit',
    env: expect.objectContaining({ CARDIEN_SHARE_SNAPSHOT: '0' }),
  }));
  finish(0, 0);
  finish(1, 0);
  finish(2, 0);
  expect(await checks).toBe(0);
});

it.each([['2', 2], ['9', 3], ['0', 3], ['1.5', 3]] as const)('limits workers for CARDIEN_MAX_WORKERS=%s', async (value, expected) => {
  vi.stubEnv('CARDIEN_MAX_WORKERS', value);
  const checks = runChecks({ cwd: 'worktree', maxWorkers: 3, build: false });
  expect(spawn).toHaveBeenNthCalledWith(2, process.execPath, expect.arrayContaining(['--maxWorkers=' + expected]), expect.anything());
  finish(0, 0);
  finish(1, 0);
  expect(await checks).toBe(0);
});

it('inherits explicit threadpool and Node cache settings', async () => {
  vi.stubEnv('UV_THREADPOOL_SIZE', '12');
  vi.stubEnv('NODE_COMPILE_CACHE', 'custom-cache');
  const checks = runChecks({ cwd: 'worktree', build: false });
  expect(spawn.mock.calls[1]?.at(2)).toMatchObject({
    env: { UV_THREADPOOL_SIZE: '12', NODE_COMPILE_CACHE: 'custom-cache' },
  });
  finish(0, 0);
  finish(1, 0);
  expect(await checks).toBe(0);
});

it('keeps release typecheck caches apart even when node_modules is shared', async () => {
  const checks = runPair(true,
    () => runChecks({ cwd: 'first', test: false, build: false, variant: 'core' }),
    () => runChecks({ cwd: 'second', test: false, build: false, variant: 'gxsc' }),
  );
  for (const [i, variant] of ['core', 'gxsc'].entries()) {
    expect(spawn.mock.calls[i]?.at(1)).toEqual([
      expect.any(String), '--noEmit', '--incremental', '--tsBuildInfoFile',
      `node_modules/.cache/cardien/release-${variant}.tsbuildinfo`,
    ]);
    finish(i, 0);
  }
  expect(await checks).toEqual([0, 0]);
});

it('waits for the other worktree before propagating an exception', async () => {
  let finishSecond!: () => void;
  const done = vi.fn();
  const checks = runPair(true, async () => { throw new Error('start failed'); },
    () => new Promise<number>(resolve => { finishSecond = () => resolve(0); }),
  ).catch(done);
  await new Promise((resolve) => setImmediate(resolve));
  expect(done).not.toHaveBeenCalled();
  finishSecond();
  await checks;
  expect(done).toHaveBeenCalledWith(expect.objectContaining({ message: 'start failed' }));
});

it('shares the worker budget and waits for each serial build, stopping on failure', async () => {
  expect(pairBudget(true, true)).toEqual({ parallel: false });
  expect(pairBudget(false, true)).toEqual({ parallel: true, core: 1, combo: 1 });
  expect(pairBudget(false, false)).toEqual({ parallel: true, core: 1, combo: 3 });
  vi.mocked(process.availableMemory).mockReturnValue(7 * 2 ** 30);
  expect(pairBudget(false, false)).toEqual({ parallel: false });
  let release!: (status: number) => void;
  const second = vi.fn(async () => 0);
  const checks = runPair(false, () => new Promise<number>(resolve => { release = resolve; }), second);
  expect(second).not.toHaveBeenCalled();
  release(0);
  expect(await checks).toEqual([0, 0]);
  expect(await runPair(false, async () => 1, second)).toEqual([1]);
  expect(second).toHaveBeenCalledOnce();
});
