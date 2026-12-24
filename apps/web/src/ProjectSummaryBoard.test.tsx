import { renderToStaticMarkup } from 'react-dom/server';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { describe, expect, it } from 'vitest';
import type { Agent, ProjectSummaryBoardResponse, Session } from './api';
import { TooltipProvider } from './HoverTooltip';
import { I18nProvider } from './i18n';
import { ProjectSummaryBoard } from './ProjectSummaryBoard';

const CJK_RE = /[\u4e00-\u9fff]/;

const sampleAgents: Agent[] = [
  {
    id: 'claude',
    name: 'Claude',
    command: 'claude',
    args: [],
    protocol: 'acp',
    env: {},
    permissionMode: 'ask',
    timeout: 600,
    capabilities: { pause: false, resume: true },
    builtin: true
  }
];

const sampleBoard: ProjectSummaryBoardResponse = {
  project: {
    id: 'local:/Users/worker/remote-repo',
    machineId: 'local',
    name: 'remote-repo',
    cwd: '/Users/worker/remote-repo',
    description: 'Remote service refactor',
    pinnedAt: null,
    exists: true,
    createdAt: '2026-12-20T00:00:00.000Z',
    updatedAt: '2026-12-24T10:00:00.000Z'
  },
  summary: {
    projectId: 'local:/Users/worker/remote-repo',
    cwd: '/Users/worker/remote-repo',
    revision: 2,
    status: 'idle',
    source: 'heuristic',
    summary: {
      headline: 'Core API migration in progress',
      stage: 'Active',
      activeWork: [],
      blockers: [],
      recentCompleted: [
        { title: 'Add proxy route', outcome: 'Done', completedAt: '2026-12-24T09:50:00.000Z' }
      ],
      keyDecisions: ['Keep single-hop proxy'],
      nextSteps: ['Run full integration suite']
    },
    generatedAt: '2026-12-24T09:55:00.000Z',
    createdAt: '2026-12-20T00:00:00.000Z',
    updatedAt: '2026-12-24T09:55:00.000Z'
  },
  repoPulse: {
    isGitRepo: true,
    branch: 'main',
    dirtyCount: 1,
    dirtyFiles: ['src/index.ts'],
    recentCommits: [{ sha: 'abc1234', message: 'feat: remote summary', date: '2026-12-24T09:00:00.000Z' }]
  },
  stats: {
    totalSessions: 2,
    activeSessions: 1,
    runningSessions: 0,
    waitingPermissionSessions: 0,
    failedSessions: 0,
    totalTasks: 3,
    completedTasks: 3,
    agentBreakdown: [{ agentId: 'claude', sessions: 2, running: 0 }]
  },
  usage: {
    turns: 3,
    inputTokens: 1200,
    outputTokens: 800,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    thoughtTokens: 0,
    totalTokens: 2000,
    costUsd: 0.02
  },
  liveAlerts: [],
  llmConfigured: false
};

const sampleSessions: Session[] = [
  {
    id: 'ses_remote_1',
    agentId: 'claude',
    state: 'idle',
    cwd: '/Users/worker/remote-repo',
    title: 'Fix remote tests',
    runId: 'remote:node_mac:ses_remote_1',
    nodeId: 'node_mac',
    nodeName: 'worker-mac',
    createdAt: '2026-12-24T08:00:00.000Z',
    updatedAt: '2026-12-24T09:00:00.000Z'
  }
];

function createSeededQueryClient(nodeKey: string, cwd: string, board?: ProjectSummaryBoardResponse) {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } }
  });
  if (board) {
    qc.setQueryData(['project-summary', nodeKey, cwd], board);
  }
  qc.setQueryData(nodeKey === 'local' ? ['lark-config'] : ['lark-config', nodeKey], { bots: [] });
  qc.setQueryData(['lark-project-bindings', nodeKey, cwd], { bindings: [] });
  return qc;
}

describe('ProjectSummaryBoard remote node support (#183)', () => {
  it('renders remote node badge, hides local LLM configure link, and keeps en-US free of CJK leaks', () => {
    for (const locale of ['zh-CN', 'en-US'] as const) {
      const qc = createSeededQueryClient('node_mac', sampleBoard.project.cwd, sampleBoard);
      const html = renderToStaticMarkup(
        <QueryClientProvider client={qc}>
          <I18nProvider locale={locale}>
            <TooltipProvider>
              <ProjectSummaryBoard
                cwd={sampleBoard.project.cwd}
                nodeId="node_mac"
                nodeName="worker-mac"
                agents={sampleAgents}
                sessions={sampleSessions}
                onOpenSession={() => undefined}
                onCreateSession={() => undefined}
                onOpenSidebar={() => undefined}
                onOpenLlmSettings={() => undefined}
              />
            </TooltipProvider>
          </I18nProvider>
        </QueryClientProvider>
      );

      expect(html).toContain('project-board-node-badge');
      expect(html).toContain('worker-mac');
      expect(html).not.toContain('project-board-offline-banner');
      expect(html).not.toContain('<select');
      // Must NOT offer local LLM settings button on a remote project board
      expect(html).not.toContain('>去配置<');
      expect(html).not.toContain('>Configure<');

      if (locale === 'en-US') {
        expect(CJK_RE.test(html), `Unexpected CJK leak in en-US ProjectSummaryBoard: ${html}`).toBe(false);
      }
    }
  });

  it('renders offline banner and read-only state for offline remote node (with or without cached summary)', () => {
    const qcWithCache = createSeededQueryClient('node_mac', sampleBoard.project.cwd, sampleBoard);
    const cachedHtml = renderToStaticMarkup(
      <QueryClientProvider client={qcWithCache}>
        <I18nProvider locale="zh-CN">
          <TooltipProvider>
            <ProjectSummaryBoard
              cwd={sampleBoard.project.cwd}
              nodeId="node_mac"
              nodeName="worker-mac"
              nodeOffline
              agents={sampleAgents}
              sessions={sampleSessions}
              onOpenSession={() => undefined}
              onCreateSession={() => undefined}
              onOpenSidebar={() => undefined}
            />
          </TooltipProvider>
        </I18nProvider>
      </QueryClientProvider>
    );
    expect(cachedHtml).toContain('project-board-offline-banner');
    expect(cachedHtml).toContain('写操作已禁用');

    const qcEmpty = createSeededQueryClient('node_mac', sampleBoard.project.cwd, undefined);
    const emptyHtml = renderToStaticMarkup(
      <QueryClientProvider client={qcEmpty}>
        <I18nProvider locale="en-US">
          <TooltipProvider>
            <ProjectSummaryBoard
              cwd={sampleBoard.project.cwd}
              nodeId="node_mac"
              nodeName="worker-mac"
              nodeOffline
              agents={sampleAgents}
              sessions={sampleSessions}
              onOpenSession={() => undefined}
              onCreateSession={() => undefined}
              onOpenSidebar={() => undefined}
            />
          </TooltipProvider>
        </I18nProvider>
      </QueryClientProvider>
    );
    expect(emptyHtml).toContain('Remote node &quot;worker-mac&quot; is offline');
    expect(CJK_RE.test(emptyHtml)).toBe(false);
  });
});
