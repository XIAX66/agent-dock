import { createElement } from 'react';
import { readFileSync } from 'node:fs';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('./ComposerEditor', () => ({
  ComposerEditor: () => createElement('div', { 'data-testid': 'mock-composer-editor' })
}));
vi.mock('./AiTextAssist', () => ({
  AiTextAssistControl: () => null,
  AiUndoCapsule: () => null,
  useAiFlash: () => ({ flashClass: '', triggerFlash: () => undefined })
}));

import { ComposerModelPanel } from './Composer';
import { TooltipProvider } from './HoverTooltip';
import {
  blurActiveEditableElement,
  isEditableElement,
  isMobileViewport,
  isTouchOrMobileViewport,
  shouldAutoFocusPanelInput,
  shouldEnableSelectSearch
} from './mobile-ui';

const readSrc = (rel: string) => readFileSync(new URL(rel, import.meta.url), 'utf8');

function stubBrowserEnv({
  innerWidth,
  coarse = false,
  hoverNone = false,
  maxTouchPoints = 0,
  activeElement = null
}: {
  innerWidth: number;
  coarse?: boolean;
  hoverNone?: boolean;
  maxTouchPoints?: number;
  activeElement?: unknown;
}) {
  const matchMedia = (query: string) => ({
    matches:
      (query.includes('pointer: coarse') && coarse) ||
      (query.includes('hover: none') && hoverNone) ||
      (query.includes('max-width: 639px') && innerWidth <= 639),
    media: query,
    onchange: null,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    addListener: () => undefined,
    removeListener: () => undefined,
    dispatchEvent: () => false
  });
  vi.stubGlobal('window', { innerWidth, matchMedia });
  vi.stubGlobal('navigator', { maxTouchPoints });
  vi.stubGlobal('document', { activeElement });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('mobile-ui viewport & keyboard prevention helpers', () => {
  it('treats <=639px viewports as mobile and disables panel autoFocus and select search', () => {
    stubBrowserEnv({ innerWidth: 390, coarse: true, hoverNone: true, maxTouchPoints: 5 });
    expect(isMobileViewport()).toBe(true);
    expect(isTouchOrMobileViewport()).toBe(true);
    expect(shouldAutoFocusPanelInput()).toBe(false);
    expect(shouldEnableSelectSearch(12)).toBe(false);
  });

  it('disables autoFocus and select search on touch tablets even above 639px', () => {
    stubBrowserEnv({ innerWidth: 820, coarse: true, hoverNone: true, maxTouchPoints: 5 });
    expect(isMobileViewport()).toBe(false);
    expect(isTouchOrMobileViewport()).toBe(true);
    expect(shouldAutoFocusPanelInput()).toBe(false);
    expect(shouldEnableSelectSearch(12)).toBe(false);
  });

  it('keeps desktop autoFocus and select search enabled on fine-pointer desktop viewports', () => {
    stubBrowserEnv({ innerWidth: 1280, coarse: false, hoverNone: false, maxTouchPoints: 0 });
    expect(isMobileViewport()).toBe(false);
    expect(isTouchOrMobileViewport()).toBe(false);
    expect(shouldAutoFocusPanelInput()).toBe(true);
    expect(shouldEnableSelectSearch(12)).toBe(true);
    expect(shouldEnableSelectSearch(4)).toBe(false);
  });

  it('identifies editable elements and blurs only editable active elements', () => {
    const blurTextarea = vi.fn();
    const textareaEl = {
      tagName: 'TEXTAREA',
      isContentEditable: false,
      getAttribute: () => null,
      closest: () => null,
      blur: blurTextarea
    };
    expect(isEditableElement(textareaEl as unknown as Element)).toBe(true);

    stubBrowserEnv({ innerWidth: 390, coarse: true, activeElement: textareaEl });
    expect(blurActiveEditableElement()).toBe(true);
    expect(blurTextarea).toHaveBeenCalledTimes(1);

    const blurProseMirror = vi.fn();
    const proseMirrorEl = {
      tagName: 'DIV',
      isContentEditable: true,
      getAttribute: (name: string) => (name === 'contenteditable' ? 'true' : null),
      closest: (sel: string) => (sel.includes('ProseMirror') ? {} : null),
      blur: blurProseMirror
    };
    expect(isEditableElement(proseMirrorEl as unknown as Element)).toBe(true);
    stubBrowserEnv({ innerWidth: 390, coarse: true, activeElement: proseMirrorEl });
    expect(blurActiveEditableElement()).toBe(true);
    expect(blurProseMirror).toHaveBeenCalledTimes(1);

    const blurButton = vi.fn();
    const buttonEl = {
      tagName: 'BUTTON',
      isContentEditable: false,
      getAttribute: () => null,
      closest: () => null,
      blur: blurButton
    };
    expect(isEditableElement(buttonEl as unknown as Element)).toBe(false);
    stubBrowserEnv({ innerWidth: 390, coarse: true, activeElement: buttonEl });
    expect(blurActiveEditableElement()).toBe(false);
    expect(blurButton).not.toHaveBeenCalled();
  });
});

describe('ComposerModelPanel mobile keyboard safety & bottom sheet rendering', () => {
  const models = [
    { id: 'claude-sonnet-4-5', name: 'Sonnet 4.5' },
    { id: 'claude-opus-4-5', name: 'Opus 4.5' },
    { id: 'gpt-5', name: 'GPT-5' },
    { id: 'gpt-5-mini', name: 'GPT-5 Mini' },
    { id: 'gemini-2.5-pro', name: 'Gemini 2.5 Pro' },
    { id: 'deepseek-r1', name: 'DeepSeek R1' },
    { id: 'qwen-max', name: 'Qwen Max' }
  ];

  it('does NOT emit autofocus on the model search input when autoFocusSearch is false (mobile/touch)', () => {
    const html = renderToStaticMarkup(
      createElement(
        TooltipProvider,
        null,
        createElement(ComposerModelPanel, {
          models,
          modelQuery: '',
          onModelQueryChange: () => undefined,
          activeModelId: 'claude-sonnet-4-5',
          switchingModel: false,
          refreshingModels: false,
          allowCustomModel: false,
          effectiveEngine: 'acpx',
          modelReadiness: { kind: 'ready' },
          autoFocusSearch: false,
          mobileSheet: true,
          onModelChange: () => undefined,
          onRefreshModels: () => undefined,
          onClose: () => undefined
        })
      )
    );
    expect(html).toContain('data-testid="composer-model-search-input"');
    expect(html).not.toMatch(/data-testid="composer-model-search-input"[^>]*autofocus/i);
    expect(html).not.toMatch(/autofocus[^>]*data-testid="composer-model-search-input"/i);
    expect(html).toContain('data-testid="composer-sheet-close"');
    expect(html).toContain('min-h-[46px]');
    expect(html).toContain('text-[16px]');
  });

  it('keeps autofocus on desktop when autoFocusSearch is explicitly true', () => {
    const html = renderToStaticMarkup(
      createElement(
        TooltipProvider,
        null,
        createElement(ComposerModelPanel, {
          models,
          modelQuery: '',
          onModelQueryChange: () => undefined,
          activeModelId: 'claude-sonnet-4-5',
          switchingModel: false,
          refreshingModels: false,
          allowCustomModel: false,
          effectiveEngine: 'acpx',
          modelReadiness: { kind: 'ready' },
          autoFocusSearch: true,
          mobileSheet: false,
          onModelChange: () => undefined,
          onRefreshModels: () => undefined,
          onClose: () => undefined
        })
      )
    );
    expect(html).toContain('data-testid="composer-model-search-input"');
    expect(html).toMatch(/autofocus/i);
  });
});

describe('Mobile UX architectural contracts across Composer and Settings Center', () => {
  it('Composer blurs editor, prevents pointer bleed-through, portals mobile Bottom Sheet, and avoids bare autoFocus', () => {
    const src = readSrc('./Composer.tsx');
    expect(src).toContain('dismissEditorKeyboard');
    expect(src).toContain('handleTriggerPointerDown');
    expect(src).toContain('toggleComposerPanel');
    expect(src).toContain('data-testid="composer-mobile-sheet"');
    expect(src).toContain('createPortal(');
    expect(src).toContain('useVisualViewportOverlayStyle');
    // Must not contain bare unconditional autoFocus prop anywhere in Composer.tsx
    expect(src).not.toMatch(/\bautoFocus(?:\s*\/>|\s+[a-zA-Z]|\s*$)/m);
  });

  it('CompactSelect, ScheduleDialog, NotificationSettingsDialog, and AiTextAssist guard mobile keyboard triggers', () => {
    const compactSelectSrc = readSrc('./CompactSelect.tsx');
    expect(compactSelectSrc).toContain('useIsTouchOrMobile');
    expect(compactSelectSrc).toContain('blurActiveEditableElement');

    const scheduleSrc = readSrc('./ScheduleDialog.tsx');
    expect(scheduleSrc).toContain('autoFocus={shouldAutoFocusPanelInput()}');
    expect(scheduleSrc).toContain('showSearch={!isTouchOrMobile}');
    expect(scheduleSrc).not.toMatch(/\bautoFocus(?:\s*\/>|\s+[a-zA-Z]|\s*$)/m);

    const notifSrc = readSrc('./NotificationSettingsDialog.tsx');
    expect(notifSrc).toContain('showSearch={!isTouchOrMobile}');
    expect(notifSrc).toContain('blurActiveEditableElement');

    const aiAssistSrc = readSrc('./AiTextAssist.tsx');
    expect(aiAssistSrc).toContain('shouldAutoFocusPanelInput');
    expect(aiAssistSrc).toContain('blurActiveEditableElement');
  });

  it('SettingsCenterDialog, LarkConfigPanel, and ReactionEmojiPicker include mobile navigation & bottom sheet primitives', () => {
    const settingsSrc = readSrc('./settings/SettingsCenterDialog.tsx');
    expect(settingsSrc).toContain('data-testid="settings-mobile-directory-trigger"');
    expect(settingsSrc).toContain('data-testid="settings-mobile-directory-sheet"');
    expect(settingsSrc).toContain('data-testid="settings-mobile-close"');

    const larkSrc = readSrc('./LarkConfigPanel.tsx');
    expect(larkSrc).toContain('data-testid="lark-bot-switcher"');
    expect(larkSrc).toContain('data-testid="lark-add-bot-btn"');
    expect(larkSrc).toContain('data-testid="lark-config-footer"');

    const emojiSrc = readSrc('./ReactionEmojiPicker.tsx');
    expect(emojiSrc).toContain('data-testid="reaction-emoji-mobile-sheet"');
    expect(emojiSrc).toContain('useIsMobileViewport');
  });

  it('index.css enforces 16px mobile input font-size and 44px mobile touch targets for AntD controls', () => {
    const css = readSrc('./index.css');
    expect(css).toContain('pointer: coarse');
    expect(css).toContain('.ProseMirror');
    expect(css).toContain('.cm-editor .cm-content');
    expect(css).toContain('.ant-input');
    expect(css).toContain('.ant-select-selection-search-input');
    expect(css).toContain('min-height: 44px');
  });
});
