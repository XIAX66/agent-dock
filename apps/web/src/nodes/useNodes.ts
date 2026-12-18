import { useEffect } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '../api';
import { createVisibilitySuspendController } from '../visibility-suspend';

export const NODES_QUERY_KEY = ['nodes'] as const;
export const NODES_SESSIONS_QUERY_KEY = ['nodes-sessions'] as const;
export const NODES_AGENTS_QUERY_KEY = ['nodes-agents'] as const;
export const NODE_PAIRINGS_QUERY_KEY = ['node-pairings'] as const;
export const NODE_ACCESS_TOKENS_QUERY_KEY = ['node-access-tokens'] as const;
export const NODE_HUB_LINKS_QUERY_KEY = ['node-hub-links'] as const;

export function useNodesOverview(enabled: boolean) {
  return useQuery({
    queryKey: NODES_QUERY_KEY,
    queryFn: api.nodes,
    enabled,
    staleTime: 10_000,
    refetchInterval: enabled ? 15_000 : false,
    refetchOnWindowFocus: true
  });
}

export function useNodesSessions(enabled: boolean) {
  return useQuery({
    queryKey: NODES_SESSIONS_QUERY_KEY,
    queryFn: () => api.nodesSessions(),
    enabled,
    refetchInterval: enabled ? 3_000 : false,
    refetchIntervalInBackground: true
  });
}

export function useNodesAgents(enabled: boolean) {
  return useQuery({
    queryKey: NODES_AGENTS_QUERY_KEY,
    queryFn: api.nodesAgents,
    enabled,
    staleTime: 15_000,
    refetchOnWindowFocus: false
  });
}

/**
 * 订阅 `/api/nodes/stream` 节点状态 SSE：
 * - 单机态（主界面且无远端节点）不启用，零长连接开销；
 * - 接入 >=1 台远端节点或打开「节点互联」设置面板时自动启用，实时感知节点上下线、延迟、配对入网与会话同步；
 * - 支持后台休眠释放与 `agentdock:web-access-denied` 立即断连，绝不泄漏 EventSource。
 */
export function useNodesStream(enabled: boolean): void {
  const qc = useQueryClient();

  useEffect(() => {
    if (!enabled || typeof EventSource === 'undefined') return;
    let disposed = false;
    let denied = false;
    let stream: EventSource | null = null;
    let invalidateTimer: number | undefined;

    const scheduleInvalidate = (includeHubLinks: boolean) => {
      if (disposed || invalidateTimer !== undefined) return;
      invalidateTimer = window.setTimeout(() => {
        invalidateTimer = undefined;
        if (disposed) return;
        void qc.invalidateQueries({ queryKey: NODES_QUERY_KEY });
        void qc.invalidateQueries({ queryKey: NODES_SESSIONS_QUERY_KEY });
        void qc.invalidateQueries({ queryKey: NODES_AGENTS_QUERY_KEY });
        void qc.invalidateQueries({ queryKey: NODE_PAIRINGS_QUERY_KEY });
        if (includeHubLinks) {
          void qc.invalidateQueries({ queryKey: NODE_HUB_LINKS_QUERY_KEY });
        }
      }, 120);
    };

    const onNodeEvent = () => scheduleInvalidate(false);
    const onHubLinkEvent = () => scheduleInvalidate(true);

    const closeStream = () => {
      if (!stream) return;
      const current = stream;
      stream = null;
      current.removeEventListener('node.updated', onNodeEvent);
      current.removeEventListener('node.removed', onNodeEvent);
      current.removeEventListener('hub_link.updated', onHubLinkEvent);
      current.close();
    };

    const openStream = () => {
      if (disposed || denied || stream) return;
      const next = new EventSource('/api/nodes/stream');
      stream = next;
      next.addEventListener('node.updated', onNodeEvent);
      next.addEventListener('node.removed', onNodeEvent);
      next.addEventListener('hub_link.updated', onHubLinkEvent);
    };

    const onDenied = () => {
      denied = true;
      closeStream();
    };
    window.addEventListener('agentdock:web-access-denied', onDenied);

    const visibility = createVisibilitySuspendController({
      onSuspend: () => closeStream(),
      onResume: () => {
        if (disposed || denied) return;
        openStream();
        scheduleInvalidate(true);
      }
    });

    openStream();

    return () => {
      disposed = true;
      visibility.dispose();
      window.removeEventListener('agentdock:web-access-denied', onDenied);
      if (invalidateTimer !== undefined) window.clearTimeout(invalidateTimer);
      closeStream();
    };
  }, [enabled, qc]);
}
