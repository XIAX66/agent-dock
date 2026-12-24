import { describe, expect, it } from 'vitest';
import { BUILTIN_THEMES } from '../themes.js';
import { larkReactionEmojiOptions } from '../lark-reaction-emoji.js';
import { summarizeHerderBlockedPrompt } from '../execution-engine.js';
import {
  extractPlaceholders,
  formatInteractionSourceBadge,
  formatMessageTemplate,
  localizeLarkReactionEmojiLabel,
  localizeThemeDisplay,
  normalizeLocaleTag,
  resolveLocale,
  sharedEnUS,
  sharedZhCN,
  tShared,
  type SharedMessageKey
} from './index.js';

const CJK_RE = /[\u4e00-\u9fff]/;
const EN_CJK_ALLOWLIST = new Set<SharedMessageKey>(['locale.zh-CN']);

describe('shared i18n engine & catalog integrity', () => {
  it('resolves explicit and system locales deterministically with en-US fallback for non-Chinese systems', () => {
    expect(resolveLocale('zh-CN', ['en-US'])).toBe('zh-CN');
    expect(resolveLocale('en-US', ['zh-CN'])).toBe('en-US');
    expect(resolveLocale('system', ['zh-CN', 'en-US'])).toBe('zh-CN');
    expect(resolveLocale('system', ['zh-TW'])).toBe('zh-CN');
    expect(resolveLocale('system', ['zh-Hans-SG'])).toBe('zh-CN');
    expect(resolveLocale('system', ['en-US', 'zh-CN'])).toBe('en-US');
    expect(resolveLocale('system', ['en-GB'])).toBe('en-US');
    expect(resolveLocale('system', ['ja-JP', 'fr-FR'])).toBe('en-US');
    expect(resolveLocale('system', [], 'zh-CN')).toBe('zh-CN');
    expect(resolveLocale('system', undefined, 'en-US')).toBe('en-US');

    expect(normalizeLocaleTag('zh_CN')).toBe('zh-CN');
    expect(normalizeLocaleTag('EN-au')).toBe('en-US');
    expect(normalizeLocaleTag('de-DE')).toBeNull();
  });

  it('keeps 100% key parity and {placeholder} parity between zh-CN and en-US shared catalogs', () => {
    const zhKeys = Object.keys(sharedZhCN).sort();
    const enKeys = Object.keys(sharedEnUS).sort();
    expect(enKeys).toEqual(zhKeys);

    for (const key of zhKeys as SharedMessageKey[]) {
      const zhVal = sharedZhCN[key];
      const enVal = sharedEnUS[key];
      expect(zhVal.trim().length, `zh-CN key "${key}" must be non-empty`).toBeGreaterThan(0);
      expect(enVal.trim().length, `en-US key "${key}" must be non-empty`).toBeGreaterThan(0);

      expect(
        extractPlaceholders(enVal),
        `Placeholder mismatch for key "${key}"`
      ).toEqual(extractPlaceholders(zhVal));

      if (!EN_CJK_ALLOWLIST.has(key)) {
        expect(CJK_RE.test(enVal), `en-US key "${key}" contains stray CJK: "${enVal}"`).toBe(false);
      }
    }
  });

  it('interpolates template variables cleanly and preserves unknown placeholders', () => {
    expect(formatMessageTemplate('Hello {name}, {count} items', { name: 'Ada', count: 3 })).toBe('Hello Ada, 3 items');
    expect(tShared('en-US', 'lark.card.footer.taskElapsed', { taskId: '42', elapsed: '1m 5s' }))
      .toBe('Task #42 · Elapsed 1m 5s');
    expect(tShared('zh-CN', 'lark.card.footer.taskElapsed', { taskId: '42', elapsed: '1m 5s' }))
      .toBe('任务 #42 · 已用时 1m 5s');
  });

  it('localizes all 20 built-in themes and all 41 Lark reaction emojis without stray CJK in en-US', () => {
    expect(BUILTIN_THEMES.length).toBe(20);
    for (const theme of BUILTIN_THEMES) {
      const zh = localizeThemeDisplay(theme, 'zh-CN');
      const en = localizeThemeDisplay(theme, 'en-US');
      expect(zh.name.length).toBeGreaterThan(0);
      expect(en.name.length).toBeGreaterThan(0);
      expect(CJK_RE.test(en.name), `Theme ${theme.id} en-US name contains CJK: ${en.name}`).toBe(false);
      expect(en.description && !CJK_RE.test(en.description), `Theme ${theme.id} en-US description invalid`).toBe(true);
    }

    expect(larkReactionEmojiOptions.length).toBe(41);
    expect(localizeLarkReactionEmojiLabel('OnIt', '在办了 / 收到', 'zh-CN')).toBe('在办了 / 收到');
    expect(localizeLarkReactionEmojiLabel('OnIt', '在办了 / 收到', 'en-US')).toBe('On it');
    expect(localizeLarkReactionEmojiLabel('BLUSH', '害羞', 'en-US')).toBe('Blush');
    expect(localizeLarkReactionEmojiLabel('YEAH', '耶', 'en-US')).toBe('Yeah');
    expect(localizeLarkReactionEmojiLabel('LOVE', '爱了', 'en-US')).toBe('Love');
    expect(localizeLarkReactionEmojiLabel('OKR', 'OKR / 目标', 'en-US')).toBe('OKR / Goal');
    expect(localizeLarkReactionEmojiLabel('ThumbsDown', '踩', 'en-US')).toBe('Thumbs Down');
    expect(localizeLarkReactionEmojiLabel('NO', '不行', 'en-US')).toBe('No');
    for (const emoji of larkReactionEmojiOptions) {
      const enLabel = localizeLarkReactionEmojiLabel(emoji.code, emoji.label, 'en-US');
      expect(enLabel.length).toBeGreaterThan(0);
      expect(CJK_RE.test(enLabel), `Emoji ${emoji.code} en-US label contains CJK: ${enLabel}`).toBe(false);
    }
  });

  it('formats Web and Lark interaction source badges cleanly in both languages', () => {
    expect(formatInteractionSourceBadge('assistant', 'zh-CN')).toBe('🐾 小猫代答');
    expect(formatInteractionSourceBadge('assistant', 'en-US')).toBe('🐾 Kitten Reply');
    expect(formatInteractionSourceBadge('assistant', 'en-US', { variant: 'lark' })).toBe('🐾 Kitten Answered');
    expect(formatInteractionSourceBadge('assistant', 'en-US', { responderName: 'Milo', variant: 'lark' })).toBe('🐾 Milo Answered');
    expect(formatInteractionSourceBadge('web', 'zh-CN')).toBe('网页端');
    expect(formatInteractionSourceBadge('web', 'en-US')).toBe('Web');
    expect(formatInteractionSourceBadge('lark', 'zh-CN')).toBe('飞书');
    expect(formatInteractionSourceBadge('lark', 'en-US')).toBe('Lark');
  });

  it('summarizes Herdr blocked prompts cleanly into Tier A/B kind, structured hints, and dedented preview lines', () => {
    const updateSummary = summarizeHerderBlockedPrompt({
      title: 'Waiting for interactive terminal confirmation',
      preview: [
        '──────────────────────────────',
        '    ✨ Update available! 0.117.0 -> 0.118.0',
        '    Release notes: https://example.com',
        '    › 1. Update now (runs npm install)',
        '      2. Skip',
        '      3. Skip until next version',
        '──────────────────────────────'
      ].join('\n')
    });
    expect(updateSummary.kind).toBe('cli_update');
    expect(updateSummary.tier).toBe('semantic');
    expect(updateSummary.versionHint).toBe('0.117.0 -> 0.118.0');
    expect(updateSummary.specificTitle).toBeUndefined();
    expect(updateSummary.previewLines).toEqual([
      'Release notes: https://example.com',
      '› 1. Update now (runs npm install)',
      '  2. Skip',
      '  3. Skip until next version'
    ]);

    const trustSummary = summarizeHerderBlockedPrompt({
      title: 'Do you trust this folder?',
      preview: [
        '╭────────────────────────────────────────────────╮',
        '│  \u001b[33mDo you trust this folder?\u001b[0m                     │',
        '│  /tmp/demo                                     │',
        '│    1. Yes, proceed                             │',
        '│  ❯ 2. No, exit                                 │',
        '╰────────────────────────────────────────────────╯'
      ].join('\n')
    });
    expect(trustSummary.kind).toBe('trust_folder');
    expect(trustSummary.tier).toBe('semantic');
    expect(trustSummary.folderPath).toBe('/tmp/demo');
    expect(trustSummary.specificTitle).toBeUndefined();
    expect(trustSummary.previewLines).toEqual([
      'Do you trust this folder?',
      '/tmp/demo',
      '  1. Yes, proceed',
      '❯ 2. No, exit'
    ]);

    const trustWithCwdFallback = summarizeHerderBlockedPrompt({
      title: 'Workspace trust confirmation required',
      cwd: '/Users/dev/project-x'
    });
    expect(trustWithCwdFallback.kind).toBe('trust_folder');
    expect(trustWithCwdFallback.tier).toBe('semantic');
    expect(trustWithCwdFallback.folderPath).toBe('/Users/dev/project-x');

    const loginSummary = summarizeHerderBlockedPrompt({
      title: 'Trae CLI 等待登录认证（可在实时终端完成登录）',
      preview: 'Login to TRAE CLI\nPress Enter to open browser'
    });
    expect(loginSummary.kind).toBe('login');
    expect(loginSummary.tier).toBe('terminal');
    expect(loginSummary.specificTitle).toBeUndefined();

    const confirmSummary = summarizeHerderBlockedPrompt({
      title: 'Allow running rm -rf dist? [y/N]'
    });
    expect(confirmSummary.kind).toBe('confirm');
    expect(confirmSummary.tier).toBe('semantic');
    expect(confirmSummary.confirmDetail).toBe('Allow running rm -rf dist? [y/N]');
    expect(confirmSummary.previewLines).toEqual([]);
    expect(confirmSummary.specificTitle).toBe('Allow running rm -rf dist? [y/N]');

    const bypassSummary = summarizeHerderBlockedPrompt({
      title: 'Permission confirmation required',
      preview: [
        'WARNING: Claude Code running in Bypass Permissions mode',
        'By proceeding, you accept all responsibility for actions taken.',
        '❯ No, exit',
        '  Yes, I accept'
      ].join('\n')
    });
    expect(bypassSummary.kind).toBe('confirm');
    expect(bypassSummary.tier).toBe('semantic');
    expect(bypassSummary.confirmDetail).toContain('Bypass Permissions mode');

    const unknownSummary = summarizeHerderBlockedPrompt({
      title: 'Waiting for interactive terminal confirmation',
      preview: 'Select your preferred color scheme:\n  Nord\n  Dracula'
    });
    expect(unknownSummary.kind).toBe('unknown');
    expect(unknownSummary.tier).toBe('terminal');
  });
});
