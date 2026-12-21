import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { describe, expect, it, vi } from 'vitest';
import type { WorkstreamsSnapshot } from '@agent-dock/agent-dock-shared';

vi.mock('../ComposerEditor', () => ({
  ComposerEditor: () => createElement('div', { 'data-testid': 'mock-composer-editor' })
}));
vi.mock('../AiTextAssist', () => ({
  AiTextAssistControl: () => null,
  AiUndoCapsule: () => null,
  useAiFlash: () => ({ flashClass: '', triggerFlash: () => undefined })
}));

import { TooltipProvider } from '../HoverTooltip';
import { StewardInspector } from './StewardInspector';
import type { WorkstreamsController } from './useWorkstreams';

function makeMutationStub() {
  return {
    mutate: vi.fn(),
    mutateAsync: vi.fn(),
    isPending: false,
    variables: undefined
  };
}

function makeHubStub(): WorkstreamsController {
  return {
    query: {} as WorkstreamsController['query'],
    snapshot: undefined,
    updateConfig: makeMutationStub() as unknown as WorkstreamsController['updateConfig'],
    sync: makeMutationStub() as unknown as WorkstreamsController['sync'],
    stop: makeMutationStub() as unknown as WorkstreamsController['stop'],
    chat: makeMutationStub() as unknown as WorkstreamsController['chat'],
    regenerate: makeMutationStub() as unknown as WorkstreamsController['regenerate'],
    setMode: makeMutationStub() as unknown as WorkstreamsController['setMode'],
    addPref: makeMutationStub() as unknown as WorkstreamsController['addPref'],
    deletePref: makeMutationStub() as unknown as WorkstreamsController['deletePref'],
    proposeByFilter: makeMutationStub() as unknown as WorkstreamsController['proposeByFilter'],
    applyProposal: makeMutationStub() as unknown as WorkstreamsController['applyProposal'],
    dismissProposal: makeMutationStub() as unknown as WorkstreamsController['dismissProposal'],
    restoreProposal: makeMutationStub() as unknown as WorkstreamsController['restoreProposal'],
    toggleLog: makeMutationStub() as unknown as WorkstreamsController['toggleLog'],
    update: makeMutationStub() as unknown as WorkstreamsController['update'],
    close: makeMutationStub() as unknown as WorkstreamsController['close'],
    reopen: makeMutationStub() as unknown as WorkstreamsController['reopen'],
    rework: makeMutationStub() as unknown as WorkstreamsController['rework']
  };
}

function makeOffSnapshot(): WorkstreamsSnapshot {
  return {
    workstreams: [],
    proposals: [],
    prefs: [],
    logs: [],
    steward: {
      enabled: false,
      autoTrack: false,
      includeRegularSessions: false,
      ancestorSessionIds: [],
      sessionState: 'off',
      acp: true,
      llm: true,
      agentId: 'antigravity',
      agentName: 'Google Antigravity',
      availableAgents: [
        { id: 'antigravity', name: 'Google Antigravity' },
        { id: 'claude', name: 'Claude Code', model: 'claude-sonnet-4-5' }
      ],
      model: 'rules',
      mode: 'manual_only',
      generation: 1,
      rounds: 0,
      maxRounds: 40,
      contextPercent: 0,
      callsToday: 0,
      dailyBudget: 60,
      syncing: false,
      usage: {
        sessionInputTokens: 0,
        sessionOutputTokens: 0,
        sessionCacheReadTokens: 0,
        sessionTotalTokens: 0,
        todayTotalTokens: 0,
        todayTurns: 0,
        todayCostUsd: 0
      }
    }
  };
}

describe('StewardInspector OFF-state interactive guidance & scroll-into-view guards (Issue #134)', () => {
  it('keeps prerequisite controls clickable (never silently disabled) in OFF state and renders 1-step auto-track opt-in inside confirm card', () => {
    const qc = new QueryClient();
    const snapshot = makeOffSnapshot();
    const hub = makeHubStub();

    const offHtml = renderToStaticMarkup(
      createElement(
        QueryClientProvider,
        { client: qc },
        createElement(
          TooltipProvider,
          null,
          createElement(StewardInspector, {
            mode: 'docked',
            snapshot,
            hub,
            onClearFocus: () => undefined,
            onClose: () => undefined
          })
        )
      )
    );

    // 后台自动追踪开关：关闭态下不得被硬 disabled，必须带 data-gated="true" 且可点击引导开启
    const autoTrackTag = /<button[^>]*data-testid="steward-autotrack-toggle"[^>]*>/.exec(offHtml)?.[0];
    expect(autoTrackTag).toBeDefined();
    expect(autoTrackTag).toContain('data-gated="true"');
    expect(autoTrackTag).not.toMatch(/\bdisabled(?:=|\s|>)/);

    // 立即梳理按钮：关闭态下不得被硬 disabled，点击可拉起确认开启卡
    const syncTag = /<button[^>]*data-testid="steward-sync"[^>]*>/.exec(offHtml)?.[0];
    expect(syncTag).toBeDefined();
    expect(syncTag).toContain('data-gated="true"');
    expect(syncTag).not.toMatch(/\bdisabled(?:=|\s|>)/);

    // 确认开启卡展开时包含一并开启后台自动追踪复选框，且零原生 <select>
    const confirmHtml = renderToStaticMarkup(
      createElement(
        QueryClientProvider,
        { client: qc },
        createElement(
          TooltipProvider,
          null,
          createElement(StewardInspector, {
            mode: 'docked',
            snapshot,
            hub,
            initialConfirmEnable: true,
            onClearFocus: () => undefined,
            onClose: () => undefined
          })
        )
      )
    );
    expect(confirmHtml).toContain('data-testid="steward-confirm-enable"');
    expect(confirmHtml).toContain('data-testid="steward-confirm-enable-autotrack-checkbox"');
    expect(confirmHtml).toContain('data-testid="steward-confirm-enable-submit"');
    expect(confirmHtml).not.toMatch(/<select(?:\s|>)/i);
  });

  it('guards scrollIntoView, focus & highlight flash on confirm card and MobileStewardPage OFF-state switches', () => {
    const inspectorSrc = readFileSync(resolve(__dirname, './StewardInspector.tsx'), 'utf8');
    expect(inspectorSrc).toContain("confirmCardRef.current?.scrollIntoView?.({ behavior: 'smooth', block: 'nearest' })");
    expect(inspectorSrc).toContain('confirmNonce');
    expect(inspectorSrc).toContain('ui-steward-confirm-flash');
    expect(inspectorSrc).toContain("openConfirmEnable('autotrack')");
    expect(inspectorSrc).toContain("openConfirmEnable('sync')");
    // 静默换代等操作具备 onError 反馈
    expect(inspectorSrc).toMatch(/hub\.regenerate\.mutate[\s\S]*?onError:/);

    const mobileStewardSrc = readFileSync(resolve(__dirname, '../mobile/MobileStewardPage.tsx'), 'utf8');
    expect(mobileStewardSrc).toContain('mobile-steward-off-autotrack-switch');
    expect(mobileStewardSrc).toContain('mobile-steward-off-regular-switch');
    expect(mobileStewardSrc).toContain('mobile-steward-enable-autotrack-checkbox');
    expect(mobileStewardSrc).toContain('openConfirmEnableSheet({ autoTrack: true })');

    const traceSrc = readFileSync(resolve(__dirname, './StewardSessionTrace.tsx'), 'utf8');
    expect(traceSrc).toContain('MarkdownContent');
    expect(traceSrc).toContain('stripStewardInternalMarkers');
    expect(traceSrc).not.toContain('whitespace-pre-wrap break-words text-[13px]');
  });
});
