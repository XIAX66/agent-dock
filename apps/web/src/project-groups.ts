import type { NodeDescriptor, Project } from './api';
import { isRemoteNodeFilter, isRemoteNodeId, LOCAL_NODE_ID, workspaceGroupKey } from './nodes/node-routing';
import { resolveWorkspaceGroupKey, workspaceLabel, type WorkspaceGroup } from './session-groups';

/** 带节点作用域标记的已登记项目（本机项目 `nodeId` 为空，远端项目带真实 `nodeId` 与 `nodeName`）。 */
export type ScopedProject = Project & {
  nodeId?: string;
  nodeName?: string;
  nodeOffline?: boolean;
};

/**
 * 项目视图的渲染分组：会话派生出来的工作区 + 已登记但还没有会话的项目。
 * - `key` 按 `(nodeId, cwd)` 复合隔离，防止多节点相同路径碰撞；
 * - `missing` 表示导入时存在、现在路径失效（被删/被移走）；置顶项仍然保留并标警告。
 */
export type ProjectGroup = WorkspaceGroup & {
  key: string;
  pinnedAt?: string | null;
  missing?: boolean;
};

/**
 * 根据当前侧栏节点筛选口径解析应参与项目视图合并的已登记项目集合：
 * - 单机态或筛选「本机」：仅使用控制端本机项目；
 * - 筛选具体远端节点：仅使用该远端节点的项目（绝不混入本机空项目；节点离线时返回空，仅保留缓存会话工作区）；
 * - 筛选「全部节点」：聚合本机项目与所有在线远端节点的项目，并附带真实 nodeId/nodeName 交由复合键隔离。
 */
export function resolveScopedProjectsForSidebar(input: {
  hasRemote: boolean;
  nodeFilter: string;
  localProjects?: readonly Project[];
  nodes?: readonly NodeDescriptor[];
  remoteProjectsByNodeId?: ReadonlyMap<string, readonly Project[]>;
}): ScopedProject[] {
  if (!input.hasRemote || input.nodeFilter === LOCAL_NODE_ID) {
    return [...(input.localProjects ?? [])];
  }
  if (isRemoteNodeFilter(input.nodeFilter)) {
    const node = input.nodes?.find(item => item.id === input.nodeFilter);
    if (!node || node.status !== 'online') return [];
    const list = input.remoteProjectsByNodeId?.get(node.id) ?? [];
    return list.map(project => ({
      ...project,
      nodeId: node.id,
      nodeName: node.name
    }));
  }
  // 「全部节点」：本机项目 + 各在线远端节点项目（离线远端通过缓存会话工作区呈现）
  const combined: ScopedProject[] = [...(input.localProjects ?? [])];
  for (const node of input.nodes ?? []) {
    if (node.isLocal || !isRemoteNodeId(node.id) || node.status !== 'online') continue;
    const list = input.remoteProjectsByNodeId?.get(node.id) ?? [];
    for (const project of list) {
      combined.push({
        ...project,
        nodeId: node.id,
        nodeName: node.name
      });
    }
  }
  return combined;
}

export function mergeProjectGroups(groups: WorkspaceGroup[], projects: ScopedProject[]): ProjectGroup[] {
  const projectByKey = new Map(
    projects.map(project => [workspaceGroupKey(project.cwd, project.nodeId), project])
  );
  const merged: ProjectGroup[] = groups.map(group => {
    const key = resolveWorkspaceGroupKey(group);
    const project = projectByKey.get(key);
    const remoteNodeId = isRemoteNodeId(group.nodeId)
      ? group.nodeId
      : (isRemoteNodeId(project?.nodeId) ? project.nodeId : undefined);
    const nodeName = group.nodeName ?? project?.nodeName;
    const nodeOffline = Boolean(group.nodeOffline || project?.nodeOffline);
    return {
      ...group,
      key,
      ...(remoteNodeId ? {
        nodeId: remoteNodeId,
        ...(nodeName ? { nodeName } : {}),
        ...(nodeOffline ? { nodeOffline: true } : {})
      } : {}),
      pinnedAt: project?.pinnedAt ?? null,
      ...(project && !project.exists ? { missing: true } : {})
    };
  });
  const known = new Set(merged.map(group => group.key));
  for (const project of projects) {
    const remoteNodeId = isRemoteNodeId(project.nodeId) ? project.nodeId : undefined;
    const key = workspaceGroupKey(project.cwd, remoteNodeId);
    if (known.has(key)) continue;
    known.add(key);
    // 没有会话的导入项目用登记时间当活跃时间：刚导入的排在项目列表前部，用户能立刻看到。
    merged.push({
      key,
      cwd: project.cwd,
      ...(remoteNodeId ? {
        nodeId: remoteNodeId,
        ...(project.nodeName ? { nodeName: project.nodeName } : {}),
        ...(project.nodeOffline ? { nodeOffline: true } : {})
      } : {}),
      label: project.name || workspaceLabel(project.cwd),
      latest: project.createdAt,
      agents: [],
      pinnedAt: project.pinnedAt ?? null,
      ...(project.exists ? {} : { missing: true })
    });
  }
  return merged.sort((left, right) => right.latest.localeCompare(left.latest));
}
