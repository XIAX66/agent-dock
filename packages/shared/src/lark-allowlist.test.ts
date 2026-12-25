import { describe, expect, it } from 'vitest';
import {
  classifyLarkAllowlistEntry,
  formatLarkAllowlistInvalidReason,
  isValidLarkOpenId,
  parseLarkAllowlistInput,
  validateLarkAllowlistEntries
} from './lark-allowlist.js';

describe('lark-allowlist shared classification & validation (#190)', () => {
  it('classifies valid ou_* open_ids, display names, email-prefix warnings, and invalid formats accurately', () => {
    expect(isValidLarkOpenId('ou_7d8a6e6df7621556ce0d21922b676706')).toBe(true);
    expect(isValidLarkOpenId('ou_member_1-a')).toBe(true);
    expect(isValidLarkOpenId('ou_')).toBe(false);
    expect(isValidLarkOpenId('OU_upper')).toBe(false);
    expect(isValidLarkOpenId('on_union123')).toBe(false);

    expect(classifyLarkAllowlistEntry('ou_abc123')).toEqual({ raw: 'ou_abc123', normalized: 'ou_abc123', kind: 'open_id' });
    expect(classifyLarkAllowlistEntry('张三')).toEqual({ raw: '张三', normalized: '张三', kind: 'name' });
    expect(classifyLarkAllowlistEntry('J. Smith')).toEqual({ raw: 'J. Smith', normalized: 'J. Smith', kind: 'name' });
    expect(classifyLarkAllowlistEntry('alice.smith')).toMatchObject({
      kind: 'name',
      normalized: 'alice.smith',
      warningReason: 'looks_like_email_prefix'
    });

    expect(classifyLarkAllowlistEntry('alice@company.com')).toMatchObject({ kind: 'invalid', invalidReason: 'email_not_supported' });
    expect(classifyLarkAllowlistEntry('@张三')).toMatchObject({ kind: 'invalid', invalidReason: 'leading_at_mention' });
    expect(classifyLarkAllowlistEntry('ou_')).toMatchObject({ kind: 'invalid', invalidReason: 'invalid_open_id' });
    expect(classifyLarkAllowlistEntry('OU_123')).toMatchObject({ kind: 'invalid', invalidReason: 'invalid_open_id' });
    expect(classifyLarkAllowlistEntry('ou_a b')).toMatchObject({ kind: 'invalid', invalidReason: 'invalid_open_id' });
    expect(classifyLarkAllowlistEntry('on_12345')).toMatchObject({ kind: 'invalid', invalidReason: 'wrong_lark_id_prefix' });
    expect(classifyLarkAllowlistEntry('oc_chat1')).toMatchObject({ kind: 'invalid', invalidReason: 'wrong_lark_id_prefix' });
    expect(classifyLarkAllowlistEntry('cli_app1')).toMatchObject({ kind: 'invalid', invalidReason: 'wrong_lark_id_prefix' });
    expect(classifyLarkAllowlistEntry('   ')).toMatchObject({ kind: 'invalid', invalidReason: 'empty' });
  });

  it('parses newline/comma/Chinese-comma lists and deduplicates preserving order', () => {
    expect(parseLarkAllowlistInput(' 张三, ou_direct_1，张三\n李四, ou_direct_1 ')).toEqual([
      '张三',
      'ou_direct_1',
      '李四'
    ]);
  });

  it('validates mixed lists and keeps en-US error/warning copy free of CJK characters', () => {
    const zh = validateLarkAllowlistEntries(['张三', 'ou_123', 'alice.smith', 'alice@example.com', 'on_999'], { locale: 'zh-CN' });
    expect(zh.valid).toBe(false);
    expect(zh.openIds).toEqual(['ou_123']);
    expect(zh.names).toEqual(['张三', 'alice.smith']);
    expect(zh.warnings).toHaveLength(1);
    expect(zh.invalid.map(item => item.reason)).toEqual(['email_not_supported', 'wrong_lark_id_prefix']);

    const en = validateLarkAllowlistEntries(['Alice', 'ou_123', 'alice.smith', 'alice@example.com', '@Bob', 'ou_', 'cli_app'], { locale: 'en-US', target: 'bot' });
    expect(en.valid).toBe(false);
    expect(en.warnings).toHaveLength(1);
    expect(en.invalid).toHaveLength(4);
    for (const msg of [...en.invalid.map(i => i.message), ...en.warnings.map(w => w.message)]) {
      expect(/[\u4e00-\u9fff]/.test(msg), `en-US leaked CJK: ${msg}`).toBe(false);
    }
    expect(formatLarkAllowlistInvalidReason('cli_app', 'wrong_lark_id_prefix', 'en-US', 'bot')).toContain('ou_ bot ID');
  });
});
