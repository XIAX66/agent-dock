import { describe, expect, it } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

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
});
