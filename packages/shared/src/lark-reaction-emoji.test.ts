import { describe, expect, it } from 'vitest';
import {
  MAX_LARK_REACTION_TRIGGER_EMOJIS,
  matchesLarkReactionEmoji,
  normalizeLarkReactionEmojiList,
  resolveLarkReactionTriggerEmojis,
  validateLarkReactionEmojiList
} from './lark-reaction-emoji.js';

describe('lark reaction emoji multi-value helpers (#148)', () => {
  it('validates, normalizes, deduplicates and preserves order', () => {
    expect(normalizeLarkReactionEmojiList([':ok:', '✅', 'OK', 'done', 'fire', '  ', 'Legacy_Code'])).toEqual([
      'OK',
      'DONE',
      'Fire',
      'Legacy_Code'
    ]);
    expect(normalizeLarkReactionEmojiList([])).toEqual([]);
    expect(normalizeLarkReactionEmojiList(['', '   '])).toEqual([]);
  });

  it('rejects non-arrays, invalid emoji tokens, and lists exceeding the max limit', () => {
    expect(validateLarkReactionEmojiList('OK')).toEqual({ ok: false, reason: 'not_array' });
    expect(validateLarkReactionEmojiList(['OK', 123])).toMatchObject({ ok: false, reason: 'invalid_item' });
    expect(validateLarkReactionEmojiList(['OK', '两个表情'])).toMatchObject({ ok: false, reason: 'invalid_item' });
    const tooMany = Array.from({ length: MAX_LARK_REACTION_TRIGGER_EMOJIS + 1 }, (_, i) => `Custom_${i}`);
    expect(validateLarkReactionEmojiList(tooMany)).toEqual({
      ok: false,
      reason: 'too_many',
      max: MAX_LARK_REACTION_TRIGGER_EMOJIS
    });
    expect(normalizeLarkReactionEmojiList(tooMany)).toBeUndefined();
  });

  it('migrates legacy single reactionTriggerEmoji smoothly and keeps explicitly cleared empty configs empty', () => {
    expect(resolveLarkReactionTriggerEmojis({ reactionTriggerEmoji: 'DONE' })).toEqual(['DONE']);
    expect(resolveLarkReactionTriggerEmojis({ reactionTriggerEmoji: '👌' })).toEqual(['OK']);
    expect(resolveLarkReactionTriggerEmojis({ reactionTriggerEmojis: [], reactionTriggerEmoji: 'DONE' })).toEqual(['DONE']);
    expect(resolveLarkReactionTriggerEmojis({ reactionTriggerEmojis: [], reactionTriggerEmoji: '' })).toEqual([]);
    expect(resolveLarkReactionTriggerEmojis({ reactionTriggerEmojis: ['ok', 'DONE', 'OK'], reactionTriggerEmoji: 'THUMBSUP' })).toEqual([
      'OK',
      'DONE'
    ]);
    expect(resolveLarkReactionTriggerEmojis(undefined)).toEqual([]);
  });

  it('matches event emoji case-insensitively across spellings and aliases', () => {
    const configured = ['DONE', 'OK', 'Legacy_Code'];
    expect(matchesLarkReactionEmoji('OK', configured)).toBe('OK');
    expect(matchesLarkReactionEmoji(':ok:', configured)).toBe('OK');
    expect(matchesLarkReactionEmoji('👌', configured)).toBe('OK');
    expect(matchesLarkReactionEmoji('done', configured)).toBe('DONE');
    expect(matchesLarkReactionEmoji('✅', configured)).toBe('DONE');
    expect(matchesLarkReactionEmoji('legacy_code', configured)).toBe('Legacy_Code');
    expect(matchesLarkReactionEmoji('SMILE', configured)).toBeUndefined();
    expect(matchesLarkReactionEmoji('', configured)).toBeUndefined();
  });
});
