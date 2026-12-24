import { describe, expect, it } from 'vitest';
import type { NodeDescriptor, Project } from './api';
import { mergeProjectGroups, resolveScopedProjectsForSidebar } from './project-groups';
import { pinnedFirst, isProjectPinned } from './sidebar-pins';
import type { WorkspaceGroup } from './session-groups';

const group = (cwd: string, latest: string): WorkspaceGroup => ({
  cwd,
  label: cwd.split('/').at(-1)!,
  latest,
  agents: [{ agentId: 'codex', agentName: 'Codex', sessions: [], sideChats: new Map() }]
});

const project = (cwd: string, overrides: Partial<Project> = {}): Project => ({
  id: `local:${cwd}`,
  machineId: 'local',
  name: cwd.split('/').at(-1)!,
  cwd,
  pinnedAt: null,
  exists: true,
  createdAt: '2026-11-17T00:00:00.000Z',
  updatedAt: '2026-11-17T00:00:00.000Z',
  ...overrides
});

describe('项目视图分组', () => {
  it('把项目的置顶状态贴到同名工作区上', () => {
    const merged = mergeProjectGroups([group('/tmp/a', '2026-11-16T00:00:00.000Z')], [project('/tmp/a', { pinnedAt: '2026-11-17T01:00:00.000Z' })]);
    expect(merged).toHaveLength(1);
    expect(merged[0]?.pinnedAt).toBe('2026-11-17T01:00:00.000Z');
  });

  it('已登记但没有会话的项目也会出现在列表里', () => {
    const merged = mergeProjectGroups([], [project('/tmp/imported')]);
    expect(merged[0]).toMatchObject({ cwd: '/tmp/imported', label: 'imported', agents: [] });
  });

  it('同 cwd 不会因为项目登记而重复出现', () => {
    const merged = mergeProjectGroups([group('/tmp/a', '2026-11-16T00:00:00.000Z')], [project('/tmp/a')]);
    expect(merged.map(item => item.cwd)).toEqual(['/tmp/a']);
  });

  it('路径失效的项目保留并标记 missing，置顶后仍排最前', () => {
    const merged = mergeProjectGroups([
      group('/tmp/active', '2026-11-17T03:00:00.000Z'),
      group('/tmp/old', '2026-11-01T00:00:00.000Z')
    ], [project('/tmp/old', { exists: false, pinnedAt: '2026-11-17T01:00:00.000Z' })]);
    const ordered = pinnedFirst(merged, isProjectPinned);
    expect(ordered[0]).toMatchObject({ cwd: '/tmp/old', missing: true, pinnedAt: '2026-11-17T01:00:00.000Z' });
    expect(ordered.map(item => item.cwd)).toEqual(['/tmp/old', '/tmp/active']);
  });

  it('刚导入、还没有会话的项目按登记时间排在前面', () => {
    const merged = mergeProjectGroups([group('/tmp/active', '2026-11-16T00:00:00.000Z')], [project('/tmp/imported', { createdAt: '2026-11-17T09:00:00.000Z' })]);
    expect(merged.map(item => item.cwd)).toEqual(['/tmp/imported', '/tmp/active']);
  });

  it('多节点同路径按 (nodeId, cwd) 复合键严格隔离，不碰撞置顶状态与 Windows 路径显示名', () => {
    const localGroup = group('/work/shared', '2026-11-17T08:00:00.000Z');
    const remoteGroup: WorkspaceGroup = {
      key: 'remote:node_mac:/work/shared',
      cwd: '/work/shared',
      nodeId: 'node_mac',
      nodeName: 'worker-mac',
      label: 'shared',
      latest: '2026-11-17T07:00:00.000Z',
      agents: [{ agentId: 'claude', agentName: 'Claude', sessions: [], sideChats: new Map() }]
    };
    const merged = mergeProjectGroups(
      [localGroup, remoteGroup],
      [
        project('/work/shared', { pinnedAt: null }),
        { ...project('/work/shared', { pinnedAt: '2026-11-17T10:00:00.000Z' }), nodeId: 'node_mac', nodeName: 'worker-mac' },
        { ...project('C:\\Users\\dev\\win-repo', { name: '', createdAt: '2026-11-17T09:00:00.000Z' }), nodeId: 'node_win', nodeName: 'win-box' }
      ]
    );
    expect(merged).toHaveLength(3);
    const localItem = merged.find(item => item.key === '/work/shared');
    const macItem = merged.find(item => item.key === 'remote:node_mac:/work/shared');
    const winItem = merged.find(item => item.key === 'remote:node_win:C:\\Users\\dev\\win-repo');
    expect(localItem?.pinnedAt).toBeNull();
    expect(localItem?.nodeId).toBeUndefined();
    expect(macItem?.pinnedAt).toBe('2026-11-17T10:00:00.000Z');
    expect(macItem?.nodeName).toBe('worker-mac');
    expect(winItem).toMatchObject({ label: 'win-repo', nodeId: 'node_win', nodeName: 'win-box', agents: [] });
  });

  it('按侧栏节点筛选解析项目集合：选远端不混入本机空项目，离线返回空集合，全部聚合在线远端', () => {
    const nowIso = '2026-12-24T10:00:00.000Z';
    const nodes: NodeDescriptor[] = [
      { id: 'local', name: 'hub', isLocal: true, transport: 'local', status: 'online', cachedSessionCount: 0, tags: [], createdAt: nowIso, updatedAt: nowIso },
      { id: 'node_mac', name: 'worker-mac', isLocal: false, transport: 'tunnel', status: 'online', cachedSessionCount: 0, tags: [], createdAt: nowIso, updatedAt: nowIso },
      { id: 'node_nas', name: 'nas-q4', isLocal: false, transport: 'direct', status: 'offline', cachedSessionCount: 0, tags: [], createdAt: nowIso, updatedAt: nowIso }
    ];
    const localProjects = [project('/local/empty-project')];
    const remoteProjectsByNodeId = new Map<string, readonly Project[]>([
      ['node_mac', [project('/Users/worker/remote-app')]],
      ['node_nas', [project('/volume1/stale-app')]]
    ]);

    // 选具体在线远端节点：绝不混入本机空项目
    const macOnly = resolveScopedProjectsForSidebar({
      hasRemote: true,
      nodeFilter: 'node_mac',
      localProjects,
      nodes,
      remoteProjectsByNodeId
    });
    expect(macOnly.map(item => [item.nodeId, item.cwd])).toEqual([['node_mac', '/Users/worker/remote-app']]);

    // 选离线远端节点：返回空项目列表，不混本机空项目（缓存会话工作区仍由 workspaceGroups 保留）
    const nasOffline = resolveScopedProjectsForSidebar({
      hasRemote: true,
      nodeFilter: 'node_nas',
      localProjects,
      nodes,
      remoteProjectsByNodeId
    });
    expect(nasOffline).toEqual([]);

    // 选本机节点：只返本机项目
    const localOnly = resolveScopedProjectsForSidebar({
      hasRemote: true,
      nodeFilter: 'local',
      localProjects,
      nodes,
      remoteProjectsByNodeId
    });
    expect(localOnly.map(item => [item.nodeId, item.cwd])).toEqual([[undefined, '/local/empty-project']]);

    // 选「全部节点」：聚合本机 + 所有在线远端节点，跳过离线节点
    const allScoped = resolveScopedProjectsForSidebar({
      hasRemote: true,
      nodeFilter: 'all',
      localProjects,
      nodes,
      remoteProjectsByNodeId
    });
    expect(allScoped.map(item => [item.nodeId, item.cwd])).toEqual([
      [undefined, '/local/empty-project'],
      ['node_mac', '/Users/worker/remote-app']
    ]);
  });
});
