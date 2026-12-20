import { Code2, Copy, Download, ExternalLink, FolderOpen, ImageDown, Link2, Maximize2 } from 'lucide-react';
import { api } from '../../api';
import { bi } from '../../i18n';
import { downloadImageSource, downloadSvgAsPng, downloadSvgMarkup } from '../../rich-markdown/export-utils';
import { copyText } from '../../session-context-menu';
import { formatOpenPathError, formatRevealInFileManagerLabel, resolveFileManagerApp } from '../../system-openers';
import { resolvePathForCopy } from '../../timeline-path-context';
import { canCopyImageToClipboard, copyPngBlobToClipboard } from '../../trace-image-rasterize';
import { findDiagramHandle, findImageLightboxTrigger } from '../dom-registries';
import type { ContextMenuEntry, ContextMenuEnvironment, ContextMenuPoint, ContextMenuSpec } from '../types';

function isShareableHttpOrPathUrl(src: string): boolean {
  return Boolean(src) && !src.startsWith('data:') && !src.startsWith('blob:');
}

function deriveImageFilename(src: string, alt?: string): string {
  const cleanedAlt = alt?.trim().replace(/[\\/:*?"<>|]+/g, '-');
  if (cleanedAlt && /\.(png|jpe?g|webp|gif|svg)$/i.test(cleanedAlt)) return cleanedAlt;
  try {
    const parsed = new URL(src, window.location.origin);
    const base = parsed.pathname.split('/').filter(Boolean).at(-1);
    if (base && /\.(png|jpe?g|webp|gif|svg)$/i.test(base)) return decodeURIComponent(base);
  } catch {
    // ignore
  }
  return cleanedAlt ? `${cleanedAlt}.png` : 'agentdock-image.png';
}

async function rasterizeImgToPngBlob(img: HTMLImageElement): Promise<Blob> {
  const src = img.currentSrc || img.src;
  // 同源或 data/blob 资源优先走 fetch -> createImageBitmap / canvas；避免 tainted canvas
  const width = img.naturalWidth || img.width;
  const height = img.naturalHeight || img.height;
  if (!width || !height) throw new Error('Image dimensions unavailable');

  const drawSource = async (): Promise<CanvasImageSource> => {
    if (src.startsWith('data:') || src.startsWith('blob:')) return img;
    const url = new URL(src, window.location.origin);
    if (url.origin === window.location.origin) return img;
    const resp = await fetch(src, { mode: 'cors' });
    if (!resp.ok) throw new Error('CORS blocked');
    const blob = await resp.blob();
    const objectUrl = URL.createObjectURL(blob);
    try {
      return await new Promise<HTMLImageElement>((resolve, reject) => {
        const loaded = new Image();
        loaded.onload = () => resolve(loaded);
        loaded.onerror = () => reject(new Error('Failed to decode image'));
        loaded.src = objectUrl;
      });
    } finally {
      window.setTimeout(() => URL.revokeObjectURL(objectUrl), 1_000);
    }
  };

  const source = await drawSource();
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Canvas unavailable');
  ctx.drawImage(source, 0, 0, width, height);
  const blob = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, 'image/png'));
  if (!blob) throw new Error('Failed to encode PNG');
  return blob;
}

function isSameOriginOrLocalImage(src: string): boolean {
  if (!src) return false;
  if (src.startsWith('data:') || src.startsWith('blob:') || src.startsWith('/')) return true;
  if (typeof window === 'undefined') return false;
  try {
    return new URL(src, window.location.origin).origin === window.location.origin;
  } catch {
    return false;
  }
}

export function resolveMediaContextMenu(params: {
  target: Element;
  point: ContextMenuPoint;
  env: ContextMenuEnvironment;
}): ContextMenuSpec | null {
  const { target, point, env } = params;
  const { locale, isSecureContext, isElectron } = env;
  const inLightbox = Boolean(target.closest('.ad-lightbox, .yarl__portal'));

  // 1) Mermaid / SVG 矢量图块
  const diagramHit = findDiagramHandle(target);
  if (diagramHit && !diagramHit.handle.isShowingSource()) {
    const { handle } = diagramHit;
    const svgMarkup = handle.getSvgMarkup();
    const sourceCode = handle.getSourceCode();
    const baseName = handle.kind === 'mermaid' ? 'mermaid-diagram' : 'diagram';
    const bgColor = env.resolvedTheme === 'dark' ? '#2a2a2a' : '#ffffff';

    const entries: ContextMenuEntry[] = [];
    if (!inLightbox && svgMarkup) {
      entries.push({
        kind: 'item',
        id: 'media-diagram-zoom',
        testId: 'cm-media-zoom',
        label: bi('查看大图', 'View Full Size', locale),
        icon: Maximize2,
        onSelect: () => handle.openLightbox()
      });
    }

    if (svgMarkup) {
      entries.push({
        kind: 'submenu',
        id: 'media-diagram-download',
        testId: 'cm-media-download-submenu',
        label: bi('下载图片', 'Download Diagram', locale),
        icon: Download,
        entries: [
          {
            kind: 'item',
            id: 'media-diagram-png',
            testId: 'cm-media-download-png',
            label: bi('下载 PNG 图片 (2×)', 'Download PNG (2×)', locale),
            icon: ImageDown,
            onSelect: async ctx => {
              try {
                await downloadSvgAsPng(svgMarkup, `${baseName}.png`, bgColor, 2);
                ctx.notify(bi('已导出 PNG 图片', 'Exported PNG image', locale), 'success');
              } catch {
                ctx.notify(bi('导出 PNG 失败', 'Failed to export PNG', locale), 'error');
              }
            }
          },
          {
            kind: 'item',
            id: 'media-diagram-svg',
            testId: 'cm-media-download-svg',
            label: bi('下载 SVG 矢量图', 'Download SVG Vector', locale),
            icon: Download,
            onSelect: ctx => {
              downloadSvgMarkup(svgMarkup, `${baseName}.svg`);
              ctx.notify(bi('已导出 SVG 矢量图', 'Exported SVG vector', locale), 'success');
            }
          },
          {
            kind: 'item',
            id: 'media-diagram-copy-source',
            testId: 'cm-media-copy-source',
            label: handle.kind === 'mermaid'
              ? bi('复制 Mermaid 源码', 'Copy Mermaid Source', locale)
              : bi('复制 SVG 源码', 'Copy SVG Source', locale),
            icon: Code2,
            keepOpen: true,
            onSelect: async ctx => {
              const res = await copyText(sourceCode);
              if (res.ok) {
                ctx.notify(bi('已复制图表源码', 'Copied diagram source', locale), 'success');
                ctx.close();
                return;
              }
              ctx.showManualCopy(bi('复制源码', 'Copy Source', locale), sourceCode);
            }
          }
        ]
      });
    } else {
      entries.push({
        kind: 'item',
        id: 'media-diagram-copy-source',
        testId: 'cm-media-copy-source',
        label: bi('复制源码', 'Copy Source', locale),
        icon: Copy,
        keepOpen: true,
        onSelect: async ctx => {
          const res = await copyText(sourceCode);
          if (res.ok) {
            ctx.notify(bi('已复制图表源码', 'Copied diagram source', locale), 'success');
            ctx.close();
            return;
          }
          ctx.showManualCopy(bi('复制源码', 'Copy Source', locale), sourceCode);
        }
      });
    }

    entries.push({
      kind: 'item',
      id: 'media-diagram-toggle-source',
      testId: 'cm-media-toggle-source',
      label: bi('查看源码', 'View Source', locale),
      icon: Code2,
      onSelect: () => handle.toggleSource()
    });

    return {
      id: 'media-diagram',
      ariaLabel: bi('图表操作', 'Diagram Actions', locale),
      testId: 'context-menu-media',
      point,
      entries
    };
  }

  // 2) Lightbox 内 SVG 矢量图舞台
  const lightboxSvgStage = target.closest<HTMLElement>('.ad-lightbox-diagram-stage');
  if (lightboxSvgStage) {
    const svgEl = lightboxSvgStage.querySelector('svg');
    const svgMarkup = svgEl?.outerHTML;
    if (svgMarkup) {
      const bgColor = env.resolvedTheme === 'dark' ? '#2a2a2a' : '#ffffff';
      return {
        id: 'media-lightbox-svg',
        ariaLabel: bi('图表操作', 'Diagram Actions', locale),
        testId: 'context-menu-media',
        point,
        entries: [
          {
            kind: 'item',
            id: 'media-lightbox-png',
            label: bi('下载 PNG 图片 (2×)', 'Download PNG (2×)', locale),
            icon: ImageDown,
            onSelect: async ctx => {
              await downloadSvgAsPng(svgMarkup, 'diagram.png', bgColor, 2);
              ctx.notify(bi('已导出 PNG 图片', 'Exported PNG image', locale), 'success');
            }
          },
          {
            kind: 'item',
            id: 'media-lightbox-svg',
            label: bi('下载 SVG 矢量图', 'Download SVG Vector', locale),
            icon: Download,
            onSelect: ctx => {
              downloadSvgMarkup(svgMarkup, 'diagram.svg');
              ctx.notify(bi('已导出 SVG 矢量图', 'Exported SVG vector', locale), 'success');
            }
          }
        ]
      };
    }
  }

  // 3) 普通图片 <img>（含 LightboxImage / LinkedImageThumbnails / FileExplorer / ImageLightbox）
  const img = target.closest('img');
  if (!img) return null;
  // 跳过装饰性/极小头像或图标（如 14px Agent 图标）
  const rect = img.getBoundingClientRect();
  const isTinyUiIcon = rect.width > 0 && rect.height > 0 && rect.width <= 36 && rect.height <= 36 && !img.closest('[data-file-path], .ad-lightbox, .markdown, [data-testid="file-preview-pane"]');
  if (isTinyUiIcon) return null;

  const src = img.currentSrc || img.getAttribute('src') || '';
  if (!src) return null;
  const alt = img.getAttribute('alt') ?? '';
  const lightboxTrigger = !inLightbox ? findImageLightboxTrigger(img) : undefined;
  const copyImgSupported = (isSecureContext || isElectron) && canCopyImageToClipboard();
  const sameOrigin = isSameOriginOrLocalImage(src);
  const canCopyImg = copyImgSupported && sameOrigin;
  const copyDisabledReason = !copyImgSupported
    ? bi('局域网 HTTP 环境下浏览器不支持直接复制图片，请改用「下载保存图片」', 'Copying images requires HTTPS or Desktop app — use Download instead', locale)
    : !sameOrigin
      ? bi('跨域外链图片受浏览器安全限制，请改用「下载保存图片」', 'Cross-origin image cannot be copied directly — use Download instead', locale)
      : undefined;

  const entries: ContextMenuEntry[] = [];
  if (!inLightbox && lightboxTrigger) {
    entries.push({
      kind: 'item',
      id: 'media-zoom',
      testId: 'cm-media-zoom',
      label: bi('查看大图', 'View Full Size', locale),
      icon: Maximize2,
      onSelect: () => lightboxTrigger()
    });
  }

  entries.push(
    {
      kind: 'item',
      id: 'media-copy-image',
      testId: 'cm-media-copy-image',
      label: bi('复制图片', 'Copy Image', locale),
      icon: Copy,
      disabled: !canCopyImg,
      disabledReason: copyDisabledReason,
      onSelect: async ctx => {
        try {
          const blob = await rasterizeImgToPngBlob(img);
          const result = await copyPngBlobToClipboard(blob);
          if (result.ok) {
            ctx.notify(bi('已复制图片到剪贴板', 'Copied image to clipboard', locale), 'success');
            return;
          }
          ctx.notify(bi('复制图片失败，请改用下载保存', 'Failed to copy image — try downloading instead', locale), 'error');
        } catch {
          ctx.notify(bi('跨域或格式受限，请改用下载保存图片', 'Unable to copy image — try downloading instead', locale), 'error');
        }
      }
    },
    {
      kind: 'item',
      id: 'media-download-image',
      testId: 'cm-media-download',
      label: bi('下载保存图片', 'Download Image', locale),
      icon: Download,
      onSelect: async ctx => {
        await downloadImageSource(src, deriveImageFilename(src, alt));
        ctx.notify(bi('已开始下载图片', 'Downloading image', locale), 'success');
      }
    }
  );

  if (isShareableHttpOrPathUrl(src)) {
    const absUrl = (() => {
      try {
        return new URL(src, window.location.origin).toString();
      } catch {
        return src;
      }
    })();
    entries.push(
      { kind: 'separator' },
      {
        kind: 'item',
        id: 'media-copy-url',
        testId: 'cm-media-copy-url',
        label: bi('复制图片地址', 'Copy Image Address', locale),
        icon: Link2,
        keepOpen: true,
        onSelect: async ctx => {
          const res = await copyText(absUrl);
          if (res.ok) {
            ctx.notify(bi('已复制图片地址', 'Copied image address', locale), 'success');
            ctx.close();
            return;
          }
          ctx.showManualCopy(bi('复制图片地址', 'Copy Image Address', locale), absUrl);
        }
      },
      {
        kind: 'item',
        id: 'media-open-tab',
        testId: 'cm-media-open-tab',
        label: bi('在新标签页打开图片', 'Open Image in New Tab', locale),
        icon: ExternalLink,
        onSelect: () => {
          window.open(absUrl, '_blank', 'noopener,noreferrer');
        }
      }
    );
  }

  // 若本地缩略图附带 data-file-path，附带 Finder 定位 / 复制路径
  const filePathEl = img.closest<HTMLElement>('[data-file-path]');
  const localFilePath = filePathEl?.dataset.filePath?.trim();
  if (localFilePath) {
    const scope = env.findSessionScope(img);
    const openers = scope?.openers ?? env.openers;
    const canReveal = Boolean(scope?.canOpenLocally && openers);
    const fileManager = canReveal && openers ? resolveFileManagerApp(openers) : undefined;
    entries.push({ kind: 'separator' });
    if (canReveal && openers) {
      entries.push({
        kind: 'item',
        id: 'media-reveal-file',
        label: formatRevealInFileManagerLabel(openers.platform, false, locale),
        icon: FolderOpen,
        onSelect: async ctx => {
          try {
            await api.openPath({
              path: localFilePath,
              ...(scope?.cwd ? { cwd: scope.cwd } : {}),
              ...(fileManager ? { appId: fileManager.id } : {}),
              mode: 'reveal'
            });
          } catch (error) {
            ctx.notify(formatOpenPathError(error, locale), 'error');
          }
        }
      });
    }
    entries.push({
      kind: 'item',
      id: 'media-copy-filepath',
      label: bi('复制文件路径', 'Copy File Path', locale),
      icon: Copy,
      keepOpen: true,
      onSelect: async ctx => {
        const value = resolvePathForCopy(localFilePath, scope?.cwd);
        const res = await copyText(value);
        if (res.ok) {
          ctx.notify(bi('已复制文件路径', 'Copied file path', locale), 'success');
          ctx.close();
          return;
        }
        ctx.showManualCopy(bi('复制文件路径', 'Copy File Path', locale), value);
      }
    });
  }

  return {
    id: 'media-image',
    ariaLabel: bi('图片操作', 'Image Actions', locale),
    testId: 'context-menu-media',
    point,
    entries
  };
}
