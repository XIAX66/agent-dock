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
  buildWakeCommandId,
  createWakeCommandRule,
  describeLarkAvatarReplyForwardMode,
  formatWakeCommandEffectiveSummary,
  formatWakeCommandTabLabel,
  getLarkAvatarReactionRouteOptions,
  getLarkAvatarReplyForwardOptions,
  getLarkAvatarReplyForwardSummary,
  getLarkAvatarWakeSessionScopeOptions,
  normalizeLarkAvatarReactionRoute,
  normalizeLarkAvatarReplyForwardMode,
  normalizeWakeCommandForEditor,
  prepareWakeCommandsForSave,
  resolveFallbackAgentId,
  resolveSaveAgentId,
  resolveWakeCommandSessionScope,
  validateWakeCommandPrefixToken,
  validateWakeCommandsList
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

  it('closes BUG-02, BUG-06, BUG-10 & #171: dynamic wake tabs, zero inheritance layer, zero native controls', () => {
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
    const editorSource = readFileSync(join(dir, 'LarkAvatarWakeCommandEditor.tsx'), 'utf8');
    const reactionPanelSource = readFileSync(join(dir, 'LarkReactionTriggerPanel.tsx'), 'utf8');
    const pipelinePanelSource = readFileSync(join(dir, 'LarkListenerPipelinePanel.tsx'), 'utf8');

    // BUG-01 & BUG-02: dirty guard + remote stale banner
    expect(panelSource).toContain("useSettingsDirtyGuard('lark-avatar'");
    expect(panelSource).toContain('data-testid="lark-avatar-remote-stale-banner"');
    expect(panelSource).toContain('if (!forceNextHydrateRef.current && dirtyRef.current)');

    // Issue #143 + #148 + #159: reaction trigger stays moved to LarkReactionTriggerPanel;
    // LarkAvatarPanel only embeds single-select ReactionEmojiPicker for arrival ack emoji (OnIt default)
    expect(panelSource).not.toContain('groupId="reaction-trigger-advanced"');
    expect(panelSource).not.toContain('<ReactionTriggerEmojiCard');
    expect(panelSource).toContain('testId="avatar-ack-reaction-emoji-picker"');
    expect(panelSource).not.toContain('随机贴表情');
    expect(panelSource).toContain('data-testid="avatar-reaction-moved-card"');
    expect(panelSource).toContain('data-testid="avatar-jump-lark-reaction-btn"');
    expect(panelSource).toContain('groupId="avatar-runtime-advanced"');

    // Issue #171: dynamic wake rule tabs + add/delete controls; NO General/Defaults inheritance tab or OverrideBadge
    expect(panelSource).toContain('data-testid="avatar-basic-settings-section"');
    expect(panelSource).toContain('data-testid="avatar-wake-command-tabs"');
    expect(panelSource).toContain('data-testid="wake-command-add-btn"');
    expect(panelSource).toContain('data-testid="wake-command-create-panel"');
    expect(panelSource).toContain('data-testid="wake-commands-empty-state"');
    expect(panelSource).not.toContain('wake-command-tab-general');
    expect(panelSource).not.toContain('另有 ${customWakeCommands.length}');

    expect(editorSource).toContain('data-testid="wake-command-delete-btn"');
    expect(editorSource).toContain('data-testid="wake-command-delete-confirm-btn"');
    expect(editorSource).toContain('data-testid="wake-command-label-input"');
    expect(editorSource).not.toContain('OverrideBadge');
    expect(editorSource).not.toContain('WAKE_COMMAND_INHERIT_SENTINEL');
    expect(editorSource).not.toContain('跟随默认');
    expect(editorSource).not.toContain('跟随全局默认');

    // Zero native <select> & zero <button title=
    expect(panelSource).not.toMatch(/<button[^>]*\btitle=/);
    expect(editorSource).not.toMatch(/<button[^>]*\btitle=/);
    expect(reactionPanelSource).not.toMatch(/<button[^>]*\btitle=/);
    expect(pipelinePanelSource).not.toMatch(/<button[^>]*\btitle=/);
    expect(panelSource).not.toMatch(/<select\b/);
    expect(editorSource).not.toMatch(/<select\b/);
    expect(reactionPanelSource).not.toMatch(/<select\b/);
    expect(pipelinePanelSource).not.toMatch(/<select\b/);

    // Check Part 2 panels also removed virtual default options
    const engineSource = readFileSync(join(dir, 'ExecutionEnginePanel.tsx'), 'utf8');
    expect(engineSource).not.toContain("L('跟随全局', 'Default')");
    expect(engineSource).toContain('agent-engine-toggle-');
  });
});

describe('lark avatar dynamic wake rule helpers (#171)', () => {
  it('creates custom prefix & @self rules with unique valid IDs and supports cloning from an existing rule', () => {
    const baseAi = createWakeCommandRule({
      kind: 'prefix',
      token: '/ai',
      existingCommands: [],
      fallbackAgentId: 'codex',
      fallbackWorkspace: '/workspace/demo'
    });
    expect(baseAi).toMatchObject({
      id: BUILTIN_WAKE_COMMAND_PREFIX_AI_ID,
      kind: 'prefix',
      token: '/ai',
      enabled: true,
      agentId: 'codex',
      workspace: '/workspace/demo',
      contextMessages: 10,
      messageRoute: 'avatar',
      sessionScope: 'thread',
      replyMode: 'direct',
      replyInTopic: true,
      replyForwardMode: 'final_only',
      replySignature: ''
    });

    const clonedAsk = createWakeCommandRule({
      kind: 'prefix',
      token: '/ask',
      label: '快捷问答',
      existingCommands: [baseAi],
      cloneFrom: { ...baseAi, agentId: 'claude', model: 'claude-sonnet-4-6', contextMessages: 4, replyMode: 'thread' },
      fallbackAgentId: 'codex'
    });
    expect(clonedAsk).toMatchObject({
      id: 'prefix-ask',
      kind: 'prefix',
      token: '/ask',
      label: '快捷问答',
      agentId: 'claude',
      model: 'claude-sonnet-4-6',
      contextMessages: 4,
      replyMode: 'thread'
    });

    // Collision-safe ID generation for non-ASCII or duplicate slugs
    expect(buildWakeCommandId('prefix', '/ask', ['prefix-ask'])).toBe('prefix-ask-2');
    expect(buildWakeCommandId('prefix', '/提问', [])).toBe('prefix-cmd');
    expect(buildWakeCommandId('mention', '@self', [])).toBe(BUILTIN_WAKE_COMMAND_MENTION_SELF_ID);
  });

  it('normalizes legacy rules cleanly and resolves sessionScope without virtual inherit option', () => {
    const normalized = normalizeWakeCommandForEditor(
      { id: 'prefix-ai', kind: 'prefix', token: '/ai', enabled: true },
      {
        agentId: 'codex',
        model: 'gpt-5.4',
        reasoningEffort: 'high',
        workspace: '/workspace/global',
        contextMessages: 15,
        contextScope: 'chat',
        replyMode: 'quote',
        replySignature: '—— 分身'
      }
    );
    expect(normalized).toMatchObject({
      agentId: 'codex',
      model: 'gpt-5.4',
      reasoningEffort: 'high',
      workspace: '/workspace/global',
      contextMessages: 15,
      contextScope: 'chat',
      replyMode: 'quote',
      replySignature: '—— 分身'
    });
    expect(resolveWakeCommandSessionScope(normalized)).toBe('chat');
    expect(resolveWakeCommandSessionScope({ contextScope: 'anchor' })).toBe('thread');
    expect(resolveWakeCommandSessionScope({ sessionScope: 'message', contextScope: 'anchor' })).toBe('message');
  });

  it('validates entire wakeCommands list for empty/invalid/duplicate prefixes and prepares clean save payload', () => {
    const validation = validateWakeCommandsList([
      { id: 'prefix-ai', kind: 'prefix', token: '/ai', enabled: true },
      { id: 'prefix-dup', kind: 'prefix', token: '/ai', enabled: true },
      { id: 'prefix-bad', kind: 'prefix', token: '@me', enabled: true }
    ], 'en-US');

    expect(validation.errorsById['prefix-ai']).toContain('conflicts');
    expect(validation.errorsById['prefix-dup']).toContain('conflicts');
    expect(validation.errorsById['prefix-bad']).toContain('@');
    expect(validation.firstError).toBeTruthy();

    const prepared = prepareWakeCommandsForSave([
      { id: 'prefix-ask', kind: 'prefix', token: ' /ask ', label: '  Quick  ', enabled: true, model: ' gpt-5.4 ', replySignature: '  -- Bot  ' }
    ]);
    expect(prepared).toEqual([
      { id: 'prefix-ask', kind: 'prefix', token: '/ask', label: 'Quick', enabled: true, model: 'gpt-5.4', replySignature: '-- Bot' }
    ]);
  });

  it('validates prefix token and keeps en-US labels and 3-option sessionScope completely free of CJK', () => {
    const CJK_RE = /[\u4e00-\u9fff]/;
    expect(validateWakeCommandPrefixToken('', [], 'en-US').ok).toBe(false);
    expect(validateWakeCommandPrefixToken('/a b', [], 'en-US').ok).toBe(false);
    expect(validateWakeCommandPrefixToken('@me', [], 'en-US').ok).toBe(false);
    expect(validateWakeCommandPrefixToken('/ask', [{ id: 'prefix-ask', kind: 'prefix', token: '/ask', enabled: true }], 'en-US').ok).toBe(false);
    expect(validateWakeCommandPrefixToken('/ai', [], 'en-US')).toEqual({ ok: true, value: '/ai' });

    const enScopeOpts = getLarkAvatarWakeSessionScopeOptions('en-US');
    expect(enScopeOpts.map(o => o.value)).toEqual(['chat', 'thread', 'message']);
    for (const opt of enScopeOpts) {
      expect(CJK_RE.test(`${opt.label} ${opt.hint}`)).toBe(false);
    }

    expect(formatWakeCommandTabLabel({ kind: 'mention', token: '@self' }, 'zh-CN')).toBe('@我');
    expect(formatWakeCommandTabLabel({ kind: 'mention', token: '@self' }, 'en-US')).toBe('@Me');
    expect(formatWakeCommandTabLabel({ kind: 'prefix', token: '/ask', label: 'Quick Q&A' }, 'en-US')).toBe('Quick Q&A');

    const enSummary = formatWakeCommandEffectiveSummary(
      { id: 'mention-self', kind: 'mention', token: '@self', enabled: true, agentId: 'codex', sessionScope: 'thread', replyMode: 'thread' },
      { agentName: 'Codex', defaultModelName: 'gpt-5.4', locale: 'en-US' }
    );
    expect(enSummary).toContain('gpt-5.4');
    expect(CJK_RE.test(enSummary), `en-US summary leaked CJK: ${enSummary}`).toBe(false);
  });
});
