import { describe, expect, it } from 'vitest';
import {
  BUILTIN_WAKE_COMMAND_MENTION_SELF_ID,
  BUILTIN_WAKE_COMMAND_PREFIX_AI_ID,
  WAKE_COMMANDS_SCHEMA_VERSION,
  type LarkAvatarConfig,
  type LarkAvatarWakeCommand
} from './types.js';
import {
  buildAvatarSessionSourceId,
  defaultWakeCommands,
  extractPrimaryTriggerPrefix,
  matchWakeCommand,
  needsWakeCommandsMigration,
  normalizeWakeCommandsForRead,
  parseWakeCommandsForSave,
  resolveEffectiveWakeConfig,
  syncPrimaryPrefixToken
} from './wake-commands.js';

function makeBaseConfig(overrides: Partial<LarkAvatarConfig> = {}): LarkAvatarConfig {
  return {
    region: 'feishu',
    triggerPrefix: '/ai',
    contextMessages: 10,
    contextScope: 'anchor',
    replyInTopic: true,
    replyMode: 'direct',
    replyForwardMode: 'final_only',
    emojiReactions: false,
    messageRoute: 'avatar',
    reactionTriggerEnabled: false,
    reactionTriggerEmoji: '',
    reactionTriggerEmojis: [],
    reactionTriggerRoute: 'main',
    reactionTriggerIgnoreBots: true,
    reactionTriggerBotAppIds: [],
    reactionTriggerTargetScope: 'all_messages',
    reactionTriggerDirected: true,
    reactionTriggerMultiBotMode: 'ask',
    reactionSessionScope: 'chat',
    reactionReplyEnabled: false,
    reactionReplyMode: 'reply',
    replySignature: '—— 全局分身',
    agentTimeoutSeconds: 7_200,
    listening: true,
    listenChats: [],
    inboxMaxItems: 60,
    inboxCleanupWarnThreshold: 200,
    allowedSenders: [],
    agentId: 'codex',
    model: 'gpt-5.4',
    reasoningEffort: 'high',
    workspace: '/workspace/default',
    wakeCommandsVersion: WAKE_COMMANDS_SCHEMA_VERSION,
    wakeCommands: defaultWakeCommands('/ai'),
    ...overrides
  };
}

describe('lark-avatar wake-commands normalization, validation, merge & matching (#167)', () => {
  it('migrates legacy flat config to built-in /ai + @self with empty overrides', () => {
    const cmds = normalizeWakeCommandsForRead(undefined, '!bot');
    expect(cmds).toEqual([
      { id: BUILTIN_WAKE_COMMAND_PREFIX_AI_ID, kind: 'prefix', token: '!bot', enabled: true },
      { id: BUILTIN_WAKE_COMMAND_MENTION_SELF_ID, kind: 'mention', token: '@self', enabled: true }
    ]);
    expect(needsWakeCommandsMigration({ triggerPrefix: '/ai' })).toBe(true);
    expect(needsWakeCommandsMigration({ wakeCommandsVersion: 1, wakeCommands: cmds })).toBe(false);
  });

  it('deduplicates corrupt/duplicate persisted entries while preserving custom prefix commands', () => {
    const cmds = normalizeWakeCommandsForRead([
      { id: 'prefix-ai', kind: 'prefix', token: '/ai', enabled: true, contextMessages: 99 },
      { id: 'prefix-ai', kind: 'prefix', token: '/dup-id', enabled: false },
      { id: 'prefix-dup-token', kind: 'prefix', token: '/ai', enabled: true },
      { id: 'prefix-ask', kind: 'prefix', token: '/ask', enabled: true, model: 'claude-haiku-4-5', contextMessages: 0 },
      { id: 'mention-self', kind: 'mention', token: '@anything', enabled: false },
      { id: 'mention-extra', kind: 'mention', token: '@self', enabled: true }
    ], '/ai');

    expect(cmds).toEqual([
      { id: 'prefix-ai', kind: 'prefix', token: '/ai', enabled: true, contextMessages: 50 },
      { id: 'prefix-ask', kind: 'prefix', token: '/ask', enabled: true, model: 'claude-haiku-4-5', contextMessages: 1 },
      { id: 'mention-self', kind: 'mention', token: '@self', enabled: false }
    ]);
  });

  it('strictly validates wakeCommands on save and allows null to clear overrides', () => {
    const saved = parseWakeCommandsForSave([
      {
        id: 'prefix-ai',
        kind: 'prefix',
        token: ' /code ',
        enabled: true,
        agentId: 'codex',
        model: null,
        contextMessages: 20,
        messageRoute: 'main',
        replySignature: ''
      },
      {
        id: 'mention-self',
        kind: 'mention',
        token: '@ignored',
        enabled: true,
        agentId: 'claude',
        model: 'claude-sonnet-4-6',
        sessionScope: 'thread',
        replyMode: 'thread'
      },
      {
        id: 'prefix-ask',
        kind: 'prefix',
        token: '/ask',
        enabled: true,
        contextMessages: 3,
        replyForwardMode: 'all'
      }
    ], undefined, '/ai');

    expect(saved).toEqual([
      {
        id: 'prefix-ai',
        kind: 'prefix',
        token: '/code',
        enabled: true,
        agentId: 'codex',
        contextMessages: 20,
        messageRoute: 'main',
        replySignature: ''
      },
      {
        id: 'mention-self',
        kind: 'mention',
        token: '@self',
        enabled: true,
        agentId: 'claude',
        model: 'claude-sonnet-4-6',
        sessionScope: 'thread',
        replyMode: 'thread'
      },
      {
        id: 'prefix-ask',
        kind: 'prefix',
        token: '/ask',
        enabled: true,
        contextMessages: 3,
        replyForwardMode: 'all'
      }
    ]);
    expect(extractPrimaryTriggerPrefix(saved)).toBe('/code');

    // Invalid payloads throw 400 INVALID_WAKE_COMMANDS
    expect(() => parseWakeCommandsForSave('bad', undefined, '/ai')).toThrow(/数组/);
    expect(() => parseWakeCommandsForSave([{ id: 'prefix-ai', kind: 'prefix', token: '/a b', enabled: true }], undefined, '/ai')).toThrow(/空格/);
    expect(() => parseWakeCommandsForSave([{ id: 'prefix-ai', kind: 'prefix', token: '@me', enabled: true }], undefined, '/ai')).toThrow(/@/);
    expect(() => parseWakeCommandsForSave([
      { id: 'prefix-ai', kind: 'prefix', token: '/ai', enabled: true },
      { id: 'prefix-2', kind: 'prefix', token: '/ai', enabled: true }
    ], undefined, '/ai')).toThrow(/重复/);
    expect(() => parseWakeCommandsForSave([
      { id: 'mention-self', kind: 'mention', token: '@self', enabled: true },
      { id: 'mention-2', kind: 'mention', token: '@self', enabled: true }
    ], undefined, '/ai')).toThrow(/@提及/);
    expect(() => parseWakeCommandsForSave([
      { id: 'prefix-ai', kind: 'prefix', token: '/ai', enabled: true, contextMessages: 99 }
    ], undefined, '/ai')).toThrow(/contextMessages/);
    expect(() => parseWakeCommandsForSave([
      { id: 'prefix-ai', kind: 'prefix', token: '/ai', enabled: true, sessionScope: 'bad' }
    ], undefined, '/ai')).toThrow(/sessionScope/);
  });

  it('syncs flat triggerPrefix into prefix-ai and rejects collision with custom commands', () => {
    const existing: LarkAvatarWakeCommand[] = [
      { id: 'prefix-ai', kind: 'prefix', token: '/ai', enabled: true, model: 'gpt-5.4' },
      { id: 'mention-self', kind: 'mention', token: '@self', enabled: true, replyMode: 'thread' },
      { id: 'prefix-ask', kind: 'prefix', token: '/ask', enabled: true }
    ];
    const synced = syncPrimaryPrefixToken(existing, '/bot');
    expect(synced[0]).toMatchObject({ id: 'prefix-ai', token: '/bot', model: 'gpt-5.4' });
    expect(synced[1]).toMatchObject({ id: 'mention-self', replyMode: 'thread' });
    expect(() => syncPrimaryPrefixToken(existing, '/ask')).toThrow(/已被其他唤醒指令/);
  });

  it('merges global defaults with per-command overrides and prevents cross-agent model leakage', () => {
    const cfg = makeBaseConfig();

    // No overrides -> identical to global defaults
    const inherited = resolveEffectiveWakeConfig(cfg, {
      id: 'prefix-ai',
      kind: 'prefix',
      token: '/ai',
      enabled: true
    });
    expect(inherited).toMatchObject({
      wakeCommandId: 'prefix-ai',
      agentId: 'codex',
      model: 'gpt-5.4',
      reasoningEffort: 'high',
      workspace: '/workspace/default',
      agentTimeoutSeconds: 7_200,
      contextMessages: 10,
      contextScope: 'anchor',
      messageRoute: 'avatar',
      replyMode: 'direct',
      replyInTopic: true,
      replyForwardMode: 'final_only',
      replySignature: '—— 全局分身'
    });
    expect(inherited.sessionScope).toBeUndefined();

    // Different agent WITHOUT model/reasoningEffort -> does NOT inherit codex's gpt-5.4 / high!
    const switchedAgent = resolveEffectiveWakeConfig(cfg, {
      id: 'mention-self',
      kind: 'mention',
      token: '@self',
      enabled: true,
      agentId: 'claude',
      contextMessages: 3,
      replyMode: 'thread',
      replySignature: ''
    });
    expect(switchedAgent).toMatchObject({
      wakeCommandId: 'mention-self',
      agentId: 'claude',
      model: '',
      reasoningEffort: '',
      workspace: '/workspace/default',
      contextMessages: 3,
      replyMode: 'thread',
      replySignature: ''
    });

    // Same agent with model override -> keeps global reasoningEffort
    const sameAgentModel = resolveEffectiveWakeConfig(cfg, {
      id: 'mention-self',
      kind: 'mention',
      token: '@self',
      enabled: true,
      model: 'gpt-5-mini'
    });
    expect(sameAgentModel).toMatchObject({
      agentId: 'codex',
      model: 'gpt-5-mini',
      reasoningEffort: 'high'
    });
  });

  it('matches deterministically with priority: longest prefix > shorter prefix > @mention, respecting enabled & boundaries', () => {
    const commands: LarkAvatarWakeCommand[] = [
      { id: 'prefix-ai', kind: 'prefix', token: '/ai', enabled: true },
      { id: 'prefix-ai-fast', kind: 'prefix', token: '/ai-fast', enabled: true },
      { id: 'prefix-ask', kind: 'prefix', token: '/ask', enabled: false },
      { id: 'mention-self', kind: 'mention', token: '@self', enabled: true }
    ];

    // Longest prefix wins over shorter prefix
    expect(matchWakeCommand(
      { content: '/ai-fast 帮我查日志', atMe: true, atUserIds: ['42'] },
      commands,
      '42',
      '张三'
    )).toMatchObject({
      command: { id: 'prefix-ai-fast' },
      prompt: '帮我查日志',
      matchedBy: 'prefix'
    });

    // Prefix beats @mention even when atMe is true
    expect(matchWakeCommand(
      { content: '/ai @张三 总结讨论', atMe: true, atUserIds: ['42'] },
      commands,
      '42',
      '张三'
    )).toMatchObject({
      command: { id: 'prefix-ai' },
      prompt: '@张三 总结讨论',
      matchedBy: 'prefix'
    });

    // Word boundary: /ai does NOT swallow /ai-other or /ai2
    expect(matchWakeCommand(
      { content: '/ai-other 测试', atMe: false, atUserIds: [] },
      commands,
      '42',
      '张三'
    )).toBeUndefined();
    expect(matchWakeCommand(
      { content: '/ai2 测试', atMe: false, atUserIds: [] },
      commands,
      '42',
      '张三'
    )).toBeUndefined();
    // Punctuation boundary after prefix still works
    expect(matchWakeCommand(
      { content: '/ai：帮我看下', atMe: false, atUserIds: [] },
      commands,
      '42',
      '张三'
    )).toMatchObject({
      command: { id: 'prefix-ai' },
      prompt: '帮我看下'
    });

    // Disabled prefix command does not trigger
    expect(matchWakeCommand(
      { content: '/ask 问题', atMe: false, atUserIds: [] },
      commands,
      '42',
      '张三'
    )).toBeUndefined();

    // @mention triggers only when atMe or atUserIds matches selfId
    expect(matchWakeCommand(
      { content: '@张三：简短回答', atMe: true, atUserIds: ['42'] },
      commands,
      '42',
      '张三'
    )).toMatchObject({
      command: { id: 'mention-self' },
      prompt: '简短回答',
      matchedBy: 'mention'
    });
    expect(matchWakeCommand(
      { content: '@李四 帮我看下', atMe: false, atUserIds: ['99'] },
      commands,
      '42',
      '张三'
    )).toBeUndefined();

    // Disabled @mention does not trigger
    const mentionDisabled = commands.map(c => c.id === 'mention-self' ? { ...c, enabled: false } : c);
    expect(matchWakeCommand(
      { content: '@张三 简短回答', atMe: true, atUserIds: ['42'] },
      mentionDisabled,
      '42',
      '张三'
    )).toBeUndefined();
  });

  it('preserves legacy sessionSourceId when sessionScope is unset and isolates per wakeCommand when set', () => {
    const legacyAi = buildAvatarSessionSourceId({
      chatId: 'oc_group',
      threadKey: 'lark:oc_group:omt_1',
      messageId: 'om_1',
      agentId: 'codex',
      cwd: '/work',
      model: 'gpt-5',
      reasoningEffort: '',
      contextScope: 'anchor',
      wakeCommandId: 'prefix-ai'
    });
    const legacyMention = buildAvatarSessionSourceId({
      chatId: 'oc_group',
      threadKey: 'lark:oc_group:omt_1',
      messageId: 'om_2',
      agentId: 'codex',
      cwd: '/work',
      model: 'gpt-5',
      reasoningEffort: '',
      contextScope: 'anchor',
      wakeCommandId: 'mention-self'
    });
    // Without explicit sessionScope, same model/agent shares exact legacy sessionSourceId
    expect(legacyAi).toBe(legacyMention);
    expect(legacyAi.startsWith('lark:oc_group:omt_1#')).toBe(true);

    // With explicit sessionScope='thread', /ai and @me are isolated from each other
    const threadAi = buildAvatarSessionSourceId({
      chatId: 'oc_group',
      threadKey: 'lark:oc_group:omt_1',
      messageId: 'om_1',
      agentId: 'codex',
      cwd: '/work',
      model: 'gpt-5',
      reasoningEffort: '',
      contextScope: 'anchor',
      sessionScope: 'thread',
      wakeCommandId: 'prefix-ai'
    });
    const threadMention = buildAvatarSessionSourceId({
      chatId: 'oc_group',
      threadKey: 'lark:oc_group:omt_1',
      messageId: 'om_2',
      agentId: 'codex',
      cwd: '/work',
      model: 'gpt-5',
      reasoningEffort: '',
      contextScope: 'anchor',
      sessionScope: 'thread',
      wakeCommandId: 'mention-self'
    });
    expect(threadAi).not.toBe(threadMention);
    expect(threadAi).not.toBe(legacyAi);

    // With sessionScope='message', every message gets its own isolated session
    const msg1 = buildAvatarSessionSourceId({
      chatId: 'oc_group',
      threadKey: 'lark:oc_group',
      messageId: 'om_1',
      agentId: 'codex',
      cwd: '/work',
      model: 'gpt-5',
      reasoningEffort: '',
      contextScope: 'anchor',
      sessionScope: 'message',
      wakeCommandId: 'mention-self'
    });
    const msg2 = buildAvatarSessionSourceId({
      chatId: 'oc_group',
      threadKey: 'lark:oc_group',
      messageId: 'om_2',
      agentId: 'codex',
      cwd: '/work',
      model: 'gpt-5',
      reasoningEffort: '',
      contextScope: 'anchor',
      sessionScope: 'message',
      wakeCommandId: 'mention-self'
    });
    expect(msg1).not.toBe(msg2);
    expect(msg1.startsWith('lark:oc_group:msg:om_1#')).toBe(true);
    expect(msg2.startsWith('lark:oc_group:msg:om_2#')).toBe(true);
  });
});
