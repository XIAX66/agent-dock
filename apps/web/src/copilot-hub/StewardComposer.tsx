import { useEffect, useMemo, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { sanitizeStewardModel, type StewardState } from '@agent-dock/agent-dock-shared';
import { api, type AgentModelsResult } from '../api';
import { Composer } from '../Composer';
import type { ComposerEditorHandle } from '../ComposerEditor';
import { type ComposerReference, type ModelReadiness } from '../composer-utils';
import { useBi } from '../i18n';
import { useActiveShellMode } from '../mobile/shell-mode';
import type { WorkstreamsController } from './useWorkstreams';

const EMPTY_QUEUED: never[] = [];
const EMPTY_COMMANDS: Array<{ name: string; description: string }> = [];

/**
 * 解析看板管家当前生效的模型与思考深度：
 * - 先清洗任何历史残留或脏值（例如 Agent 展示名 / ID 或 `'rules'`），绝不将其视为「自定义模型」；
 * - 若目标 Agent 的模型目录已加载，且配置中的 model / reasoningEffort 不在合法目录中，
 *   自动安全回落到目录默认项（defaultModel / defaultReasoningEffort），避免跨 Agent 或模型切换后出现假自定义项。
 */
export function resolveStewardCascadeSelection(input: {
  steward: Pick<StewardState, 'model' | 'reasoningEffort' | 'availableAgents'>;
  catalog?: AgentModelsResult;
  isPlaceholderCatalog?: boolean;
  isSwitchingAgent?: boolean;
  pendingModel?: string;
  pendingReasoning?: string;
}): { currentModel?: string; currentReasoningEffort?: string } {
  const { steward, catalog, isPlaceholderCatalog = false, isSwitchingAgent = false, pendingModel, pendingReasoning } = input;
  const catalogModels = catalog?.models ?? [];
  const validModelIds = catalogModels.length > 0 ? new Set(catalogModels.map(item => item.id)) : undefined;

  let currentModel: string | undefined;
  if (isSwitchingAgent) {
    currentModel = catalog?.defaultModel;
  } else {
    const cleanModel = sanitizeStewardModel(
      pendingModel ?? steward.model,
      steward.availableAgents,
      validModelIds
    );
    if (!cleanModel) {
      currentModel = catalog?.defaultModel;
    } else if (catalogModels.length > 0 && !isPlaceholderCatalog && validModelIds && !validModelIds.has(cleanModel)) {
      currentModel = catalog?.defaultModel;
    } else {
      currentModel = cleanModel;
    }
  }

  const reasoningEfforts = catalog?.reasoningEfforts ?? [];
  let currentReasoningEffort: string | undefined;
  if (isSwitchingAgent) {
    currentReasoningEffort = catalog?.defaultReasoningEffort;
  } else {
    const candidateEffort = (pendingReasoning ?? steward.reasoningEffort)?.trim() || undefined;
    if (!candidateEffort) {
      currentReasoningEffort = catalog?.defaultReasoningEffort;
    } else if (
      reasoningEfforts.length > 0
      && !isPlaceholderCatalog
      && !reasoningEfforts.some(item => item.id === candidateEffort)
    ) {
      currentReasoningEffort = catalog?.defaultReasoningEffort;
    } else {
      currentReasoningEffort = candidateEffort;
    }
  }

  return { currentModel, currentReasoningEffort };
}

/**
 * 看板管家统一标准 Agent 输入框（桌面端 StewardInspector 与移动端 MobileStewardPage 共用）：
 * 直接复用全站标准 `<Composer />`，提供与主会话完全一致的「Agent → 模型 → 思考深度」三级级联选择
 * （桌面端自定义 Portal Popover、移动端单例 SheetHost 下钻，零原生 `<select>`），
 * 切换 Agent 时联动刷新该 Agent 的真实模型目录并清空不兼容的模型与思考深度。
 */
export function StewardComposer({
  steward,
  hub,
  onRequestEnable,
  onSent,
  onNotice
}: {
  steward: StewardState;
  hub: WorkstreamsController;
  onRequestEnable(): void;
  onSent?(): void;
  onNotice?(text: string): void;
}) {
  const L = useBi();
  const isPhoneShell = useActiveShellMode() === 'phone';
  const qc = useQueryClient();
  const editorRef = useRef<ComposerEditorHandle | null>(null);
  const [prompt, setPrompt] = useState('');
  const [references, setReferences] = useState<ComposerReference[]>([]);
  const [sendMode, setSendMode] = useState<'queue' | 'interrupt'>('queue');
  const [pendingAgentId, setPendingAgentId] = useState<string>();
  const [pendingModel, setPendingModel] = useState<string>();
  const [pendingReasoning, setPendingReasoning] = useState<string>();
  const [agentJustSwitched, setAgentJustSwitched] = useState(false);
  const [modelJustSwitched, setModelJustSwitched] = useState(false);
  const [reasoningJustSwitched, setReasoningJustSwitched] = useState(false);
  const [rejectedProbeKeys, setRejectedProbeKeys] = useState<ReadonlySet<string>>(() => new Set());

  const agentFlashTimerRef = useRef<number | undefined>(undefined);
  const modelFlashTimerRef = useRef<number | undefined>(undefined);
  const reasoningFlashTimerRef = useRef<number | undefined>(undefined);
  const cleanedIncompatibleKeyRef = useRef<string>('');

  useEffect(() => () => {
    window.clearTimeout(agentFlashTimerRef.current);
    window.clearTimeout(modelFlashTimerRef.current);
    window.clearTimeout(reasoningFlashTimerRef.current);
  }, []);

  const serverAgentId = steward.agentId ?? steward.availableAgents[0]?.id ?? '';
  const activeAgentId = pendingAgentId ?? serverAgentId;
  const isSwitchingAgent = Boolean(pendingAgentId && pendingAgentId !== serverAgentId);

  const sanitizedServerModel = useMemo(
    () => sanitizeStewardModel(steward.model, steward.availableAgents),
    [steward.model, steward.availableAgents]
  );

  // 正在切换 Agent 时绝不携带旧 Agent 的 model 去探测新 Agent 目录。
  const rawQueryModel = isSwitchingAgent ? undefined : (pendingModel ?? sanitizedServerModel);
  const probeKey = activeAgentId && rawQueryModel ? `${activeAgentId}\0${rawQueryModel}` : '';
  const queryModel = probeKey && rejectedProbeKeys.has(probeKey) ? undefined : rawQueryModel;

  const modelsQuery = useQuery({
    queryKey: ['agent-models', activeAgentId, queryModel ?? ''],
    queryFn: () => api.agentModels(activeAgentId, queryModel, false),
    enabled: Boolean(activeAgentId) && steward.enabled,
    // 同一 Agent 切换模型时沿用上一份目录避免闪烁；切换 Agent 时立刻清空旧 Agent 目录。
    placeholderData: (previous, previousQuery) => (
      previousQuery?.queryKey?.[1] === activeAgentId ? previous : undefined
    ),
    staleTime: 60_000
  });

  // 若携带历史陈旧模型探测失败或返回空目录告警，自动降级为不带 model 的基础目录探测，避免卡死。
  useEffect(() => {
    if (!probeKey || rejectedProbeKeys.has(probeKey) || modelsQuery.isFetching || modelsQuery.isPlaceholderData) return;
    if (modelsQuery.isError || (modelsQuery.data?.warning && modelsQuery.data.models.length === 0)) {
      setRejectedProbeKeys(current => {
        if (current.has(probeKey)) return current;
        const next = new Set(current);
        next.add(probeKey);
        return next;
      });
    }
  }, [probeKey, rejectedProbeKeys, modelsQuery.isFetching, modelsQuery.isPlaceholderData, modelsQuery.isError, modelsQuery.data]);

  const refreshModels = useMutation({
    mutationFn: () => api.agentModels(activeAgentId, queryModel, true),
    onSuccess: data => {
      qc.setQueryData(['agent-models', activeAgentId, queryModel ?? ''], data);
    }
  });

  const skillsQuery = useQuery({
    queryKey: ['skills', 'steward'],
    queryFn: () => api.skills(),
    enabled: steward.enabled,
    staleTime: 120_000
  });

  const models = modelsQuery.data?.models ?? [];
  const reasoningEfforts = modelsQuery.data?.reasoningEfforts ?? [];
  const { currentModel, currentReasoningEffort } = useMemo(
    () => resolveStewardCascadeSelection({
      steward,
      catalog: modelsQuery.data,
      isPlaceholderCatalog: modelsQuery.isPlaceholderData,
      isSwitchingAgent,
      pendingModel,
      pendingReasoning
    }),
    [steward, modelsQuery.data, modelsQuery.isPlaceholderData, isSwitchingAgent, pendingModel, pendingReasoning]
  );

  const { mutate: mutateConfig, isPending: isUpdatingConfig } = hub.updateConfig;

  // 同 Agent 切换模型后，若新模型明确不支持旧的 reasoningEffort，静默清理服务端残留的过期思考深度。
  useEffect(() => {
    if (
      !steward.enabled
      || isSwitchingAgent
      || Boolean(pendingModel)
      || Boolean(pendingReasoning)
      || isUpdatingConfig
      || modelsQuery.isFetching
      || modelsQuery.isPlaceholderData
      || !modelsQuery.data
      || modelsQuery.data.warning
    ) {
      return;
    }
    const staleEffort = steward.reasoningEffort?.trim();
    if (!staleEffort || reasoningEfforts.length === 0) return;
    if (reasoningEfforts.some(item => item.id === staleEffort)) return;
    const cleanKey = `${activeAgentId}\0${sanitizedServerModel ?? ''}\0${staleEffort}`;
    if (cleanedIncompatibleKeyRef.current === cleanKey) return;
    cleanedIncompatibleKeyRef.current = cleanKey;
    mutateConfig({ reasoningEffort: '' });
  }, [
    steward.enabled,
    steward.reasoningEffort,
    isSwitchingAgent,
    pendingModel,
    pendingReasoning,
    isUpdatingConfig,
    mutateConfig,
    modelsQuery.isFetching,
    modelsQuery.isPlaceholderData,
    modelsQuery.data,
    reasoningEfforts,
    activeAgentId,
    sanitizedServerModel
  ]);

  const modelReadiness: ModelReadiness = useMemo(() => {
    if (!steward.enabled) {
      return {
        kind: 'blocked',
        label: L('管家未开启', 'Steward off'),
        reason: L('请先确认开启看板管家后再发送指令', 'Enable Board Steward first to send instructions')
      };
    }
    if (isSwitchingAgent || (!currentModel && !modelsQuery.data && (modelsQuery.isPending || modelsQuery.isFetching))) {
      return {
        kind: 'loading',
        label: L('模型加载中…', 'Loading…'),
        reason: L('正在读取当前 Agent 的可用模型列表…', 'Loading available models for the selected Agent…')
      };
    }
    return { kind: 'ready' };
  }, [L, steward.enabled, isSwitchingAgent, currentModel, modelsQuery.data, modelsQuery.isPending, modelsQuery.isFetching]);

  const handleAgentChange = (nextAgentId: string) => {
    if (!nextAgentId || nextAgentId === activeAgentId) return;
    setPendingAgentId(nextAgentId);
    setPendingModel(undefined);
    setPendingReasoning(undefined);
    setModelJustSwitched(false);
    setReasoningJustSwitched(false);
    cleanedIncompatibleKeyRef.current = '';
    hub.updateConfig.mutate({ agentId: nextAgentId }, {
      onSuccess: () => {
        setPendingAgentId(undefined);
        setAgentJustSwitched(true);
        window.clearTimeout(agentFlashTimerRef.current);
        agentFlashTimerRef.current = window.setTimeout(() => setAgentJustSwitched(false), 1_400);
      },
      onError: error => {
        setPendingAgentId(undefined);
        onNotice?.(error instanceof Error ? error.message : String(error));
      }
    });
  };

  const handleModelChange = (nextModel: string) => {
    const clean = sanitizeStewardModel(nextModel, steward.availableAgents, models.length ? new Set(models.map(item => item.id)) : undefined);
    if (!clean) return;
    setPendingModel(clean);
    setPendingReasoning(undefined);
    hub.updateConfig.mutate({ model: clean }, {
      onSuccess: () => {
        setPendingModel(undefined);
        setModelJustSwitched(true);
        window.clearTimeout(modelFlashTimerRef.current);
        modelFlashTimerRef.current = window.setTimeout(() => setModelJustSwitched(false), 1_400);
      },
      onError: error => {
        setPendingModel(undefined);
        onNotice?.(error instanceof Error ? error.message : String(error));
      }
    });
  };

  const handleReasoningChange = (nextEffort: string) => {
    setPendingReasoning(nextEffort);
    hub.updateConfig.mutate({ reasoningEffort: nextEffort }, {
      onSuccess: () => {
        setPendingReasoning(undefined);
        setReasoningJustSwitched(true);
        window.clearTimeout(reasoningFlashTimerRef.current);
        reasoningFlashTimerRef.current = window.setTimeout(() => setReasoningJustSwitched(false), 1_400);
      },
      onError: error => {
        setPendingReasoning(undefined);
        onNotice?.(error instanceof Error ? error.message : String(error));
      }
    });
  };

  const handleSubmit = (rawText?: string) => {
    const prevPrompt = rawText ?? prompt;
    const prevRefs = references;
    const text = prevPrompt.trim();
    const refLines = prevRefs.map(ref => `@${ref.value}`).join('\n');
    const combined = [refLines, text].filter(Boolean).join('\n\n').trim();
    if (!combined || !steward.enabled || hub.chat.isPending || steward.syncing) return;
    // 与普通会话 Composer 一致：提交瞬间乐观清空 React 状态与 ProseMirror 实例（防止 200ms 防抖内回车残留）
    setPrompt('');
    editorRef.current?.setValue('');
    setReferences([]);
    onSent?.();
    hub.chat.mutate(combined, {
      onError: error => {
        setPrompt(current => (current ? current : prevPrompt));
        if (!editorRef.current?.hasContent()) editorRef.current?.setValue(prevPrompt);
        setReferences(current => (current.length ? current : prevRefs));
        onNotice?.(error instanceof Error ? error.message : String(error));
      }
    });
  };

  if (!steward.enabled) {
    return (
      <div
        data-testid="steward-composer-disabled"
        className="flex items-center justify-between gap-3 rounded-2xl border border-zinc-200 bg-zinc-50/80 px-3.5 py-2.5 text-[13px] text-zinc-500"
      >
        <span className="min-w-0 flex-1 truncate">
          {L('看板管家当前关闭（0 后台消耗），开启后可使用标准 Agent 对话框', 'Steward is off (0 background burn). Enable to chat with the standard Composer')}
        </span>
        <button
          type="button"
          data-testid="steward-composer-enable-btn"
          onClick={onRequestEnable}
          className="h-8 shrink-0 rounded-xl bg-accent px-3 text-[12.5px] font-medium text-accent-fg transition-opacity hover:opacity-90"
        >
          {L('开启管家…', 'Enable…')}
        </button>
      </div>
    );
  }

  return (
    <div data-testid="steward-standard-composer" className="min-w-0">
      <Composer
        embedded
        showAgentSelector
        alwaysShowPhoneChips
        sessionId={steward.sessionId ?? '__steward__'}
        state={steward.syncing || hub.chat.isPending ? 'thinking' : 'idle'}
        value={prompt}
        references={references}
        sending={hub.chat.isPending}
        mode={sendMode}
        queuedTasks={EMPTY_QUEUED}
        skills={skillsQuery.data ?? []}
        agents={steward.availableAgents}
        currentAgentId={activeAgentId}
        switchingAgent={Boolean(pendingAgentId)}
        pendingAgentId={pendingAgentId}
        agentJustSwitched={agentJustSwitched}
        models={models}
        reasoningEfforts={reasoningEfforts}
        currentModel={currentModel}
        currentReasoningEffort={currentReasoningEffort}
        advertisedCommands={EMPTY_COMMANDS}
        modelReadiness={modelReadiness}
        switchingModel={Boolean(pendingModel)}
        switchingReasoningEffort={Boolean(pendingReasoning)}
        pendingModel={pendingModel}
        pendingReasoningEffort={pendingReasoning}
        modelJustSwitched={modelJustSwitched}
        reasoningJustSwitched={reasoningJustSwitched}
        refreshingModels={modelsQuery.isFetching || refreshModels.isPending}
        editorRef={editorRef}
        placeholder={isPhoneShell
          ? L('给管家发指令…', 'Message Steward…')
          : L(
              '像正常对话一样给管家发指令，如「完结掉 agent-dock 以外的事项」…',
              'Instruct Steward like a normal Agent, e.g. "Close non agent-dock items"…'
            )}
        sendLabel={L('发送给管家', 'Send to Steward')}
        allowCustomModel={false}
        onChange={setPrompt}
        onReferencesChange={setReferences}
        onModeChange={setSendMode}
        onSubmit={handleSubmit}
        onInterrupt={() => hub.stop.mutate()}
        onCancelQueued={() => undefined}
        onSteerQueued={() => undefined}
        onEditQueued={() => undefined}
        onAgentChange={handleAgentChange}
        onModelChange={handleModelChange}
        onReasoningEffortChange={handleReasoningChange}
        onRefreshModels={() => { if (activeAgentId) refreshModels.mutate(); }}
        onAttachFile={!steward.sessionId
          ? async () => {
              onNotice?.(L('请先发一条消息启动管家会话，再附加文件', 'Send one message to start the steward session before attaching files'));
            }
          : undefined}
      />
    </div>
  );
}
