import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { describe, expect, it } from 'vitest';
import type { LarkAvatarWakeCommand } from './api';
import { TooltipProvider } from './HoverTooltip';
import { I18nProvider } from './i18n';
import { LarkAvatarWakeCommandEditor } from './LarkAvatarWakeCommandEditor';
import {
  createWakeCommandRule,
  prepareWakeCommandsForSave
} from './lark-avatar-config-form';
import { searchSettingsItems } from './settings/settings-registry';

const CJK_RE = /[\u4e00-\u9fff]/;

const sampleAgents = [
  { id: 'codex', name: 'Codex', cwd: '/workspace/demo' },
  { id: 'claude', name: 'Claude Code', cwd: '/workspace/claude' }
];

function renderEditor(
  command: LarkAvatarWakeCommand,
  locale: 'zh-CN' | 'en-US',
  options: { hasMainSession?: boolean; tokenError?: string; isLastRule?: boolean } = {}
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
            onDelete: () => undefined,
            isLastRule: options.isLastRule ?? false,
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

describe('LarkAvatarWakeCommandEditor component (#167 / #171)', () => {
  it('renders custom prefix rule directly with concrete values, delete control, zero virtual defaults, zero CJK leaks in en-US, and zero native <select>', () => {
    const askCmd: LarkAvatarWakeCommand = {
      id: 'prefix-ask',
      kind: 'prefix',
      token: '/ask',
      label: 'Quick Q&A',
      enabled: true,
      agentId: 'codex',
      model: 'gpt-5.4',
      reasoningEffort: 'medium',
      workspace: '/workspace/demo',
      agentTimeoutSeconds: 1800,
      contextMessages: 20,
      contextScope: 'anchor',
      messageRoute: 'main',
      replyMode: 'quote',
      replyInTopic: true,
      replyForwardMode: 'final_only',
      replySignature: ''
    };

    const zhHtml = renderEditor(askCmd, 'zh-CN', { hasMainSession: false });
    expect(zhHtml).toContain('data-testid="wake-command-editor-prefix-ask"');
    expect(zhHtml).toContain('data-testid="wake-command-token-input"');
    expect(zhHtml).toContain('data-testid="wake-command-label-input"');
    expect(zhHtml).toContain('data-testid="wake-command-delete-btn"');
    expect(zhHtml).toContain('data-testid="wake-command-effective-summary"');
    expect(zhHtml).toContain('data-testid="wake-command-missing-main-prefix-ask"');
    expect(zhHtml).toContain('1800');
    expect(zhHtml).toContain('/workspace/demo');
    // Zero inheritance / virtual default artifacts
    expect(zhHtml).not.toContain('跟随默认');
    expect(zhHtml).not.toContain('跟随全局默认');
    expect(zhHtml).not.toContain('全部恢复默认');
    expect(zhHtml).not.toContain('独立覆盖');
    expect(zhHtml).not.toMatch(/<select(?:\s|>)/i);

    const enHtml = renderEditor(askCmd, 'en-US', { hasMainSession: false });
    expect(enHtml).toContain('data-testid="wake-command-editor-prefix-ask"');
    expect(enHtml).toContain('Effective:');
    expect(enHtml).not.toContain('Follow Default');
    expect(enHtml).not.toContain('Follow Global Default');
    expect(enHtml).not.toMatch(/<select(?:\s|>)/i);
    expect(CJK_RE.test(enHtml), `en-US wake command editor leaked CJK: ${enHtml}`).toBe(false);
  });

  it('renders @self mention rule with 3 concrete sessionScope options and zero nested memory scope control', () => {
    const mentionCmd: LarkAvatarWakeCommand = {
      id: 'mention-self',
      kind: 'mention',
      token: '@self',
      enabled: true,
      agentId: 'claude',
      model: 'claude-sonnet-4-6',
      workspace: '/workspace/claude',
      agentTimeoutSeconds: 3600,
      contextMessages: 4,
      contextScope: 'anchor',
      messageRoute: 'avatar',
      sessionScope: 'thread',
      replyMode: 'thread',
      replyInTopic: true,
      replyForwardMode: 'all',
      replySignature: ''
    };

    const zhHtml = renderEditor(mentionCmd, 'zh-CN');
    expect(zhHtml).toContain('data-testid="wake-command-editor-mention-self"');
    expect(zhHtml).toContain('@self');
    expect(zhHtml).not.toContain('data-testid="wake-command-token-input"');
    expect(zhHtml).toContain('data-testid="wake-command-session-scope-mention-self"');
    expect(zhHtml).toContain('data-testid="wake-session-scope-mention-self-chat"');
    expect(zhHtml).toContain('data-testid="wake-session-scope-mention-self-thread"');
    expect(zhHtml).toContain('data-testid="wake-session-scope-mention-self-message"');
    expect(zhHtml).not.toContain('data-testid="wake-session-scope-mention-self-inherit"');
    expect(zhHtml).not.toContain('记忆范围（跟随默认模式）');
    expect(zhHtml).toContain('data-testid="wake-reply-mode-mention-self-thread"');
    expect(zhHtml).not.toContain('data-testid="wake-reply-mode-mention-self-inherit"');
    expect(zhHtml).not.toContain('data-testid="wake-reply-forward-mention-self-inherit"');
    expect(zhHtml).toContain('该规则自动回复时不附加任何署名');
    expect(zhHtml).not.toMatch(/<select(?:\s|>)/i);
  });

  it('supports Settings Center bilingual search for wake rules and clean add/delete list mutations', () => {
    const zhHits = searchSettingsItems('唤醒规则', { locale: 'zh-CN' });
    expect(zhHits.some(item => item.id === 'avatar-wake-commands' && item.category === 'lark-avatar')).toBe(true);
    const enHits = searchSettingsItems('wake rule', { locale: 'en-US' });
    expect(enHits.some(item => item.id === 'avatar-wake-commands' && item.category === 'lark-avatar')).toBe(true);

    const initial: LarkAvatarWakeCommand[] = [
      createWakeCommandRule({ kind: 'prefix', token: '/ai', existingCommands: [], fallbackAgentId: 'codex' }),
      createWakeCommandRule({ kind: 'mention', existingCommands: [{ id: 'prefix-ai', kind: 'prefix', token: '/ai', enabled: true }], fallbackAgentId: 'codex' })
    ];
    const addedAsk = createWakeCommandRule({
      kind: 'prefix',
      token: '/ask',
      existingCommands: initial,
      cloneFrom: initial[0],
      fallbackAgentId: 'codex'
    });
    const afterAdd = [...initial, addedAsk];
    expect(afterAdd.map(item => item.id)).toEqual(['prefix-ai', 'mention-self', 'prefix-ask']);

    // Deleting built-in /ai keeps remaining rules intact for save
    const afterDeleteBuiltin = prepareWakeCommandsForSave(afterAdd.filter(item => item.id !== 'prefix-ai'));
    expect(afterDeleteBuiltin.map(item => item.id)).toEqual(['mention-self', 'prefix-ask']);
  });
});
