/**
 * 分享卡片 DOM → 高清 PNG 光栅化、本地下载与剪贴板图片写入工具。
 * modern-screenshot 按需懒加载，不增加首屏包体；支持取消竞态、主线程让帧与超高画布倍率安全收敛。
 */

export const MAX_RASTER_CANVAS_SIZE = 16_384;

export interface RasterizeShareCardOptions {
  scale?: number;
  backgroundColor?: string | null;
  maximumCanvasSize?: number;
  signal?: AbortSignal;
  /** 在启动昂贵的 DOM 克隆前先让出一帧，确保按钮加载态或遮罩先完成绘制。默认 true。 */
  yieldToMain?: boolean;
}

export interface RasterizeShareCardResult {
  blob: Blob;
  width: number;
  height: number;
  logicalWidth: number;
  logicalHeight: number;
  scale: number;
  clampedScale: boolean;
}

export type CopyImageResult =
  | { ok: true }
  | { ok: false; reason: 'unsupported' | 'failed'; message?: string };

export function createRasterizeAbortError(): Error {
  const err = new Error('Image rasterization cancelled.');
  err.name = 'AbortError';
  return err;
}

export function isRasterizeAbortError(err: unknown): boolean {
  return err instanceof Error && err.name === 'AbortError';
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw createRasterizeAbortError();
}

/**
 * 依据画布最长边与浏览器 Canvas 尺寸上限收敛实际缩放倍率，
 * 避免超长选区按 @2x 直接超限导致空白图或导出失败，同时确保返回尺寸与真实产物一致。
 */
export function resolveEffectiveRasterScale(input: {
  logicalWidth: number;
  logicalHeight: number;
  requestedScale: number;
  maximumCanvasSize?: number;
}): { scale: number; clamped: boolean } {
  const maxDim = Math.max(1, input.maximumCanvasSize ?? MAX_RASTER_CANVAS_SIZE);
  const requested = Math.max(0.25, input.requestedScale);
  const longestSide = Math.max(1, input.logicalWidth, input.logicalHeight);
  if (longestSide * requested <= maxDim) {
    return { scale: requested, clamped: false };
  }
  const safeScale = Math.max(0.25, Math.floor((maxDim / longestSide) * 100) / 100);
  return { scale: Math.min(requested, safeScale), clamped: true };
}

function waitForMainThreadPaint(signal?: AbortSignal): Promise<void> {
  throwIfAborted(signal);
  return new Promise<void>((resolve, reject) => {
    let settled = false;
    let rafId: number | undefined;
    let idleId: number | undefined;
    let timerId: number | undefined;

    const cleanup = () => {
      if (rafId !== undefined && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(rafId);
      }
      if (idleId !== undefined && typeof window !== 'undefined' && typeof (window as Window & { cancelIdleCallback?: (id: number) => void }).cancelIdleCallback === 'function') {
        (window as Window & { cancelIdleCallback: (id: number) => void }).cancelIdleCallback(idleId);
      }
      if (timerId !== undefined) {
        clearTimeout(timerId);
      }
      signal?.removeEventListener('abort', onAbort);
    };

    const finish = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve();
    };

    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(createRasterizeAbortError());
    };

    signal?.addEventListener('abort', onAbort, { once: true });

    const scheduleIdleOrResolve = () => {
      if (settled) return;
      const ric = typeof window !== 'undefined'
        ? (window as Window & { requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number }).requestIdleCallback
        : undefined;
      if (typeof ric === 'function') {
        idleId = ric(finish, { timeout: 60 });
      } else {
        finish();
      }
    };

    if (typeof requestAnimationFrame === 'function') {
      rafId = requestAnimationFrame(() => scheduleIdleOrResolve());
    } else {
      timerId = setTimeout(finish, 0) as unknown as number;
    }
  });
}

async function waitForFontsAndImages(root: HTMLElement, signal?: AbortSignal): Promise<void> {
  throwIfAborted(signal);
  if (typeof document !== 'undefined' && document.fonts?.ready) {
    await Promise.race([
      document.fonts.ready.catch(() => undefined),
      new Promise<void>(resolve => window.setTimeout(resolve, 1_500))
    ]);
    throwIfAborted(signal);
  }

  const images = Array.from(root.querySelectorAll('img'));
  if (!images.length) return;

  await Promise.all(
    images.map(async img => {
      if (signal?.aborted) return;
      if (!img.complete) {
        await new Promise<void>(resolve => {
          const done = () => {
            signal?.removeEventListener('abort', done);
            resolve();
          };
          signal?.addEventListener('abort', done, { once: true });
          img.addEventListener('load', done, { once: true });
          img.addEventListener('error', done, { once: true });
          window.setTimeout(done, 2_000);
        });
      }
      if (signal?.aborted) return;
      if (typeof img.decode === 'function') {
        try {
          await img.decode();
        } catch {
          // 忽略个别已加载 SVG/图片 decode 告警，不阻塞整体导出
        }
      }
    })
  );
  throwIfAborted(signal);
}

function needsExplicitSvgDimension(attr: string | null): boolean {
  if (!attr) return true;
  const trimmed = attr.trim();
  return !trimmed || trimmed === '100%' || trimmed === 'auto';
}

/**
 * 为克隆出的 SVG 补齐 xmlns 与实测像素宽高，防止 Mermaid / QRCode / Lucide 图标在
 * foreignObject 光栅化时出现零尺寸或比例漂移。
 * 已有显式像素宽高的图标（如 Lucide）跳过 getBoundingClientRect，并对需测量的节点先读后写，避免长会话强制回流。
 */
export function normalizeClonedSvgs(sourceRoot: HTMLElement, clonedRoot: HTMLElement): void {
  const sourceSvgs = Array.from(sourceRoot.querySelectorAll('svg'));
  const clonedSvgs = Array.from(clonedRoot.querySelectorAll('svg'));
  const count = Math.min(sourceSvgs.length, clonedSvgs.length);

  const pendingMeasurements: Array<{
    dstSvg: SVGSVGElement;
    width: number;
    height: number;
    needsWidth: boolean;
    needsHeight: boolean;
  }> = [];

  for (let i = 0; i < count; i++) {
    const srcSvg = sourceSvgs[i]!;
    const dstSvg = clonedSvgs[i]!;
    if (!dstSvg.getAttribute('xmlns')) {
      dstSvg.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
    }
    const needsWidth = needsExplicitSvgDimension(dstSvg.getAttribute('width'));
    const needsHeight = needsExplicitSvgDimension(dstSvg.getAttribute('height'));
    if (!needsWidth && !needsHeight) continue;

    const rect = srcSvg.getBoundingClientRect();
    if (rect.width > 0 && rect.height > 0) {
      pendingMeasurements.push({
        dstSvg,
        width: Math.round(rect.width * 100) / 100,
        height: Math.round(rect.height * 100) / 100,
        needsWidth,
        needsHeight
      });
    }
  }

  for (const item of pendingMeasurements) {
    if (item.needsWidth) item.dstSvg.setAttribute('width', String(item.width));
    if (item.needsHeight) item.dstSvg.setAttribute('height', String(item.height));
  }
}

export async function rasterizeShareCardToBlob(
  element: HTMLElement,
  options: RasterizeShareCardOptions = {}
): Promise<RasterizeShareCardResult> {
  if (typeof window === 'undefined' || typeof document === 'undefined') {
    throw new Error('Image export is only available in a browser environment.');
  }

  const { signal, yieldToMain = true } = options;
  throwIfAborted(signal);

  if (yieldToMain) {
    await waitForMainThreadPaint(signal);
  }

  await waitForFontsAndImages(element, signal);

  const requestedScale = options.scale ?? 2;
  const maxCanvasSize = options.maximumCanvasSize ?? MAX_RASTER_CANVAS_SIZE;
  const rect = element.getBoundingClientRect();
  const logicalWidth = Math.max(1, Math.ceil(Math.max(rect.width, element.scrollWidth)));
  const logicalHeight = Math.max(1, Math.ceil(Math.max(rect.height, element.scrollHeight)));
  const { scale, clamped } = resolveEffectiveRasterScale({
    logicalWidth,
    logicalHeight,
    requestedScale,
    maximumCanvasSize: maxCanvasSize
  });

  const { domToBlob } = await import('modern-screenshot');
  throwIfAborted(signal);

  // 在读取 computedStyle 之前先将根节点切入静态捕获态并移除焦点，彻底杜绝 hover/focus 描边与交互浮标混入成图
  const activeEl = document.activeElement;
  if (typeof HTMLElement !== 'undefined' && activeEl instanceof HTMLElement && element.contains(activeEl)) {
    activeEl.blur();
  }
  const prevCaptureAttr = element.getAttribute('data-export-capture');
  element.setAttribute('data-export-capture', 'true');

  let blob: Blob | null = null;
  try {
    blob = await domToBlob(element, {
      scale,
      width: logicalWidth,
      height: logicalHeight,
      type: 'image/png',
      backgroundColor: options.backgroundColor ?? null,
      maximumCanvasSize: maxCanvasSize,
      features: {
        copyScrollbar: false,
        removeAbnormalAttributes: true,
        removeControlCharacter: true,
        fixSvgXmlDecode: true,
        restoreScrollPosition: false
      },
      filter: node => {
        if (typeof Element !== 'undefined' && node instanceof Element && node.getAttribute('data-export-ignore') === 'true') {
          return false;
        }
        return true;
      },
      onCloneNode: cloned => {
        if (typeof HTMLElement !== 'undefined' && cloned instanceof HTMLElement) {
          cloned.setAttribute('data-export-capture', 'true');
          normalizeClonedSvgs(element, cloned);
        }
      }
    });
  } finally {
    if (prevCaptureAttr === null) element.removeAttribute('data-export-capture');
    else element.setAttribute('data-export-capture', prevCaptureAttr);
  }

  throwIfAborted(signal);

  if (!blob) {
    throw new Error('Failed to render PNG image.');
  }

  return {
    blob,
    width: Math.round(logicalWidth * scale),
    height: Math.round(logicalHeight * scale),
    logicalWidth,
    logicalHeight,
    scale,
    clampedScale: clamped
  };
}

export function downloadPngBlob(blob: Blob, filename: string): void {
  if (typeof window === 'undefined' || typeof document === 'undefined' || typeof URL === 'undefined') return;
  const safeName = filename.toLowerCase().endsWith('.png') ? filename : `${filename}.png`;
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = safeName;
  link.rel = 'noopener';
  document.body.appendChild(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 2_000);
}

export function canCopyImageToClipboard(): boolean {
  return (
    typeof navigator !== 'undefined'
    && typeof navigator.clipboard?.write === 'function'
    && typeof ClipboardItem !== 'undefined'
  );
}

export async function copyPngBlobToClipboard(blob: Blob): Promise<CopyImageResult> {
  if (!canCopyImageToClipboard()) {
    return { ok: false, reason: 'unsupported' };
  }
  try {
    const item = new ClipboardItem({ 'image/png': blob });
    await navigator.clipboard.write([item]);
    return { ok: true };
  } catch (err) {
    return {
      ok: false,
      reason: 'failed',
      message: err instanceof Error ? err.message : undefined
    };
  }
}
