import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { describe, expect, it } from 'vitest';
import type { LarkAvatarConfigRecord, LarkAvatarStatus, LarkAvatarWakeCommand } from './api';
import { TooltipProvider } from './HoverTooltip';
import { I18nProvider } from './i18n';
import { LarkAvatarPanel } from './LarkAvatarPanel';
import { LarkAvatarWakeCommandEditor } from './LarkAvatarWakeCommandEditor';
import {
  createWakeCommandRule,
  prepareWakeCommandsForSave
} from './lark-avatar-config-form';
import { SettingsDeepLinkProvider } from './settings/settings-context';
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

function renderAvatarSettingsPanel(
  locale: 'zh-CN' | 'en-US',
  configOverrides: Partial<LarkAvatarConfigRecord['config']> = {}
): string {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false } }
  });
  const statusData: LarkAvatarStatus = {
    configured: true,
    connected: true,
    live: true,
    listening: true,
    listeningDisabled: false,
    connectionState: 'connected',
    syncLoopActive: true,
    state: 'connected',
    region: 'feishu',
    account: { userId: 'ou_avatar_1', name: 'AX', email: 'ax@example.com' },
    listenChats: [],
    syncIntervalSeconds: 30,
    counts: { inbox: 0, action: 0, pendingDrafts: 0 }
  };
  const configData: LarkAvatarConfigRecord = {
    id: 'avatar_1',
    state: 'connected',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    account: { userId: 'ou_avatar_1', name: 'AX', email: 'ax@example.com' },
    config: {
      region: 'feishu',
      triggerPrefix: '/ai',
      contextMessages: 10,
      contextScope: 'anchor',
      replyInTopic: true,
      replyMode: 'direct',
      replyForwardMode: 'final_only',
      emojiReactions: true,
      ackReactionEmoji: 'OnIt',
      messageRoute: 'avatar',
      reactionTriggerEnabled: false,
      reactionTriggerEmoji: '',
      reactionTriggerEmojis: [],
      reactionTriggerRoute: 'main',
      reactionTriggerIgnoreBots: true,
      reactionReplyEnabled: false,
      reactionReplyMode: 'reply',
      replySignature: '',
      agentTimeoutSeconds: 7200,
      listening: true,
      listenChats: [],
      inboxMaxItems: 60,
      inboxCleanupWarnThreshold: 200,
      allowedSenders: [],
      agentId: 'codex',
      model: '',
      reasoningEffort: '',
      workspace: '/workspace/demo',
      wakeCommandsVersion: 2,
      wakeCommands: [
        {
          id: 'prefix-ai',
          kind: 'prefix',
          token: '/ai',
          enabled: true,
          agentId: 'codex',
          workspace: '/workspace/demo',
          agentTimeoutSeconds: 7200,
          contextMessages: 10,
          contextScope: 'anchor',
          messageRoute: 'avatar',
          replyMode: 'direct',
          replyInTopic: true,
          replyForwardMode: 'final_only',
          replySignature: ''
        }
      ],
      ...configOverrides
    }
  };
  qc.setQueryData(['lark-avatar-status'], statusData);
  qc.setQueryData(['lark-avatar-config'], configData);
  qc.setQueryData(['lark-config'], { configured: false, listeningDisabled: false, bots: [] });
  qc.setQueryData(['agents'], sampleAgents);
  qc.setQueryData(['system-capabilities'], { directoryPicker: true, workingDirectory: '/workspace/demo' });
  qc.setQueryData(['lark-avatar-inbox'], []);
  qc.setQueryData(['lark-avatar-drafts'], []);
  qc.setQueryData(['lark-avatar-chats'], []);
  qc.setQueryData(['assistant-state'], { adopted: false, mainSession: null, companion: null, tasks: [] });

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
          createElement(
            SettingsDeepLinkProvider,
            {
              activeCategory: 'lark-avatar',
              deepLink: { category: 'lark-avatar', subTab: 'settings', fieldAnchor: 'emoji-reactions' },
              navigateDeep: () => undefined,
              children: createElement(LarkAvatarPanel)
            }
          )
        )
      )
    )
  );
}

describe('LarkAvatarPanel arrival ack emoji (read receipt)', () => {
  it('renders single concrete OnIt ack emoji picker in zh-CN & en-US with zero random-emoji copy, zero virtual defaults, and zero native <select>', () => {
    const zhHtml = renderAvatarSettingsPanel('zh-CN', { emojiReactions: true, ackReactionEmoji: undefined });
    expect(zhHtml).toContain('data-testid="avatar-ack-reaction-switch"');
    expect(zhHtml).toContain('data-testid="avatar-ack-reaction-emoji-picker"');
    expect(zhHtml).toContain('收到消息贴确认表情（已读回执）');
    expect(zhHtml).toContain('贴 1 个指定表情');
    expect(zhHtml).toContain('OnIt');
    expect(zhHtml).toContain('在办了 / 收到');
    expect(zhHtml).not.toContain('随机贴表情');
    expect(zhHtml).not.toContain('随机表情');
    expect(zhHtml).not.toContain('2–3');
    expect(zhHtml).not.toContain('2-3 个随机');
    expect(zhHtml).not.toContain('默认 (OnIt)');
    expect(zhHtml).not.toContain('跟随默认');
    expect(zhHtml).not.toMatch(/<select(?:\s|>)/i);

    const enHtml = renderAvatarSettingsPanel('en-US', { emojiReactions: true, ackReactionEmoji: undefined });
    expect(enHtml).toContain('data-testid="avatar-ack-reaction-switch"');
    expect(enHtml).toContain('data-testid="avatar-ack-reaction-emoji-picker"');
    expect(enHtml).toContain('Arrival Ack Emoji (Read Receipt)');
    expect(enHtml).toContain('1 chosen emoji');
    expect(enHtml).toContain('OnIt');
    expect(enHtml).toContain('On it');
    expect(enHtml).not.toContain('Random Emoji');
    expect(enHtml).not.toContain('2–3 random');
    expect(enHtml).not.toMatch(/<select(?:\s|>)/i);
    expect(CJK_RE.test(enHtml), `en-US LarkAvatarPanel leaked CJK: ${enHtml}`).toBe(false);
  });

  it('displays saved custom ackReactionEmoji code directly, defaults on when emojiReactions is omitted, and hides picker when switch is explicitly off', () => {
    const defaultOnHtml = renderAvatarSettingsPanel('zh-CN', {
      emojiReactions: undefined as unknown as boolean,
      ackReactionEmoji: undefined
    });
    expect(defaultOnHtml).toContain('data-testid="avatar-ack-reaction-switch"');
    expect(defaultOnHtml).toContain('data-testid="avatar-ack-reaction-emoji-picker"');
    expect(defaultOnHtml).toContain('OnIt');

    const customHtml = renderAvatarSettingsPanel('zh-CN', { emojiReactions: true, ackReactionEmoji: 'Typing' });
    expect(customHtml).toContain('data-testid="avatar-ack-reaction-emoji-picker"');
    expect(customHtml).toContain('Typing');

    const offHtml = renderAvatarSettingsPanel('zh-CN', { emojiReactions: false, ackReactionEmoji: 'OnIt' });
    expect(offHtml).toContain('data-testid="avatar-ack-reaction-switch"');
    expect(offHtml).not.toContain('data-testid="avatar-ack-reaction-emoji-picker"');
  });

  it('indexes avatar arrival ack emoji cleanly in Settings Center search without random-emoji copy', () => {
    for (const query of ['OnIt', 'ackReactionEmoji', '确认表情']) {
      const hits = searchSettingsItems(query, { locale: 'zh-CN' });
      const hit = hits.find(item => item.id === 'avatar-emoji-receipt');
      expect(hit, `Expected avatar-emoji-receipt for query "${query}"`).toBeDefined();
      expect(hit?.title).not.toContain('随机');
      expect(hit?.description).not.toContain('随机');
    }
    const enHits = searchSettingsItems('ack emoji', { locale: 'en-US' });
    const enHit = enHits.find(item => item.id === 'avatar-emoji-receipt');
    expect(enHit).toBeDefined();
    expect(enHit?.title).not.toMatch(/random/i);
    expect(enHit?.description).not.toMatch(/random/i);
    expect(CJK_RE.test(`${enHit?.title ?? ''} ${enHit?.description ?? ''}`)).toBe(false);
  });

  it('orders core Wake Rules above Maintenance & Retention and keeps search metadata free of phantom sender allowlist copy', () => {
    const html = renderAvatarSettingsPanel('zh-CN');
    const basicIdx = html.indexOf('data-testid="avatar-basic-settings-section"');
    const wakeIdx = html.indexOf('data-testid="avatar-wake-rules-section"');
    const maintIdx = html.indexOf('data-testid="avatar-maintenance-section"');
    const retentionIdx = html.indexOf('data-settings-disclosure="avatar-runtime-advanced"');
    const movedIdx = html.indexOf('data-testid="avatar-reaction-moved-card"');
    expect(basicIdx).toBeGreaterThan(-1);
    expect(wakeIdx).toBeGreaterThan(basicIdx);
    expect(maintIdx).toBeGreaterThan(wakeIdx);
    expect(retentionIdx).toBeGreaterThan(wakeIdx);
    expect(movedIdx).toBeGreaterThan(wakeIdx);

    const scopeHit = searchSettingsItems('收消息范围').find(item => item.id === 'avatar-listening-scope');
    expect(scopeHit).toBeDefined();
    expect(scopeHit?.title).not.toContain('白名单');
    expect(scopeHit?.description).not.toContain('发送人');
  });
});
