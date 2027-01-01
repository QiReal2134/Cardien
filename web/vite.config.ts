import { fileURLToPath, URL } from 'node:url';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { gzip } from 'node:zlib';
import { defineConfig, type Connect, type Plugin } from 'vite';
import vue from '@vitejs/plugin-vue';
import tailwindcss from '@tailwindcss/vite';
import Components from 'unplugin-vue-components/vite';
import { TDesignResolver } from 'unplugin-vue-components/resolvers';
import { componentState } from '../scripts/component-files.mjs';

const webDir = fileURLToPath(new URL('.', import.meta.url));
const rootDir = path.resolve(webDir, '..');

// Existing site configurations use this legacy URL, but the asset is a JPEG.
function legacyPosterMime(server: { middlewares: Connect.Server }) {
  server.middlewares.use((req, res, next) => {
    if (req.url?.split('?')[0] === '/poster-default.png') res.setHeader('Content-Type', 'image/jpeg');
    next();
  });
}

// Assets belong to the installed extension, not to the core public directory.
// Emit only regular files under game/, with the same URLs in dev and production.
function installedExtensionAssets(): Plugin | false {
  if (componentState(rootDir) === 'core') return false;
  const gameDir = path.join(rootDir, 'Game-plugin', 'public/game');
  const sources = ['GXSC-plugin', 'Game-plugin'].filter(name => fs.existsSync(path.join(rootDir, name, 'web')))
    .map(name => '\n@source "../../../' + name + '/web";').join('');

  const files = new Map<string, string>();
  function walk(dir: string) {
    for (const item of fs.readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, item.name);
      if (item.isDirectory()) walk(file);
      else if (item.isFile()) files.set('/game/' + path.relative(gameDir, file).split(path.sep).join('/'), file);
    }
  }
  if (fs.existsSync(gameDir)) walk(gameDir);
  const mime: Record<string, string> = {
    '.js': 'text/javascript', '.json': 'application/json', '.png': 'image/png', '.ogg': 'audio/ogg',
  };
  return {
    name: 'cardien-installed-extension-assets',
    enforce: 'pre',
    transform(code, id) {
      if (id.split('?')[0]?.replace(/\\/g, '/') !== path.join(webDir, 'src/styles/base.css').replace(/\\/g, '/')) return;
      return {
        code: code + sources + '\n',
        map: null,
      };
    },
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        if (req.method !== 'GET' && req.method !== 'HEAD') return next();
        const file = files.get((req.url || '').split('?')[0]!);
        if (!file) return next();
        res.setHeader('Content-Type', mime[path.extname(file)] || 'application/octet-stream');
        if (req.method === 'HEAD') return res.end();
        fs.createReadStream(file).on('error', next).pipe(res);
      });
    },
    generateBundle() {
      for (const [url, file] of files) this.emitFile({
        type: 'asset', fileName: url.slice(1), source: fs.readFileSync(file),
      });
    },
  };
}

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

// TDesign 的图标入口会让 Rollup 先解析 2300+ 个组件再做 tree-shaking。
// lodash-es 同样是汇总入口。只改写组件库中能匹配实际导出表的引用。
function tdesignImports(): Plugin {
  const require = createRequire(import.meta.url);
  const lodash = fs.readFileSync(require.resolve('lodash-es'), 'utf8');
  const modules = new Map(Array.from(
    lodash.matchAll(/^export \{ default as (\w+) \} from '\.\/(\w+\.js)';/gm),
    ([, name, file]) => [name, file] as const,
  ));
  const pkg = 'tdesign-icons-vue-next/esm';
  return {
    name: 'cardien-tdesign-imports',
    apply: 'build',
    transform(code, id) {
      if (!id.includes('/tdesign-vue-next/es/')) return;
      return code
        // lodash-es declares sideEffects: false.
        .replace(/^import 'lodash-es';/gm, '')
        .replace(/^import 'tdesign-icons-vue-next';/gm, `import '${pkg}/style/css.js';`)
        .replace(/^(import|export) \{ ([\w$, ]+) \} from '(tdesign-icons-vue-next|lodash-es)';/gm, (line, kind, names: string, library) => {
          const statements = [];
          for (const item of names.split(',')) {
            const [name, alias = name] = item.trim().split(/\s+as\s+/);
            if (library === 'lodash-es') {
              const file = modules.get(name);
              if (!file) return line;
              statements.push(`${kind} { default as ${alias} } from 'lodash-es/${file}';`);
            } else if (name === 'Icon') {
              statements.push(`${kind} { ${item.trim()} } from '${pkg}/svg-sprite/index.js';`);
            } else if (name.endsWith('Icon')) {
              const file = toKebabCase(name.slice(0, -4)).replace(/([a-z])(\d+)/g, '$1-$2');
              statements.push(`${kind} { default as ${alias} } from '${pkg}/components/${file}.js';`);
            } else {
              return line;
            }
          }
          return statements.join('\n');
        });
    },
  };
}

const GZIP_EXTS = new Set(['.js', '.css', '.html', '.svg', '.webmanifest', '.json']);
const gzipAsync = promisify(gzip);

function gzipStaticPlugin(): Plugin {
  let outDir: string;
  return {
    name: 'cardien-gzip-static',
    apply: 'build',
    configResolved(config) {
      outDir = path.resolve(config.root, config.build.outDir);
    },
    async writeBundle(_, bundle) {
      const files: string[] = [];
      const walk = (dir: string) => {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
          const full = path.join(dir, entry.name);
          if (entry.isDirectory()) {
            walk(full);
          } else if (entry.isFile() && GZIP_EXTS.has(path.extname(entry.name).toLowerCase())) {
            files.push(full);
          }
        }
      };
      walk(outDir);
      // Limit in-flight buffers when both the core and GXSC bundles are being written.
      async function compress() {
        let file: string | undefined;
        while ((file = files.pop())) {
          // Rollup outputs are still in memory. Only copied public files need a disk read.
          const item = bundle[path.relative(outDir, file).split(path.sep).join('/')];
          const data = item?.type === 'chunk' ? item.code : item?.source;
          const raw = typeof data === 'string' ? Buffer.from(data) : data ?? await fs.promises.readFile(file);
          if (raw.byteLength < 256) continue;
          const gz = await gzipAsync(raw, { level: 9 });
          if (gz.byteLength < raw.byteLength) await fs.promises.writeFile(`${file}.gz`, gz);
        }
      }
      await Promise.all(Array.from({ length: Math.min(4, files.length) }, compress));
    },
  };
}

export default defineConfig({
  root: webDir,
  // Keep dependency optimizer artifacts out of the project tree and package output.
  cacheDir: process.env.VITE_CACHE_DIR || path.join(tmpdir(), 'cardien-vite-cache'),
  publicDir: path.resolve(webDir, 'public'),
  plugins: [
    { name: 'cardien-poster-mime', configureServer: legacyPosterMime, configurePreviewServer: legacyPosterMime },
    installedExtensionAssets(),
    vue(),
    tailwindcss(),
    tdesignImports(),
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
      '^/(robots\\.txt|sitemap\\.xml|llms\\.txt)(\\?|$)': {
        target: process.env.VITE_API_PROXY_TARGET || 'http://127.0.0.1:8788',
      },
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
    // gzipStaticPlugin 已生成 .gz 文件，不再为构建日志重复压缩。
    reportCompressedSize: false,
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
