import { describe, expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Kitten } from './Kitten';
import {
  BUILTIN_COMPANION_PET,
  DEFAULT_BRAND_LOGO_PET,
  normalizeBrandLogoPet,
  petFrame,
  petFrameLayout,
  petFrameTranslateX,
  petViewportSizing,
  useCompanionPetStore,
} from './companion-pet';
import type { AssistantCompanionPet } from '../api';

const here = dirname(fileURLToPath(import.meta.url));
const companionCss = readFileSync(join(here, 'companion.css'), 'utf8');

const pet: AssistantCompanionPet = {
  id: 'pixel-coder',
  name: 'Pixel Coder',
  source: 'custom',
  spriteUrl: '/api/assistant/companion/pets/pixel-coder/spritesheet?v=1',
  columns: 8,
  rows: 9,
  cellWidth: 192,
  cellHeight: 208,
  frameCounts: [6, 8, 8, 4, 5, 8, 6, 6, 6],
};

describe('Codex Pet rendering', () => {
  it('maps moods to the measured atlas rows and uses reported frame counts', () => {
    expect(petFrame(pet, 'idle')).toEqual({ row: 0, frames: 6 });
    expect(petFrame(pet, 'busy')).toEqual({ row: 7, frames: 6 });
    expect(petFrame(pet, 'reviewing')).toEqual({ row: 8, frames: 6 });
    expect(petFrame(pet, 'alert')).toEqual({ row: 6, frames: 6 });
    expect(petFrame(pet, 'error')).toEqual({ row: 5, frames: 8 });
    expect(petFrame(pet, 'happy')).toEqual({ row: 3, frames: 4 });
    expect(petFrame(pet, 'celebrating')).toEqual({ row: 4, frames: 5 });
  });

  it('computes exact translate3d offsets for the standard 8x9 atlas without trailing-column overshoot', () => {
    const cases: Array<{ mood: Parameters<typeof petFrameLayout>[1]; row: number; frames: number; shiftEnd: number }> = [
      { mood: 'idle', row: 0, frames: 6, shiftEnd: -75 },
      { mood: 'happy', row: 3, frames: 4, shiftEnd: -50 },
      { mood: 'celebrating', row: 4, frames: 5, shiftEnd: -62.5 },
      { mood: 'error', row: 5, frames: 8, shiftEnd: -100 },
      { mood: 'waiting', row: 6, frames: 6, shiftEnd: -75 },
      { mood: 'busy', row: 7, frames: 6, shiftEnd: -75 },
      { mood: 'reviewing', row: 8, frames: 6, shiftEnd: -75 },
    ];

    for (const c of cases) {
      const layout = petFrameLayout(pet, c.mood);
      expect(layout.row).toBe(c.row);
      expect(layout.frames).toBe(c.frames);
      expect(layout.rowTopPercent).toBe(c.row === 0 ? 0 : -c.row * 100);
      expect(layout.shiftEndPercent).toBe(c.shiftEnd);
      expect(layout.usePresetKeyframes).toBe(true);
      expect(layout.frameTranslateXPercent).toHaveLength(c.frames);
      // 首帧严格归零，末帧严格落在最后一有效列，绝不进入行尾空白列。
      expect(layout.frameTranslateXPercent[0]).toBe(0);
      expect(layout.frameTranslateXPercent[c.frames - 1]).toBe(-((c.frames - 1) / 8) * 100);
      expect(layout.frameTranslateXPercent[c.frames - 1]).toBeGreaterThan(-100);
      for (let i = 0; i < c.frames; i++) {
        expect(layout.frameTranslateXPercent[i]).toBe(petFrameTranslateX(8, i));
        expect(layout.frameTranslateXPercent[i]).toBe(i === 0 ? 0 : -i * 12.5);
      }
    }
  });

  it('handles 1-frame boundary and every frame count 1..8 cleanly', () => {
    for (let count = 1; count <= 8; count++) {
      const counts = Array.from({ length: 9 }, () => count);
      const layout = petFrameLayout({ ...pet, frameCounts: counts }, 'idle');
      expect(layout.frames).toBe(count);
      expect(layout.shiftEndPercent).toBe(count === 1 ? 0 : -(count / 8) * 100);
      expect(layout.frameTranslateXPercent[0]).toBe(0);
      expect(layout.frameTranslateXPercent[count - 1]).toBe(count === 1 ? 0 : -(count - 1) * 12.5);
      if (count === 1) expect(layout.durationSec).toBe(0);
      else expect(layout.durationSec).toBeGreaterThan(0);
      expect(companionCss).toContain(`.ui-cat-pet-frames-${count}`);
      if (count > 1) {
        const expectedTo = -(count / 8) * 100;
        expect(companionCss).toContain(`@keyframes ui-cat-pet-play-${count}`);
        expect(companionCss).toContain(`translate3d(${expectedTo}%, 0, 0)`);
        expect(companionCss).toContain(`steps(${count}, end)`);
      }
    }

    const oneFrame = renderToStaticMarkup(createElement(Kitten, {
      pet: { ...pet, frameCounts: [1, 1, 1, 1, 1, 1, 1, 1, 1] },
      mood: 'idle',
      size: 40,
      interactive: false,
    }));
    expect(oneFrame).toContain('data-pet-frames="1"');
    expect(oneFrame).toContain('data-pet-animated="false"');
    expect(oneFrame).toContain('ui-cat-pet-frames-1');
  });

  it('preserves aspect ratio for non-square cells such as 192x208 and snaps integer pixels when sized', () => {
    expect(petViewportSizing(192, 208)).toEqual({ width: 'auto', height: '100%', aspectRatio: '192 / 208' });
    expect(petViewportSizing(208, 192)).toEqual({ width: '100%', height: 'auto', aspectRatio: '208 / 192' });
    expect(petViewportSizing(192, 192)).toEqual({ width: '100%', height: 'auto', aspectRatio: '192 / 192' });
    expect(petViewportSizing(undefined, undefined)).toEqual({ width: '100%', height: '100%' });
    expect(petViewportSizing(0, 208)).toEqual({ width: '100%', height: '100%' });
    // 整数像素对齐：消除非整数视口在 pixelated 渲染下渗出 1px 相邻列像素的问题
    expect(petViewportSizing(192, 208, 84)).toEqual({ width: '78px', height: '84px' });
    expect(petViewportSizing(192, 208, 36)).toEqual({ width: '33px', height: '36px' });
    expect(petViewportSizing(192, 208, 28)).toEqual({ width: '26px', height: '28px' });
    expect(petViewportSizing(208, 192, 84)).toEqual({ width: '84px', height: '78px' });
  });

  it('clamps bad frame counts to the atlas columns and supports non-8-column fallback', () => {
    const counts = Array.from({ length: 9 }, () => 0);
    counts[7] = 99;
    expect(petFrame({ ...pet, frameCounts: counts }, 'idle')).toEqual({ row: 0, frames: 6 });
    expect(petFrame({ ...pet, frameCounts: counts }, 'busy')).toEqual({ row: 7, frames: 8 });

    const customColsPet: AssistantCompanionPet = {
      ...pet,
      columns: 6,
      rows: 9,
      frameCounts: [4, 4, 4, 4, 4, 4, 4, 4, 4],
    };
    const customLayout = petFrameLayout(customColsPet, 'idle');
    expect(customLayout.usePresetKeyframes).toBe(false);
    expect(customLayout.shiftEndPercent).toBeCloseTo(-(4 / 6) * 100, 6);
    const customMarkup = renderToStaticMarkup(createElement(Kitten, {
      pet: customColsPet,
      mood: 'idle',
      size: 40,
      interactive: false,
    }));
    expect(customMarkup).toContain('ui-cat-pet-frames-custom');
    expect(customMarkup).toContain('width:600%');
    expect(customMarkup).toContain('--pet-shift-end:');
  });

  it('renders the custom sprite via viewport-cropped img atlas (animated and static frame 0); built-in stays unchanged', () => {
    const custom = renderToStaticMarkup(createElement(Kitten, { pet, mood: 'busy', size: 40, interactive: false }));
    expect(custom).toContain('data-pet-id="pixel-coder"');
    expect(custom).toContain('ui-cat-pet-viewport');
    expect(custom).toContain('ui-cat-pet-atlas');
    expect(custom).toContain('ui-cat-pet-frames-6');
    expect(custom).toContain('data-pet-animated="true"');
    expect(custom).toContain('top:-700%');
    expect(custom).toContain('width:800%');
    expect(custom).toContain('height:900%');
    expect(custom).toContain('width:37px;height:40px');
    expect(custom).toContain('--pet-row:7');
    expect(custom).toContain('spritesheet?v=1');

    const staticFrame = renderToStaticMarkup(createElement(Kitten, { pet, mood: 'idle', size: 36, interactive: false, animate: false }));
    expect(staticFrame).toContain('data-pet-animated="false"');
    expect(staticFrame).toContain('ui-cat-pet-frames-1');
    expect(staticFrame).toContain('top:0%');
    expect(staticFrame).toContain('width:33px;height:36px');

    const builtin = renderToStaticMarkup(createElement(Kitten, { pet: BUILTIN_COMPANION_PET, mood: 'idle', size: 40, interactive: false }));
    expect(builtin).toContain('data-pet-id="builtin"');
    expect(builtin).not.toContain('ui-cat-pet-sprite');
    expect(builtin).not.toContain('ui-cat-pet-atlas');
  });

  it('does not regress to broken background-position-x sprite animation in companion.css', () => {
    expect(companionCss).not.toContain('background-position-x');
    expect(companionCss).not.toContain('background-size: 800% 900%');
    expect(companionCss).toContain('.ui-cat-pet-atlas { animation: none !important; }');
  });

  it('updates active store metadata when frameCounts or cell dimensions change on re-import', () => {
    const store = useCompanionPetStore.getState();
    store.setActive(pet);
    expect(useCompanionPetStore.getState().active.cellWidth).toBe(192);
    store.setActive({ ...pet, cellWidth: 200, cellHeight: 200, frameCounts: [4, 4, 4, 4, 4, 4, 4, 4, 4] });
    expect(useCompanionPetStore.getState().active.cellWidth).toBe(200);
    expect(useCompanionPetStore.getState().active.frameCounts[0]).toBe(4);
    store.setActive(null);
    expect(useCompanionPetStore.getState().active.id).toBe('builtin');
  });

  it('normalizes and persists brand logo pet preferences in store with safe default fallback', () => {
    const store = useCompanionPetStore.getState();
    expect(normalizeBrandLogoPet(undefined)).toEqual(DEFAULT_BRAND_LOGO_PET);
    expect(normalizeBrandLogoPet({ mode: 'pet', petId: 'pixel-coder', pet: null })).toEqual(DEFAULT_BRAND_LOGO_PET);
    expect(normalizeBrandLogoPet({ mode: 'follow', pet: BUILTIN_COMPANION_PET })).toEqual({ mode: 'follow', pet: null });

    store.setBrandLogo({ mode: 'follow', pet });
    expect(useCompanionPetStore.getState().brandLogo).toEqual({ mode: 'follow', pet });

    store.setBrandLogo({ mode: 'pet', petId: 'pixel-coder', pet });
    expect(useCompanionPetStore.getState().brandLogo).toEqual({ mode: 'pet', petId: 'pixel-coder', pet });

    store.setBrandLogo(null);
    expect(useCompanionPetStore.getState().brandLogo).toEqual(DEFAULT_BRAND_LOGO_PET);
  });
});
