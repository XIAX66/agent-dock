import { PDFArray, PDFDocument, PDFHexString, PDFName, PDFNumber, type PDFObject } from 'pdf-lib';
import type { AnnotationColor, PaperAnnotation } from './types.js';

/**
 * Zotero 官方 5 色 RGB（0..1），确保导出的 PDF 拖进 Zotero 6/7 后直接识别为对应的标准色系。
 */
const ZOTERO_RGB: Record<AnnotationColor, [number, number, number]> = {
  yellow: [1.0, 0.831, 0.0],     // #ffd400
  green: [0.373, 0.698, 0.212],  // #5fb236
  blue: [0.18, 0.659, 0.898],    // #2ea8e5
  pink: [1.0, 0.4, 0.4],         // #ff6666
  purple: [0.635, 0.541, 0.898]  // #a28ae5
};

function formatPdfDate(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return 'D:20260101000000Z';
  const pad = (n: number) => String(n).padStart(2, '0');
  return `D:${date.getUTCFullYear()}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}Z`;
}

function buildAnnotationContents(ann: PaperAnnotation): string {
  const parts: string[] = [];
  if (ann.comment.trim()) parts.push(ann.comment.trim());
  if (ann.tags.length > 0) parts.push(ann.tags.map(t => `#${t}`).join(' '));
  return parts.join('\n');
}

/**
 * 前端归一化矩形（pdf.js 视口、原点左上）→ PDF 用户空间（未旋转 CropBox、原点左下）。
 * 必须按页面 /Rotate 反变换，否则 90/180/270 页上的高亮会偏到错误位置。
 */
export function displayRectToPdfBox(
  rect: { x: number; y: number; w: number; h: number },
  pageWidth: number,
  pageHeight: number,
  originX: number,
  originY: number,
  rotationDeg: number
): { minX: number; minY: number; maxX: number; maxY: number; quads: number[] } | undefined {
  const rot = ((Math.round(rotationDeg) % 360) + 360) % 360;
  const corner = (nx: number, ny: number): { x: number; y: number } => {
    switch (rot) {
      case 90:
        // 视口宽=页高、高=页宽；显示 x 沿 PDF +y，显示 y（自上）沿 PDF +x
        return { x: originX + ny * pageWidth, y: originY + nx * pageHeight };
      case 180:
        return { x: originX + (1 - nx) * pageWidth, y: originY + ny * pageHeight };
      case 270:
        return { x: originX + (1 - ny) * pageWidth, y: originY + (1 - nx) * pageHeight };
      default:
        return { x: originX + nx * pageWidth, y: originY + (1 - ny) * pageHeight };
    }
  };
  const cTL = corner(rect.x, rect.y);
  const cTR = corner(rect.x + rect.w, rect.y);
  const cBL = corner(rect.x, rect.y + rect.h);
  const cBR = corner(rect.x + rect.w, rect.y + rect.h);
  const xs = [cTL.x, cTR.x, cBL.x, cBR.x];
  const ys = [cTL.y, cTR.y, cBL.y, cBR.y];
  const minX = Math.min(...xs);
  const minY = Math.min(...ys);
  const maxX = Math.max(...xs);
  const maxY = Math.max(...ys);
  if (!(maxX > minX) || !(maxY > minY)) return undefined;
  // ISO 32000-1 §12.5.6.10 QuadPoints: top-left, top-right, bottom-left, bottom-right（PDF y 向上）
  const quads = [cTL.x, cTL.y, cTR.x, cTR.y, cBL.x, cBL.y, cBR.x, cBR.y];
  return { minX, minY, maxX, maxY, quads };
}

/**
 * 将 sidecar JSON 中的高亮、下划线与批注写入标准 PDF 1.7 /Annot 层（/Highlight、/Underline、/Text），
 * 兼容 Zotero 6/7 原生导入、Adobe Acrobat、macOS 预览与 Chrome/Edge PDF 阅读器。
 */
export async function exportAnnotatedPdf(
  pdfBytes: Uint8Array,
  annotations: PaperAnnotation[]
): Promise<Uint8Array> {
  const pdfDoc = await PDFDocument.load(pdfBytes, { ignoreEncryption: true });
  const pages = pdfDoc.getPages();
  const context = pdfDoc.context;

  for (const ann of annotations) {
    const pageIndex = ann.page - 1;
    if (pageIndex < 0 || pageIndex >= pages.length) continue;
    const page = pages[pageIndex]!;
    const box = page.getCropBox() ?? page.getMediaBox();
    const originX = box.x ?? 0;
    const originY = box.y ?? 0;
    const pageWidth = box.width;
    const pageHeight = box.height;
    if (pageWidth <= 0 || pageHeight <= 0) continue;
    const rotationDeg = page.getRotation()?.angle ?? 0;

    const rgb = ZOTERO_RGB[ann.color] ?? ZOTERO_RGB.yellow;
    const colorArray = context.obj(rgb.map(v => PDFNumber.of(v)));
    const contentsText = buildAnnotationContents(ann);

    let subtypeName: string;
    let rectArray: number[];
    let quadPoints: number[] | undefined;

    if (ann.rects.length > 0 && ann.kind !== 'note') {
      subtypeName = ann.kind === 'underline' ? 'Underline' : 'Highlight';
      let minX = Infinity;
      let minY = Infinity;
      let maxX = -Infinity;
      let maxY = -Infinity;
      const quads: number[] = [];

      for (const r of ann.rects) {
        const mapped = displayRectToPdfBox(r, pageWidth, pageHeight, originX, originY, rotationDeg);
        if (!mapped) continue;
        minX = Math.min(minX, mapped.minX);
        minY = Math.min(minY, mapped.minY);
        maxX = Math.max(maxX, mapped.maxX);
        maxY = Math.max(maxY, mapped.maxY);
        quads.push(...mapped.quads);
      }

      if (quads.length === 0) continue;
      rectArray = [minX, minY, maxX, maxY];
      quadPoints = quads;
    } else {
      subtypeName = 'Text';
      const first = ann.rects[0];
      if (first) {
        const mapped = displayRectToPdfBox(
          { x: Math.min(0.95, first.x + first.w), y: first.y, w: 0.02, h: 0.02 },
          pageWidth,
          pageHeight,
          originX,
          originY,
          rotationDeg
        );
        if (mapped) {
          const x = mapped.minX;
          const y = mapped.maxY;
          rectArray = [x, Math.max(originY, y - 20), Math.min(originX + pageWidth, x + 20), y];
        } else {
          rectArray = [originX + pageWidth - 36, originY + pageHeight - 36, originX + pageWidth - 16, originY + pageHeight - 16];
        }
      } else {
        rectArray = [originX + pageWidth - 36, originY + pageHeight - 36, originX + pageWidth - 16, originY + pageHeight - 16];
      }
    }

    const dictEntries: Record<string, PDFObject> = {
      Type: PDFName.of('Annot'),
      Subtype: PDFName.of(subtypeName),
      Rect: context.obj(rectArray.map(n => PDFNumber.of(Math.round(n * 100) / 100))),
      C: colorArray,
      CA: PDFNumber.of(subtypeName === 'Highlight' ? 0.5 : 1),
      F: PDFNumber.of(4), // Print flag
      T: PDFHexString.fromText('AgentDock'),
      NM: PDFHexString.fromText(ann.id),
      CreationDate: PDFHexString.fromText(formatPdfDate(ann.createdAt)),
      M: PDFHexString.fromText(formatPdfDate(ann.updatedAt))
    };

    if (quadPoints) {
      dictEntries.QuadPoints = context.obj(quadPoints.map(n => PDFNumber.of(Math.round(n * 100) / 100)));
    }
    if (contentsText) {
      dictEntries.Contents = PDFHexString.fromText(contentsText);
    }

    const annotRef = context.register(context.obj(dictEntries));
    const existingAnnots = page.node.lookupMaybe(PDFName.of('Annots'), PDFArray);
    if (existingAnnots) {
      existingAnnots.push(annotRef);
    } else {
      page.node.set(PDFName.of('Annots'), context.obj([annotRef]));
    }
  }

  return pdfDoc.save();
}
