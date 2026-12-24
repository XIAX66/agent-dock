import { describe, expect, it } from 'vitest';
import {
  formatLarkListeningDisabledCliLabel,
  formatLarkListeningDisabledCopy,
  formatLarkListeningDisabledError,
  formatLocalOnlyCopy,
  isStartupFlagSource,
  resolveStartupFlagSource,
  type LarkListeningDisabledErrorReason,
  type StartupFlagSource
} from './startup-flags.js';

const CJK_RE = /[\u4e00-\u9fff]/;

describe('startup-flags (#173)', () => {
  it('resolves startup flag source across cli, env, both, and none', () => {
    expect(resolveStartupFlagSource(false, false)).toBeUndefined();
    expect(resolveStartupFlagSource(true, false)).toBe('cli');
    expect(resolveStartupFlagSource(false, true)).toBe('env');
    expect(resolveStartupFlagSource(true, true)).toBe('both');

    expect(isStartupFlagSource('cli')).toBe(true);
    expect(isStartupFlagSource('env')).toBe(true);
    expect(isStartupFlagSource('both')).toBe(true);
    expect(isStartupFlagSource('other')).toBe(false);
    expect(isStartupFlagSource(undefined)).toBe(false);
  });

  it('unifies Lark listening disabled 409 error copy across bot and avatar endpoints for every source', () => {
    const reasons: LarkListeningDisabledErrorReason[] = ['set_listening', 'reconnect', 'poll', 'bot_recover'];

    for (const reason of reasons) {
      const envMsg = formatLarkListeningDisabledError(reason, 'env');
      expect(envMsg).toContain('AGENTDOCK_DISABLE_LARK_LISTENER=true');
      expect(envMsg).not.toContain('--no-lark-listen');

      const cliMsg = formatLarkListeningDisabledError(reason, 'cli');
      expect(cliMsg).toContain('--no-lark-listen');
      expect(cliMsg).not.toContain('AGENTDOCK_DISABLE_LARK_LISTENER');

      const bothMsg = formatLarkListeningDisabledError(reason, 'both');
      expect(bothMsg).toContain('--no-lark-listen');
      expect(bothMsg).toContain('AGENTDOCK_DISABLE_LARK_LISTENER=true');

      const fallbackMsg = formatLarkListeningDisabledError(reason, undefined);
      expect(fallbackMsg).toContain('--no-lark-listen');
      expect(fallbackMsg).toContain('AGENTDOCK_DISABLE_LARK_LISTENER=true');
    }

    // Bot recover and avatar endpoints share the exact same prefix for each source
    expect(formatLarkListeningDisabledError('bot_recover', 'env')).toContain('无法恢复机器人监听');
    expect(formatLarkListeningDisabledError('set_listening', 'env')).toContain('保存配置不受影响');
    expect(formatLarkListeningDisabledError('reconnect', 'env')).toContain('无法建立长连接');
  });

  it('formats CLI status labels accurately without misreporting env as --no-lark-listen', () => {
    expect(formatLarkListeningDisabledCliLabel('cli')).toBe('已禁听 (--no-lark-listen)');
    expect(formatLarkListeningDisabledCliLabel('env')).toBe('已禁听 (AGENTDOCK_DISABLE_LARK_LISTENER=true)');
    expect(formatLarkListeningDisabledCliLabel('both')).toBe('已禁听 (--no-lark-listen / AGENTDOCK_DISABLE_LARK_LISTENER=true)');
    expect(formatLarkListeningDisabledCliLabel(undefined)).toBe('已禁听 (--no-lark-listen / AGENTDOCK_DISABLE_LARK_LISTENER=true)');
  });

  it('formats bilingual Lark listening disabled UI copy with accurate attribution and zero CJK leaks in en-US', () => {
    const sources: Array<StartupFlagSource | undefined> = ['cli', 'env', 'both', undefined];
    for (const source of sources) {
      for (const locale of ['zh-CN', 'en-US'] as const) {
        const copy = formatLarkListeningDisabledCopy(source, locale);
        const fields = Object.values(copy);
        for (const text of fields) {
          if (locale === 'en-US') {
            expect(CJK_RE.test(text), `Unexpected CJK in en-US (${String(source)}): ${text}`).toBe(false);
          }
          if (source === 'env') {
            expect(text).toContain('AGENTDOCK_DISABLE_LARK_LISTENER=true');
            expect(text).not.toContain('--no-lark-listen');
          } else if (source === 'cli') {
            expect(text).toContain('--no-lark-listen');
            expect(text).not.toContain('AGENTDOCK_DISABLE_LARK_LISTENER');
          } else {
            expect(text).toContain('--no-lark-listen');
            expect(text).toContain('AGENTDOCK_DISABLE_LARK_LISTENER=true');
          }
        }
      }
    }
  });

  it('formats bilingual local-only copy with accurate attribution and zero CJK leaks in en-US', () => {
    const sources: Array<StartupFlagSource | undefined> = ['cli', 'env', 'both', undefined];
    for (const source of sources) {
      for (const locale of ['zh-CN', 'en-US'] as const) {
        const copy = formatLocalOnlyCopy(source, locale);
        if (locale === 'en-US') {
          expect(CJK_RE.test(copy.emptyReason), `Unexpected CJK in en-US emptyReason: ${copy.emptyReason}`).toBe(false);
          expect(CJK_RE.test(copy.hostNotice), `Unexpected CJK in en-US hostNotice: ${copy.hostNotice}`).toBe(false);
        }
        expect(copy.emptyReason).toContain('agent-dock --host 0.0.0.0');
        if (source === 'env') {
          expect(copy.emptyReason).toContain('AGENTDOCK_LOCAL_ONLY=true');
          expect(copy.emptyReason).not.toContain('--local-only');
          expect(copy.hostNotice).toContain('AGENTDOCK_LOCAL_ONLY=true');
          expect(copy.hostNotice).not.toContain('--local-only');
        } else if (source === 'cli') {
          expect(copy.emptyReason).toContain('--local-only');
          expect(copy.emptyReason).not.toContain('AGENTDOCK_LOCAL_ONLY');
          expect(copy.hostNotice).toContain('--local-only');
          expect(copy.hostNotice).not.toContain('AGENTDOCK_LOCAL_ONLY');
        } else if (source === 'both') {
          expect(copy.emptyReason).toContain('--local-only');
          expect(copy.emptyReason).toContain('AGENTDOCK_LOCAL_ONLY=true');
          expect(copy.hostNotice).toContain('--local-only');
          expect(copy.hostNotice).toContain('AGENTDOCK_LOCAL_ONLY=true');
        } else {
          expect(copy.emptyReason).toContain('--local-only');
          expect(copy.emptyReason).toContain('AGENTDOCK_LOCAL_ONLY=true');
        }
      }
    }
  });
});
