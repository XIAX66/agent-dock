import { createElement } from 'react';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { renderToStaticMarkup } from 'react-dom/server';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  api,
  ApiRequestTimeoutError,
  WebAccessDeniedError,
  type AssistantState,
  type AssistantTask,
  type Session
} from '../api';
import { TooltipProvider } from '../HoverTooltip';
import { I18nProvider, resetLocaleForTest } from '../i18n';
import { CompanionCard, CompanionStripButton } from './CompanionCard';
import { CompanionEdge } from './CompanionEdge';
import {
  ASSISTANT_STATE_ERROR_BASE_INTERVAL_MS,
  ASSISTANT_STATE_ERROR_MAX_INTERVAL_MS,
  ASSISTANT_STATE_MAX_RETRIES,
  computeAssistantStateRefetchInterval,
  isAssistantAccessDenied,
  isAssistantStateLoaded,
  shouldRetryAssistantState,
  useCompanion,
  type CompanionInfo
} from './useCompanion';
import { useCompanionStore } from './companion-store';

const here = dirname(fileURLToPath(import.meta.url));
const webSrcDir = dirname(here);
const CJK_RE = /[\u4e00-\u9fff]/;

function makeSession(overrides: Partial<Session> = {}): Session {
  return {
    id: 'ses_main_1',
    agentId: 'codex',
    cwd: '/tmp/workspace',
    state: 'idle',
    createdAt: '2026-12-20T00:00:00.000Z',
    updatedAt: '2026-12-20T00:00:00.000Z',
    ...overrides
  } as Session;
}

function makeTask(id: string, overrides: Partial<AssistantTask> = {}): AssistantTask {
  return {
    id,
    title: `Task ${id}`,
    notes: '',
    doneWhen: [],
    state: 'running',
    round: 1,
    plan: false,
    createdAt: '2026-12-20T00:00:00.000Z',
    updatedAt: '2026-12-20T00:00:00.000Z',
    ...overrides
  };
}

function makeAssistantState(overrides: Partial<AssistantState> = {}): AssistantState {
  const mainSession = overrides.mainSession === undefined ? makeSession() : overrides.mainSession;
  return {
    mainSessionId: mainSession ? mainSession.id : null,
    mainSession,
    companion: mainSession ? { name: '小A同学', adoptedAt: '2026-12-20T00:00:00.000Z' } : null,
    tasks: [makeTask('atask_1'), makeTask('atask_2')],
    watches: [],
    drafts: [],
    ...overrides
  };
}

function createTestQueryClient(): QueryClient {
  return new QueryClient({
    defaultOptions: {
      queries: {
        retry: false,
        retryDelay: 0,
        refetchOnMount: false,
        retryOnMount: false,
        staleTime: 60_000,
        gcTime: 60_000
      }
    }
  });
}

function renderWithQueryClient(
  qc: QueryClient,
  element: ReturnType<typeof createElement>,
  locale: 'zh-CN' | 'en-US' = 'zh-CN'
): string {
  return renderToStaticMarkup(
    createElement(
      QueryClientProvider,
      { client: qc },
      createElement(
        I18nProvider,
        { locale },
        createElement(TooltipProvider, null, element)
      )
    )
  );
}

function inspectUseCompanion(qc: QueryClient, locale: 'zh-CN' | 'en-US' = 'zh-CN'): CompanionInfo {
  let captured: CompanionInfo | undefined;
  function Probe() {
    captured = useCompanion();
    return null;
  }
  renderWithQueryClient(qc, createElement(Probe), locale);
  if (!captured) throw new Error('Expected useCompanion() to capture CompanionInfo');
  return captured;
}

afterEach(() => {
  vi.restoreAllMocks();
  resetLocaleForTest('system', 'zh-CN');
  useCompanionStore.setState({ inviteDismissed: false, drawerOpen: false, bubble: undefined });
});

describe('assistant-state loaded / retry / backoff policy (Issue #170)', () => {
  it('marks loaded true whenever cached data exists unless explicitly denied with 401/403', () => {
    const sample = makeAssistantState();

    expect(isAssistantStateLoaded({ data: undefined, error: null })).toBe(false);
    expect(isAssistantStateLoaded({ data: undefined, error: new Error('500') })).toBe(false);
    expect(isAssistantStateLoaded({ data: undefined, error: new WebAccessDeniedError(403, 'Forbidden') })).toBe(false);

    expect(isAssistantStateLoaded({ data: sample, error: null })).toBe(true);
    expect(
      isAssistantStateLoaded({ data: sample, error: new ApiRequestTimeoutError(30_000, '/api/assistant/state') })
    ).toBe(true);
    expect(isAssistantStateLoaded({ data: sample, error: new Error('Internal Server Error') })).toBe(true);
    expect(isAssistantStateLoaded({ data: sample, error: new WebAccessDeniedError(401, 'Unauthorized') })).toBe(false);
    expect(isAssistantStateLoaded({ data: sample, error: new WebAccessDeniedError(403, 'Forbidden') })).toBe(false);
    expect(isAssistantStateLoaded({ data: sample, error: { status: 403 } })).toBe(false);
  });

  it('retries transient failures up to ASSISTANT_STATE_MAX_RETRIES but never retries 401/403', () => {
    expect(isAssistantAccessDenied(new WebAccessDeniedError(401, 'Unauthorized'))).toBe(true);
    expect(isAssistantAccessDenied(new WebAccessDeniedError(403, 'Forbidden'))).toBe(true);
    expect(isAssistantAccessDenied({ status: 403 })).toBe(true);
    expect(isAssistantAccessDenied(new ApiRequestTimeoutError(30_000, '/api/assistant/state'))).toBe(false);

    expect(shouldRetryAssistantState(0, new WebAccessDeniedError(401, 'Unauthorized'))).toBe(false);
    expect(shouldRetryAssistantState(0, new WebAccessDeniedError(403, 'Forbidden'))).toBe(false);

    const timeout = new ApiRequestTimeoutError(30_000, '/api/assistant/state');
    const serverErr = Object.assign(new Error('502 Bad Gateway'), { status: 502 });
    for (let attempt = 0; attempt < ASSISTANT_STATE_MAX_RETRIES; attempt += 1) {
      expect(shouldRetryAssistantState(attempt, timeout)).toBe(true);
      expect(shouldRetryAssistantState(attempt, serverErr)).toBe(true);
    }
    expect(shouldRetryAssistantState(ASSISTANT_STATE_MAX_RETRIES, timeout)).toBe(false);
    expect(shouldRetryAssistantState(ASSISTANT_STATE_MAX_RETRIES, serverErr)).toBe(false);
  });

  it('uses adaptive busy/idle polling when healthy, 30s for 401/403, and idempotent exponential backoff for transient errors', () => {
    const query = {
      state: {
        data: undefined as AssistantState | undefined,
        error: null as unknown,
        dataUpdateCount: 0,
        errorUpdateCount: 0
      }
    };

    // Unadopted idle -> 8s
    query.state.data = makeAssistantState({ mainSessionId: null, mainSession: null, companion: null, tasks: [] });
    expect(computeAssistantStateRefetchInterval(query)).toBe(8_000);

    // Unadopted with running SuperAgent task -> 2.5s
    query.state.data = makeAssistantState({
      mainSessionId: null,
      mainSession: null,
      companion: null,
      tasks: [makeTask('atask_sa', { state: 'running', ownerSessionId: 'ses_sa' })]
    });
    expect(computeAssistantStateRefetchInterval(query)).toBe(2_500);

    // Adopted idle -> 5s
    query.state.data = makeAssistantState({ tasks: [] });
    query.state.dataUpdateCount = 1;
    expect(computeAssistantStateRefetchInterval(query)).toBe(5_000);

    // Adopted busy -> 2.5s
    query.state.data = makeAssistantState({ tasks: [makeTask('atask_run')] });
    query.state.dataUpdateCount = 2;
    expect(computeAssistantStateRefetchInterval(query)).toBe(2_500);

    // 403 access denied stays quiet at 30s
    query.state.error = new WebAccessDeniedError(403, 'Session token restricted');
    query.state.errorUpdateCount = 1;
    expect(computeAssistantStateRefetchInterval(query)).toBe(ASSISTANT_STATE_ERROR_MAX_INTERVAL_MS);

    // Recover healthy -> baseline advances to errorUpdateCount = 1
    query.state.error = null;
    query.state.dataUpdateCount = 3;
    expect(computeAssistantStateRefetchInterval(query)).toBe(2_500);

    // 1st transient error after healthy -> 3s; repeated observer reads stay idempotent at 3s
    query.state.error = new ApiRequestTimeoutError(30_000, '/api/assistant/state');
    query.state.errorUpdateCount = 2;
    expect(computeAssistantStateRefetchInterval(query)).toBe(ASSISTANT_STATE_ERROR_BASE_INTERVAL_MS);
    expect(computeAssistantStateRefetchInterval(query)).toBe(ASSISTANT_STATE_ERROR_BASE_INTERVAL_MS);
    expect(computeAssistantStateRefetchInterval(query)).toBe(ASSISTANT_STATE_ERROR_BASE_INTERVAL_MS);

    // Consecutive failures escalate exponentially: 6s -> 12s -> 24s -> 30s -> 30s
    query.state.errorUpdateCount = 3;
    expect(computeAssistantStateRefetchInterval(query)).toBe(6_000);
    query.state.errorUpdateCount = 4;
    expect(computeAssistantStateRefetchInterval(query)).toBe(12_000);
    query.state.errorUpdateCount = 5;
    expect(computeAssistantStateRefetchInterval(query)).toBe(24_000);
    query.state.errorUpdateCount = 6;
    expect(computeAssistantStateRefetchInterval(query)).toBe(30_000);
    query.state.errorUpdateCount = 7;
    expect(computeAssistantStateRefetchInterval(query)).toBe(30_000);

    // After recovery (even if dataUpdateCount incremented before next error), backoff resets cleanly to 3s
    query.state.dataUpdateCount = 4;
    query.state.errorUpdateCount = 8;
    expect(computeAssistantStateRefetchInterval(query)).toBe(ASSISTANT_STATE_ERROR_BASE_INTERVAL_MS);
  });
});

describe('Companion UI resilience across initial load, background refetch failure, and recovery', () => {
  it('keeps CompanionCard, CompanionStripButton, and CompanionEdge hidden on initial pending and initial error', async () => {
    const qc = createTestQueryClient();
    vi.spyOn(api, 'sessions').mockResolvedValue([]);

    // 1. Initial pending (no data yet)
    const pendingInfo = inspectUseCompanion(qc);
    expect(pendingInfo.loaded).toBe(false);
    expect(pendingInfo.isError).toBe(false);
    expect(renderWithQueryClient(qc, createElement(CompanionCard, { active: false }))).toBe('');
    expect(renderWithQueryClient(qc, createElement(CompanionStripButton))).toBe('');
    expect(renderWithQueryClient(qc, createElement(CompanionEdge, { view: 'session' }))).toBe('');

    // 2. Initial 403 access denied -> 0 retries, stays hidden
    const deniedFetch = vi.fn(async () => {
      throw new WebAccessDeniedError(403, 'Session token restricted');
    });
    await qc.fetchQuery({
      queryKey: ['assistant-state'],
      queryFn: deniedFetch,
      retry: shouldRetryAssistantState,
      retryDelay: 0
    }).catch(() => undefined);

    expect(deniedFetch).toHaveBeenCalledTimes(1);
    const deniedInfo = inspectUseCompanion(qc);
    expect(deniedInfo.loaded).toBe(false);
    expect(deniedInfo.isError).toBe(true);
    expect(renderWithQueryClient(qc, createElement(CompanionCard, { active: false }))).toBe('');
    expect(renderWithQueryClient(qc, createElement(CompanionStripButton))).toBe('');
    expect(renderWithQueryClient(qc, createElement(CompanionEdge, { view: 'session' }))).toBe('');

    // 3. Initial transient 500 -> retries twice (3 attempts total), still no data so stays hidden
    const qc500 = createTestQueryClient();
    const fail500 = vi.fn(async () => {
      throw Object.assign(new Error('500 Internal Server Error'), { status: 500 });
    });
    await qc500.fetchQuery({
      queryKey: ['assistant-state'],
      queryFn: fail500,
      retry: shouldRetryAssistantState,
      retryDelay: 0
    }).catch(() => undefined);

    expect(fail500).toHaveBeenCalledTimes(1 + ASSISTANT_STATE_MAX_RETRIES);
    const initialErrInfo = inspectUseCompanion(qc500);
    expect(initialErrInfo.loaded).toBe(false);
    expect(initialErrInfo.isError).toBe(true);
    expect(renderWithQueryClient(qc500, createElement(CompanionCard, { active: false }))).toBe('');
    expect(renderWithQueryClient(qc500, createElement(CompanionStripButton))).toBe('');
    expect(renderWithQueryClient(qc500, createElement(CompanionEdge, { view: 'session' }))).toBe('');
  });

  it('recovers silently via retry when a single transient poll fails', async () => {
    const qc = createTestQueryClient();
    vi.spyOn(api, 'sessions').mockResolvedValue([]);
    const initial = makeAssistantState({ tasks: [makeTask('atask_1')] });
    const updated = makeAssistantState({ tasks: [makeTask('atask_1'), makeTask('atask_2')] });

    await qc.fetchQuery({
      queryKey: ['assistant-state'],
      queryFn: async () => initial,
      retry: shouldRetryAssistantState,
      retryDelay: 0
    });

    let calls = 0;
    const flakyRefetch = vi.fn(async () => {
      calls += 1;
      if (calls === 1) throw new ApiRequestTimeoutError(30_000, '/api/assistant/state');
      return updated;
    });

    await qc.fetchQuery({
      queryKey: ['assistant-state'],
      queryFn: flakyRefetch,
      staleTime: 0,
      retry: shouldRetryAssistantState,
      retryDelay: 0
    });

    expect(flakyRefetch).toHaveBeenCalledTimes(2);
    expect(qc.getQueryState(['assistant-state'])?.status).toBe('success');
    const info = inspectUseCompanion(qc);
    expect(info.loaded).toBe(true);
    expect(info.isError).toBe(false);
    expect(info.counts.open).toBe(2);
  });

  it('does NOT unmount CompanionCard, CompanionStripButton, or CompanionEdge when background refetch enters error state, shows lightweight sync hint, and recovers cleanly', async () => {
    const qc = createTestQueryClient();
    vi.spyOn(api, 'sessions').mockResolvedValue([]);

    const initialState = makeAssistantState({
      tasks: [makeTask('atask_1'), makeTask('atask_2')]
    });

    // Stage 1: Initial fetch succeeds
    await qc.fetchQuery({
      queryKey: ['assistant-state'],
      queryFn: async () => initialState,
      retry: shouldRetryAssistantState,
      retryDelay: 0
    });

    expect(qc.getQueryState(['assistant-state'])?.status).toBe('success');
    const healthyInfo = inspectUseCompanion(qc);
    expect(healthyInfo.loaded).toBe(true);
    expect(healthyInfo.isError).toBe(false);
    expect(healthyInfo.counts.open).toBe(2);

    const healthyCardHtml = renderWithQueryClient(qc, createElement(CompanionCard, { active: false }));
    const healthyStripHtml = renderWithQueryClient(qc, createElement(CompanionStripButton));
    const healthyEdgeHtml = renderWithQueryClient(qc, createElement(CompanionEdge, { view: 'session' }));

    expect(healthyCardHtml).toContain('小A同学');
    expect(healthyCardHtml).toContain('并行盯着 2 张便签');
    expect(healthyCardHtml).not.toContain('companion-sync-error');
    expect(healthyCardHtml).not.toContain('data-sync-error');
    expect(healthyStripHtml).toContain('小A同学');
    expect(healthyEdgeHtml).toContain('ui-edge-count');
    expect(healthyEdgeHtml).toContain('>2<');
    expect(healthyEdgeHtml).not.toContain('data-sync-error');

    // Stage 2: Background refetch fails and exhausts retries -> TanStack Query v5 flips status to 'error' (isSuccess === false) while keeping data
    const failingPoll = vi.fn(async () => {
      throw new ApiRequestTimeoutError(30_000, '/api/assistant/state');
    });
    await qc.fetchQuery({
      queryKey: ['assistant-state'],
      queryFn: failingPoll,
      staleTime: 0,
      retry: shouldRetryAssistantState,
      retryDelay: 0
    }).catch(() => undefined);

    const erroredQueryState = qc.getQueryState<AssistantState>(['assistant-state']);
    expect(erroredQueryState?.status).toBe('error');
    expect(erroredQueryState?.data).toBeDefined();

    // useCompanion().loaded MUST remain true while exposing isError: true
    const staleInfo = inspectUseCompanion(qc);
    expect(staleInfo.loaded).toBe(true);
    expect(staleInfo.isError).toBe(true);
    expect(staleInfo.adopted).toBe(true);
    expect(staleInfo.name).toBe('小A同学');
    expect(staleInfo.counts.open).toBe(2);

    // All three persistent surfaces MUST stay mounted with previous snapshot + lightweight sync hint
    const staleCardZh = renderWithQueryClient(qc, createElement(CompanionCard, { active: false }), 'zh-CN');
    const staleCardEn = renderWithQueryClient(
      qc,
      createElement(CompanionCard, { active: false }),
      'en-US'
    );
    const staleStripZh = renderWithQueryClient(qc, createElement(CompanionStripButton), 'zh-CN');
    const staleEdgeZh = renderWithQueryClient(qc, createElement(CompanionEdge, { view: 'session' }), 'zh-CN');
    const staleEdgeEn = renderWithQueryClient(qc, createElement(CompanionEdge, { view: 'session' }), 'en-US');

    expect(staleCardZh).toContain('ui-companion-card');
    expect(staleCardZh).toContain('小A同学');
    expect(staleCardZh).toContain('并行盯着 2 张便签');
    expect(staleCardZh).toContain('data-sync-error="true"');
    expect(staleCardZh).toContain('data-testid="companion-sync-error"');
    expect(staleCardZh).toContain('同步中断');

    // Bilingual en-US rendering (using non-CJK companion name to assert zero stray CJK)
    const qcEn = createTestQueryClient();
    await qcEn.fetchQuery({
      queryKey: ['assistant-state'],
      queryFn: async () => makeAssistantState({ companion: { name: 'Mochi', adoptedAt: '2026-12-20T00:00:00.000Z' } }),
      retry: shouldRetryAssistantState,
      retryDelay: 0
    });
    await qcEn.fetchQuery({
      queryKey: ['assistant-state'],
      queryFn: async () => {
        throw new Error('503 Service Unavailable');
      },
      staleTime: 0,
      retry: false
    }).catch(() => undefined);
    const staleEnPure = renderWithQueryClient(qcEn, createElement(CompanionCard, { active: false }), 'en-US');
    const staleEdgeEnPure = renderWithQueryClient(qcEn, createElement(CompanionEdge, { view: 'session' }), 'en-US');
    expect(staleEnPure).toContain('Sync paused');
    expect(staleCardEn).toContain('Sync paused');
    expect(CJK_RE.test(staleEnPure), `Stray CJK in en-US CompanionCard: ${staleEnPure}`).toBe(false);
    expect(CJK_RE.test(staleEdgeEnPure), `Stray CJK in en-US CompanionEdge: ${staleEdgeEnPure}`).toBe(false);
    expect(staleEdgeEn).toContain('Sync paused, retrying');

    expect(staleStripZh).toContain('data-sync-error="true"');
    expect(staleStripZh).toContain('小A同学');
    expect(staleEdgeZh).toContain('ui-edge-pill');
    expect(staleEdgeZh).toContain('>2<');
    expect(staleEdgeZh).toContain('data-sync-error="true"');

    // Stage 3: Next poll recovers with updated tasks -> data updates and sync-error hint clears
    const recoveredState = makeAssistantState({
      tasks: [
        makeTask('atask_1'),
        makeTask('atask_2'),
        makeTask('atask_3'),
        makeTask('atask_4', { state: 'needs_user' })
      ]
    });
    await qc.fetchQuery({
      queryKey: ['assistant-state'],
      queryFn: async () => recoveredState,
      staleTime: 0,
      retry: shouldRetryAssistantState,
      retryDelay: 0
    });

    expect(qc.getQueryState(['assistant-state'])?.status).toBe('success');
    const recoveredInfo = inspectUseCompanion(qc);
    expect(recoveredInfo.loaded).toBe(true);
    expect(recoveredInfo.isError).toBe(false);
    expect(recoveredInfo.counts.open).toBe(4);
    expect(recoveredInfo.counts.needsUser).toBe(1);

    const recoveredCardHtml = renderWithQueryClient(qc, createElement(CompanionCard, { active: false }));
    const recoveredStripHtml = renderWithQueryClient(qc, createElement(CompanionStripButton));
    const recoveredEdgeHtml = renderWithQueryClient(qc, createElement(CompanionEdge, { view: 'session' }));

    expect(recoveredCardHtml).toContain('1 件事等你拍板');
    expect(recoveredCardHtml).not.toContain('companion-sync-error');
    expect(recoveredCardHtml).not.toContain('data-sync-error');
    expect(recoveredStripHtml).not.toContain('data-sync-error');
    expect(recoveredEdgeHtml).toContain('>4<');
    expect(recoveredEdgeHtml).toContain('data-attention="true"');
    expect(recoveredEdgeHtml).not.toContain('data-sync-error');
  });

  it('keeps unadopted invite surfaces mounted during background error and hides them if 403 revokes access', async () => {
    const qc = createTestQueryClient();
    vi.spyOn(api, 'sessions').mockResolvedValue([]);

    await qc.fetchQuery({
      queryKey: ['assistant-state'],
      queryFn: async () => makeAssistantState({ mainSessionId: null, mainSession: null, companion: null, tasks: [] }),
      retry: false
    });

    await qc.fetchQuery({
      queryKey: ['assistant-state'],
      queryFn: async () => {
        throw new Error('500');
      },
      staleTime: 0,
      retry: false
    }).catch(() => undefined);

    expect(inspectUseCompanion(qc).loaded).toBe(true);
    expect(renderWithQueryClient(qc, createElement(CompanionCard, { active: false }))).toContain('认领一只小猫');
    expect(renderWithQueryClient(qc, createElement(CompanionEdge, { view: 'session' }))).toContain('ui-edge-peek');

    // Explicit 403 revocation drops loaded back to false so restricted surfaces hide
    await qc.fetchQuery({
      queryKey: ['assistant-state'],
      queryFn: async () => {
        throw new WebAccessDeniedError(403, 'Access revoked');
      },
      staleTime: 0,
      retry: false
    }).catch(() => undefined);

    expect(inspectUseCompanion(qc).loaded).toBe(false);
    expect(renderWithQueryClient(qc, createElement(CompanionCard, { active: false }))).toBe('');
    expect(renderWithQueryClient(qc, createElement(CompanionEdge, { view: 'session' }))).toBe('');
  });

  it('guards against fragile isSuccess gates on polling/refetch queries across App, SessionPane, and TraceExportDialog', () => {
    const appSrc = readFileSync(join(webSrcDir, 'App.tsx'), 'utf8');
    expect(appSrc).not.toContain('assistantState.isSuccess');
    expect(appSrc).toContain('isAssistantStateLoaded(assistantState)');

    const sessionPaneSrc = readFileSync(join(webSrcDir, 'SessionPane.tsx'), 'utf8');
    expect(sessionPaneSrc).not.toContain('enabled: events.isSuccess');
    expect(sessionPaneSrc).toContain('shouldEnableSessionEventStream');
    expect(sessionPaneSrc).toContain('hasData: events.data !== undefined');

    const traceExportSrc = readFileSync(join(webSrcDir, 'TraceExportDialog.tsx'), 'utf8');
    expect(traceExportSrc).not.toContain('tasksQuery.isSuccess');
    expect(traceExportSrc).toContain('tasksQuery.data !== undefined');
  });
});
