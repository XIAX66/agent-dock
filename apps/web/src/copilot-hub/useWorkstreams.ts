import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type {
  StewardApplyProposalInput,
  StewardConfigPatch,
  StewardProposalByFilterInput,
  StewardTriggerMode,
  WorkstreamReworkInput,
  WorkstreamsSnapshot
} from '@agent-dock/agent-dock-shared';
import { api } from '../api';

export const workstreamsQueryKey = ['copilot-hub', 'workstreams'] as const;

/**
 * 事项总览 + 看板管家数据层：单一快照（事项 / 管家状态与可逆开关 / 偏好 / 建议卡 / 审计日志），
 * 所有写操作都直接返回新快照写回缓存，避免二次请求与闪烁；管家运行中时加快轮询。
 */
export function useWorkstreams(options: { enabled?: boolean } = {}) {
  const qc = useQueryClient();
  const enabled = options.enabled ?? true;
  const query = useQuery({
    queryKey: workstreamsQueryKey,
    queryFn: () => api.workstreams(),
    enabled,
    staleTime: 3_000,
    refetchOnWindowFocus: true,
    refetchInterval: current => (current.state.data?.steward.syncing ? 1_200 : 12_000)
  });
  const write = (snapshot: WorkstreamsSnapshot) => {
    qc.setQueryData(workstreamsQueryKey, snapshot);
    // 双向实时同步：任何管家提案创建/确认/忽略、事项手工完结或撤销操作，立刻刷新全部决策收件箱视图。
    void qc.invalidateQueries({ queryKey: ['decision-inbox'] });
    void qc.invalidateQueries({ queryKey: ['sessions'] });
    if (snapshot.steward.sessionId) {
      void qc.invalidateQueries({ queryKey: ['events', snapshot.steward.sessionId] });
      void qc.invalidateQueries({ queryKey: ['tasks', snapshot.steward.sessionId] });
      void qc.invalidateQueries({ queryKey: ['session-usage', snapshot.steward.sessionId] });
    }
  };
  const onError = () => { void qc.invalidateQueries({ queryKey: workstreamsQueryKey }); };

  const updateConfig = useMutation({
    mutationFn: (patch: StewardConfigPatch) => api.stewardUpdateConfig(patch),
    onSuccess: write,
    onError
  });
  const sync = useMutation({
    mutationFn: () => api.stewardSync(),
    onMutate: () => {
      qc.setQueryData<WorkstreamsSnapshot>(workstreamsQueryKey, current => current ? { ...current, steward: { ...current.steward, syncing: true } } : current);
    },
    onSuccess: write,
    onError
  });
  const stop = useMutation({
    mutationFn: () => api.stewardStop(),
    onSuccess: write,
    onError
  });
  const chat = useMutation({
    mutationFn: (message: string) => api.stewardChat(message),
    onMutate: () => {
      qc.setQueryData<WorkstreamsSnapshot>(workstreamsQueryKey, current => current ? { ...current, steward: { ...current.steward, syncing: true } } : current);
    },
    onSuccess: write,
    onError
  });
  const regenerate = useMutation({ mutationFn: () => api.stewardRegenerate(), onSuccess: write, onError });
  const setMode = useMutation({ mutationFn: (mode: StewardTriggerMode) => api.stewardSetMode(mode), onSuccess: write, onError });
  const addPref = useMutation({ mutationFn: (text: string) => api.stewardAddPref(text), onSuccess: write, onError });
  const deletePref = useMutation({ mutationFn: (prefId: string) => api.stewardDeletePref(prefId), onSuccess: write, onError });
  const proposeByFilter = useMutation({
    mutationFn: (input: StewardProposalByFilterInput) => api.stewardProposeByFilter(input),
    onSuccess: write,
    onError
  });
  const applyProposal = useMutation({
    mutationFn: ({ id, ...input }: { id: string } & StewardApplyProposalInput) => api.stewardApplyProposal(id, input),
    onSuccess: write,
    onError
  });
  const dismissProposal = useMutation({
    mutationFn: (input: string | { id: string; comment?: string }) => (
      typeof input === 'string'
        ? api.stewardDismissProposal(input)
        : api.stewardDismissProposal(input.id, input.comment)
    ),
    onSuccess: write,
    onError
  });
  const restoreProposal = useMutation({
    mutationFn: (proposalId: string) => api.stewardRestoreProposal(proposalId),
    onSuccess: write,
    onError
  });
  const toggleLog = useMutation({ mutationFn: (logId: string) => api.stewardToggleLog(logId), onSuccess: write, onError });
  const update = useMutation({
    mutationFn: ({ id, patch }: { id: string; patch: { title?: string; pinned?: boolean } }) => api.updateWorkstream(id, patch),
    onSuccess: write,
    onError
  });
  const close = useMutation({
    mutationFn: ({ id, force }: { id: string; force?: boolean }) => api.closeWorkstream(id, force),
    onSuccess: write,
    onError
  });
  const reopen = useMutation({ mutationFn: (id: string) => api.reopenWorkstream(id), onSuccess: write, onError });
  const rework = useMutation({
    mutationFn: ({ id, ...body }: { id: string } & WorkstreamReworkInput) => api.reworkWorkstream(id, body),
    onSuccess: write,
    onError
  });

  return {
    query,
    snapshot: query.data,
    updateConfig,
    sync,
    stop,
    chat,
    regenerate,
    setMode,
    addPref,
    deletePref,
    proposeByFilter,
    applyProposal,
    dismissProposal,
    restoreProposal,
    toggleLog,
    update,
    close,
    reopen,
    rework
  };
}

export type WorkstreamsController = ReturnType<typeof useWorkstreams>;
