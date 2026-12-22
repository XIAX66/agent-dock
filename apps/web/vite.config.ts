import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import { cpSync, existsSync, readFileSync } from 'node:fs';
import { dirname, extname, join, resolve } from 'node:path';
import { createRequire } from 'node:module';

const apiTarget = process.env.AGENTDOCK_API_URL ?? 'http://127.0.0.1:4310';
const localRequire = createRequire(import.meta.url);

function readAppWebVersion(): string {
  try {
    const serverPkg = JSON.parse(readFileSync(resolve(__dirname, '../server/package.json'), 'utf8')) as { version?: string };
    if (typeof serverPkg.version === 'string' && serverPkg.version.trim()) return serverPkg.version.trim();
  } catch {
    // ignore
  }
  return 'dev';
}

const appWebVersion = readAppWebVersion();

export function pdfjsAssetContentType(fileName: string): string {
  const ext = extname(fileName).toLowerCase();
  if (ext === '.wasm') return 'application/wasm';
  if (ext === '.js' || ext === '.mjs') return 'text/javascript; charset=utf-8';
  return 'application/octet-stream';
}

export function servePdfjsAsset(
  srcDir: string,
  reqUrl: string | undefined,
  res: { setHeader(name: string, value: string): void; end(body: Buffer): void },
  next: () => void,
) {
  let cleanName: string;
  try {
    cleanName = decodeURIComponent((reqUrl ?? '').split('?')[0] ?? '').replace(/^\/+/, '');
  } catch {
    return next();
  }
  if (!cleanName || cleanName.includes('..') || cleanName.includes('/') || cleanName.includes('\\')) {
    return next();
  }
  const target = join(srcDir, cleanName);
  if (!existsSync(target)) return next();
  res.setHeader('Content-Type', pdfjsAssetContentType(cleanName));
  res.end(readFileSync(target));
}

/** 开发态与构建产物都提供 pdfjs 的 cmaps / wasm（JPEG2000、JBIG2 等解码依赖 wasm）。 */
function pdfjsAssetsPlugin(): Plugin {
  const pdfjsRoot = dirname(localRequire.resolve('pdfjs-dist/package.json'));
  const assetDirs = [
    { urlPrefix: '/pdfjs/cmaps/', srcDir: join(pdfjsRoot, 'cmaps'), outSubdir: join('pdfjs', 'cmaps') },
    { urlPrefix: '/pdfjs/wasm/', srcDir: join(pdfjsRoot, 'wasm'), outSubdir: join('pdfjs', 'wasm') }
  ] as const;
  let outDir = resolve(__dirname, 'dist');

  return {
    name: 'agentdock-pdfjs-assets',
    configResolved(config) {
      outDir = resolve(config.root, config.build.outDir);
    },
    configureServer(server) {
      for (const asset of assetDirs) {
        server.middlewares.use(asset.urlPrefix, (req, res, next) => {
          servePdfjsAsset(asset.srcDir, req.url, res, next);
        });
      }
    },
    closeBundle() {
      for (const asset of assetDirs) {
        if (existsSync(asset.srcDir)) {
          cpSync(asset.srcDir, join(outDir, asset.outSubdir), { recursive: true });
        }
      }
    }
  };
}

export default defineConfig({
  define: {
    __AGENTDOCK_WEB_VERSION__: JSON.stringify(appWebVersion)
  },
  plugins: [react(), pdfjsAssetsPlugin()],
  server: { port: 4311, proxy: { '/api': { target: apiTarget, ws: true, changeOrigin: true } } },
  build: {
    rollupOptions: {
      input: {
        main: resolve(__dirname, 'index.html'),
        sourcesRouter: resolve(__dirname, 'sources-router.html')
      },
      output: {
        manualChunks(id) {
          if (id.includes('/prism-react-renderer/')) return 'syntax-highlighter';
          if (id.includes('/pdfjs-dist/')) return 'pdfjs';
          if (id.includes('/gpt-tokenizer/')) return 'tokenizer-o200k';
          if (id.includes('/node_modules/echarts/') || id.includes('/node_modules/zrender/')) return 'genui-charts';
        }
      }
    }
  }
});
