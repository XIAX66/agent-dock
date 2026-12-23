import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { describe, expect, it } from 'vitest';
import type { LarkAvatarWakeCommand } from './api';
import { TooltipProvider } from './HoverTooltip';
import { I18nProvider } from './i18n';
import { LarkAvatarWakeCommandEditor } from './LarkAvatarWakeCommandEditor';
import {
  clearWakeCommandOverrides,
  countWakeCommandOverrides,
  extractBuiltinWakeCommands,
  mergeWakeCommandsForSave,
  type LarkAvatarWakeGlobalDefaults
} from './lark-avatar-config-form';
import { searchSettingsItems } from './settings/settings-registry';

const CJK_RE = /[\u4e00-\u9fff]/;

const sampleDefaults: LarkAvatarWakeGlobalDefaults = {
  triggerPrefix: '/ai',
  agentId: 'codex',
  model: 'gpt-5.4',
  reasoningEffort: 'high',
  workspace: '/workspace/demo',
  agentTimeoutSeconds: 7200,
  contextMessages: 10,
  contextScope: 'anchor',
  messageRoute: 'avatar',
  replyMode: 'direct',
  replyInTopic: true,
  replyForwardMode: 'final_only',
  replySignature: '—— AI 分身'
};

const sampleAgents = [
  { id: 'codex', name: 'Codex', cwd: '/workspace/demo' },
  { id: 'claude', name: 'Claude Code', cwd: '/workspace/claude' }
];

function renderEditor(
  command: LarkAvatarWakeCommand,
  locale: 'zh-CN' | 'en-US',
  options: { hasMainSession?: boolean; tokenError?: string } = {}
) {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false } }
  });
  return renderToStaticMarkup(
    createElement(
      QueryClientProvider,
      { client: qc },
      createElement(
        I18nProvider,
        { locale },
        createElement(
          TooltipProvider,
          null,
          createElement(LarkAvatarWakeCommandEditor, {
            command,
            onChange: () => undefined,
            defaults: sampleDefaults,
            agents: sampleAgents,
            capabilities: { directoryPicker: true, workingDirectory: '/workspace/demo' },
            hasMainSession: options.hasMainSession ?? true,
            companionName: 'Kitten',
            accountName: 'AX',
            onAdoptMain: () => undefined,
            tokenError: options.tokenError,
            locale
          })
        )
      )
    )
  );
}

describe('LarkAvatarWakeCommandEditor component (#167)', () => {
  it('renders /ai prefix command editor in zh-CN and en-US with zero CJK leaks and zero native <select>', () => {
    const aiCmd: LarkAvatarWakeCommand = {
      id: 'prefix-ai',
      kind: 'prefix',
      token: '/ai',
      enabled: true,
      contextMessages: 20,
      messageRoute: 'main',
      replyMode: 'quote'
    };

    const zhHtml = renderEditor(aiCmd, 'zh-CN', { hasMainSession: false });
    expect(zhHtml).toContain('data-testid="wake-command-editor-prefix-ai"');
    expect(zhHtml).toContain('data-testid="wake-command-token-input"');
    expect(zhHtml).toContain('data-testid="wake-command-reset-all-btn"');
    expect(zhHtml).toContain('data-testid="wake-command-effective-summary"');
    expect(zhHtml).toContain('data-testid="wake-command-missing-main-prefix-ai"');
    expect(zhHtml).toContain('已独立覆盖 3 项');
    expect(zhHtml).not.toMatch(/<select(?:\s|>)/i);

    const enHtml = renderEditor(
      { ...aiCmd, replySignature: undefined },
      'en-US',
      { hasMainSession: true }
    );
    // Use English global defaults when checking zero CJK leakage
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const pureEnHtml = renderToStaticMarkup(
      createElement(
        QueryClientProvider,
        { client: qc },
        createElement(
          I18nProvider,
          { locale: 'en-US' },
          createElement(
            TooltipProvider,
            null,
            createElement(LarkAvatarWakeCommandEditor, {
              command: aiCmd,
              onChange: () => undefined,
              defaults: { ...sampleDefaults, replySignature: '— AI Avatar' },
              agents: sampleAgents,
              capabilities: { directoryPicker: true, workingDirectory: '/workspace/demo' },
              hasMainSession: false,
              companionName: 'Kitten',
              accountName: 'AX',
              onAdoptMain: () => undefined,
              locale: 'en-US'
            })
          )
        )
      )
    );
    expect(enHtml).toContain('data-testid="wake-command-editor-prefix-ai"');
    expect(pureEnHtml).toContain('3 override(s)');
    expect(pureEnHtml).toContain('Effective:');
    expect(pureEnHtml).not.toMatch(/<select(?:\s|>)/i);
    expect(CJK_RE.test(pureEnHtml), `en-US wake command editor leaked CJK: ${pureEnHtml}`).toBe(false);
  });

  it('renders @self mention command editor with sessionScope isolation controls and explicit empty signature state', () => {
    const mentionCmd: LarkAvatarWakeCommand = {
      id: 'mention-self',
      kind: 'mention',
      token: '@self',
      enabled: true,
      agentId: 'claude',
      model: 'claude-sonnet-4-6',
      contextMessages: 4,
      messageRoute: 'avatar',
      sessionScope: 'thread',
      replyMode: 'thread',
      replySignature: ''
    };

    const zhHtml = renderEditor(mentionCmd, 'zh-CN');
    expect(zhHtml).toContain('data-testid="wake-command-editor-mention-self"');
    expect(zhHtml).toContain('@self');
    expect(zhHtml).not.toContain('data-testid="wake-command-token-input"');
    expect(zhHtml).toContain('data-testid="wake-command-session-scope-mention-self"');
    expect(zhHtml).toContain('data-testid="wake-session-scope-mention-self-thread"');
    expect(zhHtml).toContain('data-testid="wake-reply-mode-mention-self-thread"');
    expect(zhHtml).toContain('该指令回复时不附加任何署名');
    expect(zhHtml).not.toMatch(/<select(?:\s|>)/i);
  });

  it('supports Settings Center bilingual search for wake commands and tracks dirty / reset state cleanly across tabs', () => {
    const zhHits = searchSettingsItems('唤醒指令', { locale: 'zh-CN' });
    expect(zhHits.some(item => item.id === 'avatar-wake-commands' && item.category === 'lark-avatar')).toBe(true);
    const enHits = searchSettingsItems('wake command', { locale: 'en-US' });
    expect(enHits.some(item => item.id === 'avatar-wake-commands' && item.category === 'lark-avatar')).toBe(true);

    // Editing /ai or @self produces a dirty diff, while reset/discard returns cleanly to baseline
    const remote = extractBuiltinWakeCommands([
      { id: 'prefix-ai', kind: 'prefix', token: '/ai', enabled: true },
      { id: 'mention-self', kind: 'mention', token: '@self', enabled: true },
      { id: 'prefix-code', kind: 'prefix', token: '/code', enabled: true, contextMessages: 30 }
    ], '/ai');
    const baseline = JSON.stringify({ prefixAi: remote.prefixAi, mentionSelf: remote.mentionSelf });
    const editedMention: LarkAvatarWakeCommand = {
      ...remote.mentionSelf,
      agentId: 'claude',
      model: 'claude-sonnet-4-6',
      contextMessages: 4,
      sessionScope: 'thread',
      replyMode: 'thread'
    };
    expect(countWakeCommandOverrides(editedMention)).toBe(5);
    expect(JSON.stringify({ prefixAi: remote.prefixAi, mentionSelf: editedMention })).not.toBe(baseline);

    const resetMention = clearWakeCommandOverrides(editedMention);
    expect(JSON.stringify({ prefixAi: remote.prefixAi, mentionSelf: resetMention })).toBe(baseline);

    const saved = mergeWakeCommandsForSave({
      prefixAi: remote.prefixAi,
      mentionSelf: editedMention,
      customCommands: remote.customCommands
    });
    expect(saved.map(item => item.id)).toEqual(['prefix-ai', 'mention-self', 'prefix-code']);
  });
});
