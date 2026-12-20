import { useMemo, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { StewardState } from '@agent-dock/agent-dock-shared';
import { api } from '../api';
import { Composer } from '../Composer';
import type { ComposerEditorHandle } from '../ComposerEditor';
import { type ComposerReference, type ModelReadiness } from '../composer-utils';
import { useBi } from '../i18n';
import { useActiveShellMode } from '../mobile/shell-mode';
import type { WorkstreamsController } from './useWorkstreams';

const EMPTY_QUEUED: never[] = [];
const EMPTY_COMMANDS: Array<{ name: string; description: string }> = [];

/**
 * 看板管家统一标准 Agent 输入框（桌面端 StewardInspector 与移动端 MobileStewardPage 共用）：
 * 直接复用全站标准 `<Composer />`（多行自适应编辑、Enter 发送 / Shift+Enter 换行、
 * 自定义非原生模型与思考深度选择器、斜杠命令、附件引用、AI 润色与运行中「停止」按钮），
 * 体验与正常 Agent 会话输入框 100% 一致。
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
  const [pendingModel, setPendingModel] = useState<string>();
  const [pendingReasoning, setPendingReasoning] = useState<string>();
  const [modelJustSwitched, setModelJustSwitched] = useState(false);
  const [reasoningJustSwitched, setReasoningJustSwitched] = useState(false);

  const activeAgentId = steward.agentId ?? steward.availableAgents[0]?.id ?? '';

  const requestedModel = steward.model && steward.model !== 'rules' ? steward.model : undefined;

  const modelsQuery = useQuery({
    queryKey: ['agent-models', activeAgentId, requestedModel ?? ''],
    queryFn: () => api.agentModels(activeAgentId, requestedModel, false),
    enabled: Boolean(activeAgentId) && steward.enabled,
    staleTime: 60_000
  });

  const refreshModels = useMutation({
    mutationFn: () => api.agentModels(activeAgentId, requestedModel, true),
    onSuccess: data => {
      qc.setQueryData(['agent-models', activeAgentId, requestedModel ?? ''], data);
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
  const currentModel = steward.model && steward.model !== 'rules'
    ? steward.model
    : modelsQuery.data?.defaultModel;
  const currentReasoningEffort = steward.reasoningEffort ?? modelsQuery.data?.defaultReasoningEffort;

  const modelReadiness: ModelReadiness = useMemo(() => {
    if (!steward.enabled) {
      return {
        kind: 'blocked',
        label: L('管家未开启', 'Steward off'),
        reason: L('请先确认开启看板管家后再发送指令', 'Enable Board Steward first to send instructions')
      };
    }
    return { kind: 'ready' };
  }, [L, steward.enabled]);

  const handleModelChange = (nextModel: string) => {
    setPendingModel(nextModel);
    hub.updateConfig.mutate({ model: nextModel }, {
      onSuccess: () => {
        setPendingModel(undefined);
        setModelJustSwitched(true);
        setTimeout(() => setModelJustSwitched(false), 1_400);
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
        setTimeout(() => setReasoningJustSwitched(false), 1_400);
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
        sessionId={steward.sessionId ?? '__steward__'}
        state={steward.syncing || hub.chat.isPending ? 'thinking' : 'idle'}
        value={prompt}
        references={references}
        sending={hub.chat.isPending}
        mode={sendMode}
        queuedTasks={EMPTY_QUEUED}
        skills={skillsQuery.data ?? []}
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
        allowCustomModel
        onChange={setPrompt}
        onReferencesChange={setReferences}
        onModeChange={setSendMode}
        onSubmit={handleSubmit}
        onInterrupt={() => hub.stop.mutate()}
        onCancelQueued={() => undefined}
        onSteerQueued={() => undefined}
        onEditQueued={() => undefined}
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
