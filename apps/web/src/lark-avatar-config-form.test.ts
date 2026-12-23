import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  BUILTIN_WAKE_COMMAND_MENTION_SELF_ID,
  BUILTIN_WAKE_COMMAND_PREFIX_AI_ID,
  DEFAULT_LARK_AVATAR_REPLY_FORWARD_MODE,
  LARK_AVATAR_REACTION_ROUTE_OPTIONS,
  LARK_AVATAR_REPLY_FORWARD_OPTIONS,
  LARK_AVATAR_REPLY_FORWARD_SUMMARY,
  buildLarkAvatarAgentOptions,
  clearWakeCommandOverrides,
  countWakeCommandOverrides,
  describeLarkAvatarReplyForwardMode,
  extractBuiltinWakeCommands,
  formatWakeCommandEffectiveSummary,
  formatWakeCommandTabLabel,
  getLarkAvatarReactionRouteOptions,
  getLarkAvatarReplyForwardOptions,
  getLarkAvatarReplyForwardSummary,
  getLarkAvatarWakeSessionScopeOptions,
  mergeWakeCommandsForSave,
  normalizeLarkAvatarReactionRoute,
  normalizeLarkAvatarReplyForwardMode,
  resolveFallbackAgentId,
  resolveSaveAgentId,
  resolveWakeCommandEffectivePreview,
  validateWakeCommandPrefixToken
} from './lark-avatar-config-form';

describe('lark avatar config form agent preservation', () => {
  const agents = [
    { id: 'codex', name: 'Codex' },
    { id: 'claude', name: 'Claude Code' },
    { id: 'trae', name: 'Trae' }
  ];

  it('keeps saved trae instead of falling back to codex on mount when both queries are cached', () => {
    expect(resolveFallbackAgentId({
      currentAgentId: '',
      savedAgentId: 'trae',
      configPending: false,
      agents
    })).toBe('trae');
  });

  it('waits while remote config is still pending instead of pre-filling codex', () => {
    expect(resolveFallbackAgentId({
      currentAgentId: '',
      savedAgentId: undefined,
      configPending: true,
      agents
    })).toBe('');
  });

  it('falls back to the first available agent only when config is loaded and has no saved agentId', () => {
    expect(resolveFallbackAgentId({
      currentAgentId: '',
      savedAgentId: undefined,
      configPending: false,
      agents
    })).toBe('codex');
  });

  it('keeps the user-selected agent after an explicit switch', () => {
    expect(resolveFallbackAgentId({
      currentAgentId: 'claude',
      savedAgentId: 'trae',
      configPending: false,
      agents
    })).toBe('claude');
  });

  it('retains a saved non-default agent option even when absent from the discovered list', () => {
    const options = buildLarkAvatarAgentOptions([{ id: 'codex', name: 'Codex' }], 'trae');
    expect(options).toEqual([
      { value: 'trae', label: 'trae（已保存）', agentId: 'trae' },
      { value: 'codex', label: 'Codex', agentId: 'codex' }
    ]);

    expect(buildLarkAvatarAgentOptions(agents, 'trae')).toEqual([
      { value: 'codex', label: 'Codex', agentId: 'codex' },
      { value: 'claude', label: 'Claude Code', agentId: 'claude' },
      { value: 'trae', label: 'Trae', agentId: 'trae' }
    ]);
  });

  it('falls back to saved agentId on submit when draft agentId is empty', () => {
    expect(resolveSaveAgentId('', 'trae')).toBe('trae');
    expect(resolveSaveAgentId('   ', 'trae')).toBe('trae');
    expect(resolveSaveAgentId('claude', 'trae')).toBe('claude');
  });
});

describe('lark avatar replyForwardMode options and hydration', () => {
  it('exposes the three reply forward modes with clear Chinese labels and comparison summary', () => {
    expect(LARK_AVATAR_REPLY_FORWARD_OPTIONS.map(option => [option.value, option.label])).toEqual([
      ['all', '回复所有 AgentText'],
      ['final_only', '仅回复最终回复'],
      ['none', '不在飞书回复']
    ]);
    expect(LARK_AVATAR_REPLY_FORWARD_SUMMARY).toContain('回复所有 AgentText');
    expect(LARK_AVATAR_REPLY_FORWARD_SUMMARY).toContain('仅回复最终回复');
    expect(LARK_AVATAR_REPLY_FORWARD_SUMMARY).toContain('不在飞书回复');
  });

  it('normalizes legacy/missing/unknown values to default final_only while preserving valid modes', () => {
    expect(DEFAULT_LARK_AVATAR_REPLY_FORWARD_MODE).toBe('final_only');
    expect(normalizeLarkAvatarReplyForwardMode(undefined)).toBe('final_only');
    expect(normalizeLarkAvatarReplyForwardMode(null)).toBe('final_only');
    expect(normalizeLarkAvatarReplyForwardMode('')).toBe('final_only');
    expect(normalizeLarkAvatarReplyForwardMode('invalid')).toBe('final_only');
    expect(normalizeLarkAvatarReplyForwardMode('all')).toBe('all');
    expect(normalizeLarkAvatarReplyForwardMode('final_only')).toBe('final_only');
    expect(normalizeLarkAvatarReplyForwardMode('none')).toBe('none');
  });

  it('describes each replyForwardMode accurately and preserves saved agentId alongside mode switches', () => {
    expect(describeLarkAvatarReplyForwardMode('all').description).toContain('逐条发回飞书');
    expect(describeLarkAvatarReplyForwardMode('final_only').description).toContain('屏蔽中间过程');
    expect(describeLarkAvatarReplyForwardMode('none').description).toContain('不向飞书发送');

    // 切换转发策略并保存时，即便草稿 agentId 尚未水合完成，也不能丢掉已保存的 trae
    expect(resolveSaveAgentId('', 'trae')).toBe('trae');
  });

  it('exposes only supported reaction routes and downgrades legacy private_chat to main', () => {
    expect(LARK_AVATAR_REACTION_ROUTE_OPTIONS.map(option => option.value)).toEqual(['main', 'independent', 'ask']);
    expect(normalizeLarkAvatarReactionRoute('main')).toBe('main');
    expect(normalizeLarkAvatarReactionRoute('independent')).toBe('independent');
    expect(normalizeLarkAvatarReactionRoute('ask')).toBe('ask');
    expect(normalizeLarkAvatarReactionRoute('private_chat')).toBe('main');
    expect(normalizeLarkAvatarReactionRoute(undefined)).toBe('main');
  });

  it('closes BUG-02, BUG-06 & BUG-10: en-US locale getters have zero CJK leaks, WS reconnect preserves settings tab & dirty draft, and diagnostics link directly to fixes', () => {
    const CJK_RE = /[\u4e00-\u9fff]/;
    const enForwardOpts = getLarkAvatarReplyForwardOptions('en-US');
    expect(enForwardOpts).toHaveLength(3);
    for (const opt of enForwardOpts) {
      expect(CJK_RE.test(`${opt.label} ${opt.description}`)).toBe(false);
    }
    expect(CJK_RE.test(getLarkAvatarReplyForwardSummary('en-US'))).toBe(false);

    const enReactionOpts = getLarkAvatarReactionRouteOptions('en-US');
    expect(enReactionOpts.map(o => o.value)).toEqual(['main', 'independent', 'ask']);
    for (const opt of enReactionOpts) {
      expect(CJK_RE.test(opt.label)).toBe(false);
    }

    const dir = dirname(fileURLToPath(import.meta.url));
    const panelSource = readFileSync(join(dir, 'LarkAvatarPanel.tsx'), 'utf8');
    const reactionPanelSource = readFileSync(join(dir, 'LarkReactionTriggerPanel.tsx'), 'utf8');
    const pipelinePanelSource = readFileSync(join(dir, 'LarkListenerPipelinePanel.tsx'), 'utf8');
    // BUG-01 & BUG-02: dirty guard + remote stale banner + WS reconnect 不再踢回 overview
    expect(panelSource).toContain("useSettingsDirtyGuard('lark-avatar'");
    expect(panelSource).toContain('data-testid="lark-avatar-remote-stale-banner"');
    expect(panelSource).toContain('if (!forceNextHydrateRef.current && dirtyRef.current)');
    expect(panelSource).toContain('getLarkAvatarReplyForwardOptions(locale)');
    // Issue #143 + #148 + #159: 表情触发按机器人维度归位到 LarkReactionTriggerPanel，监听链路拆独立面板 LarkListenerPipelinePanel
    expect(panelSource).not.toContain('groupId="reaction-trigger-advanced"');
    expect(panelSource).not.toContain('<ReactionEmojiPicker');
    expect(panelSource).not.toContain('<ReactionTriggerEmojiCard');
    expect(panelSource).toContain('data-testid="avatar-reaction-moved-card"');
    expect(panelSource).toContain('data-testid="avatar-jump-lark-reaction-btn"');
    expect(panelSource).toContain('groupId="avatar-reply-advanced"');
    expect(panelSource).toContain('groupId="avatar-runtime-advanced"');
    // 机器人维度 LarkReactionTriggerPanel 保留完整脏状态守卫、多选表情卡片与高级区
    expect(reactionPanelSource).toContain('<ReactionTriggerEmojiCard');
    expect(reactionPanelSource).toContain("useSettingsDirtyGuard('lark-reaction-trigger'");
    expect(reactionPanelSource).toContain('getLarkAvatarReactionRouteOptions(locale)');
    expect(reactionPanelSource).toContain('groupId="reaction-trigger-advanced"');
    expect(reactionPanelSource).toContain('data-testid="lark-reaction-bot-warning"');
    expect(reactionPanelSource).toContain('data-testid="lark-reaction-open-pipeline-btn"');
    expect(reactionPanelSource).toContain('data-testid="diag-fix-adopt-main-btn"');
    // 独立监听链路面板 LarkListenerPipelinePanel 承载逐机器人长连接、权限、一键恢复与诊断
    expect(pipelinePanelSource).toContain('data-testid="lark-listener-pipeline-panel"');
    expect(pipelinePanelSource).toContain('data-testid="diag-bot-coverage-list"');
    expect(pipelinePanelSource).toContain('data-testid="diag-fix-adopt-main-btn"');
    expect(pipelinePanelSource).toContain('data-testid={`lark-listener-recover-${bot.appId}`}');
    // BUG-10: 交互按钮零原生 title= 且零原生 <select>
    expect(panelSource).not.toMatch(/<button[^>]*\btitle=/);
    expect(reactionPanelSource).not.toMatch(/<button[^>]*\btitle=/);
    expect(pipelinePanelSource).not.toMatch(/<button[^>]*\btitle=/);
    expect(reactionPanelSource).not.toMatch(/<select\b/);
    expect(pipelinePanelSource).not.toMatch(/<select\b/);
    // Issue #167: 分指令 Tab 入口存在且零原生控件
    expect(panelSource).toContain('data-testid="avatar-wake-command-tabs"');
    expect(panelSource).toContain('data-testid="wake-command-tab-prefix-ai"');
    expect(panelSource).toContain('data-testid="wake-command-tab-mention-self"');
    const editorSource = readFileSync(join(dir, 'LarkAvatarWakeCommandEditor.tsx'), 'utf8');
    expect(editorSource).not.toMatch(/<select\b/);
    expect(editorSource).not.toMatch(/<button[^>]*\btitle=/);
  });
});

describe('lark avatar wake command tabs helpers (#167)', () => {
  const baseDefaults = {
    triggerPrefix: '/ai',
    agentId: 'codex',
    model: 'gpt-5.4',
    reasoningEffort: 'high',
    workspace: '/workspace/global',
    agentTimeoutSeconds: 7200,
    contextMessages: 10,
    contextScope: 'anchor' as const,
    messageRoute: 'avatar' as const,
    replyMode: 'direct' as const,
    replyInTopic: true,
    replyForwardMode: 'final_only' as const,
    replySignature: '—— 全局分身'
  };

  it('extracts /ai & @self built-ins while preserving pre-existing custom prefix commands across save', () => {
    const extracted = extractBuiltinWakeCommands([
      { id: BUILTIN_WAKE_COMMAND_PREFIX_AI_ID, kind: 'prefix', token: '/ai', enabled: true, messageRoute: 'main' },
      { id: BUILTIN_WAKE_COMMAND_MENTION_SELF_ID, kind: 'mention', token: '@self', enabled: true, model: 'gpt-5-mini' },
      { id: 'prefix-code', kind: 'prefix', token: '/code', enabled: true, contextMessages: 25 }
    ], '/ai');

    expect(extracted.prefixAi.messageRoute).toBe('main');
    expect(extracted.mentionSelf.model).toBe('gpt-5-mini');
    expect(extracted.customCommands).toEqual([
      { id: 'prefix-code', kind: 'prefix', token: '/code', enabled: true, contextMessages: 25 }
    ]);

    const merged = mergeWakeCommandsForSave({
      prefixAi: { ...extracted.prefixAi, contextMessages: 20 },
      mentionSelf: extracted.mentionSelf,
      customCommands: extracted.customCommands
    });
    expect(merged.map(c => c.id)).toEqual(['prefix-ai', 'mention-self', 'prefix-code']);
    expect(merged[0]?.contextMessages).toBe(20);
    expect(merged[2]?.token).toBe('/code');
  });

  it('counts and clears overrides cleanly and resolves cross-agent effective previews', () => {
    const cmd = {
      id: BUILTIN_WAKE_COMMAND_MENTION_SELF_ID,
      kind: 'mention' as const,
      token: '@self',
      enabled: true,
      agentId: 'claude',
      contextMessages: 4,
      replyMode: 'thread' as const,
      replySignature: ''
    };
    expect(countWakeCommandOverrides(cmd)).toBe(4);
    expect(resolveWakeCommandEffectivePreview(cmd, baseDefaults)).toMatchObject({
      agentId: 'claude',
      agentChanged: true,
      model: '',
      reasoningEffort: '',
      contextMessages: 4,
      replyMode: 'thread',
      replySignature: ''
    });

    const cleared = clearWakeCommandOverrides(cmd);
    expect(countWakeCommandOverrides(cleared)).toBe(0);
    expect(resolveWakeCommandEffectivePreview(cleared, baseDefaults)).toMatchObject({
      agentId: 'codex',
      agentChanged: false,
      model: 'gpt-5.4',
      reasoningEffort: 'high',
      contextMessages: 10,
      replySignature: '—— 全局分身'
    });
  });

  it('validates prefix token and keeps en-US labels completely free of CJK', () => {
    const CJK_RE = /[\u4e00-\u9fff]/;
    expect(validateWakeCommandPrefixToken('', [], 'en-US').ok).toBe(false);
    expect(validateWakeCommandPrefixToken('/a b', [], 'en-US').ok).toBe(false);
    expect(validateWakeCommandPrefixToken('@me', [], 'en-US').ok).toBe(false);
    expect(validateWakeCommandPrefixToken('/ask', [{ id: 'prefix-ask', kind: 'prefix', token: '/ask', enabled: true }], 'en-US').ok).toBe(false);
    expect(validateWakeCommandPrefixToken('/ai', [], 'en-US')).toEqual({ ok: true, value: '/ai' });

    const enScopeOpts = getLarkAvatarWakeSessionScopeOptions('en-US');
    expect(enScopeOpts.map(o => o.value)).toEqual(['inherit', 'chat', 'thread', 'message']);
    for (const opt of enScopeOpts) {
      expect(CJK_RE.test(`${opt.label} ${opt.hint}`)).toBe(false);
    }

    expect(formatWakeCommandTabLabel({ kind: 'mention', token: '@self' }, 'zh-CN')).toBe('@我');
    expect(formatWakeCommandTabLabel({ kind: 'mention', token: '@self' }, 'en-US')).toBe('@Me');

    const enSummary = formatWakeCommandEffectiveSummary(
      { id: 'mention-self', kind: 'mention', token: '@self', enabled: true, sessionScope: 'thread', replyMode: 'thread' },
      baseDefaults,
      { agentName: 'Codex', locale: 'en-US' }
    );
    expect(CJK_RE.test(enSummary), `en-US summary leaked CJK: ${enSummary}`).toBe(false);
  });
});
