import { afterEach, describe, expect, it, vi } from 'vitest';

const domToBlobMock = vi.fn();

vi.mock('modern-screenshot', () => ({
  domToBlob: (...args: unknown[]) => domToBlobMock(...args)
}));

import {
  isRasterizeAbortError,
  MAX_RASTER_CANVAS_SIZE,
  normalizeClonedSvgs,
  rasterizeShareCardToBlob,
  resolveEffectiveRasterScale
} from './trace-image-rasterize';

function createFakeSvgElement(attrs: Record<string, string>, rect: { width: number; height: number }) {
  const map = new Map(Object.entries(attrs));
  const getBoundingClientRect = vi.fn(() => ({
    width: rect.width,
    height: rect.height,
    top: 0,
    left: 0,
    right: rect.width,
    bottom: rect.height,
    x: 0,
    y: 0,
    toJSON: () => ({})
  }));
  return {
    getAttribute: (name: string) => map.get(name) ?? null,
    setAttribute: (name: string, value: string) => { map.set(name, value); },
    getBoundingClientRect
  };
}

function createFakeCardElement(dims: { width: number; height: number; scrollHeight?: number }) {
  const attrs = new Map<string, string>();
  return {
    scrollWidth: dims.width,
    scrollHeight: dims.scrollHeight ?? dims.height,
    getBoundingClientRect: () => ({
      width: dims.width,
      height: dims.height,
      top: 0,
      left: 0,
      right: dims.width,
      bottom: dims.height,
      x: 0,
      y: 0,
      toJSON: () => ({})
    }),
    querySelectorAll: () => [],
    contains: () => false,
    getAttribute: (name: string) => attrs.get(name) ?? null,
    setAttribute: (name: string, value: string) => { attrs.set(name, value); },
    removeAttribute: (name: string) => { attrs.delete(name); },
    _attrs: attrs
  };
}

afterEach(() => {
  domToBlobMock.mockReset();
  vi.unstubAllGlobals();
});

describe('trace-image-rasterize scale planning, SVG normalization & cancellation', () => {
  it('keeps requested @2x scale under canvas limit and clamps safely for ultra-tall canvases', () => {
    expect(resolveEffectiveRasterScale({
      logicalWidth: 720,
      logicalHeight: 2_400,
      requestedScale: 2
    })).toEqual({ scale: 2, clamped: false });

    const clamped = resolveEffectiveRasterScale({
      logicalWidth: 720,
      logicalHeight: 10_000,
      requestedScale: 2,
      maximumCanvasSize: MAX_RASTER_CANVAS_SIZE
    });
    expect(clamped.clamped).toBe(true);
    expect(clamped.scale).toBe(1.63);
    expect(Math.round(10_000 * clamped.scale)).toBeLessThanOrEqual(MAX_RASTER_CANVAS_SIZE);
  });

  it('skips getBoundingClientRect on fixed-size Lucide SVGs while measuring dynamic Mermaid/100% SVGs', () => {
    const fixedSrc = createFakeSvgElement({ width: '13', height: '13' }, { width: 13, height: 13 });
    const fixedDst = createFakeSvgElement({ width: '13', height: '13' }, { width: 13, height: 13 });

    const fluidSrc = createFakeSvgElement({ width: '100%' }, { width: 640.5, height: 220.25 });
    const fluidDst = createFakeSvgElement({ width: '100%' }, { width: 0, height: 0 });

    const sourceRoot = { querySelectorAll: () => [fixedSrc, fluidSrc] } as unknown as HTMLElement;
    const clonedRoot = { querySelectorAll: () => [fixedDst, fluidDst] } as unknown as HTMLElement;

    normalizeClonedSvgs(sourceRoot, clonedRoot);

    // Fixed-size icon gets xmlns but never triggers forced synchronous layout measurement
    expect(fixedDst.getAttribute('xmlns')).toBe('http://www.w3.org/2000/svg');
    expect(fixedSrc.getBoundingClientRect).not.toHaveBeenCalled();

    // Fluid SVG (100% / missing height) is measured and normalized to explicit pixel dimensions
    expect(fluidSrc.getBoundingClientRect).toHaveBeenCalledTimes(1);
    expect(fluidDst.getAttribute('xmlns')).toBe('http://www.w3.org/2000/svg');
    expect(fluidDst.getAttribute('width')).toBe('640.5');
    expect(fluidDst.getAttribute('height')).toBe('220.25');
  });

  it('aborts cleanly before invoking domToBlob when AbortSignal is already cancelled', async () => {
    vi.stubGlobal('window', { setTimeout });
    vi.stubGlobal('document', { activeElement: null });
    const card = createFakeCardElement({ width: 720, height: 1_200 });
    const controller = new AbortController();
    controller.abort();

    await expect(
      rasterizeShareCardToBlob(card as unknown as HTMLElement, {
        scale: 2,
        signal: controller.signal,
        yieldToMain: false
      })
    ).rejects.toSatisfy(isRasterizeAbortError);

    expect(domToBlobMock).not.toHaveBeenCalled();
    expect(card._attrs.has('data-export-capture')).toBe(false);
  });

  it('clamps ultra-tall canvas scale, passes effective scale to domToBlob, and cleans up capture attribute on failure', async () => {
    vi.stubGlobal('window', { setTimeout });
    vi.stubGlobal('document', { activeElement: null });
    const fakeBlob = new Blob(['png-bytes'], { type: 'image/png' });
    domToBlobMock.mockResolvedValueOnce(fakeBlob);

    const tallCard = createFakeCardElement({ width: 720, height: 12_000 });
    const res = await rasterizeShareCardToBlob(tallCard as unknown as HTMLElement, {
      scale: 2,
      backgroundColor: '#121316',
      yieldToMain: false
    });

    expect(domToBlobMock).toHaveBeenCalledTimes(1);
    const callOpts = domToBlobMock.mock.calls[0]![1] as { scale: number; height: number; width: number };
    expect(callOpts.scale).toBe(1.36);
    expect(callOpts.width).toBe(720);
    expect(callOpts.height).toBe(12_000);
    expect(res.clampedScale).toBe(true);
    expect(res.scale).toBe(1.36);
    expect(res.height).toBeLessThanOrEqual(MAX_RASTER_CANVAS_SIZE);
    expect(tallCard._attrs.has('data-export-capture')).toBe(false);

    // Ensure data-export-capture attribute is still cleaned up when domToBlob rejects
    domToBlobMock.mockRejectedValueOnce(new Error('canvas OOM'));
    await expect(
      rasterizeShareCardToBlob(tallCard as unknown as HTMLElement, { scale: 1, yieldToMain: false })
    ).rejects.toThrow('canvas OOM');
    expect(tallCard._attrs.has('data-export-capture')).toBe(false);
  });
});
