import { afterEach, describe, expect, it } from 'vitest';
import { STEWARD_SESSION_SOURCE, type AggregatedSessionsResponse, type NodeDescriptor } from '@agent-dock/agent-dock-shared';
import type { AssistantTask, Session } from '../api';
import { agentModelsQueryKey } from '../model-cache';
import {
  buildNodeApiUrl,
  buildNodeProxyPrefix,
  buildSessionApiUrl,
  buildSessionStreamUrl,
  buildSessionTerminalWsUrl,
  clearSessionNodeRegistry,
  filterLocalProjectBoardSessions,
  filterProjectBoardSessions,
  filterSessionsByNode,
  getSessionNodeBinding,
  getSessionNodeId,
  hasRemoteNodes,
  isLocalProjectBoardAvailable,
  isNodeOffline,
  isRemoteNodeFilter,
  isRemoteNodeId,
  isSessionNodeOffline,
  LOCAL_NODE_ID,
  matchesProjectNode,
  mergeAggregatedSessions,
  registerSessionNode,
  syncSessionNodeRegistry,
  workspaceGroupKey
} from './node-routing';

const nowIso = '2026-12-18T10:00:00.000Z';

function makeLocalSession(overrides: Partial<Session> = {}): Session {
  return {
    id: 'ses_local_1',
    agentId: 'codex',
    state: 'idle',
    cwd: '/Users/me/app',
    runId: 'run_1',
    createdAt: nowIso,
    updatedAt: nowIso,
    ...overrides
  };
}

function makeNode(overrides: Partial<NodeDescriptor> = {}): NodeDescriptor {
  return {
    id: LOCAL_NODE_ID,
    name: 'hub-local',
    transport: 'local',
    status: 'online',
    isLocal: true,
    cachedSessionCount: 0,
    tags: [],
    createdAt: nowIso,
    updatedAt: nowIso,
    ...overrides
  };
}

afterEach(() => {
  clearSessionNodeRegistry();
});

describe('multi-node frontend routing & aggregation', () => {
  it('routes local vs remote HTTP, SSE, and Terminal WS URLs transparently', () => {
    expect(isRemoteNodeId(undefined)).toBe(false);
    expect(isRemoteNodeId(LOCAL_NODE_ID)).toBe(false);
    expect(isRemoteNodeId('node_mac')).toBe(true);

    expect(buildNodeProxyPrefix()).toBe('');
    expect(buildNodeProxyPrefix(LOCAL_NODE_ID)).toBe('');
    expect(buildNodeProxyPrefix('node_mac')).toBe('/api/nodes/node_mac/proxy');

    expect(buildNodeApiUrl('/api/agents')).toBe('/api/agents');
    expect(buildNodeApiUrl('/api/agents', 'node_mac')).toBe('/api/nodes/node_mac/proxy/api/agents');

    // Unregistered session defaults to local paths
    expect(buildSessionApiUrl('ses_1', '/send')).toBe('/api/sessions/ses_1/send');
    expect(buildSessionStreamUrl('ses_1', 42)).toBe('/api/sessions/ses_1/stream?after=42');
    expect(buildSessionTerminalWsUrl('ses_1')).toBe('/api/sessions/ses_1/terminal');

    // Register remote binding -> all session APIs/SSE/WS transparently route through Hub proxy
    registerSessionNode('ses_remote_1', { nodeId: 'node_mac', nodeName: 'worker-mac', nodeStatus: 'online' });
    expect(getSessionNodeId('ses_remote_1')).toBe('node_mac');
    expect(getSessionNodeBinding('ses_remote_1')?.nodeName).toBe('worker-mac');

    expect(buildSessionApiUrl('ses_remote_1', '/send')).toBe('/api/nodes/node_mac/proxy/api/sessions/ses_remote_1/send');
    expect(buildSessionApiUrl('ses_remote_1', '/fs/list?path=src')).toBe('/api/nodes/node_mac/proxy/api/sessions/ses_remote_1/fs/list?path=src');
    expect(buildSessionStreamUrl('ses_remote_1', 7)).toBe('/api/nodes/node_mac/proxy/api/sessions/ses_remote_1/stream?after=7');
    expect(buildSessionTerminalWsUrl('ses_remote_1', 'shell')).toBe('/api/nodes/node_mac/proxy/api/sessions/ses_remote_1/terminal?mode=shell');
    expect(buildSessionTerminalWsUrl('ses_remote_1', 'control')).toBe('/api/nodes/node_mac/proxy/api/sessions/ses_remote_1/terminal?mode=control');

    // Explicit local override bypasses remote binding
    expect(buildSessionApiUrl('ses_remote_1', '/tasks', LOCAL_NODE_ID)).toBe('/api/sessions/ses_remote_1/tasks');

    // Remote model cache keys stay isolated per node
    expect(agentModelsQueryKey('codex', 'gpt-5', undefined, 'acpx')).toEqual(['agent-models', 'codex', 'gpt-5', 'local']);
    expect(agentModelsQueryKey('codex', 'gpt-5', undefined, 'acpx', 'node_mac')).toEqual(['agent-models', 'codex', 'gpt-5', 'node:node_mac']);
  });

  it('preserves zero-overhead single-node identity when no remote nodes exist', () => {
    const localOnlyNodes = [makeNode()];
    expect(hasRemoteNodes(undefined)).toBe(false);
    expect(hasRemoteNodes([])).toBe(false);
    expect(hasRemoteNodes(localOnlyNodes)).toBe(false);

    const localSessions = [makeLocalSession()];
    const aggregated: AggregatedSessionsResponse = {
      nodes: localOnlyNodes,
      sessions: [],
      degradedNodeIds: []
    };
    const merged = mergeAggregatedSessions(localSessions, aggregated);
    expect(merged).toBe(localSessions);
  });

  it('merges remote sessions, supports offline stale degradation, filters by node, and syncs cross-node tasks', () => {
    const nodes: NodeDescriptor[] = [
      makeNode(),
      makeNode({ id: 'node_mac', name: 'worker-mac', isLocal: false, transport: 'tunnel', status: 'online' }),
      makeNode({ id: 'node_nas', name: 'nas-q4', isLocal: false, transport: 'direct', status: 'offline' })
    ];
    expect(hasRemoteNodes(nodes)).toBe(true);

    const aggregated: AggregatedSessionsResponse = {
      nodes,
      degradedNodeIds: ['node_nas'],
      sessions: [
        {
          id: 'ses_local_1',
          agentId: 'codex',
          state: 'idle',
          cwd: '/Users/me/app',
          createdAt: nowIso,
          updatedAt: nowIso,
          nodeId: LOCAL_NODE_ID,
          nodeName: 'hub-local',
          isLocal: true,
          nodeStatus: 'online',
          nodeTransport: 'local',
          stale: false
        },
        {
          id: 'ses_mac_1',
          agentId: 'claude',
          state: 'thinking',
          cwd: '/Users/worker/repo',
          title: 'Build on Mac',
          createdAt: nowIso,
          updatedAt: nowIso,
          nodeId: 'node_mac',
          nodeName: 'worker-mac',
          isLocal: false,
          nodeStatus: 'online',
          nodeTransport: 'tunnel',
          stale: false
        },
        {
          id: 'ses_nas_1',
          agentId: 'codex',
          state: 'idle',
          cwd: '/data/nas',
          title: 'NAS Backup',
          createdAt: nowIso,
          updatedAt: nowIso,
          nodeId: 'node_nas',
          nodeName: 'nas-q4',
          isLocal: false,
          nodeStatus: 'offline',
          nodeTransport: 'direct',
          stale: true
        }
      ]
    };

    const tasks: AssistantTask[] = [
      {
        id: 'atask_remote_1',
        title: 'Compile on Mac',
        notes: '',
        doneWhen: ['tests pass'],
        state: 'running',
        round: 0,
        sessionId: 'ses_mac_task_99',
        nodeId: 'node_mac',
        nodeName: 'worker-mac',
        plan: false,
        createdAt: nowIso,
        updatedAt: nowIso
      }
    ];

    syncSessionNodeRegistry(aggregated, tasks);
    expect(getSessionNodeId('ses_mac_1')).toBe('node_mac');
    expect(getSessionNodeId('ses_nas_1')).toBe('node_nas');
    expect(getSessionNodeId('ses_mac_task_99')).toBe('node_mac');
    expect(getSessionNodeId('ses_local_1')).toBeUndefined();

    const merged = mergeAggregatedSessions([makeLocalSession()], aggregated);
    expect(merged.map(s => s.id)).toEqual(['ses_local_1', 'ses_mac_1', 'ses_nas_1']);

    const macSession = merged.find(s => s.id === 'ses_mac_1')!;
    const nasSession = merged.find(s => s.id === 'ses_nas_1')!;
    expect(macSession.nodeOffline).toBe(false);
    expect(isSessionNodeOffline(macSession, nodes)).toBe(false);

    expect(nasSession.nodeOffline).toBe(true);
    expect(nasSession.nodeStale).toBe(true);
    expect(isSessionNodeOffline(nasSession, nodes)).toBe(true);

    // Filter pills: all / local / specific remote node
    expect(filterSessionsByNode(merged, 'all').map(s => s.id)).toEqual(['ses_local_1', 'ses_mac_1', 'ses_nas_1']);
    expect(filterSessionsByNode(merged, LOCAL_NODE_ID).map(s => s.id)).toEqual(['ses_local_1']);
    expect(filterSessionsByNode(merged, 'node_mac').map(s => s.id)).toEqual(['ses_mac_1']);
    expect(filterSessionsByNode(merged, 'node_nas').map(s => s.id)).toEqual(['ses_nas_1']);
  });

  it('distinguishes remote node filters from "all" and gates local project summary board accurately', () => {
    expect(isRemoteNodeFilter(undefined)).toBe(false);
    expect(isRemoteNodeFilter(null)).toBe(false);
    expect(isRemoteNodeFilter('')).toBe(false);
    expect(isRemoteNodeFilter('   ')).toBe(false);
    expect(isRemoteNodeFilter('all')).toBe(false);
    expect(isRemoteNodeFilter(' all ')).toBe(false);
    expect(isRemoteNodeFilter(LOCAL_NODE_ID)).toBe(false);
    expect(isRemoteNodeFilter(` ${LOCAL_NODE_ID} `)).toBe(false);
    expect(isRemoteNodeFilter('node_mac')).toBe(true);
    expect(isRemoteNodeFilter(' node_mac ')).toBe(true);

    const localRegistered = new Set(['/work/local-only', '/work/shared-path']);
    const localSession = { nodeId: undefined };
    const remoteSession = { nodeId: 'node_mac' };

    // Default 'all' filter: local projects (imported or with local sessions) MUST show the board button
    expect(isLocalProjectBoardAvailable({
      nodeFilter: 'all',
      cwd: '/work/local-only',
      registeredLocalProjectCwds: localRegistered,
      sessions: []
    })).toBe(true);
    expect(isLocalProjectBoardAvailable({
      nodeFilter: ' all ',
      cwd: '/work/local-only',
      registeredLocalProjectCwds: localRegistered,
      sessions: []
    })).toBe(true);
    expect(isLocalProjectBoardAvailable({
      nodeFilter: 'all',
      cwd: '/work/unregistered-local',
      registeredLocalProjectCwds: localRegistered,
      sessions: [localSession]
    })).toBe(true);

    // Default 'all' filter: pure remote workspace stays hidden
    expect(isLocalProjectBoardAvailable({
      nodeFilter: 'all',
      cwd: '/work/remote-only',
      registeredLocalProjectCwds: localRegistered,
      sessions: [remoteSession]
    })).toBe(false);

    // Default 'all' filter: mixed same-path workspace with local project still exposes local board
    expect(isLocalProjectBoardAvailable({
      nodeFilter: 'all',
      cwd: '/work/shared-path',
      registeredLocalProjectCwds: localRegistered,
      sessions: [localSession, remoteSession]
    })).toBe(true);

    // Explicit 'local' filter: local project shows the board button
    expect(isLocalProjectBoardAvailable({
      nodeFilter: LOCAL_NODE_ID,
      cwd: '/work/local-only',
      registeredLocalProjectCwds: localRegistered,
      sessions: [localSession]
    })).toBe(true);

    // Explicit remote node filter: hide local board even when local has a project at the same path
    expect(isLocalProjectBoardAvailable({
      nodeFilter: 'node_mac',
      cwd: '/work/shared-path',
      registeredLocalProjectCwds: localRegistered,
      sessions: [remoteSession]
    })).toBe(false);
  });

  it('filters local project board sessions to ordinary local sessions even with same-cwd remote, steward, and project-summary sessions', () => {
    const sharedCwd = '/work/shared-path';
    const mixedSessions: Session[] = [
      makeLocalSession({ id: 'ses_local_default', cwd: sharedCwd }),
      makeLocalSession({ id: 'ses_local_explicit', cwd: sharedCwd, nodeId: LOCAL_NODE_ID, source: 'lark' }),
      makeLocalSession({ id: 'ses_remote_same_cwd', cwd: sharedCwd, nodeId: 'node_mac', nodeName: 'worker-mac' }),
      makeLocalSession({ id: 'ses_local_steward', cwd: sharedCwd, source: STEWARD_SESSION_SOURCE }),
      makeLocalSession({ id: 'ses_local_summary', cwd: sharedCwd, source: 'project-summary' }),
      makeLocalSession({ id: 'ses_remote_summary', cwd: sharedCwd, nodeId: 'node_mac', source: 'project-summary' }),
      makeLocalSession({ id: 'ses_other_local', cwd: '/work/other-local' })
    ];

    const boardSessions = filterLocalProjectBoardSessions(mixedSessions);
    expect(boardSessions.map(s => s.id)).toEqual([
      'ses_local_default',
      'ses_local_explicit',
      'ses_other_local'
    ]);
    expect(boardSessions.filter(s => s.cwd === sharedCwd).map(s => s.id)).toEqual([
      'ses_local_default',
      'ses_local_explicit'
    ]);

    // Remote project board filters strictly to the target remote node and excludes project-summary/steward sessions
    const remoteBoardSessions = filterProjectBoardSessions(mixedSessions, 'node_mac');
    expect(remoteBoardSessions.map(s => s.id)).toEqual(['ses_remote_same_cwd']);

    // Composite workspace keys and node matching helpers
    expect(workspaceGroupKey('/work/repo')).toBe('/work/repo');
    expect(workspaceGroupKey('/work/repo', LOCAL_NODE_ID)).toBe('/work/repo');
    expect(workspaceGroupKey('/work/repo', 'node_mac')).toBe('remote:node_mac:/work/repo');
    expect(workspaceGroupKey('C:\\dev\\repo', 'node_win')).toBe('remote:node_win:C:\\dev\\repo');
    expect(matchesProjectNode({ nodeId: undefined }, undefined)).toBe(true);
    expect(matchesProjectNode({ nodeId: 'node_mac' }, undefined)).toBe(false);
    expect(matchesProjectNode({ nodeId: 'node_mac' }, 'node_mac')).toBe(true);
    expect(matchesProjectNode({ nodeId: 'node_mac' }, 'node_win')).toBe(false);
    expect(isRemoteNodeId({} as unknown as string)).toBe(false);

    const nodes = [
      makeNode(),
      makeNode({ id: 'node_mac', name: 'worker-mac', isLocal: false, status: 'online' }),
      makeNode({ id: 'node_nas', name: 'nas-q4', isLocal: false, status: 'offline' })
    ];
    expect(isNodeOffline(undefined, nodes)).toBe(false);
    expect(isNodeOffline(LOCAL_NODE_ID, nodes)).toBe(false);
    expect(isNodeOffline('node_mac', nodes)).toBe(false);
    expect(isNodeOffline('node_nas', nodes)).toBe(true);
  });
});
