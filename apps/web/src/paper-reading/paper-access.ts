import { useContext, useSyncExternalStore } from 'react';
import { QueryClientContext } from '@tanstack/react-query';

export type PaperReadingCapabilities = {
  paperReading?: boolean;
  accessKind?: string;
};

/**
 * 系统能力里是否允许打开阅读模式。
 * 能力尚未返回时一律关闭：避免分享访客在 capabilities 加载前用快捷键打开阅读标签。
 */
export function isPaperReadingAllowed(capabilities?: PaperReadingCapabilities | null): boolean {
  if (!capabilities) return false;
  if (typeof capabilities.paperReading === 'boolean') return capabilities.paperReading;
  return capabilities.accessKind === 'master';
}

const CAPABILITIES_QUERY_KEY = ['system-capabilities'] as const;

/**
 * 从已有 QueryClient 缓存读 paperReading，不单独发起 useQuery。
 * 无 Provider 的单测/独立渲染静默视为未允许，避免抛 No QueryClient。
 */
export function usePaperReadingAllowed(): boolean {
  const queryClient = useContext(QueryClientContext);
  const capabilities = useSyncExternalStore(
    onStoreChange => {
      if (!queryClient) return () => undefined;
      return queryClient.getQueryCache().subscribe(event => {
        const key = event.query.queryKey;
        if (Array.isArray(key) && key[0] === CAPABILITIES_QUERY_KEY[0]) onStoreChange();
      });
    },
    () => queryClient?.getQueryData<PaperReadingCapabilities>(CAPABILITIES_QUERY_KEY),
    () => undefined
  );
  return isPaperReadingAllowed(capabilities);
}
