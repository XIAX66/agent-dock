import { describe, expect, it } from 'vitest';
import type {
  Agent,
  ExecutionEngineOverview,
  LarkAvatarConfigRecord,
  LarkBotConfig,
  NotificationServerConfig
} from '../api';
import { DEFAULT_LARK_TURN_SYNC } from '../lark-config-form';
import { DEFAULT_SERVER_NOTIFICATION_CONFIG } from '../notifications-local';
import { evaluateSettingsHealth } from './settings-health';

function makeAgent(overrides: Partial<Agent> = {}): Agent {
  return {
    id: 'claude',
    name: 'Claude Code',
    command: 'claude',
    args: [],
    protocol: 'acp',
    env: {},
    permissionMode: 'ask',
    timeout: 600,
    capabilities: { pause: true, resume: true },
    builtin: true,
    disabled: false,
    ...overrides
  };
}

function makeBot(overrides: Partial<LarkBotConfig> = {}): LarkBotConfig {
  return {
    configured: true,
    appId: 'cli_bot_1',
    name: '研发助手',
    tabLabel: '研发助手',
    setupComplete: true,
    preInjectPrompt: '',
    listening: true,
    activeListening: true,
    groupToolsEnabled: false,
    groupToolsAllowSend: false,
    groupSessionScope: 'chat',
    pushIntervalMs: 1500,
    hideTraceOnComplete: false,
    quietReply: false,
    turnSync: DEFAULT_LARK_TURN_SYNC,
    allowedUsers: [],
    allowedEmails: [],
    allowedBots: [],
    peerBotsAllowed: false,
    highRiskAllowedUsers: [],
    highRiskAllowedEmails: [],
    highRiskPattern: '',
    gateEnabled: false,
    softGateEnabled: false,
    hardGateEnabled: false,
    hookTrustConfirmed: false,
    ...overrides
  };
}

function makeAvatarConfig(
  overrides: Partial<LarkAvatarConfigRecord['config']> = {}
): LarkAvatarConfigRecord {
  return {
    id: 'avatar_1',
    state: 'connected',
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-01T00:00:00Z',
    config: {
      region: 'feishu',
      triggerPrefix: '',
      contextMessages: 8,
      contextScope: 'anchor',
      replyInTopic: false,
      replyMode: 'direct',
      replyForwardMode: 'final_only',
      emojiReactions: false,
      messageRoute: 'avatar',
      reactionTriggerEnabled: false,
      reactionTriggerEmoji: 'OK',
      reactionTriggerRoute: 'independent',
      reactionTriggerIgnoreBots: true,
      reactionReplyEnabled: true,
      reactionReplyMode: 'reply',
      replySignature: '',
      agentTimeoutSeconds: 180,
      listening: true,
      listenChats: [],
      allowedSenders: [],
      agentId: 'claude',
      model: '',
      reasoningEffort: '',
      workspace: '',
      ...overrides
    }
  };
}

function makeEngineOverview(
  defaultEngine: 'acpx' | 'herder',
  binaryFound: boolean
): Pick<ExecutionEngineOverview, 'settings' | 'herderStatus'> {
  return {
    settings: {
      defaultEngine,
      herder: {
        socketPath: '',
        sessionName: '',
        binaryPath: 'herdr',
        enableTranscriptSidecar: true,
        autoStartServer: true
      }
    },
    herderStatus: {
      checkedAt: '2026-01-01T00:00:00Z',
      binaryPath: 'herdr',
      binarySource: binaryFound ? 'managed' : 'none',
      managedBinaryPath: '/tmp/herdr',
      canAutoInstall: true,
      binaryFound,
      socketPath: '/tmp/herdr.sock',
      isolationMode: 'shared',
      socketExists: binaryFound,
      reachable: binaryFound
    }
  };
}

function makeNotif(patch: Partial<NotificationServerConfig> = {}): { config: NotificationServerConfig } {
  return {
    config: {
      ...DEFAULT_SERVER_NOTIFICATION_CONFIG,
      ...patch,
      lark: {
        ...DEFAULT_SERVER_NOTIFICATION_CONFIG.lark,
        ...(patch.lark ?? {})
      }
    }
  };
}

describe('evaluateSettingsHealth (CHK-01 ~ CHK-08)', () => {
  it('returns healthy status with 8/8 checks passed when all prerequisites are satisfied', () => {
    const report = evaluateSettingsHealth({
      agents: [makeAgent()],
      larkConfig: { bots: [makeBot()], listeningDisabled: false },
      larkAvatarConfig: makeAvatarConfig({
        messageRoute: 'main',
        reactionTriggerEnabled: true,
        reactionTriggerRoute: 'main',
        reactionReplyEnabled: true
      }),
      mainSessionId: 'ses_main',
      engineOverview: makeEngineOverview('acpx', false),
      llm: { configured: true, model: 'gpt-5-mini' },
      notifications: makeNotif({
        enabled: true,
        lark: { ...DEFAULT_SERVER_NOTIFICATION_CONFIG.lark, enabled: true, mode: 'chat', fallbackReceiveId: 'oc_123' }
      }),
      locale: 'zh-CN'
    });

    expect(report.status).toBe('healthy');
    expect(report.issues).toEqual([]);
    expect(report.passedCount).toBe(8);
    expect(report.totalCount).toBe(8);
  });

  it('detects all 4 blocker checks (CHK-01 ~ CHK-04) with exact deep-link or adopt actions', () => {
    const report = evaluateSettingsHealth({
      agents: [makeAgent({ disabled: true })],
      larkConfig: { bots: [], listeningDisabled: false },
      larkAvatarConfig: makeAvatarConfig({
        messageRoute: 'main',
        reactionTriggerEnabled: true,
        reactionTriggerRoute: 'main',
        reactionReplyEnabled: true
      }),
      mainSessionId: null,
      engineOverview: makeEngineOverview('herder', false),
      llm: { configured: true },
      notifications: makeNotif(),
      locale: 'zh-CN'
    });

    expect(report.status).toBe('blocker');
    expect(report.blockers.map(b => b.id)).toEqual(['CHK-01', 'CHK-02', 'CHK-03', 'CHK-04']);

    const chk01 = report.blockers.find(i => i.id === 'CHK-01')!;
    expect(chk01.primaryAction.target?.category).toBe('agents');

    const chk02 = report.blockers.find(i => i.id === 'CHK-02')!;
    expect(chk02.primaryAction.target?.category).toBe('lark');
    expect(chk02.secondaryAction?.target).toMatchObject({
      category: 'lark-avatar',
      subTab: 'settings',
      expandAdvancedGroup: 'reaction-trigger-advanced'
    });

    const chk03 = report.blockers.find(i => i.id === 'CHK-03')!;
    expect(chk03.primaryAction.kind).toBe('adopt-main');
    expect(chk03.secondaryAction?.target?.fieldAnchor).toBe('message-route');

    const chk04 = report.blockers.find(i => i.id === 'CHK-04')!;
    expect(chk04.primaryAction.target).toMatchObject({
      category: 'models-engines',
      section: 'engines'
    });
  });

  it('detects all 4 warning checks (CHK-05 ~ CHK-08) and links directly to exact subviews & steps', () => {
    const report = evaluateSettingsHealth({
      agents: [makeAgent()],
      larkConfig: {
        bots: [makeBot({ appId: 'cli_incomplete', name: '待完善机器人', setupComplete: false, listening: true })],
        listeningDisabled: false
      },
      larkAvatarConfig: makeAvatarConfig({
        reactionTriggerEnabled: true,
        reactionReplyEnabled: false,
        reactionTriggerRoute: 'independent'
      }),
      mainSessionId: 'ses_main',
      engineOverview: makeEngineOverview('acpx', false),
      llm: { configured: false },
      notifications: makeNotif({
        enabled: true,
        lark: {
          ...DEFAULT_SERVER_NOTIFICATION_CONFIG.lark,
          enabled: true,
          mode: 'chat',
          fallbackReceiveId: ''
        }
      }),
      locale: 'zh-CN'
    });

    expect(report.status).toBe('warn');
    expect(report.blockers).toEqual([]);
    expect(report.warnings.map(w => w.id)).toEqual(['CHK-05', 'CHK-06', 'CHK-07', 'CHK-08']);

    const chk05 = report.warnings.find(i => i.id === 'CHK-05')!;
    expect(chk05.primaryAction.target).toMatchObject({
      category: 'lark-avatar',
      subTab: 'settings',
      expandAdvancedGroup: 'reaction-trigger-advanced',
      fieldAnchor: 'reaction-reply-enabled'
    });

    const chk06 = report.warnings.find(i => i.id === 'CHK-06')!;
    expect(chk06.primaryAction.target).toMatchObject({
      category: 'lark',
      itemId: 'cli_incomplete',
      step: 2
    });

    const chk07 = report.warnings.find(i => i.id === 'CHK-07')!;
    expect(chk07.primaryAction.target).toMatchObject({
      category: 'models-engines',
      section: 'llm'
    });

    const chk08 = report.warnings.find(i => i.id === 'CHK-08')!;
    expect(chk08.primaryAction.target).toMatchObject({
      category: 'notifications',
      section: 'notifications-lark'
    });
  });

  it('respects global listeningDisabled when evaluating CHK-02 and CHK-08', () => {
    const report = evaluateSettingsHealth({
      agents: [makeAgent()],
      larkConfig: { bots: [makeBot({ listening: true, activeListening: true })], listeningDisabled: true },
      larkAvatarConfig: makeAvatarConfig({ reactionTriggerEnabled: true, reactionReplyEnabled: true }),
      notifications: makeNotif({
        enabled: true,
        lark: { ...DEFAULT_SERVER_NOTIFICATION_CONFIG.lark, enabled: true, mode: 'chat', fallbackReceiveId: 'oc_123' }
      }),
      llm: { configured: true },
      locale: 'zh-CN'
    });

    expect(report.issues.map(i => i.id)).toContain('CHK-02');
    expect(report.issues.map(i => i.id)).toContain('CHK-08');
  });

  it('produces zero CJK characters in en-US locale across all 8 checks and issues', () => {
    const report = evaluateSettingsHealth({
      agents: [],
      larkConfig: { bots: [], listeningDisabled: false },
      larkAvatarConfig: makeAvatarConfig({
        messageRoute: 'main',
        reactionTriggerEnabled: true,
        reactionReplyEnabled: false
      }),
      mainSessionId: null,
      engineOverview: makeEngineOverview('herder', false),
      llm: { configured: false },
      notifications: makeNotif({
        enabled: true,
        lark: { ...DEFAULT_SERVER_NOTIFICATION_CONFIG.lark, enabled: true, mode: 'chat', fallbackReceiveId: '' }
      }),
      locale: 'en-US'
    });

    const CJK_RE = /[\u4e00-\u9fff]/;
    for (const issue of report.issues) {
      expect(CJK_RE.test(issue.title), `CJK in ${issue.id} title: ${issue.title}`).toBe(false);
      expect(CJK_RE.test(issue.description), `CJK in ${issue.id} desc: ${issue.description}`).toBe(false);
      expect(CJK_RE.test(issue.primaryAction.label)).toBe(false);
      if (issue.secondaryAction) {
        expect(CJK_RE.test(issue.secondaryAction.label)).toBe(false);
      }
    }
    for (const check of report.checks) {
      expect(CJK_RE.test(check.label)).toBe(false);
      expect(CJK_RE.test(check.summary)).toBe(false);
    }
  });
});
