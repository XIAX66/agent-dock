import { describe, expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { larkReactionEmojiOptions, normalizeLarkReactionEmoji } from '@agent-dock/agent-dock-shared';
import { I18nProvider } from './i18n';
import { ReactionEmojiOptionList, ReactionEmojiPicker, ReactionTriggerEmojiCard } from './ReactionEmojiPicker';
import {
  QUICK_PICK_REACTION_EMOJIS,
  filterReactionEmojiRows,
  reactionEmojiCustomValues,
  reactionEmojiIsCustom,
  reactionEmojiListPayload,
  reactionEmojiListRows,
  reactionEmojiPayload,
  reactionEmojiRows,
  reactionEmojiSelection,
  reactionEmojiSelections,
  removeReactionEmojiValue,
  resolveCustomReactionEmojiCandidate,
  resolveReactionTriggerEmojis,
  toggleReactionEmojiValue
} from './lark-avatar-emoji';

describe('reaction emoji options', () => {
  it('renders every curated emoji with a preview, label and real Feishu code', () => {
    const rows = reactionEmojiRows('');
    expect(rows.length).toBeGreaterThan(20);
    expect(new Set(rows.map(row => row.code)).size).toBe(rows.length);
    expect(rows.every(row => row.emoji && row.label && row.code)).toBe(true);
    for (const row of rows) expect(row.custom).toBe(false);

    const codes = rows.map(row => row.code);
    expect(codes).toEqual(expect.arrayContaining([
      'THUMBSUP', 'OK', 'DONE', 'HEART', 'SMILE', 'LAUGH', 'Fire', 'PARTY', 'GLANCE', 'CLAP'
    ]));
    // 混合大小写是飞书官方代码的一部分，不能被统一转大写。
    expect(codes).toContain('Fire');
    expect(codes).not.toContain('FIRE');
    expect(codes).not.toContain('EYES');

    const markup = renderToStaticMarkup(createElement(ReactionEmojiOptionList, { value: 'DONE', onPick: () => undefined }));
    expect(markup).toContain('👍');
    expect(markup).toContain('点赞');
    expect(markup).toContain('THUMBSUP');
    expect(markup).toContain('🔥');
    expect(markup).toContain('Fire');
    expect(markup).toContain('data-emoji-code="DONE"');
    expect(markup).toContain('aria-selected="true"');
    expect(markup.match(/role="option"/g)?.length).toBe(rows.length + 1);
  });

  it('keeps every curated code canonical through the shared normalizer', () => {
    for (const option of larkReactionEmojiOptions) {
      expect(normalizeLarkReactionEmoji(option.code), option.code).toBe(option.code);
    }
  });

  it('echoes the selected option in the trigger button', () => {
    expect(reactionEmojiSelection('DONE')).toEqual({ code: 'DONE', emoji: '✅', label: '完成', custom: false });
    expect(reactionEmojiSelection('Fire')).toMatchObject({ code: 'Fire', emoji: '🔥', custom: false });
    expect(reactionEmojiSelection('')).toBeUndefined();
  });

  it('keeps a historical custom value instead of clearing it', () => {
    const rows = reactionEmojiRows('Legacy_Code');
    expect(rows[0]).toEqual({
      code: 'Legacy_Code',
      emoji: '•',
      label: '当前配置（不在常用集合）',
      custom: true
    });
    expect(reactionEmojiSelection('Legacy_Code')).toMatchObject({ code: 'Legacy_Code', label: '当前值', custom: true });
    expect(reactionEmojiIsCustom('Legacy_Code')).toBe(true);
    expect(reactionEmojiIsCustom('DONE')).toBe(false);

    const markup = renderToStaticMarkup(createElement(ReactionEmojiOptionList, { value: 'Legacy_Code', onPick: () => undefined }));
    expect(markup).toContain('Legacy_Code');
    expect(markup).toContain('当前配置（不在常用集合）');
    expect(markup).toContain('不在常用集合，仍会保留');
  });

  it('writes the selected value back as reactionTriggerEmoji', () => {
    expect(reactionEmojiPayload('THUMBSUP')).toEqual({ reactionTriggerEmoji: 'THUMBSUP' });
    expect(reactionEmojiPayload('Fire')).toEqual({ reactionTriggerEmoji: 'Fire' });
    expect(reactionEmojiPayload(' Legacy_Code ')).toEqual({ reactionTriggerEmoji: 'Legacy_Code' });
    expect(reactionEmojiPayload('')).toEqual({ reactionTriggerEmoji: '' });
  });

  it('supports multi-select helpers, legacy migration, custom pinning, search and max limits (#148)', () => {
    expect(resolveReactionTriggerEmojis({ reactionTriggerEmoji: 'DONE' })).toEqual(['DONE']);
    expect(resolveReactionTriggerEmojis({ reactionTriggerEmojis: ['OK', 'DONE'], reactionTriggerEmoji: 'OK' })).toEqual(['OK', 'DONE']);
    expect(resolveReactionTriggerEmojis({ reactionTriggerEmojis: [], reactionTriggerEmoji: '' })).toEqual([]);

    expect(toggleReactionEmojiValue(['OK'], 'DONE')).toEqual(['OK', 'DONE']);
    expect(toggleReactionEmojiValue(['OK', 'DONE'], 'ok')).toEqual(['DONE']);
    expect(toggleReactionEmojiValue(['OK', 'DONE'], 'Fire', 2)).toEqual(['OK', 'DONE']);
    expect(removeReactionEmojiValue(['OK', 'DONE', 'Fire'], 'done')).toEqual(['OK', 'Fire']);

    expect(reactionEmojiSelections(['OK', 'DONE', 'Legacy_Code'])).toEqual([
      { code: 'OK', emoji: '👌', label: '好的', custom: false },
      { code: 'DONE', emoji: '✅', label: '完成', custom: false },
      { code: 'Legacy_Code', emoji: '•', label: '当前值', custom: true }
    ]);
    expect(reactionEmojiCustomValues(['OK', 'Legacy_Code', 'legacy_code', 'DONE'])).toEqual(['Legacy_Code']);

    const listRows = reactionEmojiListRows(['Legacy_Code', 'OK']);
    expect(listRows[0]).toMatchObject({ code: 'Legacy_Code', custom: true });
    expect(filterReactionEmojiRows(listRows, 'done').map(r => r.code)).toContain('DONE');
    expect(filterReactionEmojiRows(listRows, '完成').map(r => r.code)).toContain('DONE');
    expect(filterReactionEmojiRows(listRows, '👌').map(r => r.code)).toContain('OK');

    expect(reactionEmojiListPayload([':ok:', '✅', 'OK', 'Legacy_Code'])).toEqual({
      reactionTriggerEmojis: ['OK', 'DONE', 'Legacy_Code'],
      reactionTriggerEmoji: 'OK'
    });
    expect(reactionEmojiListPayload([])).toEqual({
      reactionTriggerEmojis: [],
      reactionTriggerEmoji: ''
    });
  });

  it('renders multi-select chips, option list and card cleanly in zh-CN and en-US with zero CJK leakage (#148)', () => {
    const CJK_RE = /[\u4e00-\u9fff]/;

    const zhCard = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'zh-CN' },
        createElement(ReactionTriggerEmojiCard, {
          values: ['OK', 'DONE', 'Legacy_Code'],
          onChange: () => undefined,
          enabled: true
        })
      )
    );
    expect(zhCard).toContain('reaction-emoji-chip-OK');
    expect(zhCard).toContain('reaction-emoji-chip-DONE');
    expect(zhCard).toContain('reaction-emoji-chip-Legacy_Code');
    expect(zhCard).toContain('reaction-emoji-remove-OK');
    expect(zhCard).toContain('可选择多个，命中任意一个即触发');
    expect(zhCard).toContain('Legacy_Code');

    const zhEmptyEnabled = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'zh-CN' },
        createElement(ReactionTriggerEmojiCard, {
          values: [],
          onChange: () => undefined,
          enabled: true
        })
      )
    );
    expect(zhEmptyEnabled).toContain('还没有选触发 emoji');

    const enCard = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'en-US' },
        createElement(ReactionTriggerEmojiCard, {
          values: ['OK', 'DONE', 'Legacy_Code'],
          onChange: () => undefined,
          enabled: true
        })
      )
    );
    expect(enCard).toContain('Target Trigger Emojis');
    expect(enCard).toContain('reaction-emoji-chip-OK');
    expect(enCard).toContain('reaction-emoji-chip-DONE');
    expect(CJK_RE.test(enCard)).toBe(false);

    const enList = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'en-US' },
        createElement(ReactionEmojiOptionList, {
          multiple: true,
          values: ['OK', 'DONE'],
          max: 2,
          searchQuery: '',
          onSearchChange: () => undefined,
          onToggle: () => undefined,
          onClear: () => undefined,
          onDone: () => undefined
        })
      )
    );
    expect(enList).toContain('aria-multiselectable="true"');
    expect(enList).toContain('reaction-emoji-limit-notice');
    expect(enList).toContain('reaction-emoji-quick-OK');
    expect(enList).toContain('reaction-emoji-quick-DONE');
    expect(enList).toContain('2 / 2 selected');
    expect(CJK_RE.test(enList)).toBe(false);

    const picker = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'en-US' },
        createElement(ReactionEmojiPicker, {
          multiple: true,
          values: ['OK', 'DONE'],
          onChange: () => undefined
        })
      )
    );
    expect(picker).toContain('reaction-emoji-multi-picker');
    expect(picker).toContain('2/10');
    expect(CJK_RE.test(picker)).toBe(false);
  });

  it('includes OnIt preset in quick picks & search, offers custom emoji_type add action, and omits empty/virtual-default option when allowEmpty=false', () => {
    const CJK_RE = /[\u4e00-\u9fff]/;

    expect(QUICK_PICK_REACTION_EMOJIS[0]).toBe('OnIt');
    expect(reactionEmojiSelection('OnIt', 'zh-CN')).toEqual({
      code: 'OnIt',
      emoji: '🏃',
      label: '在办了 / 收到',
      custom: false
    });
    expect(reactionEmojiSelection('onit', 'en-US')).toEqual({
      code: 'OnIt',
      emoji: '🏃',
      label: 'On it',
      custom: false
    });

    const rowsZh = reactionEmojiListRows([], 'zh-CN');
    expect(filterReactionEmojiRows(rowsZh, 'onit').map(r => r.code)).toContain('OnIt');
    expect(filterReactionEmojiRows(rowsZh, '在办了').map(r => r.code)).toContain('OnIt');
    expect(filterReactionEmojiRows(rowsZh, '🏃').map(r => r.code)).toContain('OnIt');

    const rowsEn = reactionEmojiListRows([], 'en-US');
    expect(filterReactionEmojiRows(rowsEn, 'On it').map(r => r.code)).toContain('OnIt');
    expect(filterReactionEmojiRows(rowsEn, '在办了').map(r => r.code)).toContain('OnIt');

    // Custom code candidate helper aligns with normalizeLarkReactionEmoji
    expect(resolveCustomReactionEmojiCandidate('Typing', ['OK'])).toEqual({ code: 'Typing', emoji: '•' });
    expect(resolveCustomReactionEmojiCandidate(':StatusInMeeting:', [])).toEqual({ code: 'StatusInMeeting', emoji: '•' });
    expect(resolveCustomReactionEmojiCandidate('onit', [])).toBeUndefined();
    expect(resolveCustomReactionEmojiCandidate('Typing', ['typing'])).toBeUndefined();
    expect(resolveCustomReactionEmojiCandidate('两个表情', [])).toBeUndefined();
    expect(resolveCustomReactionEmojiCandidate('   ', [])).toBeUndefined();

    // Multi-select custom add CTA in zh-CN & en-US
    const zhCustomMulti = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'zh-CN' },
        createElement(ReactionEmojiOptionList, {
          multiple: true,
          values: ['OK'],
          searchQuery: 'Typing',
          onSearchChange: () => undefined,
          onToggle: () => undefined
        })
      )
    );
    expect(zhCustomMulti).toContain('data-testid="reaction-emoji-add-custom"');
    expect(zhCustomMulti).toContain('data-custom-emoji-code="Typing"');
    expect(zhCustomMulti).toContain('添加自定义表情代码「Typing」');

    const enCustomMulti = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'en-US' },
        createElement(ReactionEmojiOptionList, {
          multiple: true,
          values: ['OK'],
          searchQuery: 'Typing',
          onSearchChange: () => undefined,
          onToggle: () => undefined
        })
      )
    );
    expect(enCustomMulti).toContain('data-testid="reaction-emoji-add-custom"');
    expect(enCustomMulti).toContain('Add custom emoji code &quot;Typing&quot;');
    expect(CJK_RE.test(enCustomMulti)).toBe(false);

    // Single-select searchable with allowEmpty=false (used by Arrival Ack Emoji): no empty option, no virtual default, supports custom code
    const singleNoEmptyZh = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'zh-CN' },
        createElement(ReactionEmojiOptionList, {
          value: 'OnIt',
          allowEmpty: false,
          searchQuery: '',
          onSearchChange: () => undefined,
          onPick: () => undefined
        })
      )
    );
    expect(singleNoEmptyZh).toContain('data-emoji-code="OnIt"');
    expect(singleNoEmptyZh).toContain('data-testid="reaction-emoji-quick-OnIt"');
    expect(singleNoEmptyZh).not.toContain('data-emoji-code=""');
    expect(singleNoEmptyZh).not.toContain('未选择');
    expect(singleNoEmptyZh).not.toContain('跟随默认');

    const singleCustomEn = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'en-US' },
        createElement(ReactionEmojiOptionList, {
          value: 'OnIt',
          allowEmpty: false,
          searchQuery: 'Typing',
          onSearchChange: () => undefined,
          onPick: () => undefined
        })
      )
    );
    expect(singleCustomEn).toContain('data-testid="reaction-emoji-add-custom"');
    expect(singleCustomEn).toContain('Use custom emoji code &quot;Typing&quot;');
    expect(CJK_RE.test(singleCustomEn)).toBe(false);

    // Full verified official Feishu emoji presets (including BLUSH, YEAH, LOVE, OKR, ThumbsDown, NO) are selectable in single-select picker in both zh-CN & en-US
    const expectedAddedCodes = ['BLUSH', 'YEAH', 'LOVE', 'OKR', 'ThumbsDown', 'NO'] as const;
    for (const code of expectedAddedCodes) {
      expect(singleNoEmptyZh).toContain(`data-emoji-code="${code}"`);
      expect(reactionEmojiIsCustom(code)).toBe(false);
    }
    const enSingleAll = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'en-US' },
        createElement(ReactionEmojiOptionList, {
          value: 'OnIt',
          allowEmpty: false,
          searchQuery: '',
          onSearchChange: () => undefined,
          onPick: () => undefined
        })
      )
    );
    for (const code of expectedAddedCodes) {
      expect(enSingleAll).toContain(`data-emoji-code="${code}"`);
    }
    expect(CJK_RE.test(enSingleAll)).toBe(false);
  });
});
