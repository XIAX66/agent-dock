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
      category: 'lark',
      subTab: 'reaction-trigger',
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

  it('detects real warning checks (CHK-05, CHK-06, CHK-08) while keeping unconfigured optional LLM (CHK-07) neutral idle', () => {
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
    expect(report.warnings.map(w => w.id)).toEqual(['CHK-05', 'CHK-06', 'CHK-08']);
    expect(report.checks.find(c => c.id === 'CHK-07')?.status).toBe('idle');

    const chk05 = report.warnings.find(i => i.id === 'CHK-05')!;
    expect(chk05.primaryAction.target).toMatchObject({
      category: 'lark',
      subTab: 'reaction-trigger',
      fieldAnchor: 'reaction-reply-enabled'
    });

    const chk06 = report.warnings.find(i => i.id === 'CHK-06')!;
    expect(chk06.primaryAction.target).toMatchObject({
      category: 'lark',
      itemId: 'cli_incomplete',
      step: 2
    });

    const chk08 = report.warnings.find(i => i.id === 'CHK-08')!;
    expect(chk08.primaryAction.target).toMatchObject({
      category: 'notifications',
      section: 'notifications-lark'
    });
  });

  it('reports healthy with idle (not warning) checks for a clean default setup with optional integrations unconfigured', () => {
    const report = evaluateSettingsHealth({
      agents: [makeAgent()],
      larkConfig: { bots: [], listeningDisabled: false },
      larkAvatarConfig: null,
      mainSessionId: null,
      engineOverview: makeEngineOverview('acpx', false),
      llm: { configured: false },
      notifications: makeNotif(),
      locale: 'zh-CN'
    });

    expect(report.status).toBe('healthy');
    expect(report.issues).toEqual([]);
    expect(report.passedCount).toBe(8);
    expect(report.checks.find(c => c.id === 'CHK-01')?.status).toBe('ok');
    expect(report.checks.find(c => c.id === 'CHK-04')?.status).toBe('ok');
    expect(report.checks.find(c => c.id === 'CHK-03')?.status).toBe('idle');
    expect(report.checks.find(c => c.id === 'CHK-06')?.status).toBe('idle');
    expect(report.checks.find(c => c.id === 'CHK-07')?.status).toBe('idle');
    expect(report.checks.find(c => c.id === 'CHK-08')?.status).toBe('idle');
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

  it('detects bound bot issues (#101/#103) in CHK-02 and Lark bot sessionRoute=main (#104) in CHK-03 with zero CJK in en-US', () => {
    // 1. 绑定 Bot 不存在 -> CHK-02 blocker
    const missingBound = evaluateSettingsHealth({
      agents: [makeAgent()],
      larkConfig: { bots: [makeBot({ appId: 'cli_other' })], listeningDisabled: false },
      larkAvatarConfig: makeAvatarConfig({ reactionTriggerEnabled: true, reactionTriggerBotAppIds: ['cli_removed'] }),
      mainSessionId: 'ses_main',
      llm: { configured: true },
      locale: 'en-US'
    });
    expect(missingBound.blockers.find(b => b.id === 'CHK-02')?.primaryAction.target).toMatchObject({
      category: 'lark',
      subTab: 'reaction-trigger',
      fieldAnchor: 'reaction-trigger-bots'
    });

    // 2. 绑定 Bot 关闭表情回应 -> CHK-02 blocker
    const reactionOff = evaluateSettingsHealth({
      agents: [makeAgent()],
      larkConfig: { bots: [makeBot({ appId: 'cli_a', reactionResponseEnabled: false })], listeningDisabled: false },
      larkAvatarConfig: makeAvatarConfig({ reactionTriggerEnabled: true, reactionTriggerBotAppIds: ['cli_a'] }),
      mainSessionId: 'ses_main',
      llm: { configured: true },
      locale: 'en-US'
    });
    expect(reactionOff.blockers.find(b => b.id === 'CHK-02')?.primaryAction.target?.fieldAnchor).toBe('lark-reaction-confirmation');

    // 3. 多个在线 Bot 未显式绑定 -> CHK-02 warn（指向飞书机器人 › 表情触发）
    const multiUnbound = evaluateSettingsHealth({
      agents: [makeAgent()],
      larkConfig: { bots: [makeBot({ appId: 'cli_a' }), makeBot({ appId: 'cli_b' })], listeningDisabled: false },
      larkAvatarConfig: makeAvatarConfig({ reactionTriggerEnabled: true, reactionTriggerBotAppIds: [] }),
      mainSessionId: 'ses_main',
      llm: { configured: true },
      locale: 'en-US'
    });
    expect(multiUnbound.warnings.find(w => w.id === 'CHK-02')?.primaryAction.target).toMatchObject({
      category: 'lark',
      subTab: 'reaction-trigger',
      fieldAnchor: 'reaction-trigger-bots'
    });

    // 3b. 仅通过飞书机器人启用表情触发、未登录个人分身（configured=false, connected=false）时 CHK-02 应健康通过 (#143)
    const botOnlyReactionHealthy = evaluateSettingsHealth({
      agents: [makeAgent()],
      larkConfig: { bots: [makeBot({ appId: 'cli_a' })], listeningDisabled: false },
      larkAvatarConfig: makeAvatarConfig({ reactionTriggerEnabled: true, reactionTriggerBotAppIds: ['cli_a'], reactionReplyEnabled: true }),
      larkAvatarStatus: { configured: false, connected: false },
      mainSessionId: 'ses_main',
      llm: { configured: true },
      locale: 'en-US'
    });
    expect(botOnlyReactionHealthy.checks.find(c => c.id === 'CHK-02')?.status).toBe('ok');

    // 3c. 监听开关被显式暂停时 CHK-02 告警并指向飞书机器人 › 表情触发
    const listeningPausedWarn = evaluateSettingsHealth({
      agents: [makeAgent()],
      larkConfig: { bots: [makeBot({ appId: 'cli_a' })], listeningDisabled: false },
      larkAvatarConfig: makeAvatarConfig({ reactionTriggerEnabled: true, reactionTriggerBotAppIds: ['cli_a'], listening: false, reactionReplyEnabled: true }),
      mainSessionId: 'ses_main',
      llm: { configured: true },
      locale: 'en-US'
    });
    expect(listeningPausedWarn.warnings.find(w => w.id === 'CHK-02')?.primaryAction.target).toMatchObject({
      category: 'lark',
      subTab: 'reaction-trigger'
    });

    // 3d. 仅表情触发指向主会话且未认领主会话 -> CHK-03 次动作指向飞书机器人 › 表情触发路由
    const reactionMainOnly = evaluateSettingsHealth({
      agents: [makeAgent()],
      larkConfig: { bots: [makeBot({ appId: 'cli_a' })], listeningDisabled: false },
      larkAvatarConfig: makeAvatarConfig({ messageRoute: 'avatar', reactionTriggerEnabled: true, reactionTriggerRoute: 'main', reactionReplyEnabled: true }),
      mainSessionId: null,
      llm: { configured: true },
      locale: 'en-US'
    });
    expect(reactionMainOnly.blockers.find(b => b.id === 'CHK-03')?.secondaryAction?.target).toMatchObject({
      category: 'lark',
      subTab: 'reaction-trigger',
      expandAdvancedGroup: 'reaction-trigger-advanced'
    });

    // 4. 飞书机器人配置 sessionRoute='main' 且无主会话：fallback='reject' 为 blocker，fallback='isolated' 为 warn
    const botMainReject = evaluateSettingsHealth({
      agents: [makeAgent()],
      larkConfig: { bots: [makeBot({ appId: 'cli_main', name: 'Main Bot', sessionRoute: 'main', mainRouteFallback: 'reject' })], listeningDisabled: false },
      larkAvatarConfig: makeAvatarConfig({ messageRoute: 'avatar', reactionTriggerEnabled: false }),
      mainSessionId: null,
      llm: { configured: true },
      locale: 'en-US'
    });
    expect(botMainReject.blockers.find(b => b.id === 'CHK-03')?.secondaryAction?.target?.fieldAnchor).toBe('lark-session-route');

    const botMainFallback = evaluateSettingsHealth({
      agents: [makeAgent()],
      larkConfig: { bots: [makeBot({ appId: 'cli_main', name: 'Main Bot', sessionRoute: 'main', mainRouteFallback: 'isolated' })], listeningDisabled: false },
      larkAvatarConfig: makeAvatarConfig({ messageRoute: 'avatar', reactionTriggerEnabled: false }),
      mainSessionId: null,
      llm: { configured: true },
      locale: 'en-US'
    });
    expect(botMainFallback.warnings.find(w => w.id === 'CHK-03')?.primaryAction.kind).toBe('adopt-main');

    const CJK_RE = /[\u4e00-\u9fff]/;
    for (const r of [missingBound, reactionOff, multiUnbound, botOnlyReactionHealthy, listeningPausedWarn, reactionMainOnly, botMainReject, botMainFallback]) {
      expect(r.totalCount).toBe(8);
      for (const issue of r.issues) {
        expect(CJK_RE.test(`${issue.title}${issue.description}${issue.primaryAction.label}${issue.secondaryAction?.label ?? ''}`)).toBe(false);
      }
      for (const check of r.checks) {
        expect(CJK_RE.test(`${check.label}${check.summary}`)).toBe(false);
      }
    }
  });

  it('evaluates per-bot reactionTrigger health (CHK-02/CHK-03/CHK-05) with listener-pipeline links and zero CJK in en-US (#159)', () => {
    const botBaseTrigger = {
      enabled: true,
      emojis: ['HEART'],
      route: 'independent' as const,
      replyEnabled: true,
      replyMode: 'reply' as const,
      ignoreBots: true,
      targetScope: 'all_messages' as const,
      directed: true,
      multiBotMode: 'ask' as const,
      sessionScope: 'chat' as const
    };

    // 1. Healthy per-bot reactionTrigger (even when legacy avatar config is absent)
    const healthy = evaluateSettingsHealth({
      agents: [makeAgent()],
      larkConfig: {
        bots: [makeBot({ appId: 'cli_a', name: 'Bot A', listening: true, reactionTrigger: botBaseTrigger })],
        listeningDisabled: false
      },
      larkAvatarConfig: null,
      mainSessionId: 'ses_main',
      llm: { configured: true },
      locale: 'en-US'
    });
    expect(healthy.checks.find(c => c.id === 'CHK-02')?.status).toBe('ok');
    expect(healthy.checks.find(c => c.id === 'CHK-05')?.status).toBe('ok');

    // 2. Offline bot with reactionTrigger enabled -> CHK-02 blocker pointing to listener-pipeline
    const offline = evaluateSettingsHealth({
      agents: [makeAgent()],
      larkConfig: {
        bots: [makeBot({ appId: 'cli_offline', name: 'Offline Bot', listening: false, reactionTrigger: botBaseTrigger })],
        listeningDisabled: false
      },
      larkAvatarConfig: null,
      mainSessionId: 'ses_main',
      llm: { configured: true },
      locale: 'en-US'
    });
    const offlineChk02 = offline.blockers.find(b => b.id === 'CHK-02');
    expect(offlineChk02?.primaryAction.target).toMatchObject({
      category: 'lark',
      subTab: 'listener-pipeline',
      fieldAnchor: 'lark-listener-pipeline'
    });

    // 3. Bot with reactionTrigger enabled but reactionResponseEnabled=false -> CHK-02 blocker
    const reactionOff = evaluateSettingsHealth({
      agents: [makeAgent()],
      larkConfig: {
        bots: [makeBot({ appId: 'cli_no_rx', name: 'NoRx Bot', listening: true, reactionResponseEnabled: false, reactionTrigger: botBaseTrigger })],
        listeningDisabled: false
      },
      larkAvatarConfig: null,
      mainSessionId: 'ses_main',
      llm: { configured: true },
      locale: 'en-US'
    });
    expect(reactionOff.blockers.find(b => b.id === 'CHK-02')?.primaryAction.target?.fieldAnchor).toBe('lark-reaction-confirmation');

    // 4. Bot with reactionTrigger route='main' and no mainSessionId -> CHK-03 blocker, replyEnabled=false -> CHK-05 warn
    const mainAndReply = evaluateSettingsHealth({
      agents: [makeAgent()],
      larkConfig: {
        bots: [
          makeBot({
            appId: 'cli_main_rx',
            name: 'MainRx Bot',
            listening: true,
            reactionTrigger: { ...botBaseTrigger, route: 'main', replyEnabled: false }
          })
        ],
        listeningDisabled: false
      },
      larkAvatarConfig: null,
      mainSessionId: null,
      llm: { configured: true },
      locale: 'en-US'
    });
    expect(mainAndReply.blockers.find(b => b.id === 'CHK-03')).toBeDefined();
    expect(mainAndReply.warnings.find(w => w.id === 'CHK-05')?.primaryAction.target).toMatchObject({
      category: 'lark',
      subTab: 'reaction-trigger',
      itemId: 'cli_main_rx',
      fieldAnchor: 'reaction-reply-enabled'
    });

    const CJK_RE = /[\u4e00-\u9fff]/;
    for (const r of [healthy, offline, reactionOff, mainAndReply]) {
      for (const issue of r.issues) {
        expect(CJK_RE.test(`${issue.title}${issue.description}${issue.primaryAction.label}${issue.secondaryAction?.label ?? ''}`)).toBe(false);
      }
      for (const check of r.checks) {
        expect(CJK_RE.test(`${check.label}${check.summary}`)).toBe(false);
      }
    }
  });

  it('CHK-03 detects main-session dependency when an enabled wake command overrides messageRoute=main (#167)', () => {
    const overriddenMain = evaluateSettingsHealth({
      agents: [makeAgent()],
      larkConfig: { bots: [], listeningDisabled: false },
      larkAvatarConfig: makeAvatarConfig({
        messageRoute: 'avatar',
        wakeCommands: [
          { id: 'prefix-ai', kind: 'prefix', token: '/ai', enabled: true, messageRoute: 'main' },
          { id: 'mention-self', kind: 'mention', token: '@self', enabled: true, messageRoute: 'avatar' }
        ]
      }),
      mainSessionId: null,
      llm: { configured: true },
      locale: 'en-US'
    });
    expect(overriddenMain.blockers.find(b => b.id === 'CHK-03')).toBeDefined();

    const disabledMain = evaluateSettingsHealth({
      agents: [makeAgent()],
      larkConfig: { bots: [], listeningDisabled: false },
      larkAvatarConfig: makeAvatarConfig({
        messageRoute: 'avatar',
        wakeCommands: [
          { id: 'prefix-ai', kind: 'prefix', token: '/ai', enabled: false, messageRoute: 'main' },
          { id: 'mention-self', kind: 'mention', token: '@self', enabled: true, messageRoute: 'avatar' }
        ]
      }),
      mainSessionId: null,
      llm: { configured: true },
      locale: 'en-US'
    });
    expect(disabledMain.blockers.find(b => b.id === 'CHK-03')).toBeUndefined();
  });
});
