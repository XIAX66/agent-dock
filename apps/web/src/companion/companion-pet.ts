import { useSyncExternalStore } from 'react';
import { create } from 'zustand';
import type { AssistantBrandLogoPet, AssistantCompanionPet } from '../api';
import type { KittenMood } from './kitten-moods';

/** 内置小猫也是同一套数据结构，页面上不用为两种来源写两套分支。 */
export const BUILTIN_COMPANION_PET: AssistantCompanionPet = {
  id: 'builtin',
  name: '内置小猫',
  source: 'builtin',
  columns: 8,
  rows: 9,
  frameCounts: [6, 8, 8, 4, 5, 8, 6, 6, 6],
};

/**
 * Codex Pet 8×9 atlas 的行序（codexpets.net 实测）：
 * idle / run-right / run-left / waving / jumping / failed / waiting / running / review。
 * 主会话心情映射到最接近的一行动画；帧数优先用宠物包 validation.json 里的实际 used cells。
 */
const PET_MOOD_ROW: Record<KittenMood, { row: number; frames: number }> = {
  idle: { row: 0, frames: 6 },
  curious: { row: 0, frames: 6 },
  sleepy: { row: 0, frames: 6 },
  night: { row: 0, frames: 6 },
  thinking: { row: 7, frames: 6 },
  busy: { row: 7, frames: 6 },
  delegating: { row: 7, frames: 6 },
  tidying: { row: 8, frames: 6 },
  reviewing: { row: 8, frames: 6 },
  waiting: { row: 6, frames: 6 },
  alert: { row: 6, frames: 6 },
  error: { row: 5, frames: 8 },
  sad: { row: 5, frames: 8 },
  happy: { row: 3, frames: 4 },
  celebrating: { row: 4, frames: 5 },
};

export const DEFAULT_PET_COLUMNS = 8;
export const DEFAULT_PET_ROWS = 9;

export type PetFrameSpec = { row: number; frames: number };
export type PetFrameLayout = {
  row: number;
  frames: number;
  columns: number;
  rows: number;
  /** 单行顶部偏移百分比（相对视口高度，精确整数倍，如第 7 行 = -700%）。 */
  rowTopPercent: number;
  /** steps(N, end) 动画终点 X 偏移百分比（相对整张 atlas 宽度，如 8 列 6 帧 = -75%）。 */
  shiftEndPercent: number;
  /** 每一帧对应的精确 X 偏移百分比（长度 === frames，每项都在 (-100, 0]）。 */
  frameTranslateXPercent: number[];
  /** 是否使用预置的 8 列零变量关键帧类（ui-cat-pet-frames-N）。 */
  usePresetKeyframes: boolean;
  /** 单帧动画总时长（秒）；1 帧时为 0（不播放）。 */
  durationSec: number;
};

const PRESET_FRAME_DURATIONS: Record<number, number> = {
  1: 0,
  2: 0.72,
  3: 0.84,
  4: 0.92,
  5: 0.94,
  6: 1.1,
  7: 1.05,
  8: 1,
};

const normalizeGridCount = (value: number | undefined, fallback: number) =>
  Number.isFinite(value) && value! > 0 ? Math.max(1, Math.round(value!)) : fallback;

export function petFrame(pet: AssistantCompanionPet, mood: KittenMood): PetFrameSpec {
  const columns = normalizeGridCount(pet.columns, DEFAULT_PET_COLUMNS);
  const rows = normalizeGridCount(pet.rows, DEFAULT_PET_ROWS);
  const spec = PET_MOOD_ROW[mood] ?? PET_MOOD_ROW.idle;
  const row = Math.min(rows - 1, Math.max(0, spec.row));
  const reported = pet.frameCounts?.[row];
  const fallbackFrames = Math.min(columns, spec.frames);
  const frames = Number.isFinite(reported) && reported! > 0
    ? Math.min(columns, Math.max(1, Math.round(reported!)))
    : fallbackFrames;
  return { row, frames };
}

/** 计算给定列数和帧 index 的 X 位移百分比（相对 atlas 宽度）。 */
export function petFrameTranslateX(columns: number, frameIndex: number): number {
  const cols = normalizeGridCount(columns, DEFAULT_PET_COLUMNS);
  if (frameIndex <= 0) return 0;
  return -(frameIndex / cols) * 100;
}

/** 计算完整精灵图帧布局：保证单帧对齐、非满行不越界、零横向漂移。 */
export function petFrameLayout(pet: AssistantCompanionPet, mood: KittenMood): PetFrameLayout {
  const columns = normalizeGridCount(pet.columns, DEFAULT_PET_COLUMNS);
  const rows = normalizeGridCount(pet.rows, DEFAULT_PET_ROWS);
  const { row, frames } = petFrame(pet, mood);
  const rowTopPercent = row === 0 ? 0 : -row * 100;
  const shiftEndPercent = frames <= 1 ? 0 : -(frames / columns) * 100;
  const frameTranslateXPercent = Array.from({ length: frames }, (_, index) => petFrameTranslateX(columns, index));
  const usePresetKeyframes = columns === DEFAULT_PET_COLUMNS && frames >= 1 && frames <= DEFAULT_PET_COLUMNS;
  const durationSec = frames <= 1 ? 0 : (PRESET_FRAME_DURATIONS[frames] ?? Math.max(0.72, Number((frames * 0.14).toFixed(2))));
  return {
    row,
    frames,
    columns,
    rows,
    rowTopPercent,
    shiftEndPercent,
    frameTranslateXPercent,
    usePresetKeyframes,
    durationSec,
  };
}

/**
 * 计算单帧视口在正方形容器内的等比缩放尺寸。
 * 传入 containerSize 时取整到整数 CSS 像素，确保 8 列 / 9 行每一帧边界精确落在整数像素上，
 * 避免非整数视口 + image-rendering: pixelated 在帧边缘渗出 1px 相邻列像素；
 * 避免 192×208 等非正方形单格在正方形头像框内被强行拉伸或裁切。
 */
export function petViewportSizing(cellWidth?: number, cellHeight?: number, containerSize?: number): {
  width: string;
  height: string;
  aspectRatio?: string;
} {
  if (!Number.isFinite(cellWidth) || !Number.isFinite(cellHeight) || cellWidth! <= 0 || cellHeight! <= 0) {
    if (Number.isFinite(containerSize) && containerSize! > 0) {
      const px = Math.max(1, Math.round(containerSize!));
      return { width: `${px}px`, height: `${px}px` };
    }
    return { width: '100%', height: '100%' };
  }
  const ratio = cellWidth! / cellHeight!;
  if (Number.isFinite(containerSize) && containerSize! > 0) {
    const maxPx = Math.max(1, Math.round(containerSize!));
    if (ratio >= 1) {
      const w = maxPx;
      const h = Math.max(1, Math.round(maxPx / ratio));
      return { width: `${w}px`, height: `${h}px` };
    }
    const h = maxPx;
    const w = Math.max(1, Math.round(maxPx * ratio));
    return { width: `${w}px`, height: `${h}px` };
  }
  return ratio >= 1
    ? { width: '100%', height: 'auto', aspectRatio: `${cellWidth} / ${cellHeight}` }
    : { width: 'auto', height: '100%', aspectRatio: `${cellWidth} / ${cellHeight}` };
}

export const DEFAULT_BRAND_LOGO_PET: AssistantBrandLogoPet = {
  mode: 'default',
  pet: null,
};

type CompanionPetStore = {
  active: AssistantCompanionPet;
  brandLogo: AssistantBrandLogoPet;
  setActive(pet?: AssistantCompanionPet | null): void;
  setBrandLogo(brandLogo?: AssistantBrandLogoPet | null): void;
};

const samePet = (a: AssistantCompanionPet, b: AssistantCompanionPet) =>
  a.id === b.id
  && a.spriteUrl === b.spriteUrl
  && a.previewUrl === b.previewUrl
  && a.name === b.name
  && a.columns === b.columns
  && a.rows === b.rows
  && a.cellWidth === b.cellWidth
  && a.cellHeight === b.cellHeight
  && a.frameCounts.length === b.frameCounts.length
  && a.frameCounts.every((count, index) => count === b.frameCounts[index]);

export function normalizeBrandLogoPet(value?: AssistantBrandLogoPet | null): AssistantBrandLogoPet {
  if (!value || typeof value !== 'object') return DEFAULT_BRAND_LOGO_PET;
  const customPet = value.pet?.source === 'custom' && value.pet.spriteUrl ? value.pet : null;
  if (value.mode === 'follow') {
    return { mode: 'follow', pet: customPet };
  }
  if (value.mode === 'pet') {
    const petId = typeof value.petId === 'string' && value.petId.trim() ? value.petId.trim() : customPet?.id;
    if (!customPet || !petId) return DEFAULT_BRAND_LOGO_PET;
    return { mode: 'pet', petId, pet: customPet };
  }
  return DEFAULT_BRAND_LOGO_PET;
}

const sameBrandLogo = (a: AssistantBrandLogoPet, b: AssistantBrandLogoPet) =>
  a.mode === b.mode
  && a.petId === b.petId
  && (a.pet === b.pet || Boolean(a.pet && b.pet && samePet(a.pet, b.pet)));

export const useCompanionPetStore = create<CompanionPetStore>(set => ({
  active: BUILTIN_COMPANION_PET,
  brandLogo: DEFAULT_BRAND_LOGO_PET,
  setActive: pet => {
    const next = pet?.source === 'custom' && pet.spriteUrl ? pet : BUILTIN_COMPANION_PET;
    set(state => samePet(state.active, next) ? state : { active: next });
  },
  setBrandLogo: brandLogo => {
    const next = normalizeBrandLogoPet(brandLogo);
    set(state => sameBrandLogo(state.brandLogo, next) ? state : { brandLogo: next });
  },
}));

const getBrandLogoConfigSnapshot = () => useCompanionPetStore.getState().brandLogo;
const getBrandLogoPetSnapshot = () => useCompanionPetStore.getState().brandLogo.pet;

export const useActiveCompanionPet = () => useCompanionPetStore(store => store.active);
export const useBrandLogoConfig = () =>
  useSyncExternalStore(useCompanionPetStore.subscribe, getBrandLogoConfigSnapshot, getBrandLogoConfigSnapshot);
export const useBrandLogoPet = () =>
  useSyncExternalStore(useCompanionPetStore.subscribe, getBrandLogoPetSnapshot, getBrandLogoPetSnapshot);
