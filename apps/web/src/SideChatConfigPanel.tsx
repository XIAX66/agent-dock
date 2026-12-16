import { useEffect, useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { MessagesSquare, RefreshCw, RotateCcw } from 'lucide-react';
import { Input, Segmented, Switch } from 'antd';
import { api, type SideChatConfig } from './api';
import { CompactSelect } from './CompactSelect';
import { Spinner } from './Loaders';
import { agentModelsQueryKey, loadAgentModels, readCachedAgentModels } from './model-cache';
import { DEFAULT_SIDE_CHAT_CONFIG, DEFAULT_SIDE_CHAT_TRIGGER_PREFIX } from './side-chat-config';
import { useBi } from './i18n';
import { SettingsCard, SettingsDirtyBar, SettingsSectionHeader } from './settings/SettingsPrimitives';
import { useSettingsDirtyGuard } from './settings/settings-context';

const labelClass = 'text-[12px] font-medium text-zinc-700';
const hintClass = 'mt-1 text-[12px] leading-5 text-zinc-400';

function normalizeSideChatPayload(cfg: SideChatConfig, fallbackAgentId?: string): SideChatConfig {
  const triggerPrefix = cfg.triggerPrefix.trim() || DEFAULT_SIDE_CHAT_TRIGGER_PREFIX;
  if (cfg.targetMode === 'custom_agent') {
    return {
      targetMode: 'custom_agent',
      agentId: (cfg.agentId || fallbackAgentId) || undefined,
      model: cfg.model?.trim() || undefined,
      reasoningEffort: cfg.reasoningEffort?.trim() || undefined,
      openMode: cfg.openMode,
      btwEnabled: cfg.btwEnabled,
      triggerPrefix,
      btwSessionReuse: cfg.btwSessionReuse
    };
  }
  return {
    targetMode: 'follow_current',
    openMode: cfg.openMode,
    btwEnabled: cfg.btwEnabled,
    triggerPrefix,
    btwSessionReuse: cfg.btwSessionReuse
  };
}

/**
 * 侧边对话配置面板。
 *
 * 副屏「侧边聊天」入口、快捷键（⌘⇧S）与会话输入框里的 `/btw` 命令共用此配置。
 */
export function SideChatConfigPanel({ flat = false }: { flat?: boolean } = {}) {
  const L = useBi();
  const queryClient = useQueryClient();
  const state = useQuery({ queryKey: ['side-chat-config'], queryFn: api.sideChatConfig, refetchOnWindowFocus: false });
  const agents = useQuery({ queryKey: ['agents'], queryFn: () => api.agents(false), refetchOnWindowFocus: false });

  const [draft, setDraft] = useState<SideChatConfig>(DEFAULT_SIDE_CHAT_CONFIG);
  const [hydrated, setHydrated] = useState(false);
  const [feedback, setFeedback] = useState<{ ok: boolean; message: string }>();

  useEffect(() => {
    if (!state.data || hydrated) return;
    setDraft(state.data.config);
    setHydrated(true);
  }, [state.data, hydrated]);

  const availableAgents = useMemo(() => (agents.data ?? []).filter(agent => !agent.disabled), [agents.data]);
  const selectedAgentId = draft.targetMode === 'custom_agent' ? (draft.agentId || availableAgents[0]?.id || '') : '';

  const models = useQuery({
    queryKey: agentModelsQueryKey(selectedAgentId, draft.model),
    queryFn: () => loadAgentModels(selectedAgentId, draft.model, false),
    enabled: Boolean(selectedAgentId),
    initialData: () => selectedAgentId ? readCachedAgentModels(selectedAgentId, draft.model) : undefined,
    initialDataUpdatedAt: 0,
    staleTime: 60_000,
    refetchOnWindowFocus: false
  });

  const refreshModels = useMutation({
    mutationFn: () => loadAgentModels(selectedAgentId, draft.model, true),
    onSuccess: result => {
      queryClient.setQueryData(agentModelsQueryKey(selectedAgentId, draft.model), result);
    }
  });

  const patch = (partial: Partial<SideChatConfig>) => {
    setDraft(current => ({ ...current, ...partial }));
    setFeedback(undefined);
  };

  const normalizedTrigger = draft.triggerPrefix.trim() || DEFAULT_SIDE_CHAT_TRIGGER_PREFIX;
  const payload = useMemo<SideChatConfig>(
    () => normalizeSideChatPayload(draft, availableAgents[0]?.id),
    [draft, availableAgents]
  );
  const baselinePayload = useMemo<SideChatConfig>(
    () => normalizeSideChatPayload(state.data?.config ?? DEFAULT_SIDE_CHAT_CONFIG, availableAgents[0]?.id),
    [state.data?.config, availableAgents]
  );
  const dirty = hydrated && JSON.stringify(payload) !== JSON.stringify(baselinePayload);

  const canSubmit = payload.targetMode === 'follow_current' || Boolean(payload.agentId);

  const save = useMutation({
    mutationFn: () => api.saveSideChatConfig(payload),
    onSuccess: result => {
      setDraft(result.config);
      queryClient.setQueryData(['side-chat-config'], result);
      setFeedback({ ok: true, message: L("侧边对话配置已保存，副屏入口与 /btw 将立即复用此配置。", "Side Chat settings saved; split-pane and /btw will use this configuration immediately.") });
    },
    onError: error => setFeedback({ ok: false, message: error instanceof Error ? error.message : String(error) })
  });

  const reset = useMutation({
    mutationFn: () => api.resetSideChatConfig(),
    onSuccess: result => {
      setDraft(result.config);
      queryClient.setQueryData(['side-chat-config'], result);
      setFeedback({ ok: true, message: L("已恢复为默认侧边对话配置。", "Restored default Side Chat settings.") });
    },
    onError: error => setFeedback({ ok: false, message: error instanceof Error ? error.message : String(error) })
  });

  const handleDiscard = () => {
    if (state.data?.config) setDraft(state.data.config);
    setFeedback(undefined);
  };

  useSettingsDirtyGuard('side-chat-config', {
    dirty,
    label: L('侧边对话与 /btw', 'Side Chat & /btw'),
    onSave: async () => {
      if (!canSubmit) return false;
      try {
        await save.mutateAsync();
        return true;
      } catch {
        return false;
      }
    },
    onDiscard: handleDiscard
  });

  const modelOptions = useMemo(() => {
    const items = (models.data?.models ?? []).map(item => ({
      value: item.id,
      label: item.name,
      ...(item.name !== item.id ? { meta: item.id } : {})
    }));
    if (draft.model && !items.some(item => item.value === draft.model)) {
      items.unshift({ value: draft.model, label: draft.model, meta: L("当前配置", "Current Config") });
    }
    return [
      { value: '', label: models.data?.defaultModel ? L(`跟随 Agent 默认（${models.data.defaultModel}）`, `Agent Default (${models.data.defaultModel})`) : L("跟随 Agent 默认模型", "Agent Default Model") },
      ...items
    ];
  }, [models.data?.models, models.data?.defaultModel, draft.model]);

  const reasoningOptions = useMemo(() => {
    const items = (models.data?.reasoningEfforts ?? []).map(item => ({ value: item.id, label: item.name }));
    if (draft.reasoningEffort && !items.some(item => item.value === draft.reasoningEffort)) {
      items.unshift({ value: draft.reasoningEffort, label: L(`${draft.reasoningEffort}（当前配置）`, `${draft.reasoningEffort} (Current)`) });
    }
    return [
      { value: '', label: models.data?.defaultReasoningEffort ? L(`跟随默认（${models.data.defaultReasoningEffort}）`, `Default (${models.data.defaultReasoningEffort})`) : L("跟随默认思考深度", "Default Reasoning Effort") },
      ...items
    ];
  }, [models.data?.reasoningEfforts, models.data?.defaultReasoningEffort, draft.reasoningEffort]);

  return <div data-settings-field="side-chat-config" className={flat ? 'scroll-mt-4 space-y-3.5' : 'flex min-h-0 flex-1 flex-col scroll-mt-4'}>
    <div className={flat ? '' : 'min-h-0 flex-1 overflow-y-auto px-3.5 py-4 sm:px-5'}>
      <div className={flat ? 'space-y-3.5' : 'mx-auto max-w-2xl space-y-5'}>
        {!flat && (
          <SettingsSectionHeader
            icon={MessagesSquare}
            title={L("侧边对话与 /btw 共享配置", "Side Chat & /btw Configuration")}
            description={L("配置打开侧边聊天时的默认 Agent、模型、思考深度和打开方式；在任意会话输入框里输入 /btw <问题> 会直接复用此处配置。", "Configure the default Agent, model, reasoning effort, and launch behavior for side chats and /btw <question> commands.")}
          />
        )}

        {state.isLoading ? <div className="flex items-center gap-2 py-6 text-[12px] text-zinc-400"><Spinner size={13}/>{L("正在读取配置…", "Loading configuration…")}</div> : <>
          {/* 1. Agent 与模型策略 */}
          <SettingsCard padding="sm" className="space-y-3">
            <div>
              <div className={labelClass}>{L("侧边对话使用的 Agent", "Agent for Side Chat")}</div>
              <p className={hintClass}>{L("选择侧边对话是跟随当前主会话，还是固定由指定 Agent 承接。", "Choose whether side chats follow the current session or use a dedicated Agent.")}</p>
            </div>
            <Segmented
              block
              value={draft.targetMode}
              onChange={value => {
                const nextMode = value as SideChatConfig['targetMode'];
                patch({
                  targetMode: nextMode,
                  ...(nextMode === 'custom_agent' && !draft.agentId && availableAgents[0] ? { agentId: availableAgents[0].id } : {})
                });
              }}
              options={[
                {
                  value: 'follow_current',
                  label: <>
                    <span className="sm:hidden">{L("跟随当前", "Follow Current")}</span>
                    <span className="hidden sm:inline">{L("跟随当前会话", "Follow Current Session")}</span>
                  </>
                },
                {
                  value: 'custom_agent',
                  label: <>
                    <span className="sm:hidden">{L("指定 Agent", "Custom Agent")}</span>
                    <span className="hidden sm:inline">{L("指定独立 Agent", "Dedicated Agent")}</span>
                  </>
                }
              ]}
            />

            {draft.targetMode === 'follow_current' ? (
              <p className="rounded-lg bg-zinc-50 px-3 py-2 text-[12px] leading-5 text-zinc-500">
                
                {L("新建侧边对话时，自动沿用当前会话的 Agent、工作目录、模型与思考深度。", "Inherits Agent, workspace, model, and reasoning effort from the active session.")}
              </p>
            ) : (
              <div className="space-y-3 pt-1">
                <div>
                  <label className={labelClass}>{L("目标 Agent", "Target Agent")}</label>
                  <CompactSelect
                    value={selectedAgentId}
                    onChange={nextAgentId => patch({ agentId: nextAgentId, model: undefined, reasoningEffort: undefined })}
                    options={availableAgents.map(agent => ({ value: agent.id, label: agent.name, agentId: agent.id }))}
                    placeholder={L("请选择 Agent", "Select Agent")}
                    disabledText={L("没有可用 Agent", "No available Agents")}
                  />
                </div>

                <div className="grid gap-3 sm:grid-cols-2">
                  <div className="flex flex-col">
                    <div className="flex h-5 items-center justify-between gap-2">
                      <label className={labelClass}>{L("模型（可选）", "Model (Optional)")}</label>
                      {selectedAgentId && (
                        <button
                          type="button"
                          disabled={refreshModels.isPending || models.isFetching}
                          onClick={() => refreshModels.mutate()}
                          className="inline-flex min-h-[36px] items-center gap-1 rounded-md px-2 text-[12px] text-zinc-500 hover:bg-zinc-100 hover:text-zinc-700 disabled:opacity-40 sm:min-h-0 sm:px-0 sm:text-[11px] sm:text-zinc-400 sm:hover:bg-transparent"
                        >
                          <RefreshCw size={11} className={refreshModels.isPending || models.isFetching ? 'animate-spin' : ''}/>
                          {L("刷新模型", "Refresh models")}
                        </button>
                      )}
                    </div>
                    <CompactSelect
                      value={draft.model ?? ''}
                      onChange={value => patch({ model: value || undefined })}
                      options={modelOptions}
                      placeholder={L("跟随 Agent 默认模型", "Agent Default Model")}
                      disabledText={L("暂无可选模型", "No available models")}
                    />
                  </div>

                  <div className="flex flex-col">
                    <div className="flex h-5 items-center">
                      <label className={labelClass}>{L("思考深度（可选）", "Reasoning (Optional)")}</label>
                    </div>
                    <CompactSelect
                      value={draft.reasoningEffort ?? ''}
                      onChange={value => patch({ reasoningEffort: value || undefined })}
                      options={reasoningOptions}
                      placeholder={L("跟随默认思考深度", "Default Reasoning Effort")}
                      disabledText={L("暂无可选深度", "No options")}
                    />
                  </div>
                </div>
                <p className={hintClass}>{L("工作目录仍自动跟随当前主会话，便于就地查看同一项目代码；若指定 Agent 后续被停用，会自动回退到当前会话的 Agent。", "Workspace still follows the active session; falls back to the session Agent if disabled.")}</p>
              </div>
            )}
          </SettingsCard>

          {/* 2. 打开方式 */}
          <SettingsCard fieldId="side-chat-open-mode" padding="sm" className="space-y-3">
            <div>
              <div className={labelClass}>{L("打开方式", "Open Behavior")}</div>
              <p className={hintClass}>{L("决定发起侧边对话后在界面上如何呈现。", "Choose how newly triggered side chats appear in the UI.")}</p>
            </div>
            <Segmented
              block
              value={draft.openMode}
              onChange={value => patch({ openMode: value as SideChatConfig['openMode'] })}
              options={[
                {
                  value: 'side_pane',
                  label: <>
                    <span className="sm:hidden">{L("副屏并排", "Split Pane")}</span>
                    <span className="hidden sm:inline">{L("右侧副屏并排打开", "Open in Right Split Pane")}</span>
                  </>
                },
                {
                  value: 'switch_session',
                  label: <>
                    <span className="sm:hidden">{L("直接切换", "Switch Session")}</span>
                    <span className="hidden sm:inline">{L("直接切换到侧边会话", "Switch to Side Session")}</span>
                  </>
                }
              ]}
            />
          </SettingsCard>

          {/* 3. 飞书机器人与网页端快捷触发 */}
          <SettingsCard padding="sm" className="space-y-3">
            <div className="flex items-start justify-between gap-3">
              <div>
                <div className={labelClass}>{L("快捷触发侧边对话（飞书机器人 + 网页端共用）", "Quick Trigger (Shared by Lark & Web)")}</div>
                <p className={hintClass}>
                  
                  {L("开启后，在飞书机器人中（如", "When enabled, prefixing messages in Lark (e.g.,")} <code className="font-mono text-zinc-600">{L("@机器人", "@bot")} {normalizedTrigger}  {L("你的问题", "your question")}</code>{L("）或网页端输入框发送命中触发前缀的消息，将直接按上方配置开启侧边对话，不阻塞也不污染主会话。飞书端默认在原消息下以话题回复（", ") or Web composer launches a non-blocking side chat (Lark replies in thread via ")}<code className="font-mono text-zinc-600">reply_in_thread</code>{L("），该话题内后续追问自动续聊同一侧边会话。", ").")}
                </p>
              </div>
              <Switch
                className="shrink-0"
                aria-label={L("启用侧边对话快捷触发", "Enable Quick Trigger")}
                checked={draft.btwEnabled}
                onChange={checked => patch({ btwEnabled: checked })}
              />
            </div>

            {draft.btwEnabled && (
              <div className="space-y-3 border-t border-zinc-100 pt-3">
                <div>
                  <div className="flex items-center justify-between">
                    <label className={labelClass}>{L("触发前缀", "Trigger Prefix")}</label>
                    <div className="flex items-center gap-1.5 text-[11px] text-zinc-400">
                      <span>{L("常用：", "Presets:")}</span>
                      {['/btw', 'btw:'].map(preset => (
                        <button
                          key={preset}
                          type="button"
                          onClick={() => patch({ triggerPrefix: preset })}
                          className={`min-h-[34px] rounded border px-2.5 py-1 font-mono text-[12px] transition-colors sm:min-h-0 sm:px-1.5 sm:py-0.5 sm:text-[11px] ${draft.triggerPrefix.trim() === preset ? 'border-zinc-900 bg-zinc-900 text-white' : 'border-zinc-200 bg-zinc-50 text-zinc-600 hover:border-zinc-300'}`}
                        >
                          {preset}
                        </button>
                      ))}
                    </div>
                  </div>
                  <Input
                    size="large"
                    className="mt-1.5 font-mono text-[16px] sm:text-[12px]"
                    maxLength={32}
                    value={draft.triggerPrefix}
                    placeholder={L("默认 /btw，也可自定义如 btw:", "Default /btw, or customize e.g. btw:")}
                    aria-label={L("侧边对话触发前缀", "Side chat trigger prefix")}
                    onChange={event => patch({ triggerPrefix: event.target.value })}
                  />
                  <p className={hintClass}>{L("留空时自动回退为", "Leave blank to default to")} <code className="font-mono text-zinc-600">/btw</code>{L("；大小写不敏感。", " (case-insensitive).")}</p>
                </div>

                <div>
                  <div className={labelClass}>{L("网页端触发时的会话复用方式", "Web Session Reuse Policy")}</div>
                  <div className="mt-2">
                    <Segmented
                      block
                      value={draft.btwSessionReuse}
                      onChange={value => patch({ btwSessionReuse: value as SideChatConfig['btwSessionReuse'] })}
                      options={[
                        {
                          value: 'new_session',
                          label: <>
                            <span className="sm:hidden">{L("每次新建", "New Each Time")}</span>
                            <span className="hidden sm:inline">{L("每次新建侧边会话", "New Side Session Each Time")}</span>
                          </>
                        },
                        {
                          value: 'reuse_latest',
                          label: <>
                            <span className="sm:hidden">{L("优先复用", "Reuse Latest")}</span>
                            <span className="hidden sm:inline">{L("优先复用最近侧边会话", "Reuse Latest Side Session")}</span>
                          </>
                        }
                      ]}
                    />
                  </div>
                  <p className={hintClass}>
                    {draft.btwSessionReuse === 'reuse_latest'
                      ? L("若当前主会话已有活跃的侧边会话（优先副屏已打开的标签），网页端触发会直接续聊；飞书端始终按话题独立绑定。", "Reuses an active side session on Web; Lark always binds independently per thread.")
                      : L("每次触发都会新建一个干净的独立侧边会话，适合互不干扰的旁枝提问。", "Creates a clean new side session on every trigger.")}
                  </p>
                </div>
              </div>
            )}
          </SettingsCard>

          <SettingsDirtyBar
            dirty={dirty}
            saving={save.isPending}
            saveDisabled={!canSubmit}
            disabledReason={!canSubmit ? L("请先选择一个可用的独立 Agent。", "Select an available dedicated Agent first.") : undefined}
            savedMessage={feedback?.ok ? feedback.message : undefined}
            errorMessage={feedback && !feedback.ok ? feedback.message : undefined}
            saveLabel={L("保存配置", "Save Settings")}
            onSave={() => save.mutate()}
            onDiscard={handleDiscard}
            extraActions={
              <button
                type="button"
                disabled={reset.isPending || save.isPending}
                onClick={() => reset.mutate()}
                className="ui-press inline-flex min-h-[44px] items-center justify-center gap-1.5 rounded-xl border border-zinc-200 bg-white px-3 text-[12.5px] font-medium text-zinc-700 hover:bg-zinc-50 disabled:opacity-40 sm:min-h-[34px] sm:rounded-lg sm:text-[12px]"
              >
                {reset.isPending ? <Spinner size={12}/> : <RotateCcw size={12}/>}
                {L("恢复默认", "Reset Defaults")}
              </button>
            }
          />

          {!dirty && (
            <div className="flex justify-end">
              <button
                type="button"
                disabled={reset.isPending || save.isPending}
                onClick={() => reset.mutate()}
                className="ui-press inline-flex min-h-[38px] items-center gap-1.5 rounded-lg border border-zinc-200 bg-white px-3 text-[12px] font-medium text-zinc-600 hover:bg-zinc-50 hover:text-zinc-900 disabled:opacity-40 sm:min-h-[30px]"
              >
                {reset.isPending ? <Spinner size={12}/> : <RotateCcw size={12}/>}
                {L("恢复默认", "Reset Defaults")}
              </button>
            </div>
          )}
        </>}
      </div>
    </div>
  </div>;
}
