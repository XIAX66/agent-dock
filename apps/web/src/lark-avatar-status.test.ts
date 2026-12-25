import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { describeLarkAvatarConnection } from './lark-avatar-status';

const CJK_RE = /[\u4e00-\u9fff]/;

describe('lark-avatar-status (#156)', () => {
  it('never reports running when configured and listening but live client is missing', () => {
    const zh = describeLarkAvatarConnection({
      configured: true,
      connected: false,
      live: false,
      listening: true,
      state: 'disconnected',
      connectionState: 'disconnected',
      syncLoopActive: false,
      syncIntervalSeconds: 30
    }, 'zh-CN');
    expect(zh.kind).toBe('unconnected');
    expect(zh.isLiveConnected).toBe(false);
    expect(zh.canReconnect).toBe(true);
    expect(zh.pipelineStatus).toBe('warn');
    expect(zh.pillLabel).toBe('未建立连接');
    expect(zh.syncStatusLabel).toBe('定时补拉未启动');

    // 即便旧服务端或异常字段出现 connected: true 但 live: false，也不得误判为运行中
    const staleGuard = describeLarkAvatarConnection({
      configured: true,
      connected: true,
      live: false,
      listening: true,
      state: 'connected',
      connectionState: 'disconnected',
      syncLoopActive: false,
      syncIntervalSeconds: 30
    }, 'zh-CN');
    expect(staleGuard.kind).toBe('unconnected');
    expect(staleGuard.isLiveConnected).toBe(false);
    expect(staleGuard.canReconnect).toBe(true);
  });

  it('distinguishes running, reconnecting, paused, disabled, expired, and disconnected cleanly', () => {
    const running = describeLarkAvatarConnection({
      configured: true,
      connected: true,
      live: true,
      listening: true,
      state: 'connected',
      connectionState: 'connected',
      syncLoopActive: true,
      syncIntervalSeconds: 30
    }, 'zh-CN');
    expect(running.kind).toBe('running');
    expect(running.isLiveConnected).toBe(true);
    expect(running.canReconnect).toBe(false);
    expect(running.pipelineStatus).toBe('ok');
    expect(running.pillLabel).toBe('运行中');

    const reconnecting = describeLarkAvatarConnection({
      configured: true,
      connected: false,
      live: true,
      listening: true,
      state: 'connecting',
      connectionState: 'reconnecting',
      syncLoopActive: false,
      syncIntervalSeconds: 30,
      lastError: 'WebSocket 已断开'
    }, 'zh-CN');
    expect(reconnecting.kind).toBe('reconnecting');
    expect(reconnecting.pulse).toBe(true);
    expect(reconnecting.canReconnect).toBe(true);
    expect(reconnecting.pipelineStatus).toBe('warn');
    expect(reconnecting.bannerText).toContain('WebSocket 已断开');

    const paused = describeLarkAvatarConnection({
      configured: true,
      connected: false,
      live: false,
      listening: false,
      state: 'disconnected',
      connectionState: 'disconnected',
      syncLoopActive: false,
      syncIntervalSeconds: 30
    }, 'zh-CN');
    expect(paused.kind).toBe('paused');
    expect(paused.canReconnect).toBe(false);
    expect(paused.pillLabel).toBe('已暂停');

    const disabled = describeLarkAvatarConnection({
      configured: true,
      connected: false,
      live: false,
      listening: true,
      listeningDisabled: true,
      state: 'disconnected',
      connectionState: 'disconnected',
      syncLoopActive: false,
      syncIntervalSeconds: 30
    }, 'zh-CN');
    expect(disabled.kind).toBe('disabled');
    expect(disabled.canReconnect).toBe(false);
    expect(disabled.bannerText).toContain('--no-lark-listen');
    expect(disabled.bannerText).toContain('AGENTDOCK_DISABLE_LARK_LISTENER=true');

    const disabledByEnv = describeLarkAvatarConnection({
      configured: true,
      connected: false,
      live: false,
      listening: true,
      listeningDisabled: true,
      listeningDisabledSource: 'env',
      state: 'disconnected',
      connectionState: 'disconnected',
      syncLoopActive: false,
      syncIntervalSeconds: 30
    }, 'zh-CN');
    expect(disabledByEnv.bannerText).toContain('AGENTDOCK_DISABLE_LARK_LISTENER=true');
    expect(disabledByEnv.bannerText).not.toContain('--no-lark-listen');
    expect(disabledByEnv.cardDescription).toContain('AGENTDOCK_DISABLE_LARK_LISTENER=true');
    expect(disabledByEnv.cardDescription).not.toContain('--no-lark-listen');
    expect(disabledByEnv.liveLinkLabel).toContain('AGENTDOCK_DISABLE_LARK_LISTENER=true');
    expect(disabledByEnv.liveLinkLabel).not.toContain('--no-lark-listen');
    expect(disabledByEnv.pipelineHint).toContain('AGENTDOCK_DISABLE_LARK_LISTENER=true');
    expect(disabledByEnv.pipelineHint).not.toContain('--no-lark-listen');

    const disabledByCli = describeLarkAvatarConnection({
      configured: true,
      connected: false,
      live: false,
      listening: true,
      listeningDisabled: true,
      listeningDisabledSource: 'cli',
      state: 'disconnected',
      connectionState: 'disconnected',
      syncLoopActive: false,
      syncIntervalSeconds: 30
    }, 'zh-CN');
    expect(disabledByCli.bannerText).toContain('--no-lark-listen');
    expect(disabledByCli.bannerText).not.toContain('AGENTDOCK_DISABLE_LARK_LISTENER');

    const disabledByBoth = describeLarkAvatarConnection({
      configured: true,
      connected: false,
      live: false,
      listening: true,
      listeningDisabled: true,
      listeningDisabledSource: 'both',
      state: 'disconnected',
      connectionState: 'disconnected',
      syncLoopActive: false,
      syncIntervalSeconds: 30
    }, 'zh-CN');
    expect(disabledByBoth.bannerText).toContain('--no-lark-listen');
    expect(disabledByBoth.bannerText).toContain('AGENTDOCK_DISABLE_LARK_LISTENER=true');

    const expired = describeLarkAvatarConnection({
      configured: true,
      connected: false,
      live: false,
      listening: true,
      state: 'expired',
      connectionState: 'expired',
      syncLoopActive: false,
      syncIntervalSeconds: 30
    }, 'zh-CN');
    expect(expired.kind).toBe('expired');
    expect(expired.canReconnect).toBe(false);

    const disconnected = describeLarkAvatarConnection({
      configured: false,
      connected: false,
      live: false,
      listening: true,
      state: 'disconnected',
      connectionState: 'disconnected',
      syncLoopActive: false,
      syncIntervalSeconds: 30
    }, 'zh-CN');
    expect(disconnected.kind).toBe('disconnected');
    expect(disconnected.tone).toBe('neutral');
    expect(disconnected.canReconnect).toBe(false);

    // 未配置分身时，即便全局禁听或 listening=false，也必须保持 neutral 未连接态而非标黄告警
    const unconfiguredWithDisabledFlag = describeLarkAvatarConnection({
      configured: false,
      connected: false,
      live: false,
      listening: false,
      listeningDisabled: true,
      state: 'disconnected',
      connectionState: 'disconnected',
      syncLoopActive: false,
      syncIntervalSeconds: 30
    }, 'zh-CN');
    expect(unconfiguredWithDisabledFlag.kind).toBe('disconnected');
    expect(unconfiguredWithDisabledFlag.tone).toBe('neutral');
    expect(paused.tone).toBe('neutral');
  });

  it('has zero CJK character leaks across all states in en-US locale', () => {
    const samples = [
      { configured: true, connected: true, live: true, listening: true, state: 'connected' as const, connectionState: 'connected' as const, syncLoopActive: true, syncIntervalSeconds: 30 },
      { configured: true, connected: false, live: true, listening: true, state: 'connecting' as const, connectionState: 'reconnecting' as const, syncLoopActive: false, syncIntervalSeconds: 30, lastError: 'socket closed' },
      { configured: true, connected: false, live: false, listening: true, state: 'disconnected' as const, connectionState: 'disconnected' as const, syncLoopActive: false, syncIntervalSeconds: 30 },
      { configured: true, connected: false, live: false, listening: false, state: 'disconnected' as const, connectionState: 'disconnected' as const, syncLoopActive: false, syncIntervalSeconds: 30 },
      { configured: true, connected: false, live: false, listening: true, listeningDisabled: true, state: 'disconnected' as const, connectionState: 'disconnected' as const, syncLoopActive: false, syncIntervalSeconds: 30 },
      { configured: true, connected: false, live: false, listening: true, listeningDisabled: true, listeningDisabledSource: 'env' as const, state: 'disconnected' as const, connectionState: 'disconnected' as const, syncLoopActive: false, syncIntervalSeconds: 30 },
      { configured: true, connected: false, live: false, listening: true, listeningDisabled: true, listeningDisabledSource: 'cli' as const, state: 'disconnected' as const, connectionState: 'disconnected' as const, syncLoopActive: false, syncIntervalSeconds: 30 },
      { configured: true, connected: false, live: false, listening: true, listeningDisabled: true, listeningDisabledSource: 'both' as const, state: 'disconnected' as const, connectionState: 'disconnected' as const, syncLoopActive: false, syncIntervalSeconds: 30 },
      { configured: true, connected: false, live: false, listening: true, state: 'expired' as const, connectionState: 'expired' as const, syncLoopActive: false, syncIntervalSeconds: 30 },
      { configured: false, connected: false, live: false, listening: true, state: 'disconnected' as const, connectionState: 'disconnected' as const, syncLoopActive: false, syncIntervalSeconds: 30 }
    ];
    for (const sample of samples) {
      const meta = describeLarkAvatarConnection(sample, 'en-US');
      const combined = [
        meta.pillLabel,
        meta.bannerText ?? '',
        meta.cardDescription,
        meta.liveLinkLabel,
        meta.syncStatusLabel,
        meta.pipelineHint,
        meta.overviewLabel
      ].join(' | ');
      expect(CJK_RE.test(combined), `Unexpected CJK in en-US (${meta.kind}): ${combined}`).toBe(false);
    }
  });

  it('wires real connection status and one-click reconnect across Avatar panel, overview, and settings sidebar', () => {
    const dir = dirname(fileURLToPath(import.meta.url));
    const panelSource = readFileSync(join(dir, 'LarkAvatarPanel.tsx'), 'utf8');
    const overviewSource = readFileSync(join(dir, 'settings/SettingsOverviewPanel.tsx'), 'utf8');
    const dialogSource = readFileSync(join(dir, 'settings/SettingsCenterDialog.tsx'), 'utf8');

    expect(panelSource).toContain('describeLarkAvatarConnection');
    expect(panelSource).toContain('api.reconnectLarkAvatar');
    expect(panelSource).toContain('data-testid="lark-avatar-reconnect-btn"');
    expect(panelSource).toContain('data-testid="lark-avatar-connection-banner"');
    expect(panelSource).toContain('data-testid="lark-avatar-disabled-banner"');
    expect(overviewSource).toContain('describeLarkAvatarConnection');
    expect(dialogSource).toContain('describeLarkAvatarConnection');
  });
});
