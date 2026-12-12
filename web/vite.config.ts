import { fileURLToPath, URL } from 'node:url';
import { tmpdir } from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import { defineConfig, type Plugin } from 'vite';
import vue from '@vitejs/plugin-vue';
import tailwindcss from '@tailwindcss/vite';
import Components from 'unplugin-vue-components/vite';
import { TDesignResolver } from 'unplugin-vue-components/resolvers';

const webDir = fileURLToPath(new URL('.', import.meta.url));
const rootDir = path.resolve(webDir, '..');

const TDESIGN_SUBPATH_MAP: Record<string, string> = {
  RadioGroup: 'radio',
  RadioButton: 'radio',
  Option: 'select',
  OptionGroup: 'select',
  TabPanel: 'tabs',
  FormItem: 'form',
};

function toKebabCase(name: string): string {
  return name.replace(/([a-z0-9])([A-Z])/g, '$1-$2').toLowerCase();
}

const baseTDesignResolver = TDesignResolver({
  library: 'vue-next',
  esm: false,
});

const GZIP_EXTS = new Set(['.js', '.css', '.html', '.svg', '.webmanifest', '.json']);

function gzipStaticPlugin(): Plugin {
  let outDir: string;
  return {
    name: 'cardien-gzip-static',
    apply: 'build',
    configResolved(config) {
      outDir = path.resolve(config.root, config.build.outDir);
    },
    closeBundle() {
      const walk = (dir: string) => {
        if (!fs.existsSync(dir)) return;
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
          const full = path.join(dir, entry.name);
          if (entry.isDirectory()) {
            walk(full);
          } else if (entry.isFile() && GZIP_EXTS.has(path.extname(entry.name).toLowerCase())) {
            const raw = fs.readFileSync(full);
            if (raw.byteLength < 256) continue;
            const gz = gzipSync(raw, { level: 9 });
            if (gz.byteLength < raw.byteLength) {
              fs.writeFileSync(`${full}.gz`, gz);
            }
          }
        }
      };
      walk(outDir);
    },
  };
}

export default defineConfig({
  root: webDir,
  // Keep dependency optimizer artifacts out of the project tree and package output.
  cacheDir: process.env.VITE_CACHE_DIR || path.join(tmpdir(), 'cardien-vite-cache'),
  publicDir: path.resolve(webDir, 'public'),
  plugins: [
    vue(),
    tailwindcss(),
    gzipStaticPlugin(),
    Components({
      dirs: [],
      // Only resolve TDesign components inside views/admin/** so foreground stays 100% TDesign-free
      include: [/views[\\/]admin[\\/].*\.vue$/, /views[\\/]admin[\\/].*\.vue\?vue/],
      dts: false,
      resolvers: [
        {
          type: 'component',
          resolve(componentName: string) {
            const resolved =
              typeof baseTDesignResolver === 'function'
                ? baseTDesignResolver(componentName)
                : baseTDesignResolver.resolve(componentName);
            if (!resolved || typeof resolved === 'string' || !resolved.name) {
              return resolved;
            }
            if (resolved.from === 'tdesign-vue-next') {
              const subpath = TDESIGN_SUBPATH_MAP[resolved.name] ?? toKebabCase(resolved.name);
              return {
                name: resolved.name,
                from: `tdesign-vue-next/es/${subpath}/index.mjs`,
              };
            }
            return resolved;
          },
        },
      ],
    }),
  ],
  resolve: {
    alias: {
      '@web': path.resolve(webDir, 'src'),
      '@shared': path.resolve(rootDir, 'shared'),
    },
  },
  server: {
    host: '127.0.0.1',
    port: 5173,
    proxy: {
      '/api': {
        target: process.env.VITE_API_PROXY_TARGET || 'http://127.0.0.1:8788',
        changeOrigin: false,
      },
    },
  },
  esbuild: {
    drop: ['debugger'],
  },
  build: {
    outDir: path.resolve(webDir, 'dist'),
    emptyOutDir: true,
    target: ['es2020', 'chrome87', 'safari14'],
    cssCodeSplit: true,
    sourcemap: false,
    chunkSizeWarningLimit: 600,
    rollupOptions: {
      output: {
        manualChunks(id) {
          const normalized = id.replace(/\\/g, '/');
          if (normalized.includes('/node_modules/marked/')) return 'markdown-parser';
          if (normalized.includes('/node_modules/dompurify/')) return 'markdown-sanitizer';
          // Keep the admin toolkit's stable utility dependencies cacheable separately.
          if (normalized.includes('/node_modules/lodash-es/') || normalized.includes('/node_modules/@popperjs/core/')) {
            return 'vendor-admin-utils';
          }
          if (
            normalized.includes('/node_modules/tdesign-vue-next/') ||
            normalized.includes('/node_modules/tdesign-icons-vue-next/')
          ) {
            return 'vendor-tdesign';
          }
          if (
            normalized.includes('/node_modules/vue/') ||
            normalized.includes('/node_modules/@vue/') ||
            normalized.includes('/node_modules/vue-router/') ||
            normalized.includes('/node_modules/pinia/')
          ) {
            return 'vendor-vue';
          }
          return undefined;
        },
      },
    },
  },
});
