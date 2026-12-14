import { describe, expect, it, vi } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { pdfjsAssetContentType, servePdfjsAsset } from '../../vite.config';

const require = createRequire(import.meta.url);
const here = dirname(fileURLToPath(import.meta.url));
const webRoot = join(here, '..', '..');

describe('pdfjs wasm assets', () => {
  it('ships package wasm decoders and wires wasmUrl in reader + vite config', () => {
    const pdfjsRoot = dirname(require.resolve('pdfjs-dist/package.json'));
    expect(existsSync(join(pdfjsRoot, 'wasm', 'openjpeg.wasm'))).toBe(true);
    expect(existsSync(join(pdfjsRoot, 'wasm', 'jbig2.wasm'))).toBe(true);

    const panel = readFileSync(join(webRoot, 'src/paper-reading/PaperReaderPanel.tsx'), 'utf8');
    expect(panel).toContain("wasmUrl: '/pdfjs/wasm/'");

    const vite = readFileSync(join(webRoot, 'vite.config.ts'), 'utf8');
    expect(vite).toContain('/pdfjs/wasm/');
    expect(vite).toContain("join(pdfjsRoot, 'wasm')");
  });

  it('serves .wasm and .js/.mjs with proper MIME types and guards malformed URLs', () => {
    expect(pdfjsAssetContentType('openjpeg.wasm')).toBe('application/wasm');
    expect(pdfjsAssetContentType('openjpeg_nowasm_fallback.js')).toBe('text/javascript; charset=utf-8');
    expect(pdfjsAssetContentType('worker.mjs')).toBe('text/javascript; charset=utf-8');
    expect(pdfjsAssetContentType('Identity-H')).toBe('application/octet-stream');

    const dir = mkdtempSync(join(tmpdir(), 'agent-dock-pdfjs-mw-'));
    try {
      const wasmBytes = Buffer.from([0x00, 0x61, 0x73, 0x6d]);
      writeFileSync(join(dir, 'openjpeg.wasm'), wasmBytes);
      writeFileSync(join(dir, 'fallback.js'), 'export default 1;');

      const headers: Record<string, string> = {};
      let body: Buffer | undefined;
      const next = vi.fn();

      servePdfjsAsset(dir, '/openjpeg.wasm?v=1', {
        setHeader: (name, value) => { headers[name] = value; },
        end: (buf) => { body = buf; },
      }, next);
      expect(next).not.toHaveBeenCalled();
      expect(headers['Content-Type']).toBe('application/wasm');
      expect(body).toEqual(wasmBytes);

      const jsHeaders: Record<string, string> = {};
      servePdfjsAsset(dir, '/fallback.js', {
        setHeader: (name, value) => { jsHeaders[name] = value; },
        end: () => {},
      }, next);
      expect(jsHeaders['Content-Type']).toBe('text/javascript; charset=utf-8');

      // Malformed percent-encoding should delegate to next() instead of throwing URIError.
      servePdfjsAsset(dir, '/%E0%A4%A', {
        setHeader: () => {},
        end: () => {},
      }, next);
      expect(next).toHaveBeenCalledTimes(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
