import { componentState } from './scripts/component-files.mjs';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vue from '@vitejs/plugin-vue';
import { defineConfig } from 'vitest/config';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
componentState(__dirname);
const gxsc = existsSync(path.join(__dirname, 'GXSC-plugin'));
const game = existsSync(path.join(__dirname, 'Game-plugin'));
const profile = gxsc ? (game ? 'both' : 'gxsc') : (game ? 'game' : 'core');

export default defineConfig({
  plugins: [vue()],
  // Release worktrees share node_modules. Keep their test timings independent.
  cacheDir: path.resolve(__dirname, 'node_modules/.cache/cardien', profile),
  publicDir: path.resolve(__dirname, 'web/public'),
  resolve: {
    alias: {
      '@shared': path.resolve(__dirname, 'shared'),
      '@server': path.resolve(__dirname, 'server'),
      '@web': path.resolve(__dirname, 'web/src'),
    },
  },
  test: {
    environment: 'node',
    globalSetup: process.env.CARDIEN_SHARE_SNAPSHOT === '1' ? ['server/db/test-snapshot.ts'] : [],
    include: ['test/**/*.test.ts', 'GXSC-plugin/test/**/*.test.ts', 'Game-plugin/test/**/*.test.ts'],
    // Only files coupled to GXSC-plugin routes/features live under test/with-gxsc/.
    // Nearly-core suites use narrow GXSC_INSTALLED guards in test/ so pure-core releases still run them.
    exclude: !gxsc ? ['test/with-gxsc/**'] : [],
    // Steady limit for concurrent deployment simulations, each with its own Bash and Node processes.
    maxConcurrency: 2,
    testTimeout: 30000,
    hookTimeout: 30000,
  },
});
