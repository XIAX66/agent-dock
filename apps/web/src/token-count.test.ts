import { describe, expect, it } from 'vitest';
import {
  countO200kTokens,
  estimateApproxTokenCount,
  formatApproxTokens,
  formatTokenCountLabel,
  getExactTokenCountSync,
  isO200kTokenizerLoaded,
  loadO200kTokenizer,
  TOKENIZER_ENCODING_NAME,
  TOKENIZER_LIBRARY_NAME,
  TOKENIZER_TOOLTIP_EN,
  TOKENIZER_TOOLTIP_ZH
} from './token-count';

describe('token-count (lazy gpt-tokenizer o200k_base)', () => {
  it('uses authoritative metadata with zero CJK leaks in English tooltip', () => {
    expect(TOKENIZER_ENCODING_NAME).toBe('o200k_base');
    expect(TOKENIZER_LIBRARY_NAME).toBe('gpt-tokenizer');
    expect(TOKENIZER_TOOLTIP_ZH).toContain('o200k_base');
    expect(TOKENIZER_TOOLTIP_EN).toContain('o200k_base');
    expect(TOKENIZER_TOOLTIP_EN).not.toMatch(/[\u4e00-\u9fff]/);
  });

  it('provides synchronous first-frame fallback before lazy chunk loads', () => {
    expect(isO200kTokenizerLoaded()).toBe(false);
    expect(getExactTokenCountSync('你好世界测试')).toBeUndefined();
    expect(estimateApproxTokenCount('')).toBe(0);
    expect(estimateApproxTokenCount('   \n\t  ')).toBe(0);
    // Heuristic fallback before o200k_base finishes loading: 6 CJK / 1.5 = 4
    expect(estimateApproxTokenCount('你好世界测试')).toBe(4);
    expect(formatApproxTokens('你好世界测试', 'zh-CN')).toBe('约 4 token');
  });

  it('lazily loads gpt-tokenizer/encoding/o200k_base and returns exact BPE token counts', async () => {
    await loadO200kTokenizer();
    expect(isO200kTokenizerLoaded()).toBe(true);

    expect(await countO200kTokens('')).toBe(0);
    expect(await countO200kTokens('   \n  ')).toBe(0);

    // Exact OpenAI o200k_base counts (distinct from heuristic for CJK)
    expect(await countO200kTokens('hello world!')).toBe(3);
    expect(await countO200kTokens('你好世界测试')).toBe(3);
    expect(await countO200kTokens('<agentdock-context>\n你的名字：小橘\n</agentdock-context>')).toBe(17);

    // Special/control token text must never throw
    expect(await countO200kTokens('<|endoftext|>')).toBe(7);
    expect(await countO200kTokens('prefix <|im_end|> suffix')).toBeGreaterThan(2);

    // Once loaded, sync helpers seamlessly upgrade to exact o200k_base values
    expect(getExactTokenCountSync('你好世界测试')).toBe(3);
    expect(estimateApproxTokenCount('你好世界测试')).toBe(3);
    expect(formatApproxTokens('你好世界测试', 'zh-CN')).toBe('约 3 token');
    expect(formatApproxTokens('你好世界测试', 'en-US')).toBe('~3 tokens');
  });

  it('formats singular/plural and k/m compact labels cleanly', () => {
    expect(formatTokenCountLabel(0, 'zh-CN')).toBe('约 0 token');
    expect(formatTokenCountLabel(0, 'en-US')).toBe('~0 tokens');
    expect(formatTokenCountLabel(1, 'en-US')).toBe('~1 token');
    expect(formatTokenCountLabel(850, 'zh-CN')).toBe('约 850 token');
    expect(formatTokenCountLabel(850, 'en-US')).toBe('~850 tokens');
    expect(formatTokenCountLabel(1234, 'zh-CN')).toBe('约 1.2k token');
    expect(formatTokenCountLabel(1234, 'en-US')).toBe('~1.2k tokens');
    expect(formatTokenCountLabel(12_500, 'zh-CN')).toBe('约 13k token');
  });
});
