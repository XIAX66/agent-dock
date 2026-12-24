import { readFileSync } from 'node:fs';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, describe, expect, it } from 'vitest';
import { resolveEngineCapabilities, summarizeHerderBlockedPrompt } from '@agent-dock/agent-dock-shared';
import type { Agent, DockEvent, ExecutionEngineOverview } from './api';
import { Composer } from './Composer';
import { DraftComposer, DraftHerdrInstallBanner } from './DraftComposer';
import { ExecutionEnginePanel } from './ExecutionEnginePanel';
import { TooltipProvider } from './HoverTooltip';
import { createHerderAutoTakeoverState, evaluateHerderAutoTakeover } from './herder-blocked-ux';
import { SessionUsagePopoverBody } from './SessionAgentUsagePopover';
import { useDockStore } from './store';
import { ActivityPanel, TimelineItem } from './TimelineItems';
import { buildActivitySteps, buildTimeline, buildTimelineSections } from './timeline';
import { I18nProvider, resetLocaleForTest, setLocalePreference } from './i18n';

const CJK_RE = /[\u4e00-\u9fff]/;

function sampleOverview(): ExecutionEngineOverview {
  return {
    settings: {
      defaultEngine: 'acpx',
      herder: {
        binaryPath: 'herdr',
        sessionName: '',
        socketPath: '',
        enableTranscriptSidecar: true,
        autoStartServer: true
      }
    },
    engines: [
      { id: 'acpx', name: 'ACPX', capabilities: resolveEngineCapabilities('acpx') },
      { id: 'herder', name: 'Herdr (Direct CLI)', capabilities: resolveEngineCapabilities('herder') }
    ],
    herderStatus: {
      checkedAt: '2026-11-28T10:00:00.000Z',
      binaryFound: true,
      binaryPath: 'herdr',
      resolvedBinaryPath: '/usr/local/bin/herdr',
      binarySource: 'system',
      managedBinaryPath: '/Users/dev/.agentdock/bin/herdr',
      canAutoInstall: true,
      binaryVersion: 'herdr 0.9.5',
      socketExists: true,
      reachable: true,
      socketPath: '/Users/dev/.config/herdr/herdr.sock',
      isolationMode: 'shared',
      serverVersion: '0.9.5',
      activeAgentCount: 2
    },
    supportedClis: [
      { agentId: 'claude', herdrKind: 'claude', cliCommands: ['claude'], displayName: 'Claude Code', installed: true, hasTranscriptSidecar: true, transcriptAdapterId: 'claude-jsonl', transcriptAdapterName: 'Claude Code JSONL', systemPromptChannel: 'cli-flag' },
      { agentId: 'codex', herdrKind: 'codex', cliCommands: ['codex'], displayName: 'Codex', installed: true, hasTranscriptSidecar: true, transcriptAdapterId: 'codex-jsonl', transcriptAdapterName: 'Codex JSONL', systemPromptChannel: 'first-turn-prefix' },
      { agentId: 'antigravity', herdrKind: 'antigravity', cliCommands: ['agy'], displayName: 'Antigravity (agy)', installed: true, hasTranscriptSidecar: true, transcriptAdapterId: 'antigravity-jsonl', transcriptAdapterName: 'Antigravity JSONL', systemPromptChannel: 'first-turn-prefix' },
      { agentId: 'gemini', herdrKind: 'gemini', cliCommands: ['gemini'], displayName: 'Gemini CLI', installed: false, hasTranscriptSidecar: true, transcriptAdapterId: 'gemini-jsonl', transcriptAdapterName: 'Gemini CLI JSONL', systemPromptChannel: 'first-turn-prefix' },
      { agentId: 'opencode', herdrKind: 'opencode', cliCommands: ['opencode'], displayName: 'OpenCode', installed: false, hasTranscriptSidecar: true, transcriptAdapterId: 'opencode-jsonl', transcriptAdapterName: 'OpenCode JSONL', systemPromptChannel: 'first-turn-prefix' },
      { agentId: 'trae', herdrKind: 'traecli', cliCommands: ['traecli'], displayName: 'Trae CLI', installed: true, launchMode: 'pane-shell', hasTranscriptSidecar: true, transcriptAdapterId: 'traecli-jsonl', transcriptAdapterName: 'Trae CLI JSONL', systemPromptChannel: 'first-turn-prefix' },
      { agentId: 'kimi', herdrKind: 'kimi', cliCommands: ['kimi'], displayName: 'Kimi CLI', installed: false, hasTranscriptSidecar: true, transcriptAdapterId: 'kimi-jsonl', transcriptAdapterName: 'Kimi Code JSONL', systemPromptChannel: 'first-turn-prefix' },
      { agentId: 'muse', herdrKind: 'muse', cliCommands: ['muse'], displayName: 'Muse', installed: false, hasTranscriptSidecar: false, systemPromptChannel: 'first-turn-prefix' }
    ],
    transcriptAdapters: [
      { id: 'claude-jsonl', displayName: 'Claude Code JSONL', agentIds: ['claude'] },
      { id: 'codex-jsonl', displayName: 'Codex JSONL', agentIds: ['codex'] },
      { id: 'antigravity-jsonl', displayName: 'Antigravity JSONL', agentIds: ['antigravity', 'agy'] },
      { id: 'traecli-jsonl', displayName: 'Trae CLI JSONL', agentIds: ['trae', 'traecli'] },
      { id: 'omp-jsonl', displayName: 'OMP JSONL', agentIds: ['omp'] },
      { id: 'grok-jsonl', displayName: 'Grok Build JSONL', agentIds: ['grok-build', 'grok'] },
      { id: 'kimi-jsonl', displayName: 'Kimi Code JSONL', agentIds: ['kimi'] },
      { id: 'gemini-jsonl', displayName: 'Gemini CLI JSONL', agentIds: ['gemini'] },
      { id: 'opencode-jsonl', displayName: 'OpenCode JSONL', agentIds: ['opencode'] }
    ]
  };
}

function makeAgent(overrides: Partial<Agent> & Pick<Agent, 'id' | 'name' | 'command'>): Agent {
  return {
    args: [],
    protocol: 'acp',
    env: {},
    permissionMode: 'full-trust',
    timeout: 0,
    capabilities: { pause: true, resume: true },
    builtin: true,
    ...overrides
  };
}

const sampleAgents: Agent[] = [
  makeAgent({ id: 'claude', name: 'Claude Code', command: 'claude' }),
  makeAgent({ id: 'codex', name: 'Codex', command: 'codex', engine: 'herder' }),
  makeAgent({ id: 'trae', name: 'Trae', command: 'traecli', engine: 'herder' }),
  makeAgent({ id: 'antigravity', name: 'Antigravity', command: 'agy' })
];

afterEach(() => {
  resetLocaleForTest();
});

describe('Execution Engine timeline & degradation UI', () => {
  it('keeps ACPX raw_terminal hidden by default while exposing Herdr raw_terminal as collapsible terminal activity', () => {
    const events: DockEvent[] = [
      { id: 'e1', sequence: 1, type: 'text', timestamp: '2026-11-28T10:00:00.000Z', data: { role: 'user', text: 'Run checks', taskId: 't1' } },
      { id: 'e2', sequence: 2, type: 'raw_terminal', timestamp: '2026-11-28T10:00:01.000Z', data: { text: 'noisy acpx stderr' } },
      { id: 'e3', sequence: 3, type: 'text', timestamp: '2026-11-28T10:00:02.000Z', data: { text: 'Done!' } }
    ];

    const acpxTimeline = buildTimeline(events);
    expect(acpxTimeline.some(item => item.type === 'raw_terminal')).toBe(false);

    const herderEvents: DockEvent[] = [
      { id: 'h1', sequence: 1, type: 'text', timestamp: '2026-11-28T10:00:00.000Z', data: { role: 'user', text: 'Inspect repo', taskId: 't2' } },
      { id: 'h2', sequence: 2, type: 'raw_terminal', timestamp: '2026-11-28T10:00:01.000Z', data: { source: 'herder', text: '\u001b[32m$ pnpm test\u001b[0m' } },
      { id: 'h3', sequence: 3, type: 'raw_terminal', timestamp: '2026-11-28T10:00:02.000Z', data: { source: 'herder', text: 'PASS 12 tests' } },
      { id: 'h4', sequence: 4, type: 'raw_terminal', timestamp: '2026-11-28T10:00:02.500Z', data: { source: 'herder', text: '{"type":"status","state":"running"}' } },
      { id: 'h5', sequence: 5, type: 'text', timestamp: '2026-11-28T10:00:03.000Z', data: { text: 'All 12 tests passed.' } }
    ];

    const herderTimeline = buildTimeline(herderEvents, [], [], { showRawTerminal: true });
    const rawItems = herderTimeline.filter(item => item.type === 'raw_terminal');
    expect(rawItems).toHaveLength(1);
    expect(rawItems[0]!.data.text).toContain('$ pnpm test');
    expect(rawItems[0]!.data.text).toContain('PASS 12 tests');
    expect(rawItems[0]!.data.text).not.toContain('"type":"status"');

    const sections = buildTimelineSections(herderTimeline, [{
      id: 't2', sessionId: 's1', prompt: 'Inspect repo', status: 'completed',
      createdAt: '2026-11-28T10:00:00.000Z', updatedAt: '2026-11-28T10:00:03.000Z'
    }]);
    const activity = sections.find(s => s.kind === 'activity');
    const finalText = sections.find(s => s.kind === 'event' && s.final);
    expect(activity).toBeDefined();
    expect(finalText?.kind === 'event' && finalText.event.data.text).toBe('All 12 tests passed.');
    if (activity?.kind === 'activity') {
      const steps = buildActivitySteps(activity.groups);
      expect(steps).toHaveLength(1);
      expect(steps[0]!.kind).toBe('terminal');
    }
  });

  it('strictly orders user_message above startup herder_blocked across both live SSE re-anchor and historical reload', () => {
    // 1. Live SSE + DB reload with startup permission before user_message, then re-anchored with taskId after user_message
    const liveReanchoredEvents: DockEvent[] = [
      {
        id: 'e_perm_start', sequence: 2, type: 'permission_request', timestamp: '2026-11-30T01:00:00.000Z',
        data: { id: 'p_boot', source: 'herder_blocked', status: 'pending', title: 'Do you trust this folder?', preview: '/tmp/repo\n  1. Yes, proceed\n❯ 2. No, exit' }
      },
      {
        id: 'e_user_1', sequence: 4, type: 'text', timestamp: '2026-11-30T01:00:01.000Z',
        data: { role: 'user', text: 'Inspect this workspace', taskId: 't_boot_1' }
      },
      {
        id: 'e_perm_bound', sequence: 5, type: 'permission_request', timestamp: '2026-11-30T01:00:01.100Z',
        data: { id: 'p_boot', taskId: 't_boot_1', source: 'herder_blocked', status: 'pending', title: 'Do you trust this folder?', preview: '/tmp/repo\n  1. Yes, proceed\n❯ 2. No, exit' }
      }
    ];
    const timeline1 = buildTimeline(liveReanchoredEvents);
    const userIdx1 = timeline1.findIndex(e => e.type === 'text' && e.data.role === 'user');
    const blockedIdx1 = timeline1.findIndex(e => e.type === 'permission_request' && e.data.source === 'herder_blocked');
    expect(userIdx1).toBe(0);
    expect(blockedIdx1).toBeGreaterThan(userIdx1);

    const sections1 = buildTimelineSections(timeline1, [{
      id: 't_boot_1', sessionId: 's1', prompt: 'Inspect this workspace', status: 'running',
      createdAt: '2026-11-30T01:00:01.000Z', updatedAt: '2026-11-30T01:00:01.000Z'
    }]);
    const secUserIdx1 = sections1.findIndex(s => s.kind === 'event' && s.event.data.role === 'user');
    const secBlockedIdx1 = sections1.findIndex(s => s.kind === 'event' && s.event.type === 'permission_request');
    expect(secUserIdx1).toBe(0);
    expect(secBlockedIdx1).toBeGreaterThan(secUserIdx1);

    // 2. Historical DB / optimistic frame where permission still sits before user_message without a re-anchor event
    const legacyPreUserEvents: DockEvent[] = [
      {
        id: 'e_perm_old', sequence: 2, type: 'permission_request', timestamp: '2026-11-30T01:00:00.000Z',
        data: { id: 'p_old', source: 'herder_blocked', status: 'pending', title: 'Do you trust this folder?' }
      },
      {
        id: 'e_user_old', sequence: 4, type: 'text', timestamp: '2026-11-30T01:00:01.000Z',
        data: { role: 'user', text: 'First question', taskId: 't_old_1' }
      }
    ];
    const sections2 = buildTimelineSections(buildTimeline(legacyPreUserEvents), [{
      id: 't_old_1', sessionId: 's2', prompt: 'First question', status: 'running',
      createdAt: '2026-11-30T01:00:01.000Z', updatedAt: '2026-11-30T01:00:01.000Z'
    }]);
    const secUserIdx2 = sections2.findIndex(s => s.kind === 'event' && s.event.data.role === 'user');
    const secBlockedIdx2 = sections2.findIndex(s => s.kind === 'event' && s.event.type === 'permission_request');
    expect(secUserIdx2).toBe(0);
    expect(secBlockedIdx2).toBe(1);
    expect(sections2[0]!.turnId).toBe(sections2[1]!.turnId);
  });

  it('renders Tier A semantic cards without terminal dump, Tier B collapsed strip without left/right duplication, and compact 1-line resolved rows in zh-CN and en-US', () => {
    const rawEvent: DockEvent = {
      id: 'rt1', sequence: 2, type: 'raw_terminal', timestamp: '2026-11-28T10:00:01.000Z',
      data: { source: 'herder', text: '\u001b[36mRunning tests...\u001b[0m\nPASS 4/4' }
    };
    const trustEvent: DockEvent = {
      id: 'perm_trust', sequence: 3, type: 'permission_request', timestamp: '2026-11-28T10:00:02.000Z',
      data: {
        id: 'p_trust',
        source: 'herder_blocked',
        status: 'pending',
        title: 'Do you trust this folder?',
        preview: '──────────────────────\n  Do you trust this folder?\n  /tmp/demo-project\n    1. Yes, proceed\n  ❯ 2. No, exit'
      }
    };
    const updateEvent: DockEvent = {
      id: 'perm_update', sequence: 4, type: 'permission_request', timestamp: '2026-11-28T10:00:03.000Z',
      data: {
        id: 'p_update',
        source: 'herder_blocked',
        status: 'pending',
        title: 'Waiting for interactive terminal confirmation',
        preview: '✨ Update available! 0.117.0 -> 0.118.0\n› 1. Update now\n  2. Skip'
      }
    };
    const loginEvent: DockEvent = {
      id: 'perm_login', sequence: 5, type: 'permission_request', timestamp: '2026-11-28T10:00:04.000Z',
      data: {
        id: 'p_login',
        source: 'herder_blocked',
        status: 'pending',
        title: 'CLI requires sign-in in Live Terminal',
        preview: 'Login to TRAE CLI\nPress Enter to open browser'
      }
    };
    const trustResolvedEvent: DockEvent = {
      ...trustEvent,
      id: 'perm_trust_done',
      sequence: 6,
      data: { ...trustEvent.data, status: 'approved', resolvedVia: 'semantic' }
    };
    const loginResolvedEvent: DockEvent = {
      ...loginEvent,
      id: 'perm_login_done',
      sequence: 7,
      data: { ...loginEvent.data, status: 'approved', resolvedVia: 'terminal' }
    };

    const groups = [{
      id: 'g1', label: 'Live Terminal Output', labelTitle: 'Live Terminal Output',
      events: [rawEvent], startedAt: ''
    }];

    // 1. zh-CN Tier A trust_folder & cli_update -> semantic buttons, clean path/version, ZERO raw terminal dump, ZERO simulated keys
    setLocalePreference('zh-CN');
    const zhTierAHtml = renderToStaticMarkup(
      createElement(I18nProvider, { locale: 'zh-CN' },
        createElement('div', null,
          createElement(ActivityPanel, {
            groups, ongoing: true, sessionId: 's1', modelLabel: 'Claude',
            onOpenLiveTerminal: () => {}
          }),
          createElement(TimelineItem, {
            event: trustEvent, sessionId: 's1', sessionCwd: '/tmp/demo-project',
            onOpenLiveTerminal: () => {},
            onResolveHerderPermission: () => {},
            liveTerminalActive: false
          }),
          createElement(TimelineItem, {
            event: updateEvent, sessionId: 's1',
            onOpenLiveTerminal: () => {},
            onResolveHerderPermission: () => {},
            liveTerminalActive: false
          })
        )
      )
    );
    expect(zhTierAHtml).toContain('实时终端输出');
    expect(zhTierAHtml).toContain('允许访问此工作目录？');
    expect(zhTierAHtml).toContain('/tmp/demo-project');
    expect(zhTierAHtml).toContain('信任并继续');
    expect(zhTierAHtml).toContain('拒绝');
    expect(zhTierAHtml).toContain('查看终端');
    expect(zhTierAHtml).toContain('CLI 有新版本可用');
    expect(zhTierAHtml).toContain('0.117.0 -&gt; 0.118.0');
    expect(zhTierAHtml).toContain('跳过更新并继续');
    expect(zhTierAHtml).not.toContain('data-herder-blocked-preview');
    expect(zhTierAHtml).not.toContain('>Ctrl+C<');
    expect(zhTierAHtml).not.toContain('>Esc<');
    expect(zhTierAHtml).not.toContain('>Enter<');
    expect(zhTierAHtml).not.toContain('>↑<');
    expect(zhTierAHtml).not.toContain('>↓<');

    // 2. zh-CN Tier B login: terminal closed -> shows 2~4 line preview + "在实时终端中处理"
    const zhTierBClosedHtml = renderToStaticMarkup(
      createElement(I18nProvider, { locale: 'zh-CN' },
        createElement(TimelineItem, {
          event: loginEvent, sessionId: 's1',
          onOpenLiveTerminal: () => {},
          liveTerminalActive: false
        })
      )
    );
    expect(zhTierBClosedHtml).toContain('终端等待登录认证');
    expect(zhTierBClosedHtml).toContain('data-herder-blocked-preview=""');
    expect(zhTierBClosedHtml).toContain('Login to TRAE CLI');
    expect(zhTierBClosedHtml).toContain('在实时终端中处理');

    // 3. zh-CN Tier B login: right Agent PTY active -> collapses to single-line strip with ZERO duplicated preview!
    const zhTierBActiveHtml = renderToStaticMarkup(
      createElement(I18nProvider, { locale: 'zh-CN' },
        createElement(TimelineItem, {
          event: loginEvent, sessionId: 's1',
          onOpenLiveTerminal: () => {},
          liveTerminalActive: true
        })
      )
    );
    expect(zhTierBActiveHtml).toContain('data-herder-terminal-synced="true"');
    expect(zhTierBActiveHtml).toContain('正在右侧实时终端等待登录认证');
    expect(zhTierBActiveHtml).toContain('聚焦终端');
    expect(zhTierBActiveHtml).not.toContain('data-herder-blocked-preview');
    expect(zhTierBActiveHtml).not.toContain('Login to TRAE CLI');

    // 4. zh-CN resolved -> ultra-compact single-line status row (zero amber card, zero buttons)
    const zhResolvedHtml = renderToStaticMarkup(
      createElement(I18nProvider, { locale: 'zh-CN' },
        createElement('div', null,
          createElement(TimelineItem, {
            event: trustResolvedEvent, sessionId: 's1', sessionCwd: '/tmp/demo-project',
            onOpenLiveTerminal: () => {},
            liveTerminalActive: false
          }),
          createElement(TimelineItem, {
            event: loginResolvedEvent, sessionId: 's1',
            onOpenLiveTerminal: () => {},
            liveTerminalActive: true
          })
        )
      )
    );
    expect(zhResolvedHtml).toContain('data-herder-blocked-compact="true"');
    expect(zhResolvedHtml).toContain('已信任工作目录');
    expect(zhResolvedHtml).toContain('已在实时终端完成处理');
    expect(zhResolvedHtml).not.toContain('border-amber-200');
    expect(zhResolvedHtml).not.toContain('<button');

    // 5. en-US Tier A, Tier B (closed & active), and compact resolved -> ZERO CJK leaks
    setLocalePreference('en-US');
    const enHtml = renderToStaticMarkup(
      createElement(I18nProvider, { locale: 'en-US' },
        createElement('div', null,
          createElement(ActivityPanel, {
            groups, ongoing: true, sessionId: 's1', modelLabel: 'Claude',
            onOpenLiveTerminal: () => {}
          }),
          createElement(TimelineItem, {
            event: trustEvent, sessionId: 's1', sessionCwd: '/tmp/demo-project',
            onOpenLiveTerminal: () => {},
            onResolveHerderPermission: () => {},
            liveTerminalActive: false
          }),
          createElement(TimelineItem, {
            event: updateEvent, sessionId: 's1',
            onOpenLiveTerminal: () => {},
            onResolveHerderPermission: () => {},
            liveTerminalActive: false
          }),
          createElement(TimelineItem, {
            event: loginEvent, sessionId: 's1',
            onOpenLiveTerminal: () => {},
            liveTerminalActive: true
          }),
          createElement(TimelineItem, {
            event: trustResolvedEvent, sessionId: 's1', sessionCwd: '/tmp/demo-project',
            onOpenLiveTerminal: () => {},
            liveTerminalActive: false
          })
        )
      )
    );
    expect(enHtml).toContain('Trust this workspace folder?');
    expect(enHtml).toContain('Trust &amp; Continue');
    expect(enHtml).toContain('Decline');
    expect(enHtml).toContain('CLI update available');
    expect(enHtml).toContain('Skip &amp; Continue');
    expect(enHtml).toContain('Waiting for sign-in in Live Terminal on the right');
    expect(enHtml).toContain('Focus Terminal');
    expect(enHtml).toContain('Trusted workspace folder');
    expect(enHtml.match(/[\u4e00-\u9fff]+/g)).toBeNull();

    // 6. Source guard: neither SessionPane nor TimelineItems retains simulated keystroke buttons or the duplicate sticky banner
    const sessionPaneSrc = readFileSync(new URL('./SessionPane.tsx', import.meta.url), 'utf8');
    const timelineItemsSrc = readFileSync(new URL('./TimelineItems.tsx', import.meta.url), 'utf8');
    expect(sessionPaneSrc).not.toContain('herder-blocked-banner');
    expect(sessionPaneSrc).not.toContain('sendHerderKeys');
    expect(timelineItemsSrc).not.toContain('HERDER_QUICK_KEYS');
    expect(timelineItemsSrc).not.toContain('onSendHerderKeys');
  });

  it('auto-opens Live Terminal ONLY for Tier B on desktop (never for Tier A semantic prompts or mobile), respects dismissal, and focuses via store', () => {
    const state = createHerderAutoTakeoverState();

    // Tier A (semantic) NEVER auto-opens right black terminal even on desktop!
    expect(evaluateHerderAutoTakeover(state, {
      sessionId: 's1', blocked: true, blockedEventId: 'p_trust', tier: 'semantic', isDesktop: true
    })).toBe('noop');

    // Mobile (< 1024px) never auto-opens even for Tier B
    expect(evaluateHerderAutoTakeover(state, {
      sessionId: 's1', blocked: true, blockedEventId: 'p1', tier: 'terminal', isDesktop: false
    })).toBe('noop');

    // Desktop (>= 1024px) Tier B auto-opens once
    expect(evaluateHerderAutoTakeover(state, {
      sessionId: 's1', blocked: true, blockedEventId: undefined, tier: 'terminal', isDesktop: true
    })).toBe('open');

    // Arriving permission_request ID for the same continuous block does NOT double-open
    expect(evaluateHerderAutoTakeover(state, {
      sessionId: 's1', blocked: true, blockedEventId: 'p1', tier: 'terminal', isDesktop: true
    })).toBe('noop');

    // User manually dismisses terminal / switches away and returns while p1 is still pending -> stays dismissed
    expect(evaluateHerderAutoTakeover(state, {
      sessionId: 's1', blocked: true, blockedEventId: 'p1', tier: 'terminal', isDesktop: true
    })).toBe('noop');

    // Back-to-back strictly new Tier B blocked prompt p2 -> auto-opens cleanly
    expect(evaluateHerderAutoTakeover(state, {
      sessionId: 's1', blocked: true, blockedEventId: 'p2', tier: 'terminal', isDesktop: true
    })).toBe('open');

    // Unblock clears active stretch (without forcibly closing user's terminal)
    expect(evaluateHerderAutoTakeover(state, {
      sessionId: 's1', blocked: false, blockedEventId: undefined, isDesktop: true
    })).toBe('noop');

    // Subsequent new Tier B blocked prompt p3 after unblock -> auto-opens cleanly again
    expect(evaluateHerderAutoTakeover(state, {
      sessionId: 's1', blocked: true, blockedEventId: 'p3', tier: 'terminal', isDesktop: true
    })).toBe('open');

    // Store openLiveTerminal opens terminal tab, sets paneOpen, and increments terminalFocusNonce on repeat focus
    useDockStore.setState({ primarySessionId: 's1', tabs: [], paneViews: {}, paneOpen: false, activeTabId: undefined, terminalModes: {} });
    useDockStore.getState().openLiveTerminal('s1', 's1');
    let snap = useDockStore.getState();
    expect(snap.paneOpen).toBe(true);
    expect(snap.activeTabId).toBe('terminal:s1');
    expect(snap.tabs.find(t => t.id === 'terminal:s1')?.terminalFocusNonce).toBe(1);

    useDockStore.getState().openLiveTerminal('s1', 's1');
    snap = useDockStore.getState();
    expect(snap.tabs.filter(t => t.id === 'terminal:s1')).toHaveLength(1);
    expect(snap.tabs.find(t => t.id === 'terminal:s1')?.terminalFocusNonce).toBe(2);

    useDockStore.getState().setTerminalMode('s1', 'agent');
    expect(useDockStore.getState().terminalModes['s1']).toBe('agent');
    useDockStore.getState().setTerminalMode('s1', 'shell');
    expect(useDockStore.getState().terminalModes['s1']).toBe('shell');
  });

  it('renders ExecutionEnginePanel with zero CJK leaks in en-US and full controls in zh-CN', () => {
    const overview = sampleOverview();

    setLocalePreference('zh-CN');
    const zhQc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const zhHtml = renderToStaticMarkup(
      createElement(QueryClientProvider, { client: zhQc },
        createElement(I18nProvider, { locale: 'zh-CN' },
          createElement(ExecutionEnginePanel, { initialOverview: overview, agents: sampleAgents })
        )
      )
    );
    expect(zhHtml).toContain('全局默认执行引擎');
    expect(zhHtml).toContain('ACPX');
    expect(zhHtml).toContain('Herdr (Direct CLI)');
    expect(zhHtml).toContain('Herdr 已连接（v0.9.5）');
    expect(zhHtml).toContain('共享默认会话');
    // 渐进式披露：默认折叠 3 个高级区块并展示已自定义摘要
    expect(zhHtml).toContain('data-settings-disclosure="engines-per-agent-advanced"');
    expect(zhHtml).toContain('data-settings-disclosure="engines-socket-advanced"');
    expect(zhHtml).toContain('data-settings-disclosure="engines-adapters-advanced"');
    expect(zhHtml).toContain('已覆写 2 个 Agent');

    const zhExpandedHtml = renderToStaticMarkup(
      createElement(QueryClientProvider, { client: zhQc },
        createElement(I18nProvider, { locale: 'zh-CN' },
          createElement(ExecutionEnginePanel, { initialOverview: overview, agents: sampleAgents, defaultOpenAdvanced: true })
        )
      )
    );
    expect(zhExpandedHtml).toContain('Antigravity');
    expect(zhExpandedHtml).toContain('Trae CLI JSONL');
    expect(zhExpandedHtml).toContain('Herdr PTY 托管');

    setLocalePreference('en-US');
    const enQc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const enHtml = renderToStaticMarkup(
      createElement(QueryClientProvider, { client: enQc },
        createElement(I18nProvider, { locale: 'en-US' },
          createElement(ExecutionEnginePanel, { initialOverview: overview, agents: sampleAgents, defaultOpenAdvanced: true })
        )
      )
    );
    expect(enHtml).toContain('Default Execution Engine');
    expect(enHtml).toContain('Herdr Connected (v0.9.5)');
    expect(enHtml).toContain('Shared Default');
    expect(enHtml).toContain('Antigravity');
    expect(enHtml).toContain('Trae CLI JSONL');
    expect(enHtml).toContain('Herdr PTY Hosted');
    expect(enHtml.match(/[\u4e00-\u9fff]+/g)).toBeNull();

    const customOverview = sampleOverview();
    customOverview.herderStatus = { ...customOverview.herderStatus, isolationMode: 'custom', socketPath: '/tmp/custom-herdr.sock' };
    setLocalePreference('zh-CN');
    const customZhHtml = renderToStaticMarkup(
      createElement(QueryClientProvider, { client: new QueryClient({ defaultOptions: { queries: { retry: false } } }) },
        createElement(I18nProvider, { locale: 'zh-CN' },
          createElement(ExecutionEnginePanel, { initialOverview: customOverview, agents: sampleAgents })
        )
      )
    );
    expect(customZhHtml).toContain('自定义 Socket');
    const customZhBanner = customZhHtml.match(/data-testid="herder-health-banner"[\s\S]*?<\/div>\s*<\/div>/)?.[0] ?? '';
    expect(customZhBanner).toContain('自定义 Socket');
    expect(customZhBanner).not.toContain('共享默认会话');

    setLocalePreference('en-US');
    const customEnHtml = renderToStaticMarkup(
      createElement(QueryClientProvider, { client: new QueryClient({ defaultOptions: { queries: { retry: false } } }) },
        createElement(I18nProvider, { locale: 'en-US' },
          createElement(ExecutionEnginePanel, { initialOverview: customOverview, agents: sampleAgents })
        )
      )
    );
    expect(customEnHtml).toContain('Custom Socket');
    expect(customEnHtml.match(/[\u4e00-\u9fff]+/g)).toBeNull();
  });

  it('closes BUG-09 & BUG-01: uninstalled Herdr click guard, explicit error banners, and dirty guard wiring', async () => {
    const { readFileSync } = await import('node:fs');
    const { dirname, join } = await import('node:path');
    const { fileURLToPath } = await import('node:url');
    const dir = dirname(fileURLToPath(import.meta.url));
    const source = readFileSync(join(dir, 'ExecutionEnginePanel.tsx'), 'utf8');
    // BUG-09: 未装 Herdr 时点击卡片不直接发 PUT defaultEngine='herder'，改为引导安装
    expect(source).toContain('data-testid="herder-not-installed-guard"');
    expect(source).toContain('const herderReady = Boolean(herderStatus?.binaryFound || herderStatus?.reachable)');
    expect(source).toContain('setHerderInstallPromptOpen(true)');
    // BUG-09: reProbe / saveSettings / updateAgentEngine 错误均显式渲染并可重试
    expect(source).toContain('reProbe.error &&');
    expect(source).toContain('saveSettings.error &&');
    expect(source).toContain('updateAgentEngine.error &&');
    // BUG-01: Socket 草稿接入脏状态拦截
    expect(source).toContain("useSettingsDirtyGuard('execution-engines-socket'");
  });

  it('shows honest PTY degradation note in SessionUsagePopoverBody when usageMetrics is false', () => {
    const ptyCaps = resolveEngineCapabilities('herder', undefined, { agentId: 'kimi' });
    expect(ptyCaps.usageMetrics).toBe(false);

    setLocalePreference('en-US');
    const html = renderToStaticMarkup(
      createElement(I18nProvider, { locale: 'en-US' },
        createElement(SessionUsagePopoverBody, {
          agentId: 'kimi',
          agentName: 'Kimi CLI',
          context: {},
          engineCapabilities: ptyCaps,
          onOpenDashboard: () => {}
        })
      )
    );
    expect(html).toContain('Herdr PTY mode records turn duration only');
    expect(CJK_RE.test(html)).toBe(false);
  });

  it('suppresses raw_terminal in Herdr JSONL turns and strips TUI footer chrome in PTY fallback turns (BUG-19)', () => {
    // 1. Historical / mixed Herdr JSONL turn: raw_terminal must be stripped so timeline matches ACPX cleanliness
    const jsonlTurnEvents: DockEvent[] = [
      { id: 'u1', sequence: 1, type: 'text', timestamp: '2026-11-29T00:00:00.000Z', data: { role: 'user', text: 'Check package.json', taskId: 't_jsonl' } },
      { id: 'r1', sequence: 2, type: 'raw_terminal', timestamp: '2026-11-29T00:00:01.000Z', data: { source: 'herder', text: '▸▸ bypass permissions on (shift+tab to cycle) · esc to interrupt' } },
      { id: 'th1', sequence: 3, type: 'thinking', timestamp: '2026-11-29T00:00:02.000Z', data: { text: 'Inspecting package.json fields' } },
      { id: 'tc1', sequence: 4, type: 'tool_call', timestamp: '2026-11-29T00:00:03.000Z', data: { id: 'tool_1', name: 'Read', input: { path: 'package.json' }, status: 'running' } },
      { id: 'tr1', sequence: 5, type: 'tool_result', timestamp: '2026-11-29T00:00:04.000Z', data: { id: 'tool_1', name: 'Read', output: '{"name":"demo"}', status: 'completed' } },
      { id: 'r2', sequence: 6, type: 'raw_terminal', timestamp: '2026-11-29T00:00:05.000Z', data: { source: 'herder', text: 'Read package.json\n▸▸ bypass permissions on (shift+tab to cycle)' } },
      { id: 'a1', sequence: 7, type: 'text', timestamp: '2026-11-29T00:00:06.000Z', data: { text: 'Package name is demo.' } }
    ];

    // Even with showRawTerminal: false (new Herdr · JSONL sessions), zero raw_terminal enters timeline
    const jsonlTimelineOff = buildTimeline(jsonlTurnEvents, [], [], { showRawTerminal: false });
    expect(jsonlTimelineOff.some(e => e.type === 'raw_terminal')).toBe(false);

    // Even if showRawTerminal: true (historical DB events), buildTimelineSections drops raw_terminal when structured activity exists
    const jsonlTimelineOn = buildTimeline(jsonlTurnEvents, [], [], { showRawTerminal: true });
    const jsonlSections = buildTimelineSections(jsonlTimelineOn, [{
      id: 't_jsonl', sessionId: 's_jsonl', prompt: 'Check package.json', status: 'completed',
      createdAt: '2026-11-29T00:00:00.000Z', updatedAt: '2026-11-29T00:00:06.000Z'
    }]);
    const jsonlActivity = jsonlSections.find(s => s.kind === 'activity');
    expect(jsonlActivity?.kind).toBe('activity');
    if (jsonlActivity?.kind === 'activity') {
      const steps = buildActivitySteps(jsonlActivity.groups);
      expect(steps.map(s => s.kind)).toEqual(['thinking', 'tools']);
    }

    // 2. Pure PTY fallback turn: strips pure status-bar chrome, merges scattered chunks into 1 step, and uses meaningful preview subtitle
    const ptyTurnEvents: DockEvent[] = [
      { id: 'pu1', sequence: 1, type: 'text', timestamp: '2026-11-29T00:01:00.000Z', data: { role: 'user', text: 'Run audit', taskId: 't_pty' } },
      { id: 'pr1', sequence: 2, type: 'raw_terminal', timestamp: '2026-11-29T00:01:01.000Z', data: { source: 'herder', text: '▸▸ bypass permissions on (shift+tab to cycle)' } },
      { id: 'pr2', sequence: 3, type: 'raw_terminal', timestamp: '2026-11-29T00:01:02.000Z', data: { source: 'herder', text: 'Scanning workspace...\n← for agents · ? for shortcuts ⚠ 1 warning · f2 to view' } },
      { id: 'pr3', sequence: 4, type: 'raw_terminal', timestamp: '2026-11-29T00:01:03.000Z', data: { source: 'herder', text: 'Audit PASS 5/5\n~/workspace/agent-dock-herder · feat/herder-engine' } },
      { id: 'pa1', sequence: 5, type: 'text', timestamp: '2026-11-29T00:01:04.000Z', data: { text: 'Audit finished: 5/5 passed.' } }
    ];
    const ptyTimeline = buildTimeline(ptyTurnEvents, [], [], { showRawTerminal: true });
    const ptySections = buildTimelineSections(ptyTimeline, [{
      id: 't_pty', sessionId: 's_pty', prompt: 'Run audit', status: 'completed',
      createdAt: '2026-11-29T00:01:00.000Z', updatedAt: '2026-11-29T00:01:04.000Z'
    }]);
    const ptyActivity = ptySections.find(s => s.kind === 'activity');
    expect(ptyActivity?.kind).toBe('activity');
    if (ptyActivity?.kind === 'activity') {
      const steps = buildActivitySteps(ptyActivity.groups);
      expect(steps).toHaveLength(1);
      expect(steps[0]!.kind).toBe('terminal');
      if (steps[0]!.kind === 'terminal') {
        const txt = String(steps[0]!.event.data.text);
        expect(txt).toContain('Scanning workspace...');
        expect(txt).toContain('Audit PASS 5/5');
        expect(txt).not.toContain('bypass permissions on');
        expect(txt).not.toContain('for shortcuts');
        expect(txt).not.toContain('feat/herder-engine');
      }
      setLocalePreference('zh-CN');
      const rendered = renderToStaticMarkup(
        createElement(I18nProvider, { locale: 'zh-CN' },
          createElement(ActivityPanel, {
            groups: ptyActivity.groups, ongoing: false, forceOpen: true, sessionId: 's_pty', modelLabel: 'Kimi', hasAnswer: true, taskStatus: 'completed'
          })
        )
      );
      expect(rendered).toContain('Audit PASS 5/5');
      expect(rendered).not.toContain('bypass permissions on');
    }
  });

  it('renders one-click Herdr auto-install UI, managed path badge, progress bar, unsupported notice, and DraftComposer inline banner with zero en-US CJK leaks', () => {
    // 1. Offline / missing binary -> one-click Auto-Install CTA + collapsible manual commands
    const missingOverview = sampleOverview();
    missingOverview.herderStatus = {
      ...missingOverview.herderStatus,
      binaryFound: false,
      resolvedBinaryPath: undefined,
      binarySource: 'none',
      binaryVersion: undefined,
      socketExists: false,
      reachable: false,
      serverVersion: undefined,
      activeAgentCount: undefined,
      canAutoInstall: true
    };

    const renderPanel = (locale: 'zh-CN' | 'en-US', overview: ExecutionEngineOverview) => {
      setLocalePreference(locale);
      return renderToStaticMarkup(
        createElement(QueryClientProvider, { client: new QueryClient({ defaultOptions: { queries: { retry: false } } }) },
          createElement(I18nProvider, { locale },
            createElement(ExecutionEnginePanel, { initialOverview: overview, agents: sampleAgents })
          )
        )
      );
    };

    const missingZh = renderPanel('zh-CN', missingOverview);
    expect(missingZh).toContain('一键安装 Herdr');
    expect(missingZh).toContain('herder-auto-install-btn');
    expect(missingZh).toContain('herder-manual-install-toggle');
    expect(missingZh).toContain('~/.agentdock/bin/herdr');

    const missingEn = renderPanel('en-US', missingOverview);
    expect(missingEn).toContain('Install Herdr');
    expect(missingEn).toContain('herder-auto-install-btn');
    expect(missingEn).toContain('~/.agentdock/bin/herdr');
    expect(CJK_RE.test(missingEn)).toBe(false);

    // 2. Managed binary installed -> AgentDock Managed badge + Update button
    const managedOverview = sampleOverview();
    managedOverview.herderStatus = {
      ...managedOverview.herderStatus,
      binaryFound: true,
      binarySource: 'managed',
      resolvedBinaryPath: '/Users/dev/.agentdock/bin/herdr',
      managedBinaryPath: '/Users/dev/.agentdock/bin/herdr',
      canAutoInstall: true
    };
    const managedZh = renderPanel('zh-CN', managedOverview);
    expect(managedZh).toContain('AgentDock 托管 · ~/.agentdock/bin/herdr');
    expect(managedZh).toContain('herder-reinstall-btn');

    const managedEn = renderPanel('en-US', managedOverview);
    expect(managedEn).toContain('AgentDock Managed · ~/.agentdock/bin/herdr');
    expect(managedEn).toContain('herder-reinstall-btn');
    expect(CJK_RE.test(managedEn)).toBe(false);

    // 3. In-progress downloading state -> live progress bar
    const installingOverview = sampleOverview();
    installingOverview.herderStatus = {
      ...missingOverview.herderStatus,
      installState: {
        phase: 'downloading',
        inProgress: true,
        progress: 48,
        downloadedBytes: 5 * 1024 * 1024,
        totalBytes: 10 * 1024 * 1024,
        targetVersion: '0.9.5'
      }
    };
    const installingZh = renderPanel('zh-CN', installingOverview);
    expect(installingZh).toContain('herder-install-progress');
    expect(installingZh).toContain('正在下载 Herdr v0.9.5');
    expect(installingZh).toContain('48%');

    const installingEn = renderPanel('en-US', installingOverview);
    expect(installingEn).toContain('Downloading Herdr v0.9.5');
    expect(installingEn).toContain('48%');
    expect(CJK_RE.test(installingEn)).toBe(false);

    // 4. Unsupported platform (Windows) -> clean unsupported notice, no auto-install button
    const winOverview = sampleOverview();
    winOverview.herderStatus = {
      ...missingOverview.herderStatus,
      canAutoInstall: false,
      autoInstallReason: 'One-click Herdr installation currently supports macOS and Linux (x64 / arm64).'
    };
    const winEn = renderPanel('en-US', winOverview);
    expect(winEn).toContain('herder-auto-install-unsupported');
    expect(winEn).not.toContain('herder-auto-install-btn');
    expect(winEn).toContain('agent-dock herder install');
    expect(winEn).toContain('brew install herdr');
    expect(CJK_RE.test(winEn)).toBe(false);

    // 5. DraftHerdrInstallBanner across missing, installing, and ready states in zh-CN & en-US
    const renderBanner = (
      locale: 'zh-CN' | 'en-US',
      props: Partial<Parameters<typeof DraftHerdrInstallBanner>[0]> = {}
    ) => {
      setLocalePreference(locale);
      return renderToStaticMarkup(
        createElement(I18nProvider, { locale },
          createElement(DraftHerdrInstallBanner, {
            herderStatus: missingOverview.herderStatus,
            isInstalling: false,
            onInstall: () => {},
            ...props
          })
        )
      );
    };

    const bannerMissingZh = renderBanner('zh-CN');
    expect(bannerMissingZh).toContain('draft-herder-install-btn');
    expect(bannerMissingZh).toContain('一键安装 Herdr');

    const bannerMissingEn = renderBanner('en-US');
    expect(bannerMissingEn).toContain('Install Herdr');
    expect(CJK_RE.test(bannerMissingEn)).toBe(false);

    const bannerInstallingEn = renderBanner('en-US', {
      isInstalling: true,
      liveInstallState: { phase: 'verifying', inProgress: true, progress: 92, targetVersion: '0.9.5' }
    });
    expect(bannerInstallingEn).toContain('Verifying SHA-256');
    expect(bannerInstallingEn).toContain('92%');
    expect(CJK_RE.test(bannerInstallingEn)).toBe(false);

    const bannerReadyZh = renderBanner('zh-CN', { justInstalledVersion: 'herdr 0.9.5' });
    expect(bannerReadyZh).toContain('已自动安装至托管目录并就绪');

    const bannerReadyEn = renderBanner('en-US', { justInstalledVersion: 'herdr 0.9.5' });
    expect(bannerReadyEn).toContain('installed and ready');
    expect(CJK_RE.test(bannerReadyEn)).toBe(false);
  });

  it('places execution engine selector & locked session badge in the Composer top-right corner above editor (never in bottom bar) with zero en-US CJK leaks', () => {
    const baseProps: Parameters<typeof Composer>[0] = {
      sessionId: 'sess_engine_pos',
      state: 'idle',
      value: '',
      references: [],
      sending: false,
      mode: 'queue',
      queuedTasks: [],
      skills: [],
      models: [{ id: 'claude-sonnet-4-5', name: 'Sonnet 4.5' }],
      reasoningEfforts: [{ id: 'high', name: 'High' }],
      currentModel: 'claude-sonnet-4-5',
      currentReasoningEffort: 'high',
      advertisedCommands: [],
      modelReadiness: { kind: 'ready' },
      switchingModel: false,
      switchingReasoningEffort: false,
      refreshingModels: false,
      agents: sampleAgents,
      currentAgentId: 'claude',
      onAgentChange: () => undefined,
      onChange: () => undefined,
      onReferencesChange: () => undefined,
      onModeChange: () => undefined,
      onSubmit: () => undefined,
      onInterrupt: () => undefined,
      onCancelQueued: () => undefined,
      onSteerQueued: () => undefined,
      onEditQueued: () => undefined,
      onModelChange: () => undefined,
      onReasoningEffortChange: () => undefined,
      onRefreshModels: () => undefined
    };

    const renderComposer = (locale: 'zh-CN' | 'en-US', overrides: Partial<Parameters<typeof Composer>[0]> = {}) => {
      setLocalePreference(locale);
      return renderToStaticMarkup(
        createElement(I18nProvider, { locale },
          createElement(TooltipProvider, null,
            createElement(Composer, { ...baseProps, ...overrides })
          )
        )
      );
    };

    // 1. DraftComposer / Draft mode: interactive engine selector lives in composer-top-bar (above editor), NOT in composer-bottom-bar
    const draftAcpxZh = renderComposer('zh-CN', {
      draft: true,
      engine: 'acpx',
      onEngineChange: () => undefined
    });
    const topBarIdx = draftAcpxZh.indexOf('data-testid="composer-top-bar"');
    const engineTriggerIdx = draftAcpxZh.indexOf('data-testid="composer-engine-trigger"');
    const editorIdx = draftAcpxZh.indexOf('class="composer-editor"');
    const bottomBarIdx = draftAcpxZh.indexOf('data-testid="composer-bottom-bar"');
    expect(topBarIdx).toBeGreaterThan(-1);
    expect(engineTriggerIdx).toBeGreaterThan(topBarIdx);
    expect(editorIdx).toBeGreaterThan(engineTriggerIdx);
    expect(bottomBarIdx).toBeGreaterThan(editorIdx);
    expect(draftAcpxZh.slice(bottomBarIdx)).not.toContain('composer-engine-trigger');
    expect(draftAcpxZh).toContain('data-has-top-bar="true"');
    expect(draftAcpxZh).toContain('data-engine="acpx"');
    expect(draftAcpxZh).toContain('>ACPX<');

    // 2. Draft mode Herdr available (emerald) vs missing (amber indicator dot) + en-US zero CJK
    const draftHerdrReadyEn = renderComposer('en-US', {
      draft: true,
      engine: 'herder',
      herderAvailable: true,
      onEngineChange: () => undefined
    });
    expect(draftHerdrReadyEn).toContain('data-testid="composer-engine-trigger"');
    expect(draftHerdrReadyEn).toContain('data-engine="herder"');
    expect(draftHerdrReadyEn).toContain('data-herder-available="true"');
    expect(draftHerdrReadyEn).toContain('border-emerald-200');
    expect(draftHerdrReadyEn).toContain('>Herdr<');
    expect(CJK_RE.test(draftHerdrReadyEn)).toBe(false);

    const draftHerdrMissingEn = renderComposer('en-US', {
      draft: true,
      engine: 'herder',
      herderAvailable: false,
      onEngineChange: () => undefined
    });
    expect(draftHerdrMissingEn).toContain('data-herder-available="false"');
    expect(draftHerdrMissingEn).toContain('border-amber-200');
    expect(draftHerdrMissingEn).toContain('bg-amber-500');
    expect(CJK_RE.test(draftHerdrMissingEn)).toBe(false);

    // 3. Draft with quotedText / references keeps top-bar above banners without collapsing editor padding
    const draftWithQuote = renderComposer('zh-CN', {
      draft: true,
      engine: 'acpx',
      quotedText: '上一条回复的引用内容',
      onClearQuote: () => undefined,
      onEngineChange: () => undefined
    });
    expect(draftWithQuote.indexOf('data-testid="composer-top-bar"')).toBeLessThan(draftWithQuote.indexOf('data-testid="composer-quote-bar"'));
    expect(draftWithQuote.indexOf('data-testid="composer-quote-bar"')).toBeLessThan(draftWithQuote.indexOf('class="composer-editor"'));
    expect(draftWithQuote).not.toContain('data-has-top-bar="true"');

    // 4. Draft with lockedTarget (companion mode) hides top-right engine slot completely
    const companionLocked = renderComposer('zh-CN', {
      draft: true,
      lockedTarget: createElement('span', null, '团子 · 主会话')
    });
    expect(companionLocked).not.toContain('data-testid="composer-top-bar"');
    expect(companionLocked).not.toContain('data-testid="composer-engine-trigger"');

    // 5. Active session Composer (!draft): locked engine badge renders in top-right corner with JSONL / PTY / ACPX labels
    const sessionHerdrJsonlEn = renderComposer('en-US', {
      draft: false,
      engine: 'herder',
      engineCapabilities: resolveEngineCapabilities('herder', undefined, { agentId: 'claude' }),
      engineTranscriptSource: 'claude-jsonl'
    });
    expect(sessionHerdrJsonlEn.indexOf('data-testid="composer-top-bar"')).toBeLessThan(sessionHerdrJsonlEn.indexOf('data-testid="session-engine-badge"'));
    expect(sessionHerdrJsonlEn.indexOf('data-testid="session-engine-badge"')).toBeLessThan(sessionHerdrJsonlEn.indexOf('class="composer-editor"'));
    expect(sessionHerdrJsonlEn).toContain('Herdr · JSONL');
    expect(sessionHerdrJsonlEn).toContain('border-emerald-200');
    expect(CJK_RE.test(sessionHerdrJsonlEn)).toBe(false);

    const sessionHerdrPtyEn = renderComposer('en-US', {
      draft: false,
      engine: 'herder',
      engineCapabilities: resolveEngineCapabilities('herder', undefined, { agentId: 'kimi' })
    });
    expect(sessionHerdrPtyEn).toContain('data-testid="session-engine-badge"');
    expect(sessionHerdrPtyEn).toContain('Herdr · PTY');
    expect(sessionHerdrPtyEn).toContain('border-amber-200');
    expect(CJK_RE.test(sessionHerdrPtyEn)).toBe(false);

    // Generic PTY transcriptSource is a truthy string but must NOT be mistaken for a JSONL sidecar.
    const sessionHerdrPtySourceEn = renderComposer('en-US', {
      draft: false,
      engine: 'herder',
      engineCapabilities: resolveEngineCapabilities('herder', undefined, { agentId: 'kimi' }),
      engineTranscriptSource: 'pty'
    });
    expect(sessionHerdrPtySourceEn).toContain('Herdr · PTY');
    expect(sessionHerdrPtySourceEn).not.toContain('Herdr · JSONL');
    expect(sessionHerdrPtySourceEn).toContain('border-amber-200');

    const sessionAcpxEn = renderComposer('en-US', {
      draft: false,
      engine: 'acpx',
      engineCapabilities: resolveEngineCapabilities('acpx')
    });
    expect(sessionAcpxEn).toContain('data-testid="session-engine-badge"');
    expect(sessionAcpxEn).toContain('>ACPX<');
    expect(CJK_RE.test(sessionAcpxEn)).toBe(false);

    // 6. Full DraftComposer SSR check (zh-CN & en-US)
    const renderDraft = (locale: 'zh-CN' | 'en-US') => {
      setLocalePreference(locale);
      const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      qc.setQueryData(['execution-engines'], sampleOverview());
      return renderToStaticMarkup(
        createElement(QueryClientProvider, { client: qc },
          createElement(I18nProvider, { locale },
            createElement(TooltipProvider, null,
              createElement(DraftComposer, {
                agents: sampleAgents,
                sessions: [],
                onCreated: () => undefined
              })
            )
          )
        )
      );
    };
    const draftPageZh = renderDraft('zh-CN');
    expect(draftPageZh.indexOf('data-testid="composer-top-bar"')).toBeLessThan(draftPageZh.indexOf('class="composer-editor"'));
    expect(draftPageZh.slice(draftPageZh.indexOf('data-testid="composer-bottom-bar"'))).not.toContain('composer-engine-trigger');

    const draftPageEn = renderDraft('en-US');
    expect(draftPageEn).toContain('data-testid="composer-engine-trigger"');
    expect(CJK_RE.test(draftPageEn)).toBe(false);

    // 7. Source guard: right-aligned engine popover & SessionPane header only falls back to engineBadge when archived/stopped
    const composerSrc = readFileSync(new URL('./Composer.tsx', import.meta.url), 'utf8');
    const sessionPaneSrc = readFileSync(new URL('./SessionPane.tsx', import.meta.url), 'utf8');
    expect(composerSrc).toContain("panel === 'engine' ? 'right-0 sm:right-1 sm:w-[392px]'");
    expect(sessionPaneSrc).toContain('{(session.archivedAt || mainNeedsRestart) && engineBadge}');
    expect(sessionPaneSrc).toContain('engineTranscriptSource={session.engineMeta?.transcriptSource}');
  });

  it('deduplicates conflicting same-turn settled herder_blocked cards, renders interrupted dismissal & non-contradictory stopped trace, and displays localized tool_failure_loop warnings', () => {
    // 1. Version hint extraction prefers update line version (19.8.14) over earlier changelog version (v19.8.6)
    const ompVersionSummary = summarizeHerderBlockedPrompt({
      title: 'CLI update prompt',
      preview: 'Updated to v19.8.6 · 34 changes across 3 releases\nUpdate Available\nNew version 19.8.14 is available.'
    });
    expect(ompVersionSummary.versionHint).toBe('19.8.14');

    // 2. Duplicate settled herder_blocked rows in the same turn collapse cleanly, keeping explicit semantic resolution
    const duplicateBlockedEvents: DockEvent[] = [
      { id: 'u1', sequence: 1, type: 'text', timestamp: '2026-12-24T13:40:29.000Z', data: { role: 'user', text: 'hello', taskId: 't_dup' } },
      {
        id: 'p1', sequence: 2, type: 'permission_request', timestamp: '2026-12-24T13:40:41.000Z',
        data: { id: 'hb_1', source: 'herder_blocked', status: 'approved', resolvedVia: 'semantic', title: 'CLI update prompt', preview: 'Update Available\nNew version 19.8.14 is available.' }
      },
      {
        id: 'p2', sequence: 3, type: 'permission_request', timestamp: '2026-12-24T13:41:07.000Z',
        data: { id: 'hb_2', source: 'herder_blocked', status: 'approved', resolvedVia: 'terminal', title: 'CLI update prompt', preview: 'Update Available\nNew version 19.8.14 is available.' }
      },
      { id: 'th1', sequence: 4, type: 'thinking', timestamp: '2026-12-24T13:40:47.000Z', data: { text: 'Respond concisely' } },
      { id: 'a1', sequence: 5, type: 'text', timestamp: '2026-12-24T13:40:48.000Z', data: { text: 'Hello. What would you like to work on in AgentDock?' } }
    ];
    const sections = buildTimelineSections(buildTimeline(duplicateBlockedEvents), [{
      id: 't_dup', sessionId: 's_dup', prompt: 'hello', status: 'completed',
      createdAt: '2026-12-24T13:40:29.000Z', updatedAt: '2026-12-24T13:40:48.000Z'
    }]);
    const permSections = sections.filter(s => s.kind === 'event' && s.event.type === 'permission_request');
    expect(permSections).toHaveLength(1);
    expect(permSections[0]?.kind === 'event' && permSections[0].event.data.resolvedVia).toBe('semantic');

    // 3. Interrupted herder_blocked dismissal + ActivityPanel interrupted summary never contradict ("已处理 ... 已取消" / "Completed ... Cancelled")
    const interruptedPerm: DockEvent = {
      id: 'p_int', sequence: 2, type: 'permission_request', timestamp: '2026-12-24T13:41:07.000Z',
      data: { id: 'hb_int', source: 'herder_blocked', status: 'rejected', resolvedVia: 'interrupted', title: 'CLI update prompt', preview: 'Update Available\n1. Update now\n2. Skip' }
    };
    const sampleGroups = [{
      id: 'g_int', label: 'Thinking', labelTitle: 'Thinking',
      events: [{ id: 'th_i', sequence: 3, type: 'thinking', timestamp: '2026-12-24T13:40:30.000Z', data: { text: 'Thinking' } }],
      startedAt: '2026-12-24T13:40:30.000Z', completedAt: '2026-12-24T13:41:08.000Z'
    }];

    setLocalePreference('zh-CN');
    const zhInterruptedHtml = renderToStaticMarkup(
      createElement(I18nProvider, { locale: 'zh-CN' },
        createElement('div', null,
          createElement(TimelineItem, { event: interruptedPerm, sessionId: 's_int' }),
          createElement(ActivityPanel, {
            groups: sampleGroups, ongoing: false, hasAnswer: true, taskStatus: 'interrupted',
            sessionId: 's_int', modelLabel: 'OMP',
            startedAt: '2026-12-24T13:40:30.000Z', completedAt: '2026-12-24T13:41:08.000Z'
          })
        )
      )
    );
    expect(zhInterruptedHtml).toContain('已随任务停止取消等待');
    expect(zhInterruptedHtml).not.toContain('已在实时终端完成处理');
    expect(zhInterruptedHtml).toContain('已停止 · 用时 38 秒');
    expect(zhInterruptedHtml).not.toContain('已处理 38 秒');

    setLocalePreference('en-US');
    const enInterruptedHtml = renderToStaticMarkup(
      createElement(I18nProvider, { locale: 'en-US' },
        createElement('div', null,
          createElement(TimelineItem, { event: interruptedPerm, sessionId: 's_int' }),
          createElement(ActivityPanel, {
            groups: sampleGroups, ongoing: false, hasAnswer: true, taskStatus: 'interrupted',
            sessionId: 's_int', modelLabel: 'OMP',
            startedAt: '2026-12-24T13:40:30.000Z', completedAt: '2026-12-24T13:41:08.000Z'
          })
        )
      )
    );
    expect(enInterruptedHtml).toContain('Dismissed when task stopped');
    expect(enInterruptedHtml).toContain('Stopped after 38s');
    expect(enInterruptedHtml).toContain('1 step');
    expect(enInterruptedHtml).not.toContain('Completed in 38s');
    expect(enInterruptedHtml).not.toContain('1 steps');
    expect(CJK_RE.test(enInterruptedHtml)).toBe(false);

    // 4. tool_failure_loop status events update a single warning card in-place and render cleanly in zh-CN & en-US
    const loopTimeline = buildTimeline([
      { id: 'u_loop', sequence: 1, type: 'text', timestamp: '2026-12-24T13:42:06.000Z', data: { role: 'user', text: '更新下你自己', taskId: 't_loop' } },
      { id: 's_loop_1', sequence: 2, type: 'status', timestamp: '2026-12-24T13:42:20.000Z', data: { state: 'tool_failure_loop', failureKind: 'tool_not_found', consecutiveCount: 8, sampleError: 'Tool client_read not found. Did you mean read?' } },
      { id: 's_loop_2', sequence: 3, type: 'status', timestamp: '2026-12-24T13:43:00.000Z', data: { state: 'tool_failure_loop', failureKind: 'tool_not_found', consecutiveCount: 25, sampleError: 'Tool client_read not found. Did you mean read?' } }
    ]);
    const loopWarnings = loopTimeline.filter(e => e.type === 'warning' && e.data.warningKind === 'tool_loop');
    expect(loopWarnings).toHaveLength(1);
    expect(loopWarnings[0]?.data.consecutiveCount).toBe(25);

    setLocalePreference('zh-CN');
    const zhLoopHtml = renderToStaticMarkup(
      createElement(I18nProvider, { locale: 'zh-CN' }, createElement(TimelineItem, { event: loopWarnings[0]!, sessionId: 's_loop' }))
    );
    expect(zhLoopHtml).toContain('连续工具调用失败告警');
    expect(zhLoopHtml).toContain('已连续 25 次工具调用失败');
    expect(zhLoopHtml).toContain('Tool client_read not found');

    setLocalePreference('en-US');
    const enLoopHtml = renderToStaticMarkup(
      createElement(I18nProvider, { locale: 'en-US' }, createElement(TimelineItem, { event: loopWarnings[0]!, sessionId: 's_loop' }))
    );
    expect(enLoopHtml).toContain('Repeated Tool Failures Detected');
    expect(enLoopHtml).toContain('25 consecutive tool call failures');
    expect(CJK_RE.test(enLoopHtml)).toBe(false);
  });
});
