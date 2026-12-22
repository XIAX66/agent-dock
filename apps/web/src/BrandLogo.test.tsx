import { createElement } from 'react';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { renderToStaticMarkup } from 'react-dom/server';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, describe, expect, it } from 'vitest';
import { BrandLogo, BrandWordmark, KittenMark } from './BrandLogo';
import { handoverKittenAvatarSrc } from './HandoverDialog';
import type { AssistantCompanionPet } from './api';
import { CompanionPetPicker } from './companion/CompanionPetPicker';
import { BUILTIN_COMPANION_PET, useCompanionPetStore } from './companion/companion-pet';
import { TooltipProvider } from './HoverTooltip';
import { I18nProvider, resetLocaleForTest } from './i18n';

const sourceDir = dirname(fileURLToPath(import.meta.url));
const CJK_RE = /[\u4e00-\u9fff]/;

const samplePet: AssistantCompanionPet = {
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

afterEach(() => {
  const store = useCompanionPetStore.getState();
  store.setActive(null);
  store.setBrandLogo(null);
  resetLocaleForTest('system', 'zh-CN');
});

describe('BrandLogo', () => {
  it('renders KittenMark pointing to the new pixel kitten SVG', () => {
    const html = renderToStaticMarkup(createElement(KittenMark, { size: 32 }));
    expect(html).toContain('src="/brand/kitten-mark.svg"');
    expect(html).toContain('ui-pixelated');
    expect(html).toContain('width="32"');
    expect(html).toContain('height="32"');
  });

  it('renders BrandWordmark with light and dark SVG variants', () => {
    const html = renderToStaticMarkup(createElement(BrandWordmark, { height: 16 }));
    expect(html).toContain('src="/brand/wordmark-light.svg"');
    expect(html).toContain('src="/brand/wordmark-dark.svg"');
    expect(html).toContain('aria-label="AgentDock"');
  });

  it('renders BrandLogo with official KittenMark and BrandWordmark by default', () => {
    const html = renderToStaticMarkup(createElement(BrandLogo, { iconSize: 28, wordmarkHeight: 14 }));
    expect(html).toContain('data-brand-mark="official"');
    expect(html).toContain('/brand/kitten-mark.svg');
    expect(html).toContain('/brand/wordmark-light.svg');
    expect(html).toContain('/brand/wordmark-dark.svg');
  });

  it('renders the configured Codex Pet in BrandLogo with #144 viewport-cropped atlas framing while preserving BrandWordmark', () => {
    useCompanionPetStore.getState().setBrandLogo({ mode: 'follow', pet: samplePet });

    const html = renderToStaticMarkup(createElement(BrandLogo, { iconSize: 28, wordmarkHeight: 14 }));
    expect(html).toContain('data-brand-mark="custom-pet"');
    expect(html).toContain('data-brand-pet-id="pixel-coder"');
    expect(html).toContain('ui-brand-pet-mark');
    expect(html).toContain('ui-cat-pet-viewport');
    expect(html).toContain('ui-cat-pet-atlas');
    expect(html).toContain('ui-cat-pet-frames-6');
    expect(html).toContain('data-pet-row="0"');
    expect(html).toContain('data-pet-frames="6"');
    expect(html).toContain('data-pet-animated="true"');
    expect(html).toContain('width:26px;height:28px');
    expect(html).toContain('top:0%');
    expect(html).toContain('width:800%');
    expect(html).toContain('height:900%');
    expect(html).toContain('/api/assistant/companion/pets/pixel-coder/spritesheet?v=1');
    expect(html).toContain('/brand/wordmark-light.svg');
    expect(html).toContain('/brand/wordmark-dark.svg');
    expect(html).not.toContain('/brand/kitten-mark.svg');

    // Static idle frame option locks to frame 0 cleanly
    const staticHtml = renderToStaticMarkup(createElement(BrandLogo, { iconSize: 28, wordmarkHeight: 14, animate: false }));
    expect(staticHtml).toContain('data-pet-animated="false"');
    expect(staticHtml).toContain('ui-cat-pet-frames-1');
  });

  it('keeps officialOnly BrandLogo surfaces fixed to official KittenMark and reverts cleanly when store resets', () => {
    useCompanionPetStore.getState().setBrandLogo({ mode: 'pet', petId: 'pixel-coder', pet: samplePet });

    const officialHtml = renderToStaticMarkup(createElement(BrandLogo, { iconSize: 30, wordmarkHeight: 15, officialOnly: true }));
    expect(officialHtml).toContain('data-brand-mark="official"');
    expect(officialHtml).toContain('/brand/kitten-mark.svg');
    expect(officialHtml).not.toContain('ui-cat-pet-atlas');

    // Explicit null pet override also falls back to official KittenMark
    const overrideNull = renderToStaticMarkup(createElement(BrandLogo, { iconSize: 24, wordmarkHeight: 12, pet: null }));
    expect(overrideNull).toContain('data-brand-mark="official"');
    expect(overrideNull).toContain('/brand/kitten-mark.svg');

    // Restoring default or follow-with-builtin reverts sidebar BrandLogo to official KittenMark
    useCompanionPetStore.getState().setBrandLogo({ mode: 'follow', pet: null });
    const followBuiltin = renderToStaticMarkup(createElement(BrandLogo, { iconSize: 28, wordmarkHeight: 14 }));
    expect(followBuiltin).toContain('data-brand-mark="official"');
    expect(followBuiltin).toContain('/brand/kitten-mark.svg');

    // External/system pages keep officialOnly and direct KittenMark usages stay untouched
    expect(readFileSync(join(sourceDir, 'WebAccessDeniedPanel.tsx'), 'utf8')).toContain('<BrandLogo iconSize={30} wordmarkHeight={15} officialOnly/>');
    expect(readFileSync(join(sourceDir, 'sources-router/main.tsx'), 'utf8')).toContain('<BrandLogo iconSize={24} wordmarkHeight={12} officialOnly/>');
    expect(readFileSync(join(sourceDir, 'TraceShareCard.tsx'), 'utf8')).toContain('<KittenMark size={26}/>');
  });
});

describe('CompanionPetPicker brand logo settings', () => {
  const renderPicker = (locale: 'zh-CN' | 'en-US', opts?: {
    pets?: AssistantCompanionPet[];
    active?: AssistantCompanionPet;
    brandLogo?: { mode: 'default' | 'follow' | 'pet'; petId?: string; pet: AssistantCompanionPet | null };
  }) => {
    const qc = new QueryClient();
    qc.setQueryData(['companion-pets'], {
      active: opts?.active ?? BUILTIN_COMPANION_PET,
      pets: opts?.pets ?? [BUILTIN_COMPANION_PET, samplePet],
      brandLogo: opts?.brandLogo ?? { mode: 'default', pet: null },
    });
    return renderToStaticMarkup(
      createElement(
        QueryClientProvider,
        { client: qc },
        createElement(
          I18nProvider,
          { locale },
          createElement(TooltipProvider, null, createElement(CompanionPetPicker))
        )
      )
    );
  };

  it('renders sidebar brand logo controls with live preview, per-pet pin button, and restore action using non-native controls', () => {
    const defaultHtml = renderPicker('zh-CN');
    expect(defaultHtml).toContain('data-testid="brand-logo-pet-card"');
    expect(defaultHtml).toContain('data-settings-field="brand-logo-pet"');
    expect(defaultHtml).toContain('data-testid="brand-logo-follow-switch"');
    expect(defaultHtml).toContain('data-testid="brand-logo-live-preview"');
    expect(defaultHtml).toContain('data-testid="pet-brand-logo-btn-pixel-coder"');
    expect(defaultHtml).toContain('设为侧栏 Logo');
    expect(defaultHtml).not.toContain('data-testid="brand-logo-restore-btn"');
    expect(defaultHtml).not.toMatch(/<select[\s>]/i);
    expect(defaultHtml).not.toMatch(/type="checkbox"/i);

    const pinnedHtml = renderPicker('zh-CN', {
      active: samplePet,
      brandLogo: { mode: 'pet', petId: 'pixel-coder', pet: samplePet },
    });
    expect(pinnedHtml).toContain('已设为侧栏 Logo');
    expect(pinnedHtml).toContain('data-testid="brand-logo-restore-btn"');
    expect(pinnedHtml).toContain('恢复默认 Logo');
    expect(pinnedHtml).toContain('data-brand-mark="custom-pet"');
  });

  it('renders CompanionPetPicker in en-US with zero CJK leakage', () => {
    const enDefault = renderPicker('en-US');
    expect(enDefault).toContain('Sidebar Brand Logo');
    expect(enDefault).toContain('Follow active pet');
    expect(enDefault).toContain('Use as Logo');
    expect(CJK_RE.test(enDefault)).toBe(false);

    const enFollow = renderPicker('en-US', {
      active: samplePet,
      brandLogo: { mode: 'follow', pet: samplePet },
    });
    expect(enFollow).toContain('Pin as Logo');
    expect(enFollow).toContain('Restore Default');
    expect(CJK_RE.test(enFollow)).toBe(false);

    const enPinned = renderPicker('en-US', {
      active: samplePet,
      brandLogo: { mode: 'pet', petId: 'pixel-coder', pet: samplePet },
    });
    expect(enPinned).toContain('Sidebar Logo');
    expect(enPinned).toContain('Restore Default');
    expect(CJK_RE.test(enPinned)).toBe(false);
  });
});

describe('handoverKittenAvatarSrc', () => {
  it('appends a cache-busting query param for the built-in kitten avatar endpoint', () => {
    expect(handoverKittenAvatarSrc('/api/lark/kitten-avatar.png')).toBe('/api/lark/kitten-avatar.png?v=2');
  });

  it('preserves custom or already-versioned avatar URLs unchanged', () => {
    expect(handoverKittenAvatarSrc('/api/lark/kitten-avatar.png?v=custom')).toBe('/api/lark/kitten-avatar.png?v=custom');
    expect(handoverKittenAvatarSrc('https://cdn.example.com/cat.png')).toBe('https://cdn.example.com/cat.png');
  });
});
