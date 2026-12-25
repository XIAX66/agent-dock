import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { describe, expect, it } from 'vitest';
import { I18nProvider } from './i18n';
import { LarkAllowlistEditor } from './LarkAllowlistEditor';
import {
  abbreviateLarkOpenId,
  applyAllowlistMemberSelection,
  applyAllowlistValidationBindings,
  buildLarkAllowlistSavePayload,
  hydrateLarkAllowlistField
} from './lark-allowlist-form';

describe('lark-allowlist-form helpers (#190)', () => {
  it('hydrates both bound users and pending names together without hiding bound members, and disambiguates duplicate names by openId', () => {
    const hydrated = hydrateLarkAllowlistField(
      [
        { openId: 'ou_zhangsan', name: '张三' },
        { openId: 'ou_direct_1', name: 'ou_direct_1' },
        { openId: 'ou_zw1', name: '张伟' },
        { openId: 'ou_zw2', name: '张伟' }
      ],
      ['alice.smith', '张三']
    );
    expect(hydrated.entries).toEqual(['张三', 'ou_direct_1', 'ou_zw1', 'ou_zw2', 'alice.smith']);
    expect(hydrated.boundByEntry['张三']).toEqual({ openId: 'ou_zhangsan', name: '张三' });
    expect(hydrated.boundByEntry['ou_zw1']).toEqual({ openId: 'ou_zw1', name: '张伟' });
    expect(hydrated.boundByEntry['ou_zw2']).toEqual({ openId: 'ou_zw2', name: '张伟' });
    expect(hydrated.boundByEntry['alice.smith']).toBeUndefined();
  });

  it('builds lossless save payload separating bound/direct open_ids from pending names', () => {
    const payload = buildLarkAllowlistSavePayload(
      ['张三', 'ou_direct_9', '李四', 'ou_zw2'],
      {
        '张三': { openId: 'ou_zhangsan', name: '张三' },
        ou_zw2: { openId: 'ou_zw2', name: '张伟' }
      }
    );
    expect(payload).toEqual({
      users: [
        { openId: 'ou_zhangsan', name: '张三' },
        { openId: 'ou_direct_9', name: 'ou_direct_9' },
        { openId: 'ou_zw2', name: '张伟' }
      ],
      names: ['李四']
    });
  });

  it('supports one-click disambiguation replacement and toggle member picking', () => {
    const disambiguated = applyAllowlistMemberSelection({
      entries: ['张三', '张伟'],
      boundByEntry: { '张三': { openId: 'ou_zs', name: '张三' } },
      member: { openId: 'ou_zw2', name: '张伟' },
      replaceEntry: '张伟'
    });
    expect(disambiguated.entries).toEqual(['张三', 'ou_zw2']);
    expect(disambiguated.boundByEntry.ou_zw2).toEqual({ openId: 'ou_zw2', name: '张伟' });

    const toggledOff = applyAllowlistMemberSelection({
      entries: disambiguated.entries,
      boundByEntry: disambiguated.boundByEntry,
      member: { openId: 'ou_zw2', name: '张伟' }
    });
    expect(toggledOff.entries).toEqual(['张三']);
    expect(toggledOff.boundByEntry.ou_zw2).toBeUndefined();

    const addedNew = applyAllowlistMemberSelection({
      entries: toggledOff.entries,
      boundByEntry: toggledOff.boundByEntry,
      member: { openId: 'ou_lisi', name: '李四' }
    });
    expect(addedNew.entries).toEqual(['张三', '李四']);
    expect(addedNew.boundByEntry['李四']).toEqual({ openId: 'ou_lisi', name: '李四' });
  });

  it('applies validation bindings for matched names and abbreviates long open_ids cleanly', () => {
    const nextBound = applyAllowlistValidationBindings({
      entries: ['张三', 'ou_direct_1'],
      boundByEntry: {},
      results: [
        { input: '张三', status: 'matched', user: { openId: 'ou_zs', name: '张三' } },
        { input: 'ou_direct_1', status: 'direct_open_id', user: { openId: 'ou_direct_1', name: '林同学' } }
      ]
    });
    expect(nextBound).toEqual({
      '张三': { openId: 'ou_zs', name: '张三' },
      ou_direct_1: { openId: 'ou_direct_1', name: '林同学' }
    });
    expect(abbreviateLarkOpenId('ou_7d8a6e6df7621556ce0d21922b676706')).toBe('ou_7d8a6e…6706');
    expect(abbreviateLarkOpenId('ou_short')).toBe('ou_short');
  });
});

describe('LarkAllowlistEditor SSR rendering & i18n (#190)', () => {
  const renderEditor = (locale: 'zh-CN' | 'en-US', entries: string[], boundByEntry: Record<string, { openId: string; name: string }> = {}) => {
    const queryClient = new QueryClient();
    return renderToStaticMarkup(
      createElement(
        QueryClientProvider,
        { client: queryClient },
        createElement(
          I18nProvider,
          { locale },
          createElement(LarkAllowlistEditor, {
            fieldTestId: 'test-allowlist',
            label: locale === 'en-US' ? 'Member name or ID (ou_…)' : '成员姓名或成员 ID（ou_…）',
            required: true,
            target: 'user',
            botAppId: 'cli_demo',
            entries,
            boundByEntry,
            onChange: () => undefined,
            placeholder: locale === 'en-US' ? 'Enter Lark name or ou_ ID' : '输入飞书显示姓名或 ou_ 开头 ID',
            helperText: locale === 'en-US'
              ? 'Name matching requires sharing a group with the bot; use an ou_ ID for duplicates or DM-only.'
              : '按姓名匹配需与机器人至少同在一个群；遇重名或纯私聊，可直接填 ou_ 开头成员 ID。'
          })
        )
      )
    );
  };

  it('distinguishes bound/direct open_id tags, normal names, email-prefix warnings, and invalid email errors in zh-CN & en-US without CJK leaks', () => {
    const zhInvalid = renderEditor(
      'zh-CN',
      ['张三', 'ou_7d8a6e6df7621556ce0d21922b676706', 'alice@company.com'],
      { '张三': { openId: 'ou_zs', name: '张三' } }
    );
    expect(zhInvalid).toContain('data-entry-kind="open_id"');
    expect(zhInvalid).toContain('data-entry-kind="invalid"');
    expect(zhInvalid).toContain('data-testid="test-allowlist-format-error"');
    expect(zhInvalid).toContain('不支持邮箱');
    expect(zhInvalid).toContain('选群成员');
    expect(zhInvalid).toContain('校验名单');
    expect(zhInvalid).not.toContain('<select');

    const zhWarning = renderEditor('zh-CN', ['张三', 'alice.smith']);
    expect(zhWarning).toContain('data-testid="test-allowlist-prefix-warning"');
    expect(zhWarning).toContain('疑似邮箱前缀');

    const enInvalid = renderEditor(
      'en-US',
      ['Alice', 'ou_7d8a6e6df7621556ce0d21922b676706', 'alice@company.com'],
      { Alice: { openId: 'ou_alice', name: 'Alice' } }
    );
    expect(enInvalid).toContain('data-testid="test-allowlist-format-error"');
    expect(enInvalid).toContain('Email &quot;alice@company.com&quot; is not supported');
    expect(enInvalid).toContain('Pick members');
    expect(enInvalid).toContain('Validate');
    expect(enInvalid).not.toContain('<select');
    expect(/[\u4e00-\u9fff]/.test(enInvalid), `en-US leaked CJK: ${enInvalid}`).toBe(false);

    const enWarning = renderEditor('en-US', ['Alice', 'alice.smith']);
    expect(enWarning).toContain('data-testid="test-allowlist-prefix-warning"');
    expect(enWarning).toContain('looks like an email prefix');
    expect(/[\u4e00-\u9fff]/.test(enWarning), `en-US warning leaked CJK: ${enWarning}`).toBe(false);
  });
});
