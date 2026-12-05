import { fileURLToPath, URL } from 'node:url';
import path from 'node:path';
import { defineConfig } from 'vite';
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

export default defineConfig({
  root: webDir,
  publicDir: path.resolve(webDir, 'public'),
  plugins: [
    vue(),
    tailwindcss(),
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
      '@server': path.resolve(rootDir, 'server'),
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
  build: {
    outDir: path.resolve(webDir, 'dist'),
    emptyOutDir: true,
    target: ['es2020', 'chrome87', 'safari14'],
    cssCodeSplit: true,
    sourcemap: false,
    rollupOptions: {
      output: {
        manualChunks(id) {
          const normalized = id.replace(/\\/g, '/');
          if (
            normalized.includes('/node_modules/tdesign-vue-next/') ||
            normalized.includes('/node_modules/tdesign-icons-vue-next/') ||
            normalized.includes('/node_modules/@tdesign/')
          ) {
            return 'admin-tdesign';
          }
          if (
            normalized.includes('/node_modules/marked/') ||
            normalized.includes('/node_modules/dompurify/')
          ) {
            return 'markdown';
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
