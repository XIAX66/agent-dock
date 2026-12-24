import { describe, expect, it } from 'vitest';
import { defaultLarkGroupToolsAllowSend, defaultLarkGroupToolsEnabled } from '@agent-dock/agent-dock-shared';
import type { LarkBotConfig } from './api';
import {
  DEFAULT_LARK_AUTH_FORM,
  DEFAULT_LARK_SUPERAGENT,
  DEFAULT_LARK_TURN_SYNC,
  DEFAULT_NEW_LARK_BOT_FORM,
  buildLarkAuthPayload,
  canSaveHardGate,
  canToggleHardGate,
  formatLarkGroupToolsMigrationNotice,
  hydrateLarkAuthForm,
  isLarkAuthFormReady,
  normalizeLarkAckEmojiForm,
  normalizeLarkGroupMainReplyMode,
  normalizeLarkSuperagentForm,
  normalizeLarkTurnSyncForm,
  parseExecArgsLines,
  resolveReasoningEffort,
  withSavedOption,
  type HardGateFormState
} from './lark-config-form';
import { summarizeLarkTurnSync } from './LarkTurnSyncControls';

const state = (overrides: Partial<HardGateFormState> = {}): HardGateFormState => ({
  enabled: false,
  persisted: false,
  agentSelectionSaved: true,
  hookInstalled: false,
  ...overrides
});

describe('hard gate form state', () => {
  it('does not block unrelated saves when a persisted hook is no longer installed', () => {
    const missingPersistedHook = state({ enabled: true, persisted: true });

    expect(canSaveHardGate(missingPersistedHook)).toBe(true);
    expect(canToggleHardGate(missingPersistedHook)).toBe(true);
  });

  it('allows an enabled hard gate to be turned off even when its hook is missing', () => {
    expect(canToggleHardGate(state({ enabled: true }))).toBe(true);
    expect(canSaveHardGate(state({ enabled: false, persisted: true }))).toBe(true);
  });

  it('requires an installed hook before enabling a new hard gate', () => {
    expect(canToggleHardGate(state())).toBe(false);
    expect(canSaveHardGate(state({ enabled: true }))).toBe(false);
    expect(canToggleHardGate(state({ hookInstalled: true }))).toBe(true);
    expect(canSaveHardGate(state({ enabled: true, hookInstalled: true }))).toBe(true);
  });

  it('does not carry a persisted hard gate across an unsaved Agent selection', () => {
    expect(canSaveHardGate(state({ enabled: true, persisted: true, agentSelectionSaved: false }))).toBe(false);
  });
});

describe('reasoning effort resolution', () => {
  const options = { reasoningEfforts: [{ id: 'low' }, { id: 'high' }] };

  it('keeps a selection that the current Agent still offers', () => {
    expect(resolveReasoningEffort('high', options, false)).toBe('high');
  });

  it('falls back to the Agent default once the selection disappears', () => {
    // 换 Agent 后旧强度不在新列表里，必须回落，否则会把非法值提交上去。
    expect(resolveReasoningEffort('max', options, false)).toBe('');
  });

  it('keeps the selection while options are still loading', () => {
    // 请求途中列表为空，此时清空会把用户刚选的值抹掉。
    expect(resolveReasoningEffort('high', options, true)).toBe('high');
    expect(resolveReasoningEffort('high', undefined, false)).toBe('high');
  });

  it('leaves the empty default alone', () => {
    expect(resolveReasoningEffort('', options, false)).toBe('');
  });
});

it('preserves saved model and effort values when discovery returns no choices', () => {
  expect(resolveReasoningEffort('high', { reasoningEfforts: [] }, false)).toBe('high');
  expect(withSavedOption([], 'model-a')).toEqual([{ id: 'model-a', name: 'model-a（已保存）' }]);
  expect(withSavedOption([{ id: 'model-a', name: 'Model A' }], 'model-a')).toHaveLength(1);
});

describe('Lark turnSync form defaults and summary', () => {
  it('defaults to supervision + web + schedule ON, maintenance OFF, filterSilentSchedule ON', () => {
    expect(DEFAULT_LARK_TURN_SYNC).toEqual({
      enabled: true,
      sources: { supervision: true, web: true, schedule: true, maintenance: false },
      filterSilentSchedule: true
    });
    expect(normalizeLarkTurnSyncForm(undefined)).toEqual(DEFAULT_LARK_TURN_SYNC);
    expect(normalizeLarkTurnSyncForm({ sources: { maintenance: true, web: false } })).toEqual({
      enabled: true,
      sources: { supervision: true, web: false, schedule: true, maintenance: true },
      filterSilentSchedule: true
    });
  });

  it('summarizes active turn sync sources clearly', () => {
    expect(summarizeLarkTurnSync(DEFAULT_LARK_TURN_SYNC)).toBe('已开启（小猫督办 / 网页同步 / 定时任务）');
    expect(summarizeLarkTurnSync({ ...DEFAULT_LARK_TURN_SYNC, enabled: false })).toBe('已关闭');
  });
});

describe('Lark authMode & ClientAssertion form contract', () => {
  const legacyBot = {
    configured: true,
    appId: 'cli_legacy',
    name: 'Legacy Bot',
    tabLabel: 'Legacy Bot',
    setupComplete: true,
    preInjectPrompt: '',
    listening: true,
    activeListening: true,
    groupToolsEnabled: false,
    groupToolsAllowSend: false,
    groupSessionScope: 'chat',
    pushIntervalMs: 1000,
    hideTraceOnComplete: true,
    quietReply: false,
    turnSync: DEFAULT_LARK_TURN_SYNC,
    allowedUsers: [],
    allowedEmails: [],
    allowedBots: [],
    peerBotsAllowed: true,
    highRiskAllowedUsers: [],
    highRiskAllowedEmails: [],
    highRiskPattern: '',
    gateEnabled: false,
    softGateEnabled: false,
    hardGateEnabled: false,
    hookTrustConfirmed: false
  } satisfies LarkBotConfig;

  it('hydrates legacy app_secret bot without authMode field as app_secret and keeps it ready with blank secret', () => {
    const form = hydrateLarkAuthForm(legacyBot);
    expect(form.authMode).toBe('app_secret');
    expect(isLarkAuthFormReady(form, 'cli_legacy', legacyBot)).toBe(true);
    expect(buildLarkAuthPayload(form, 'cli_legacy', legacyBot)).toEqual({
      originalAppId: 'cli_legacy',
      appId: 'cli_legacy',
      authMode: 'app_secret'
    });
  });

  it('defaults reactionResponseEnabled, ackReactionEnabled, ackReactionEmoji=OnIt and showQueuedCard on new Lark bot form (#114)', () => {
    expect(DEFAULT_NEW_LARK_BOT_FORM.reactionResponseEnabled).toBe(true);
    expect(DEFAULT_NEW_LARK_BOT_FORM.ackReactionEnabled).toBe(true);
    expect(DEFAULT_NEW_LARK_BOT_FORM.ackReactionEmoji).toBe('OnIt');
    expect(DEFAULT_NEW_LARK_BOT_FORM.showQueuedCard).toBe(true);
    expect(normalizeLarkAckEmojiForm('onit')).toBe('OnIt');
    expect(normalizeLarkAckEmojiForm('Typing')).toBe('Typing');
    expect(normalizeLarkAckEmojiForm('')).toBe('OnIt');
    expect(normalizeLarkAckEmojiForm(undefined)).toBe('OnIt');
  });

  it('defaults groupMainReplyMode to direct and normalizes unknown values safely (#165)', () => {
    expect(DEFAULT_NEW_LARK_BOT_FORM.groupMainReplyMode).toBe('direct');
    expect(normalizeLarkGroupMainReplyMode('thread')).toBe('thread');
    expect(normalizeLarkGroupMainReplyMode('direct')).toBe('direct');
    expect(normalizeLarkGroupMainReplyMode(undefined)).toBe('direct');
    expect(normalizeLarkGroupMainReplyMode('topic')).toBe('direct');
  });

  it('supports switching a legacy bot to client_assertion (private_key path) and clearing legacy appSecret', () => {
    const form = {
      ...hydrateLarkAuthForm(legacyBot),
      authMode: 'client_assertion' as const,
      assertionProviderType: 'private_key' as const,
      privateKeySource: 'path' as const,
      privateKeyPath: '/etc/lark/bot.pem',
      keyId: 'kid_1',
      algorithm: 'ES256' as const,
      ttlSeconds: 150,
      clearAppSecret: true,
      domain: 'https://open.larksuite.com'
    };
    expect(isLarkAuthFormReady(form, 'cli_legacy', legacyBot)).toBe(true);
    expect(buildLarkAuthPayload(form, 'cli_legacy', legacyBot)).toEqual({
      originalAppId: 'cli_legacy',
      appId: 'cli_legacy',
      authMode: 'client_assertion',
      clearAppSecret: true,
      clientAssertion: {
        type: 'private_key',
        privateKeyPath: '/etc/lark/bot.pem',
        privateKeyPem: '',
        keyId: 'kid_1',
        algorithm: 'ES256',
        ttlSeconds: 150
      },
      domain: 'https://open.larksuite.com'
    });
  });

  it('hydrates saved inline-PEM bot and keeps it ready without re-entering privateKeyPem', () => {
    const savedInlineBot: LarkBotConfig = {
      ...legacyBot,
      appId: 'cli_inline',
      authMode: 'client_assertion',
      hasAppSecret: false,
      clientAssertion: { type: 'private_key', hasPrivateKeyPem: true, keyId: 'kid_saved', ttlSeconds: 90 },
      domain: 'https://open.feishu.cn'
    };
    const form = hydrateLarkAuthForm(savedInlineBot);
    expect(form.authMode).toBe('client_assertion');
    expect(form.privateKeySource).toBe('pem');
    expect(form.privateKeyPem).toBe('');
    expect(isLarkAuthFormReady(form, 'cli_inline', savedInlineBot)).toBe(true);

    // Clearing domain sends null so backend deletes override
    const payload = buildLarkAuthPayload({ ...form, domain: '' }, 'cli_inline', savedInlineBot);
    expect(payload).toEqual({
      originalAppId: 'cli_inline',
      appId: 'cli_inline',
      authMode: 'client_assertion',
      clientAssertion: {
        type: 'private_key',
        privateKeyPath: '',
        keyId: 'kid_saved',
        algorithm: null,
        ttlSeconds: 90
      },
      domain: null
    });
  });

  it('builds exec provider payload with line-split args array', () => {
    expect(parseExecArgsLines(' --flag \n\n value \r\n')).toEqual(['--flag', 'value']);
    const form = {
      ...DEFAULT_LARK_AUTH_FORM,
      authMode: 'client_assertion' as const,
      assertionProviderType: 'exec' as const,
      execCommand: '/usr/local/bin/lark-assertion',
      execArgsText: '--env\nprod\n',
      execTimeoutMs: 8000
    };
    expect(isLarkAuthFormReady(form, 'cli_exec', undefined)).toBe(true);
    expect(buildLarkAuthPayload(form, 'cli_exec', undefined)).toEqual({
      appId: 'cli_exec',
      authMode: 'client_assertion',
      clientAssertion: {
        type: 'exec',
        command: '/usr/local/bin/lark-assertion',
        args: ['--env', 'prod'],
        timeoutMs: 8000
      }
    });
  });

  it('normalizes Lark SuperAgent form config with safe defaults', () => {
    expect(DEFAULT_NEW_LARK_BOT_FORM.superagent).toEqual(DEFAULT_LARK_SUPERAGENT);
    expect(normalizeLarkSuperagentForm(undefined)).toEqual({
      defaultMode: 'off',
      deliveryFormat: 'inherit',
      orchestratorReplyMode: 'all',
      subtaskVisibility: 'silent',
      threadCollapse: false
    });
    expect(normalizeLarkSuperagentForm({
      defaultMode: 'on',
      deliveryFormat: 'agent_text',
      orchestratorReplyMode: 'final_only',
      subtaskVisibility: 'milestones',
      threadCollapse: true
    })).toEqual({
      defaultMode: 'on',
      deliveryFormat: 'agent_text',
      orchestratorReplyMode: 'final_only',
      subtaskVisibility: 'milestones',
      threadCollapse: true
    });
  });

  it('aligns frontend group-tools defaults with shared backend constants (#145)', () => {
    expect(DEFAULT_NEW_LARK_BOT_FORM.groupToolsEnabled).toBe(defaultLarkGroupToolsEnabled);
    expect(DEFAULT_NEW_LARK_BOT_FORM.groupToolsAllowSend).toBe(defaultLarkGroupToolsAllowSend);
    expect(DEFAULT_NEW_LARK_BOT_FORM.groupToolsEnabled).toBe(true);
    expect(DEFAULT_NEW_LARK_BOT_FORM.groupToolsAllowSend).toBe(true);
  });

  it('formats group-tools migration notice with benefits and allowlist guarantee in zh and en without CJK leak (#145)', () => {
    const notice = { migratedAppIds: ['cli_a', 'cli_b'], migratedNames: ['研发助手', '运维助手'] };
    const zh = formatLarkGroupToolsMigrationNotice(notice, 'zh-CN');
    expect(zh).toContain('Agent 群协作工具');
    expect(zh).toContain('研发助手');
    expect(zh).toContain('读取群内最新消息');
    expect(zh).toContain('白名单');

    const en = formatLarkGroupToolsMigrationNotice(notice, 'en-US');
    expect(en).toContain('Group Collaboration Tools');
    expect(en).toContain('incremental group messages');
    expect(en).toContain('Allowlists');
    expect(/[\u4e00-\u9fff]/.test(en.replace(/研发助手|运维助手/g, ''))).toBe(false);
  });
});
