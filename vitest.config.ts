import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vue from '@vitejs/plugin-vue';
import { defineConfig } from 'vitest/config';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  plugins: [vue()],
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
    include: ['test/**/*.test.ts', 'GXSC-plugin/test/**/*.test.ts'],
    // Only files coupled to GXSC-plugin routes/features live under test/with-gxsc/.
    // Nearly-core suites use narrow GXSC_INSTALLED guards in test/ so pure-core releases still run them.
    exclude: existsSync(path.resolve(__dirname, 'GXSC-plugin/manifest.json')) ? [] : ['test/with-gxsc/**'],
    testTimeout: 30000,
    hookTimeout: 30000,
  },
});
