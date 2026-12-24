import type { Locale } from '@agent-dock/agent-dock-shared';
import { bi, getCurrentLocale } from './i18n';

export const SHARE_IMAGE_MIN_WIDTH = 420;
export const SHARE_IMAGE_MAX_WIDTH = 2000;
export const SHARE_IMAGE_DEFAULT_WIDTH = 720;
export const SHARE_IMAGE_AUTO_TABLE_MAX_WIDTH = 1800;
export const SHARE_IMAGE_WIDTH_STORAGE_KEY = 'agentdock:share-image-width:v1';

export type ShareImageWidthPresetId = 'compact' | 'standard' | 'wide' | 'ultrawide';
export type ShareImageWidthTier = 'compact' | 'standard' | 'wide' | 'ultrawide';

export interface ShareImageWidthPreset {
  id: ShareImageWidthPresetId;
  widthPx: number;
  zhLabel: string;
  enLabel: string;
  zhHint: string;
  enHint: string;
}

export const SHARE_IMAGE_WIDTH_PRESETS: readonly ShareImageWidthPreset[] = [
  {
    id: 'compact',
    widthPx: 560,
    zhLabel: '紧凑',
    enLabel: 'Compact',
    zhHint: '手机竖屏阅读友好（560px）',
    enHint: 'Phone-friendly portrait width (560px)'
  },
  {
    id: 'standard',
    widthPx: 720,
    zhLabel: '标准',
    enLabel: 'Standard',
    zhHint: '常规对话与文章排版（720px）',
    enHint: 'Balanced conversation layout (720px)'
  },
  {
    id: 'wide',
    widthPx: 960,
    zhLabel: '宽屏',
    enLabel: 'Wide',
    zhHint: '多列表格与代码块友好（960px）',
    enHint: 'Wide layout for code & tables (960px)'
  },
  {
    id: 'ultrawide',
    widthPx: 1280,
    zhLabel: '超宽',
    enLabel: 'Ultra',
    zhHint: '宽表格与数据报表舒展展示（1280px）',
    enHint: 'Spacious layout for wide tables (1280px)'
  }
] as const;

export function clampShareImageWidth(value: number): number {
  if (!Number.isFinite(value)) return SHARE_IMAGE_DEFAULT_WIDTH;
  return Math.min(SHARE_IMAGE_MAX_WIDTH, Math.max(SHARE_IMAGE_MIN_WIDTH, Math.round(value)));
}

export function resolvePresetWidthPx(presetId: ShareImageWidthPresetId | 'custom'): number {
  const found = SHARE_IMAGE_WIDTH_PRESETS.find(item => item.id === presetId);
  return found ? found.widthPx : SHARE_IMAGE_DEFAULT_WIDTH;
}

export function matchShareImageWidthPreset(widthPx: number): ShareImageWidthPresetId | null {
  const rounded = Math.round(widthPx);
  const found = SHARE_IMAGE_WIDTH_PRESETS.find(item => item.widthPx === rounded);
  return found ? found.id : null;
}

export function resolveShareImageWidthTier(widthPx: number): ShareImageWidthTier {
  if (widthPx <= 620) return 'compact';
  if (widthPx <= 860) return 'standard';
  if (widthPx <= 1140) return 'wide';
  return 'ultrawide';
}

export type ShareImageWidthValidationResult =
  | { ok: true; widthPx: number }
  | { ok: false; reason: 'empty' | 'invalid' | 'too_small' | 'too_large'; clamped?: number };

/**
 * 校验并解析用户手填的自定义宽度（允许附带可选 `px` 后缀与首尾空格）。
 * 严控在 420–2000px 合法区间内，防止负数、非数字或超宽画布触发异常。
 */
export function validateShareImageWidthInput(raw: string): ShareImageWidthValidationResult {
  const trimmed = raw.trim().replace(/px$/i, '').trim();
  if (!trimmed) {
    return { ok: false, reason: 'empty' };
  }
  if (!/^[+-]?\d+$/.test(trimmed)) {
    return { ok: false, reason: 'invalid' };
  }
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(parsed)) {
    return { ok: false, reason: 'invalid' };
  }
  if (parsed < SHARE_IMAGE_MIN_WIDTH) {
    return { ok: false, reason: 'too_small', clamped: SHARE_IMAGE_MIN_WIDTH };
  }
  if (parsed > SHARE_IMAGE_MAX_WIDTH) {
    return { ok: false, reason: 'too_large', clamped: SHARE_IMAGE_MAX_WIDTH };
  }
  return { ok: true, widthPx: parsed };
}

export function formatShareImageWidthValidationError(
  result: Exclude<ShareImageWidthValidationResult, { ok: true }>,
  locale: Locale = getCurrentLocale()
): string {
  if (result.reason === 'empty') {
    return bi(
      `请输入 ${SHARE_IMAGE_MIN_WIDTH}–${SHARE_IMAGE_MAX_WIDTH} 之间的整数宽度`,
      `Enter a width between ${SHARE_IMAGE_MIN_WIDTH} and ${SHARE_IMAGE_MAX_WIDTH}px`,
      locale
    );
  }
  if (result.reason === 'invalid') {
    return bi(
      `仅支持输入 ${SHARE_IMAGE_MIN_WIDTH}–${SHARE_IMAGE_MAX_WIDTH} 的像素整数`,
      `Enter an integer pixel width (${SHARE_IMAGE_MIN_WIDTH}–${SHARE_IMAGE_MAX_WIDTH})`,
      locale
    );
  }
  if (result.reason === 'too_small') {
    return bi(
      `宽度不能小于 ${SHARE_IMAGE_MIN_WIDTH}px`,
      `Width must be at least ${SHARE_IMAGE_MIN_WIDTH}px`,
      locale
    );
  }
  return bi(
    `宽度不能超过 ${SHARE_IMAGE_MAX_WIDTH}px`,
    `Width cannot exceed ${SHARE_IMAGE_MAX_WIDTH}px`,
    locale
  );
}

export function loadSavedShareImageWidth(storage?: Pick<Storage, 'getItem'> | null): number {
  const target = storage === undefined
    ? (typeof window !== 'undefined' ? window.localStorage : null)
    : storage;
  if (!target) return SHARE_IMAGE_DEFAULT_WIDTH;
  try {
    const raw = target.getItem(SHARE_IMAGE_WIDTH_STORAGE_KEY);
    if (!raw) return SHARE_IMAGE_DEFAULT_WIDTH;
    const validation = validateShareImageWidthInput(raw);
    return validation.ok ? validation.widthPx : SHARE_IMAGE_DEFAULT_WIDTH;
  } catch {
    return SHARE_IMAGE_DEFAULT_WIDTH;
  }
}

export function saveShareImageWidth(widthPx: number, storage?: Pick<Storage, 'setItem'> | null): void {
  const target = storage === undefined
    ? (typeof window !== 'undefined' ? window.localStorage : null)
    : storage;
  if (!target) return;
  try {
    target.setItem(SHARE_IMAGE_WIDTH_STORAGE_KEY, String(clampShareImageWidth(widthPx)));
  } catch {
    // 忽略隐私模式或配额受限导致的存储异常
  }
}

export interface MarkdownTableWidthHint {
  tableCount: number;
  maxColumns: number;
  recommendedWidthPx: number;
  hasWideTable: boolean;
}

const GFM_TABLE_DIVIDER_RE = /^\s*\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)+\|?\s*$/;
const FENCE_RE = /^\s*(?:`{3,}|~{3,})/;

function splitPipeRow(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/, '').replace(/\|$/, '');
  const cells: string[] = [];
  let current = '';
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i]!;
    if (ch === '\\' && trimmed[i + 1] === '|') {
      current += '|';
      i += 1;
      continue;
    }
    if (ch === '|') {
      cells.push(current.trim());
      current = '';
      continue;
    }
    current += ch;
  }
  cells.push(current.trim());
  return cells;
}

function estimateMarkdownCellVisualUnits(rawCell: string): number {
  const cleaned = rawCell
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/[*_~`]/g, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .trim();
  if (!cleaned) return 0;
  let maxLineUnits = 0;
  for (const line of cleaned.split('\n')) {
    let units = 0;
    for (const ch of line) {
      const code = ch.codePointAt(0) ?? 0;
      if (
        (code >= 0x2e80 && code <= 0x9fff)
        || (code >= 0xac00 && code <= 0xd7af)
        || (code >= 0xf900 && code <= 0xfaff)
        || (code >= 0xff01 && code <= 0xff60)
      ) {
        units += 1.85;
      } else if (code >= 0x41 && code <= 0x5a) {
        units += 1.05;
      } else {
        units += 0.95;
      }
    }
    if (units > maxLineUnits) maxLineUnits = units;
  }
  return maxLineUnits;
}

/**
 * 扫描待导出的 Markdown 片段中的 GFM 表格结构，
 * 计算更舒展的宽屏推荐像素值（960–1800px），供用户一键展开宽表格而无需手猜宽度。
 */
export function detectMarkdownTableWidthHint(markdowns: readonly (string | undefined)[]): MarkdownTableWidthHint {
  let tableCount = 0;
  let maxColumns = 0;
  let peakEstimatedCardWidth = 0;

  for (const md of markdowns) {
    if (!md || !md.includes('|')) continue;
    const lines = md.replace(/\r\n?/g, '\n').split('\n');
    let inFence = false;
    for (let i = 0; i < lines.length - 1; i++) {
      const line = lines[i]!;
      if (FENCE_RE.test(line)) {
        inFence = !inFence;
        continue;
      }
      if (inFence) continue;
      if (!line.includes('|')) continue;
      if (!GFM_TABLE_DIVIDER_RE.test(lines[i + 1]!)) continue;

      const headerCells = splitPipeRow(line);
      const dividerCells = splitPipeRow(lines[i + 1]!);
      const colCount = Math.max(headerCells.length, dividerCells.length);
      if (colCount < 2) continue;

      tableCount += 1;
      if (colCount > maxColumns) maxColumns = colCount;

      const colUnits = Array.from({ length: colCount }, (_, idx) =>
        estimateMarkdownCellVisualUnits(headerCells[idx] ?? '')
      );

      let rowCursor = i + 2;
      while (rowCursor < lines.length) {
        const bodyLine = lines[rowCursor]!;
        if (!bodyLine.trim() || !bodyLine.includes('|') || FENCE_RE.test(bodyLine)) break;
        const cells = splitPipeRow(bodyLine);
        for (let c = 0; c < colCount; c++) {
          const u = estimateMarkdownCellVisualUnits(cells[c] ?? '');
          if (u > colUnits[c]!) colUnits[c] = u;
        }
        rowCursor += 1;
      }

      // 估算整张表格在分享卡内舒展排布所需的卡片总宽（含外框与卡片左右内边距约 104px）
      const perColCap = colCount >= 9 ? 230 : 280;
      const estimatedTableWidth = colUnits.reduce((sum, u) => {
        const colPx = Math.min(perColCap, Math.max(74, Math.ceil(Math.min(u, 30) * 8.2 + 26)));
        return sum + colPx;
      }, 0);
      const cardNeed = estimatedTableWidth + 104;
      if (cardNeed > peakEstimatedCardWidth) peakEstimatedCardWidth = cardNeed;

      i = rowCursor - 1;
    }
  }

  const hasWideTable = tableCount > 0 && (maxColumns >= 5 || peakEstimatedCardWidth > 820);
  if (!hasWideTable) {
    return {
      tableCount,
      maxColumns,
      recommendedWidthPx: SHARE_IMAGE_DEFAULT_WIDTH,
      hasWideTable: false
    };
  }

  // 对齐至清晰可读的 40px 步进，并优先贴合 960px / 1280px 预设档位
  let recommended = Math.ceil(peakEstimatedCardWidth / 40) * 40;
  recommended = Math.min(SHARE_IMAGE_AUTO_TABLE_MAX_WIDTH, Math.max(960, recommended));
  if (recommended <= 1000) recommended = 960;
  else if (recommended >= 1200 && recommended <= 1320) recommended = 1280;

  return {
    tableCount,
    maxColumns,
    recommendedWidthPx: recommended,
    hasWideTable: true
  };
}
