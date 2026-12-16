import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, describe, expect, it } from 'vitest';
import type { AssistantTask, Session } from '../api';
import { TooltipProvider } from '../HoverTooltip';
import { I18nProvider, resetLocaleForTest } from '../i18n';
import { sessionContextMenuEntries } from '../session-context-menu';
import { SessionRowLeadingIcons } from '../sidebar-session-icon';
import { AdoptSessionDialog, ReleaseSessionDialog } from './AdoptSessionDialog';
import { buildAdoptPayload, findTaskForSession, indexTasksBySession, isAbsoluteWorkspacePath, parseDoneWhenLines, resolveSessionAdoptState } from './adopt-model';
import { companionBubble, getSupervisionKindLabel } from './companion-model';

const CJK_RE = /[\u4e00-\u9fff]/;

const baseSession = (overrides: Partial<Session> = {}): Session => ({
  id: 'ses_ord_1',
  agentId: 'claude',
  state: 'idle',
  cwd: '/Users/me/project',
  title: 'Fix checkout timeout',
  runId: 'run_1',
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T01:00:00.000Z',
  ...overrides
});

const baseTask = (overrides: Partial<AssistantTask> = {}): AssistantTask => ({
  id: 'atask_1',
  title: 'Fix checkout timeout',
  notes: '',
  doneWhen: [],
  state: 'review',
  round: 0,
  sessionId: 'ses_ord_1',
  plan: false,
  adopted: true,
  adoptedAt: '2026-12-01T01:05:00.000Z',
  createdAt: '2026-12-01T01:05:00.000Z',
  updatedAt: '2026-12-01T01:05:00.000Z',
  ...overrides
});

afterEach(() => {
  resetLocaleForTest('system', 'zh-CN');
});

describe('adopt-model pure logic', () => {
  it('computes adoptability & release eligibility across all session roles', () => {
    const ordinary = baseSession();
    const lark = baseSession({ id: 'ses_lark', source: 'lark', sourceId: 'cli_a:oc_1:group:chat' });
    const main = baseSession({ id: 'ses_main', source: 'assistant-main' });
    const ancestor = baseSession({ id: 'ses_prev_main' });
    const archived = baseSession({ id: 'ses_arch', archivedAt: '2026-12-01T01:00:00.000Z' });
    const internal = baseSession({ id: 'ses_avatar', source: 'lark-avatar' });

    // No main session -> cannot adopt
    expect(resolveSessionAdoptState({ session: ordinary, mainSessionId: null })).toMatchObject({
      hasMain: false, canAdopt: false, canRelease: false
    });

    // Ordinary local & Lark sessions -> adoptable
    expect(resolveSessionAdoptState({ session: ordinary, mainSessionId: 'ses_main', companionName: 'Mochi' })).toMatchObject({
      hasMain: true, canAdopt: true, canRelease: false, companionName: 'Mochi'
    });
    expect(resolveSessionAdoptState({ session: lark, mainSessionId: 'ses_main', companionName: 'Mochi' })).toMatchObject({
      canAdopt: true, canRelease: false
    });

    // Main, ancestor main, archived, internal -> strictly blocked
    expect(resolveSessionAdoptState({ session: main, mainSessionId: 'ses_main' })).toMatchObject({ isMain: true, canAdopt: false, canRelease: false });
    expect(resolveSessionAdoptState({ session: ancestor, mainSessionId: 'ses_main', ancestorSessionIds: ['ses_prev_main'] })).toMatchObject({ isAncestorMain: true, canAdopt: false, canRelease: false });
    expect(resolveSessionAdoptState({ session: archived, mainSessionId: 'ses_main' })).toMatchObject({ canAdopt: false, canRelease: false });
    expect(resolveSessionAdoptState({ session: internal, mainSessionId: 'ses_main' })).toMatchObject({ isInternal: true, canAdopt: false, canRelease: false });

    // Already adopted -> canAdopt=false, canRelease=true
    const task = baseTask();
    expect(resolveSessionAdoptState({ session: ordinary, mainSessionId: 'ses_main', tasks: [task] })).toMatchObject({
      canAdopt: false, canRelease: true, task
    });
  });

  it('indexes tasks by session preferring open tasks over closed ones', () => {
    const closed = baseTask({ id: 'atask_old', state: 'closed', outcome: 'accepted' });
    const open = baseTask({ id: 'atask_live', state: 'running' });
    expect(findTaskForSession([closed, open], 'ses_ord_1')?.id).toBe('atask_live');
    expect(indexTasksBySession([closed, open]).get('ses_ord_1')?.id).toBe('atask_live');
  });

  it('validates POSIX, Windows drive, UNC, and home-relative workspace paths', () => {
    expect(isAbsoluteWorkspacePath('/Users/you/project')).toBe(true);
    expect(isAbsoluteWorkspacePath('/')).toBe(true);
    expect(isAbsoluteWorkspacePath('D:\\code')).toBe(true);
    expect(isAbsoluteWorkspacePath('d:/code/agent-dock')).toBe(true);
    expect(isAbsoluteWorkspacePath('C:\\')).toBe(true);
    expect(isAbsoluteWorkspacePath('\\\\server\\share\\repo')).toBe(true);
    expect(isAbsoluteWorkspacePath('~')).toBe(true);
    expect(isAbsoluteWorkspacePath('~/code')).toBe(true);
    expect(isAbsoluteWorkspacePath('~\\code')).toBe(true);

    expect(isAbsoluteWorkspacePath('')).toBe(false);
    expect(isAbsoluteWorkspacePath('   ')).toBe(false);
    expect(isAbsoluteWorkspacePath('relative/path')).toBe(false);
    expect(isAbsoluteWorkspacePath('./code')).toBe(false);
    expect(isAbsoluteWorkspacePath('../code')).toBe(false);
    expect(isAbsoluteWorkspacePath('D:code')).toBe(false);
    expect(isAbsoluteWorkspacePath('\\\\server')).toBe(false);
    expect(isAbsoluteWorkspacePath('~other/code')).toBe(false);
  });

  it('parses doneWhen lines and builds minimal one-click adopt payloads', () => {
    expect(parseDoneWhenLines('  - Unit tests pass\n2. Build succeeds\n\n* Checked on mobile ')).toEqual([
      'Unit tests pass',
      'Build succeeds',
      'Checked on mobile'
    ]);
    expect(buildAdoptPayload({ sessionId: 'ses_1', title: '   ', notes: '', doneWhenText: '' })).toEqual({
      sessionId: 'ses_1'
    });
    expect(buildAdoptPayload({
      sessionId: 'ses_1',
      title: 'Triage bug',
      notes: 'Read context first',
      doneWhenText: '- Repro\n- Fix'
    })).toEqual({
      sessionId: 'ses_1',
      title: 'Triage bug',
      notes: 'Read context first',
      doneWhen: ['Repro', 'Fix']
    });
  });

  it('renders bilingual copy with zero CJK leakage in en-US across context menu, companion model, sidebar badge, and dialogs', () => {
    const session = baseSession();
    const task = baseTask();

    // Supervision label & companion bubble
    expect(getSupervisionKindLabel('adopted', 'zh-CN')).toBe('新接管');
    expect(getSupervisionKindLabel('adopted', 'en-US')).toBe('Adopted');
    expect(CJK_RE.test(companionBubble({ kind: 'dispatched', task }, 'en-US').text)).toBe(false);
    expect(companionBubble({ kind: 'dispatched', task }, 'zh-CN').text).toContain('已接管会话');

    // Context menu adopt / release entries in zh-CN & en-US
    const zhAdoptEntries = sessionContextMenuEntries(session, {
      agentName: 'Claude', origin: 'http://127.0.0.1:4399', locale: 'zh-CN',
      adoptState: { canAdopt: true, canRelease: false, companionName: '年糕' }
    });
    expect(zhAdoptEntries.some(e => e.kind === 'item' && e.action === 'adopt' && e.label === '交给年糕接管')).toBe(true);

    const enAdoptEntries = sessionContextMenuEntries(session, {
      agentName: 'Claude', origin: 'http://127.0.0.1:4399', locale: 'en-US',
      adoptState: { canAdopt: true, canRelease: false, companionName: 'Mochi' }
    });
    expect(enAdoptEntries.some(e => e.kind === 'item' && e.action === 'adopt' && e.label === 'Hand over to Mochi')).toBe(true);
    for (const entry of enAdoptEntries) {
      if (entry.kind === 'item') {
        expect(CJK_RE.test(entry.label), `Stray CJK in en-US menu label: ${entry.label}`).toBe(false);
      }
    }

    const enReleaseEntries = sessionContextMenuEntries(session, {
      agentName: 'Claude', origin: 'http://127.0.0.1:4399', locale: 'en-US',
      adoptState: { canAdopt: false, canRelease: true, companionName: 'Mochi', taskId: 'atask_1' }
    });
    expect(enReleaseEntries.some(e => e.kind === 'item' && e.action === 'view-note')).toBe(true);
    expect(enReleaseEntries.some(e => e.kind === 'item' && e.action === 'release')).toBe(true);
    for (const entry of enReleaseEntries) {
      if (entry.kind === 'item') {
        expect(CJK_RE.test(entry.label), `Stray CJK in en-US release menu: ${entry.label}`).toBe(false);
      }
    }

    // Sidebar badge aria-label in en-US
    const sidebarEnHtml = renderToStaticMarkup(createElement(
      I18nProvider,
      { locale: 'en-US' },
      createElement(SessionRowLeadingIcons, { session, noteOf: 'Mochi', adopted: true, showAgentIcon: true })
    ));
    expect(sidebarEnHtml).toContain('Adopted by Mochi');
    expect(CJK_RE.test(sidebarEnHtml)).toBe(false);

    // SSR AdoptSessionDialog & ReleaseSessionDialog in en-US -> zero CJK leakage
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    qc.setQueryData(['assistant-state'], {
      mainSessionId: 'ses_main',
      mainSession: baseSession({ id: 'ses_main', source: 'assistant-main' }),
      companion: { name: 'Mochi', adoptedAt: '2026-12-01T00:00:00.000Z' },
      tasks: [task],
      watches: [],
      drafts: []
    });

    const adoptDialogEnHtml = renderToStaticMarkup(
      createElement(
        QueryClientProvider,
        { client: qc },
        createElement(
          I18nProvider,
          { locale: 'en-US' },
          createElement(
            TooltipProvider,
            null,
            createElement(AdoptSessionDialog, {
              session,
              agent: { id: 'claude', name: 'Claude Code' } as never,
              onClose: () => undefined
            })
          )
        )
      )
    );
    expect(adoptDialogEnHtml).toContain('Hand over to Mochi');
    expect(adoptDialogEnHtml).toContain('Hand Over Now');
    expect(CJK_RE.test(adoptDialogEnHtml), `CJK leaked into en-US AdoptSessionDialog: ${adoptDialogEnHtml}`).toBe(false);

    const releaseDialogEnHtml = renderToStaticMarkup(
      createElement(
        QueryClientProvider,
        { client: qc },
        createElement(
          I18nProvider,
          { locale: 'en-US' },
          createElement(
            TooltipProvider,
            null,
            createElement(ReleaseSessionDialog, {
              open: true,
              task,
              sessionTitle: 'Fix checkout timeout',
              companionName: 'Mochi',
              onClose: () => undefined
            })
          )
        )
      )
    );
    expect(releaseDialogEnHtml).toContain('Release from Companion?');
    expect(CJK_RE.test(releaseDialogEnHtml), `CJK leaked into en-US ReleaseSessionDialog: ${releaseDialogEnHtml}`).toBe(false);
  });

  it('prevents adopting active SuperAgent sessions, worker sessions, or sessions owning open tasks', () => {
    const activeOrchestrator = resolveSessionAdoptState({
      session: baseSession({ id: 'ses_orch', orchestratorMode: 'on' }),
      mainSessionId: 'ses_main'
    });
    expect(activeOrchestrator.canAdopt).toBe(false);

    const onceOrchestrator = resolveSessionAdoptState({
      session: baseSession({ id: 'ses_once', orchestratorMode: 'once' }),
      mainSessionId: 'ses_main'
    });
    expect(onceOrchestrator.canAdopt).toBe(false);

    const workerSession = resolveSessionAdoptState({
      session: baseSession({ id: 'ses_worker', orchestrationDepth: 1 }),
      mainSessionId: 'ses_main'
    });
    expect(workerSession.canAdopt).toBe(false);

    const hasOwnedOpenTask = resolveSessionAdoptState({
      session: baseSession({ id: 'ses_prev_orch', orchestratorMode: 'off' }),
      mainSessionId: 'ses_main',
      hasOwnedOpenTasks: true
    });
    expect(hasOwnedOpenTask.canAdopt).toBe(false);

    const cleanOrdinary = resolveSessionAdoptState({
      session: baseSession({ id: 'ses_plain', orchestratorMode: 'off', orchestrationDepth: 0 }),
      mainSessionId: 'ses_main',
      hasOwnedOpenTasks: false
    });
    expect(cleanOrdinary.canAdopt).toBe(true);
  });
});
