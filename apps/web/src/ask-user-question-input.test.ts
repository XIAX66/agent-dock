import { describe, expect, it, vi } from 'vitest';
import { createCompositionGuard } from './composer-keyboard';
import {
  classifyAskOtherKeyDown,
  focusAskQuestionControl,
  formatAskIncompleteHint,
  resolveAskOtherPlaceholder
} from './ask-user-question-input';

const CJK_RE = /[\u4e00-\u9fff]/;

describe('ask-user-question-input helpers', () => {
  describe('resolveAskOtherPlaceholder', () => {
    it('returns zh-CN and en-US desktop hints for preset-option and free-text modes', () => {
      const zhPreset = resolveAskOtherPlaceholder({ isOtherOnly: false, isMobile: false, locale: 'zh-CN' });
      const zhFree = resolveAskOtherPlaceholder({ isOtherOnly: true, isMobile: false, locale: 'zh-CN' });
      const enPreset = resolveAskOtherPlaceholder({ isOtherOnly: false, isMobile: false, locale: 'en-US' });
      const enFree = resolveAskOtherPlaceholder({ isOtherOnly: true, isMobile: false, locale: 'en-US' });

      expect(zhPreset).toBe('或写下你的想法（Enter 发送，Shift+Enter 换行）');
      expect(zhFree).toBe('输入自定义回答（Enter 发送，Shift+Enter 换行）');
      expect(enPreset).toBe('Or type your own answer (Enter to send, Shift+Enter for newline)');
      expect(enFree).toBe('Enter custom answer (Enter to send, Shift+Enter for newline)');
      expect(CJK_RE.test(enPreset)).toBe(false);
      expect(CJK_RE.test(enFree)).toBe(false);
    });

    it('omits Shift+Enter hint on mobile/touch inputs and keeps en-US CJK-free', () => {
      const zhPreset = resolveAskOtherPlaceholder({ isOtherOnly: false, isMobile: true, locale: 'zh-CN' });
      const zhFree = resolveAskOtherPlaceholder({ isOtherOnly: true, isMobile: true, locale: 'zh-CN' });
      const enPreset = resolveAskOtherPlaceholder({ isOtherOnly: false, isMobile: true, locale: 'en-US' });
      const enFree = resolveAskOtherPlaceholder({ isOtherOnly: true, isMobile: true, locale: 'en-US' });

      expect(zhPreset).toBe('或写下你的想法…');
      expect(zhFree).toBe('输入自定义回答…');
      expect(enPreset).toBe('Or type your own answer…');
      expect(enFree).toBe('Enter custom answer…');
      for (const value of [zhPreset, zhFree, enPreset, enFree]) {
        expect(value).not.toContain('Shift+Enter');
      }
      expect(CJK_RE.test(enPreset)).toBe(false);
      expect(CJK_RE.test(enFree)).toBe(false);
    });

    it('preserves explicit trimmed custom otherPlaceholder', () => {
      expect(resolveAskOtherPlaceholder({
        customPlaceholder: '  填写补充说明…  ',
        isOtherOnly: false,
        isMobile: false,
        locale: 'zh-CN'
      })).toBe('填写补充说明…');
    });
  });

  describe('classifyAskOtherKeyDown', () => {
    it('submits on plain Enter when ready and reports incomplete when not ready', () => {
      const guard = createCompositionGuard();
      expect(classifyAskOtherKeyDown({ key: 'Enter' }, { guard, isMobile: false, canSubmit: true })).toEqual({ type: 'submit' });
      expect(classifyAskOtherKeyDown({ key: 'Enter' }, { guard, isMobile: false, canSubmit: false })).toEqual({ type: 'incomplete' });
    });

    it('inserts newline on Shift+Enter and passes through Alt+Enter and non-Enter keys', () => {
      const guard = createCompositionGuard();
      expect(classifyAskOtherKeyDown({ key: 'Enter', shiftKey: true }, { guard, isMobile: false, canSubmit: true })).toEqual({ type: 'newline' });
      expect(classifyAskOtherKeyDown({ key: 'Enter', altKey: true }, { guard, isMobile: false, canSubmit: true })).toEqual({ type: 'pass' });
      expect(classifyAskOtherKeyDown({ key: 'a' }, { guard, isMobile: false, canSubmit: true })).toEqual({ type: 'pass' });
    });

    it('supports Cmd/Ctrl+Enter submit compatibility and DecisionInbox bubble mode', () => {
      const guard = createCompositionGuard();
      expect(classifyAskOtherKeyDown({ key: 'Enter', metaKey: true }, { guard, isMobile: false, canSubmit: true })).toEqual({ type: 'submit' });
      expect(classifyAskOtherKeyDown({ key: 'Enter', ctrlKey: true }, { guard, isMobile: false, canSubmit: true })).toEqual({ type: 'submit' });
      expect(classifyAskOtherKeyDown({ key: 'Enter', ctrlKey: true }, { guard, isMobile: false, canSubmit: false })).toEqual({ type: 'incomplete' });
      expect(classifyAskOtherKeyDown(
        { key: 'Enter', metaKey: true },
        { guard, isMobile: false, canSubmit: false, modEnterAction: 'bubble' }
      )).toEqual({ type: 'mod-enter-bubble' });
    });

    it('keeps Enter as newline on mobile/touch devices', () => {
      const guard = createCompositionGuard();
      expect(classifyAskOtherKeyDown({ key: 'Enter' }, { guard, isMobile: true, canSubmit: true })).toEqual({ type: 'newline' });
      expect(classifyAskOtherKeyDown({ key: 'Enter', metaKey: true }, { guard, isMobile: true, canSubmit: true })).toEqual({ type: 'newline' });
    });

    it('guards IME composition via isComposing, keyCode 229, compositionstart/end, and Safari post-end Enter', () => {
      let now = 1000;
      const guard = createCompositionGuard(() => now);

      expect(classifyAskOtherKeyDown(
        { key: 'Enter', isComposing: true },
        { guard, isMobile: false, canSubmit: true }
      )).toEqual({ type: 'ignore', preventDefault: false });

      expect(classifyAskOtherKeyDown(
        { key: 'Enter', keyCode: 229 },
        { guard, isMobile: false, canSubmit: true }
      )).toEqual({ type: 'ignore', preventDefault: false });

      guard.start();
      expect(classifyAskOtherKeyDown(
        { key: 'Enter', isComposing: false },
        { guard, isMobile: false, canSubmit: true }
      )).toEqual({ type: 'ignore', preventDefault: false });

      guard.end(now);
      now += 20;
      expect(classifyAskOtherKeyDown(
        { key: 'Enter', isComposing: false },
        { guard, isMobile: false, canSubmit: true }
      )).toEqual({ type: 'ignore', preventDefault: true });

      // Next intentional Enter submits normally
      now += 50;
      expect(classifyAskOtherKeyDown(
        { key: 'Enter', isComposing: false },
        { guard, isMobile: false, canSubmit: true }
      )).toEqual({ type: 'submit' });
    });
  });

  describe('formatAskIncompleteHint', () => {
    it('formats bilingual hints for single and multi-question cards with zero CJK in en-US', () => {
      expect(formatAskIncompleteHint({ remaining: 1, multiQuestion: false, locale: 'zh-CN' })).toBe('请先填写或选择一个回答后再发送');
      expect(formatAskIncompleteHint({ remaining: 1, multiQuestion: false, locale: 'en-US' })).toBe('Please select or enter an answer before sending');
      expect(formatAskIncompleteHint({ remaining: 1, multiQuestion: true, locale: 'zh-CN' })).toBe('还有 1 题未作答，完成后按 Enter 发送');
      expect(formatAskIncompleteHint({ remaining: 1, multiQuestion: true, locale: 'en-US' })).toBe('1 question left — press Enter when ready');
      expect(formatAskIncompleteHint({ remaining: 2, multiQuestion: true, locale: 'en-US' })).toBe('2 questions left — press Enter when ready');
      expect(CJK_RE.test(formatAskIncompleteHint({ remaining: 2, multiQuestion: true, locale: 'en-US' }))).toBe(false);
    });
  });

  describe('focusAskQuestionControl', () => {
    it('prefers direct custom input and falls back to first option inside question container', () => {
      const inputFocus = vi.fn();
      const optionFocus = vi.fn();
      const rootWithInput = {
        querySelector: (selector: string) => {
          if (selector === '[data-ask-other-input="q2"]') return { focus: inputFocus };
          return null;
        }
      } as unknown as ParentNode;
      focusAskQuestionControl(rootWithInput, 'q2', 'data-ask-question');
      expect(inputFocus).toHaveBeenCalledTimes(1);

      const rootWithOption = {
        querySelector: (selector: string) => {
          if (selector === '[data-ask-other-input="q2"]') return null;
          if (selector === '[data-inbox-question="q2"]') {
            return { querySelector: () => ({ focus: optionFocus }) };
          }
          return null;
        }
      } as unknown as ParentNode;
      focusAskQuestionControl(rootWithOption, 'q2', 'data-inbox-question');
      expect(optionFocus).toHaveBeenCalledTimes(1);
    });
  });
});
