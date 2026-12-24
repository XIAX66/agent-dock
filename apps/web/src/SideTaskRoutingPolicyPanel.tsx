import { useEffect, useMemo, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  AlertTriangle,
  Check,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  Copy,
  Eye,
  Gauge,
  GitBranch,
  Plus,
  RefreshCw,
  RotateCcw,
  SlidersHorizontal,
  Sparkles,
  Star,
  Trash2
} from 'lucide-react';
import { Checkbox, Input, InputNumber, Segmented, Switch } from 'antd';
import {
  formatModelDisplayId,
  getEnabledRoutes,
  renderRoutingPolicyPrompt,
  resolveEffectiveQuotaPolicy,
  ROUTING_FALLBACK_MAX_ENTRIES,
  ROUTING_POLICY_EXTRA_GUIDANCE_MAX_CHARS,
  ROUTING_POLICY_MAX_ROUTES,
  slugifyRouteId,
  type AssistantRoutingPolicy,
  type ModelRouteRule,
  type RouteFallbackEntry,
  type RoutingFallbackMode,
  type RoutingPolicyPreset,
  type RoutingPolicyWarning,
  type RoutingQuotaPolicy,
  type RoutingQuotaStrategy,
  type RoutingRouteRuntimeStatus
} from '@agent-dock/agent-dock-shared';
import { api, type Agent } from './api';
import { CompactSelect } from './CompactSelect';
import {
  CUSTOM_MODEL_SENTINEL,
  buildConcreteModelSelectState,
  buildConcreteReasoningEffortState
} from './ModelSelect';
import { Disclosure } from './Disclosure';
import { HoverTooltip } from './HoverTooltip';
import { Spinner } from './Loaders';
import { useBi, useLocale } from './i18n';
import { useApproxTokens } from './token-count';
import { agentModelsQueryKey, loadAgentModels, readCachedAgentModels } from './model-cache';
import { InlineFieldError, RequiredMark, SettingsDirtyBar, SettingsDisclosureSection, SettingsStatusPill } from './settings/SettingsPrimitives';
import { focusInvalidField } from './settings/form-validation';
import { useSettingsDeepLink, useSettingsDirtyGuard } from './settings/settings-context';
import {
  applyStarterPreset,
  cloneRoutingPolicy,
  computeRouteHealthBadges,
  createBlankRoute,
  DEFAULT_ROUTING_POLICY,
  defaultPolicyAgentId,
  formatRouteRuntimeBadge,
  prepareRoutingPolicyPayload,
  reconcileDefaultRoute,
  reorderRoutes,
  syncFallbackChainRouteIds,
  validateRoutingPolicyDraft,
  type DraftValidationIssue
} from './side-task-routing-policy';

const COMMON_EFFORTS = ['low', 'medium', 'high'] as const;

const labelClass = 'text-[11.5px] font-medium text-zinc-700';

interface RoutingRuleCardProps {
  rule: ModelRouteRule;
  index: number;
  total: number;
  isDefault: boolean;
  defaultExpanded?: boolean;
  forceExpandNonce?: number;
  allRoutes: ModelRouteRule[];
  agents: Agent[];
  runtimeStatus?: RoutingRouteRuntimeStatus;
  quotaAwareEnabled: boolean;
  serverWarnings: RoutingPolicyWarning[];
  validationIssues: DraftValidationIssue[];
  onChange(patch: Partial<ModelRouteRule>): void;
  onNameChange(name: string): void;
  onIdChange(id: string): void;
  onSetDefault(): void;
  onMove(direction: -1 | 1): void;
  onDelete(): void;
}

function RoutingRuleCard({
  rule,
  index,
  total,
  isDefault,
  defaultExpanded = false,
  forceExpandNonce,
  allRoutes,
  agents,
  runtimeStatus,
  quotaAwareEnabled,
  serverWarnings,
  validationIssues,
  onChange,
  onNameChange,
  onIdChange,
  onSetDefault,
  onMove,
  onDelete
}: RoutingRuleCardProps) {
  const L = useBi();
  const locale = useLocale();
  const queryClient = useQueryClient();
  const [customModelMode, setCustomModelMode] = useState(false);
  const [expanded, setExpanded] = useState(defaultExpanded || validationIssues.length > 0);
  const [fallbackDraftTarget, setFallbackDraftTarget] = useState('');
  const [fallbackDraftModel, setFallbackDraftModel] = useState('');

  useEffect(() => {
    if (validationIssues.length > 0) setExpanded(true);
  }, [validationIssues.length]);

  useEffect(() => {
    if (forceExpandNonce) setExpanded(true);
  }, [forceExpandNonce]);

  const hasNameIssue = validationIssues.some(issue => issue.field === 'name');
  const hasIdIssue = validationIssues.some(issue => issue.field === 'id');
  const hasAgentIssue = validationIssues.some(issue => issue.field === 'agentId');

  const selectedAgent = useMemo(() => agents.find(agent => agent.id === rule.agentId), [agents, rule.agentId]);
  const canProbeModels = Boolean(selectedAgent && !selectedAgent.disabled);

  const models = useQuery({
    queryKey: agentModelsQueryKey(rule.agentId, rule.model),
    queryFn: () => loadAgentModels(rule.agentId, rule.model, false),
    enabled: canProbeModels,
    initialData: () => (canProbeModels ? readCachedAgentModels(rule.agentId, rule.model) : undefined),
    initialDataUpdatedAt: 0,
    staleTime: 60_000,
    refetchOnWindowFocus: false
  });

  const refreshModels = useMutation({
    mutationFn: () => loadAgentModels(rule.agentId, rule.model, true),
    onSuccess: result => {
      queryClient.setQueryData(agentModelsQueryKey(rule.agentId, rule.model), result);
    }
  });

  const agentOptions = useMemo(() => {
    const list = agents
      .filter(agent => !agent.disabled || agent.id === rule.agentId)
      .map(agent => ({
        value: agent.id,
        label: agent.disabled ? L(`${agent.name}（已停用）`, `${agent.name} (Disabled)`) : agent.name,
        meta: agent.id,
        agentId: agent.id
      }));
    if (rule.agentId && !list.some(item => item.value === rule.agentId)) {
      list.unshift({
        value: rule.agentId,
        label: L(`${rule.agentId}（未找到）`, `${rule.agentId} (Missing)`),
        meta: rule.agentId,
        agentId: rule.agentId
      });
    }
    return list;
  }, [agents, rule.agentId, L]);

  const modelState = useMemo(
    () => buildConcreteModelSelectState({
      models: models.data?.models ?? [],
      defaultModel: models.data?.defaultModel,
      value: rule.model ?? '',
      showMeta: true,
      includeCustomEntry: true,
      customEntryLabel: L('自定义输入模型 ID…', 'Enter custom model ID…'),
      locale
    }),
    [models.data?.models, models.data?.defaultModel, rule.model, locale, L]
  );

  const reasoningState = useMemo(
    () => buildConcreteReasoningEffortState({
      efforts: models.data?.reasoningEfforts ?? [],
      defaultEffort: models.data?.defaultReasoningEffort,
      value: rule.reasoningEffort ?? '',
      fallbackEfforts: COMMON_EFFORTS.map(level => ({ id: level, name: level, meta: L('常用', 'Common') })),
      locale
    }),
    [models.data?.reasoningEfforts, models.data?.defaultReasoningEffort, rule.reasoningEffort, locale, L]
  );

  const liveHealthBadges = useMemo(
    () => computeRouteHealthBadges(rule, agents, models.data),
    [rule, agents, models.data]
  );

  // Merge server warnings (for saved stale state) with live client badges without duplicates.
  const combinedHealthMessages = useMemo(() => {
    const badges: Array<{ tone: 'error' | 'warning'; text: string }> = liveHealthBadges.map(badge => ({
      tone: badge.tone,
      text: L(badge.zh, badge.en)
    }));
    for (const warning of serverWarnings) {
      if (warning.code === 'AGENT_NOT_FOUND' || warning.code === 'AGENT_DISABLED') {
        if (!badges.some(item => item.tone === 'error')) {
          badges.push({ tone: 'error', text: warning.message });
        }
      } else if (warning.code === 'MODEL_NOT_DISCOVERED' || warning.code === 'REASONING_EFFORT_NOT_DISCOVERED') {
        if (!badges.some(item => item.tone === 'warning')) {
          badges.push({ tone: 'warning', text: warning.message });
        }
      }
    }
    return badges;
  }, [liveHealthBadges, serverWarnings, L]);

  const runtimeBadge = useMemo(
    () => formatRouteRuntimeBadge(runtimeStatus, quotaAwareEnabled),
    [runtimeStatus, quotaAwareEnabled]
  );

  const fallbackChain = rule.fallbackChain ?? [];
  const fallbackSelectOptions = useMemo(() => {
    const otherRoutes = allRoutes
      .filter(candidate => candidate.id.trim() && candidate.id !== rule.id)
      .map(candidate => ({
        value: `route:${candidate.id}`,
        label: L(`路由：${candidate.name || candidate.id}`, `Route: ${candidate.name || candidate.id}`),
        meta: candidate.id
      }));
    const inlineAgents = agents
      .filter(agent => !agent.disabled)
      .map(agent => ({
        value: `agent:${agent.id}`,
        label: L(`Agent：${agent.name}`, `Agent: ${agent.name}`),
        meta: agent.id,
        agentId: agent.id
      }));
    return [...otherRoutes, ...inlineAgents];
  }, [allRoutes, rule.id, agents, L]);

  const handleAddFallback = () => {
    if (!fallbackDraftTarget || fallbackChain.length >= ROUTING_FALLBACK_MAX_ENTRIES) return;
    let nextEntry: RouteFallbackEntry;
    if (fallbackDraftTarget.startsWith('route:')) {
      nextEntry = fallbackDraftTarget.slice('route:'.length);
    } else if (fallbackDraftTarget.startsWith('agent:')) {
      const agentId = fallbackDraftTarget.slice('agent:'.length);
      const model = fallbackDraftModel.trim() || undefined;
      nextEntry = { agentId, ...(model ? { model } : {}) };
    } else {
      return;
    }
    onChange({ fallbackChain: [...fallbackChain, nextEntry] });
    setFallbackDraftTarget('');
    setFallbackDraftModel('');
  };

  const handleMoveFallback = (fbIdx: number, direction: -1 | 1) => {
    const target = fbIdx + direction;
    if (target < 0 || target >= fallbackChain.length) return;
    const next = [...fallbackChain];
    const [moved] = next.splice(fbIdx, 1);
    if (moved !== undefined) next.splice(target, 0, moved);
    onChange({ fallbackChain: next });
  };

  const handleDeleteFallback = (fbIdx: number) => {
    const next = fallbackChain.filter((_, idx) => idx !== fbIdx);
    onChange({ fallbackChain: next.length ? next : undefined });
  };

  const formatFallbackDisplay = (entry: RouteFallbackEntry): string => {
    if (typeof entry === 'string') {
      const matched = allRoutes.find(candidate => candidate.id === entry);
      return matched
        ? L(`路由 ${matched.name} (${matched.id})`, `Route ${matched.name} (${matched.id})`)
        : L(`路由 ${entry}`, `Route ${entry}`);
    }
    const agent = agents.find(item => item.id === entry.agentId);
    const name = agent?.name ?? entry.agentId;
    return [name, entry.model ? formatModelDisplayId(entry.model) : L('默认模型', 'Default model'), ...(entry.reasoningEffort ? [entry.reasoningEffort] : [])].join(' · ');
  };

  const summaryTarget = [
    selectedAgent?.name ?? (rule.agentId || L('未选 Agent', 'No Agent')),
    (rule.model || models.data?.defaultModel)
      ? formatModelDisplayId((rule.model || models.data?.defaultModel)!)
      : L('自动模型', 'Auto model'),
    ...(rule.reasoningEffort || models.data?.defaultReasoningEffort ? [rule.reasoningEffort || models.data?.defaultReasoningEffort!] : []),
    ...(fallbackChain.length ? [L(`热备 ${fallbackChain.length}`, `${fallbackChain.length} backup`)] : [])
  ].join(' · ');

  return (
    <div
      data-testid={`routing-rule-card-${rule.id || index}`}
      className={`rounded-xl border transition-colors ${
        rule.enabled
          ? 'border-zinc-200 bg-white'
          : 'border-zinc-200/75 bg-zinc-50/75 opacity-80'
      }`}
    >
      {/* Card Header: Compact summary with click-to-expand editing */}
      <div className={`flex flex-wrap items-center gap-2 px-3 py-2 ${expanded ? 'border-b border-zinc-100' : ''}`}>
        <div className="flex min-w-0 flex-1 basis-[220px] items-center gap-2">
          <span className="inline-flex h-5 min-w-5 shrink-0 items-center justify-center rounded-md bg-zinc-100 px-1.5 font-mono text-[10.5px] font-semibold tabular-nums text-zinc-500">
            #{index + 1}
          </span>

          <div className="flex shrink-0 items-center gap-0.5">
            <button
              type="button"
              disabled={index === 0}
              onClick={() => onMove(-1)}
              aria-label={L('上移规则优先级', 'Move route up')}
              data-testid={`routing-rule-up-${index}`}
              className="grid h-10 w-10 place-items-center rounded text-zinc-400 hover:bg-zinc-100 hover:text-zinc-800 disabled:opacity-30 sm:h-6 sm:w-6"
            >
              <ChevronUp size={15} className="sm:h-[13px] sm:w-[13px]"/>
            </button>
            <button
              type="button"
              disabled={index === total - 1}
              onClick={() => onMove(1)}
              aria-label={L('下移规则优先级', 'Move route down')}
              data-testid={`routing-rule-down-${index}`}
              className="grid h-10 w-10 place-items-center rounded text-zinc-400 hover:bg-zinc-100 hover:text-zinc-800 disabled:opacity-30 sm:h-6 sm:w-6"
            >
              <ChevronDown size={15} className="sm:h-[13px] sm:w-[13px]"/>
            </button>
          </div>

          <button
            type="button"
            aria-expanded={expanded}
            data-testid={`routing-rule-expand-${index}`}
            onClick={() => setExpanded(prev => !prev)}
            className="flex min-h-[36px] min-w-0 flex-1 flex-wrap items-center gap-1.5 rounded-md px-1 text-left transition-colors hover:bg-zinc-50 sm:min-h-0"
          >
            <ChevronRight size={13} className={`shrink-0 text-zinc-400 transition-transform ${expanded ? 'rotate-90 text-zinc-700' : ''}`}/>
            <span className="truncate text-[12.5px] font-medium text-zinc-900">
              {rule.name.trim() || rule.id.trim() || L('未命名规则', 'Unnamed route')}
            </span>
            <code className="shrink-0 rounded bg-zinc-100 px-1.5 py-0.5 font-mono text-[10.5px] font-medium text-zinc-700">
              {rule.id.trim() || L('未命名', 'unnamed')}
            </code>
            {!expanded && (
              <span className="truncate text-[11px] text-zinc-500">
                {summaryTarget}
              </span>
            )}
          </button>
        </div>

        <div className="flex flex-wrap items-center gap-1.5 sm:ml-auto">
          {isDefault && (
            <span className="inline-flex items-center gap-1 rounded-full border border-sky-200 bg-sky-50 px-2 py-0.5 text-[10.5px] font-medium text-sky-700">
              <Star size={10} className="fill-current"/>
              {L('默认兜底', 'Default')}
            </span>
          )}

          {runtimeBadge && (
            <HoverTooltip content={L(runtimeBadge.tooltipZh, runtimeBadge.tooltipEn)}>
              <span data-testid={`routing-rule-quota-${rule.id || index}`}>
                <SettingsStatusPill tone={runtimeBadge.tone} dot size="xs">
                  {L(runtimeBadge.zh, runtimeBadge.en)}
                </SettingsStatusPill>
              </span>
            </HoverTooltip>
          )}

          {combinedHealthMessages.map((badge, badgeIdx) => (
            <HoverTooltip key={badgeIdx} content={badge.text}>
              <span
                data-testid={`routing-rule-health-${rule.id || index}`}
                className={`inline-flex max-w-[240px] items-center gap-1 truncate rounded-full border px-2 py-0.5 text-[10.5px] font-medium ${
                  badge.tone === 'error'
                    ? 'border-red-200 bg-red-50 text-red-700'
                    : 'border-amber-200 bg-amber-50 text-amber-700'
                }`}
              >
                <AlertTriangle size={10} className="shrink-0"/>
                <span className="truncate">{badge.text}</span>
              </span>
            </HoverTooltip>
          ))}

          <div className="ml-auto flex items-center gap-2 sm:ml-0.5">
          <button
            type="button"
            onClick={onSetDefault}
            disabled={isDefault}
            data-testid={`routing-rule-default-${index}`}
            className={`inline-flex h-10 items-center gap-1 rounded-md border px-2.5 text-[12px] font-medium transition-colors sm:h-6 sm:px-2 sm:text-[11px] ${
              isDefault
                ? 'border-sky-200 bg-sky-50 text-sky-700'
                : 'border-zinc-200 bg-white text-zinc-500 hover:border-zinc-300 hover:text-zinc-800'
            }`}
          >
            <Star size={11} className={isDefault ? 'fill-current' : ''}/>
            {isDefault ? L('已为默认', 'Default') : L('设为默认', 'Set Default')}
          </button>

          <Switch
            className="shrink-0"
            size="small"
            checked={rule.enabled}
            aria-label={L(`启用规则 ${rule.name || rule.id}`, `Enable route ${rule.name || rule.id}`)}
            data-testid={`routing-rule-toggle-${index}`}
            onChange={checked => onChange({ enabled: checked })}
          />

          <button
            type="button"
            onClick={onDelete}
            aria-label={L('删除规则', 'Delete route')}
            data-testid={`routing-rule-delete-${index}`}
            className="grid h-10 w-10 place-items-center rounded text-zinc-400 hover:bg-red-50 hover:text-red-600 sm:h-6 sm:w-6"
          >
            <Trash2 size={15} className="sm:h-[13px] sm:w-[13px]"/>
          </button>
        </div>
        </div>
      </div>

      {/* Card Body: Collapsible fields */}
      <Disclosure open={expanded}>
      <div className="space-y-2.5 p-3">
        <div className="grid gap-2.5 sm:grid-cols-2">
          <div>
            <div className="flex h-5 items-center">
              <label className={labelClass}>{L('规则名称', 'Display Name')}<RequiredMark/></label>
            </div>
            <Input
              size="middle"
              className="mt-1 text-[12px]"
              status={hasNameIssue ? 'error' : undefined}
              maxLength={80}
              value={rule.name}
              placeholder={L('例如：规划与架构设计', 'e.g. Planning & Architecture')}
              aria-label={L('规则名称', 'Display Name')}
              data-testid={`routing-rule-name-${index}`}
              data-validation-field={`routing-rule-name-${index}`}
              onChange={event => onNameChange(event.target.value)}
            />
          </div>
          <div>
            <div className="flex h-5 items-center justify-between gap-1">
              <label className={labelClass}>{L('路由 ID（--profile）', 'Route ID (--profile)')}<RequiredMark/></label>
              <span className="font-mono text-[10.5px] text-zinc-400">a-z 0-9 - _</span>
            </div>
            <Input
              size="middle"
              className="mt-1 font-mono text-[12px]"
              status={hasIdIssue ? 'error' : undefined}
              maxLength={48}
              value={rule.id}
              placeholder="planning"
              aria-label={L('路由 ID', 'Route ID')}
              data-testid={`routing-rule-id-${index}`}
              data-validation-field={`routing-rule-id-${index}`}
              onChange={event => onIdChange(event.target.value)}
            />
          </div>
        </div>

        <div>
          <label className={labelClass}>{L('适用场景（SuperAgent 路由判断依据）', 'When to Use (SuperAgent matching criteria)')}</label>
          <Input
            size="middle"
            className="mt-1 text-[12px]"
            maxLength={300}
            value={rule.when}
            placeholder={L('例如：技术方案设计、架构改造、复杂根因排查', 'e.g. Design specs, RFCs, architecture changes, complex root-cause debugging')}
            aria-label={L('适用场景', 'When to Use')}
            data-testid={`routing-rule-when-${index}`}
            onChange={event => onChange({ when: event.target.value })}
          />
        </div>

        <div className="grid gap-2.5 sm:grid-cols-3">
          <div data-validation-field={`routing-rule-agent-${index}`} className={hasAgentIssue ? 'rounded-lg ring-1 ring-red-400/80' : undefined}>
            <div className="flex h-5 items-center">
              <label className={labelClass}>{L('目标 Agent', 'Target Agent')}<RequiredMark/></label>
            </div>
            <CompactSelect
              size="sm"
              value={rule.agentId}
              onChange={nextAgentId => {
                setCustomModelMode(false);
                onChange({ agentId: nextAgentId, model: undefined, reasoningEffort: undefined });
              }}
              options={agentOptions}
              placeholder={L('选择 Agent', 'Select Agent')}
              disabledText={L('没有可用 Agent', 'No Agents')}
            />
          </div>

          <div>
            <div className="flex h-5 items-center justify-between gap-1">
              <label className={labelClass}>{L('模型（可选）', 'Model (Optional)')}</label>
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => setCustomModelMode(prev => !prev)}
                  data-testid={`routing-rule-model-mode-${index}`}
                  className="text-[10.5px] text-zinc-400 hover:text-zinc-700"
                >
                  {customModelMode ? L('选列表', 'List') : L('手填', 'Custom')}
                </button>
                {canProbeModels && (
                  <button
                    type="button"
                    disabled={refreshModels.isPending || models.isFetching}
                    onClick={() => refreshModels.mutate()}
                    aria-label={L('刷新模型列表', 'Refresh models')}
                    className="inline-flex items-center gap-0.5 text-[10.5px] text-zinc-400 hover:text-zinc-700 disabled:opacity-40"
                  >
                    <RefreshCw size={10} className={refreshModels.isPending || models.isFetching ? 'animate-spin' : ''}/>
                  </button>
                )}
              </div>
            </div>
            {customModelMode ? (
              <Input
                size="middle"
                allowClear
                className="font-mono text-[12px]"
                maxLength={200}
                value={rule.model ?? ''}
                placeholder={L('输入自定义模型 ID，留空用默认', 'Custom model ID (blank = default)')}
                aria-label={L('自定义模型 ID', 'Custom Model ID')}
                data-testid={`routing-rule-model-custom-${index}`}
                onChange={event => onChange({ model: event.target.value || undefined })}
              />
            ) : (
              <CompactSelect
                size="sm"
                value={modelState.displayValue}
                onChange={value => {
                  if (value === CUSTOM_MODEL_SENTINEL) {
                    setCustomModelMode(true);
                    return;
                  }
                  onChange({ model: value || undefined });
                }}
                options={modelState.options}
                placeholder={L('选择模型', 'Select model')}
                disabledText={L('暂无可选模型', 'No models')}
              />
            )}
          </div>

          <div>
            <div className="flex h-5 items-center">
              <label className={labelClass}>{L('思考深度（可选）', 'Reasoning (Optional)')}</label>
            </div>
            <CompactSelect
              size="sm"
              value={reasoningState.displayValue}
              onChange={value => onChange({ reasoningEffort: value || undefined })}
              options={reasoningState.options}
              placeholder={L('选择思考深度', 'Select effort')}
              disabledText={L('暂无选项', 'No options')}
            />
          </div>
        </div>

        {/* 热备链（扁平列表，拒绝卡片套卡片） */}
        <div data-validation-field={`routing-rule-fallback-${index}`} className="space-y-2 border-t border-zinc-100 pt-2.5">
          <div className="flex items-center justify-between gap-2">
            <span className={labelClass}>
              {L('热备链（额度紧张或首轮 429 时自动切换）', 'Fallback Chain (auto-switch on low quota / 429)')}
            </span>
            <span className="font-mono text-[10.5px] tabular-nums text-zinc-400">
              {fallbackChain.length}/{ROUTING_FALLBACK_MAX_ENTRIES}
            </span>
          </div>

          {fallbackChain.length > 0 && (
            <div className="space-y-1">
              {fallbackChain.map((entry, fbIdx) => (
                <div
                  key={`${index}-fb-${fbIdx}`}
                  data-testid={`routing-rule-fallback-${index}-${fbIdx}`}
                  className="flex min-w-0 items-center gap-1.5 rounded-lg bg-zinc-50/80 px-2.5 py-1 text-[11.5px] text-zinc-700"
                >
                  <span className="shrink-0 font-mono text-[10.5px] tabular-nums text-zinc-400">
                    #{fbIdx + 1}
                  </span>
                  <span className="min-w-0 flex-1 truncate">
                    {formatFallbackDisplay(entry)}
                  </span>
                  <button
                    type="button"
                    disabled={fbIdx === 0}
                    onClick={() => handleMoveFallback(fbIdx, -1)}
                    aria-label={L('上移热备', 'Move fallback up')}
                    className="grid h-7 w-7 shrink-0 place-items-center rounded text-zinc-400 hover:bg-zinc-200/60 hover:text-zinc-700 disabled:opacity-30 sm:h-5 sm:w-5"
                  >
                    <ChevronUp size={12}/>
                  </button>
                  <button
                    type="button"
                    disabled={fbIdx === fallbackChain.length - 1}
                    onClick={() => handleMoveFallback(fbIdx, 1)}
                    aria-label={L('下移热备', 'Move fallback down')}
                    className="grid h-7 w-7 shrink-0 place-items-center rounded text-zinc-400 hover:bg-zinc-200/60 hover:text-zinc-700 disabled:opacity-30 sm:h-5 sm:w-5"
                  >
                    <ChevronDown size={12}/>
                  </button>
                  <button
                    type="button"
                    onClick={() => handleDeleteFallback(fbIdx)}
                    aria-label={L('移除热备', 'Remove fallback')}
                    className="grid h-7 w-7 shrink-0 place-items-center rounded text-zinc-400 hover:bg-red-50 hover:text-red-600 sm:h-5 sm:w-5"
                  >
                    <Trash2 size={12}/>
                  </button>
                </div>
              ))}
            </div>
          )}

          {fallbackChain.length < ROUTING_FALLBACK_MAX_ENTRIES && (
            <div className="flex flex-col gap-1.5 sm:flex-row sm:items-center">
              <div className="min-w-0 flex-1">
                <CompactSelect
                  size="sm"
                  value={fallbackDraftTarget}
                  onChange={value => {
                    setFallbackDraftTarget(value);
                    if (!value.startsWith('agent:')) setFallbackDraftModel('');
                  }}
                  options={fallbackSelectOptions}
                  placeholder={L('选择已有路由或热备 Agent…', 'Select standby route or Agent…')}
                  disabledText={L('暂无可选热备', 'No standby targets')}
                />
              </div>
              {fallbackDraftTarget.startsWith('agent:') && (
                <Input
                  size="small"
                  className="font-mono text-[11.5px] sm:w-44"
                  maxLength={200}
                  value={fallbackDraftModel}
                  placeholder={L('热备模型（可选）', 'Standby model (optional)')}
                  aria-label={L('热备模型 ID', 'Standby model ID')}
                  onChange={event => setFallbackDraftModel(event.target.value)}
                />
              )}
              <button
                type="button"
                disabled={!fallbackDraftTarget}
                onClick={handleAddFallback}
                data-testid={`routing-rule-add-fallback-${index}`}
                className="ui-press inline-flex h-8 shrink-0 items-center justify-center gap-1 rounded-lg border border-zinc-200 bg-white px-2.5 text-[11.5px] font-medium text-zinc-700 hover:bg-zinc-50 hover:text-zinc-900 disabled:opacity-40 sm:h-7"
              >
                <Plus size={11}/>
                <span>{L('添加热备', 'Add Backup')}</span>
              </button>
            </div>
          )}
        </div>

        {validationIssues.length > 0 && (
          <div className="space-y-0.5 rounded-lg border border-red-200 bg-red-50 px-2.5 py-1.5 text-[11.5px] text-red-700">
            {validationIssues.map((issue, issueIdx) => (
              <div key={issueIdx} className="flex items-center gap-1.5">
                <AlertTriangle size={11} className="shrink-0"/>
                <span>{L(issue.zh, issue.en)}</span>
              </div>
            ))}
          </div>
        )}
      </div>
      </Disclosure>
    </div>
  );
}

/**
 * 侧边任务模型路由策略编辑器（Issue #69 Phase 1 MVP）。
 * 位于 Settings → Assistant 区块内，支持总开关、开箱预设、规则 CRUD / 优先级排序、
 * Agent / 模型 / 思考深度选择器、健康告警与 `<agentdock-routing-policy>` 实时注入预览。
 */
export function SideTaskRoutingPolicyPanel({ mainAgentId }: { mainAgentId?: string } = {}) {
  const L = useBi();
  const locale = useLocale();
  const queryClient = useQueryClient();

  const policyQuery = useQuery({
    queryKey: ['assistant-routing-policy'],
    queryFn: () => api.assistantRoutingPolicy(false),
    refetchOnWindowFocus: false
  });
  const agentsQuery = useQuery({
    queryKey: ['agents', 'include-disabled'],
    queryFn: () => api.agents(true),
    refetchOnWindowFocus: false
  });

  const [draft, setDraft] = useState<AssistantRoutingPolicy>(() => cloneRoutingPolicy(policyQuery.data?.policy ?? DEFAULT_ROUTING_POLICY));
  const [hydrated, setHydrated] = useState(() => Boolean(policyQuery.data));
  const [copiedPreview, setCopiedPreview] = useState(false);
  const [feedback, setFeedback] = useState<{ ok: boolean; message: string }>();
  const [newlyAddedRowKey, setNewlyAddedRowKey] = useState<string>();
  const [forcedExpand, setForcedExpand] = useState<{ index: number; nonce: number }>();
  const [advancedOpen, setAdvancedOpen] = useState(false);

  // Track stable internal keys per route row and whether the user has manually edited each row's Route ID.
  const rowKeysRef = useRef<string[]>([]);
  const manualIdKeysRef = useRef<Set<string>>(new Set());
  const nextRowKeyRef = useRef(1);

  const syncRowKeys = (routes: readonly ModelRouteRule[], markIdsManual: boolean) => {
    const keys = routes.map(() => `rk_${nextRowKeyRef.current++}`);
    rowKeysRef.current = keys;
    manualIdKeysRef.current = markIdsManual ? new Set(keys) : new Set();
  };

  useEffect(() => {
    if (!policyQuery.data || hydrated) return;
    const loaded = cloneRoutingPolicy(policyQuery.data.policy);
    syncRowKeys(loaded.routes, true);
    setDraft(loaded);
    setHydrated(true);
  }, [policyQuery.data, hydrated]);

  // Ensure rowKeys stays aligned with draft.routes length.
  while (rowKeysRef.current.length < draft.routes.length) {
    rowKeysRef.current.push(`rk_${nextRowKeyRef.current++}`);
  }
  if (rowKeysRef.current.length > draft.routes.length) {
    rowKeysRef.current.length = draft.routes.length;
  }

  const agents = agentsQuery.data ?? [];
  const enabledRoutes = useMemo(() => getEnabledRoutes(draft), [draft]);
  const preparedPayload = useMemo(() => prepareRoutingPolicyPayload(draft), [draft]);
  const validationIssues = useMemo(
    () => validateRoutingPolicyDraft(draft, agents),
    [draft, agents]
  );
  const globalIssues = useMemo(
    () => validationIssues.filter(issue => issue.routeIndex === undefined),
    [validationIssues]
  );

  // Live preview computed from the exact shared prompt renderer so it matches server injection byte-for-byte.
  const liveRenderedPrompt = useMemo(
    () => renderRoutingPolicyPrompt(preparedPayload),
    [preparedPayload]
  );
  const previewTokens = useApproxTokens(liveRenderedPrompt, locale);

  const serverWarnings = policyQuery.data?.warnings ?? [];
  const routeStatuses = policyQuery.data?.routeStatuses ?? [];
  const activeBreakers = policyQuery.data?.activeBreakers ?? [];
  const statusByRouteId = useMemo(() => {
    const map = new Map<string, RoutingRouteRuntimeStatus>();
    for (const status of routeStatuses) map.set(status.routeId, status);
    return map;
  }, [routeStatuses]);
  const effectiveQuotaPolicy = useMemo(() => resolveEffectiveQuotaPolicy(draft), [draft]);
  const globalWarnings = useMemo(
    () => serverWarnings.filter(warning => !warning.routeId),
    [serverWarnings]
  );

  const updateDraft = (updater: (current: AssistantRoutingPolicy) => AssistantRoutingPolicy) => {
    setDraft(current => updater(current));
    setFeedback(undefined);
  };

  const updateQuotaPolicy = (patch: Partial<RoutingQuotaPolicy>) => {
    updateDraft(current => ({
      ...current,
      quotaPolicy: {
        ...resolveEffectiveQuotaPolicy(current),
        ...patch
      }
    }));
  };

  const handleApplyPreset = (preset: RoutingPolicyPreset) => {
    const next = applyStarterPreset(preset, agents, mainAgentId, locale);
    syncRowKeys(next.routes, true);
    setDraft(next);
    setFeedback(undefined);
    setNewlyAddedRowKey(undefined);
  };

  const handleAddRoute = () => {
    const agentId = defaultPolicyAgentId(agents, mainAgentId);
    const created = createBlankRoute(draft.routes, agentId, locale);
    const rowKey = `rk_${nextRowKeyRef.current++}`;
    rowKeysRef.current = [...rowKeysRef.current, rowKey];
    setNewlyAddedRowKey(rowKey);
    updateDraft(current => {
      const nextRoutes = [...current.routes, created];
      return reconcileDefaultRoute({
        ...current,
        preset: 'custom',
        routes: nextRoutes
      });
    });
  };

  const handleUpdateRule = (index: number, patch: Partial<ModelRouteRule>) => {
    updateDraft(current => {
      const nextRoutes = current.routes.map((route, idx) => (idx === index ? { ...route, ...patch } : route));
      return reconcileDefaultRoute({
        ...current,
        preset: 'custom',
        routes: nextRoutes
      });
    });
  };

  const handleRuleNameChange = (index: number, nextName: string) => {
    const rowKey = rowKeysRef.current[index];
    const shouldAutoSlug = Boolean(rowKey && !manualIdKeysRef.current.has(rowKey));
    updateDraft(current => {
      const oldId = current.routes[index]?.id;
      const otherIds = current.routes.filter((_, idx) => idx !== index).map(route => route.id);
      const nextId = shouldAutoSlug ? slugifyRouteId(nextName, otherIds, oldId || 'route') : oldId ?? '';
      const nextRoutes = syncFallbackChainRouteIds(
        current.routes.map((route, idx) => (
          idx === index ? { ...route, name: nextName, id: nextId } : route
        )),
        oldId,
        nextId
      );
      const nextDefaultId = current.defaultRouteId === oldId ? nextId : current.defaultRouteId;
      return {
        ...current,
        preset: 'custom',
        defaultRouteId: nextDefaultId,
        routes: nextRoutes
      };
    });
  };

  const handleRuleIdChange = (index: number, nextId: string) => {
    const rowKey = rowKeysRef.current[index];
    if (rowKey) manualIdKeysRef.current.add(rowKey);
    updateDraft(current => {
      const oldId = current.routes[index]?.id;
      const nextRoutes = syncFallbackChainRouteIds(
        current.routes.map((route, idx) => (
          idx === index ? { ...route, id: nextId } : route
        )),
        oldId,
        nextId
      );
      const nextDefaultId = current.defaultRouteId === oldId ? nextId : current.defaultRouteId;
      return {
        ...current,
        preset: 'custom',
        defaultRouteId: nextDefaultId,
        routes: nextRoutes
      };
    });
  };

  const handleSetDefaultRule = (index: number) => {
    updateDraft(current => {
      const target = current.routes[index];
      if (!target) return current;
      const nextRoutes = current.routes.map((route, idx) => (
        idx === index ? { ...route, enabled: true } : route
      ));
      return {
        ...current,
        fallbackMode: 'default_route',
        defaultRouteId: target.id,
        routes: nextRoutes
      };
    });
  };

  const handleMoveRule = (index: number, direction: -1 | 1) => {
    const target = index + direction;
    if (target < 0 || target >= draft.routes.length) return;
    const nextKeys = [...rowKeysRef.current];
    const [movedKey] = nextKeys.splice(index, 1);
    if (movedKey) nextKeys.splice(target, 0, movedKey);
    rowKeysRef.current = nextKeys;
    updateDraft(current => ({
      ...current,
      preset: 'custom',
      routes: reorderRoutes(current.routes, index, target)
    }));
  };

  const handleDeleteRule = (index: number) => {
    const removedKey = rowKeysRef.current[index];
    if (removedKey) manualIdKeysRef.current.delete(removedKey);
    rowKeysRef.current = rowKeysRef.current.filter((_, idx) => idx !== index);
    updateDraft(current => {
      const removedId = current.routes[index]?.id;
      const remaining = syncFallbackChainRouteIds(
        current.routes.filter((_, idx) => idx !== index),
        removedId,
        undefined
      );
      return reconcileDefaultRoute({
        ...current,
        preset: 'custom',
        routes: remaining
      });
    });
  };

  const refreshQuotaMutation = useMutation({
    mutationFn: () => api.assistantRoutingPolicy(true),
    onSuccess: result => {
      queryClient.setQueryData(['assistant-routing-policy'], result);
      setFeedback({
        ok: true,
        message: L('已刷新各路由的本地额度快照与熔断状态。', 'Refreshed local quota snapshots and circuit-breaker states.')
      });
    },
    onError: error => {
      setFeedback({ ok: false, message: error instanceof Error ? error.message : String(error) });
    }
  });

  const resetBreakersMutation = useMutation({
    mutationFn: () => api.resetAssistantRoutingBreakers(),
    onSuccess: result => {
      queryClient.setQueryData(['assistant-routing-policy'], result.state);
      setFeedback({
        ok: true,
        message: L(
          `已清除 ${result.cleared} 条路由 429 熔断冷却状态。`,
          `Cleared ${result.cleared} routing 429 circuit breaker(s).`
        )
      });
    },
    onError: error => {
      setFeedback({ ok: false, message: error instanceof Error ? error.message : String(error) });
    }
  });

  const saveMutation = useMutation({
    mutationFn: () => api.saveAssistantRoutingPolicy(preparedPayload),
    onSuccess: result => {
      const saved = cloneRoutingPolicy(result.policy);
      syncRowKeys(saved.routes, true);
      setDraft(saved);
      setNewlyAddedRowKey(undefined);
      queryClient.setQueryData(['assistant-routing-policy'], result);
      const message = saved.enabled
        ? L('模型路由策略已保存，主会话下一轮将立即热注入生效（无需重启或交接）。', 'Routing policy saved — hot-reloaded on the very next main-session turn (no restart needed).')
        : L('模型路由策略已保存为停用状态，主会话将回退为继承主会话配置。', 'Routing policy saved as disabled; main-session inheritance restored.');
      setFeedback({ ok: true, message });
    },
    onError: error => {
      const message = error instanceof Error ? error.message : String(error);
      setFeedback({ ok: false, message });
    }
  });

  const resetMutation = useMutation({
    mutationFn: () => api.resetAssistantRoutingPolicy(),
    onSuccess: result => {
      const resetPolicy = cloneRoutingPolicy(result.policy);
      syncRowKeys(resetPolicy.routes, true);
      setDraft(resetPolicy);
      setNewlyAddedRowKey(undefined);
      queryClient.setQueryData(['assistant-routing-policy'], result);
      const message = L('已重置为默认的停用状态（100% 继承主会话配置）。', 'Reset to disabled default (inherit main session).');
      setFeedback({ ok: true, message });
    },
    onError: error => {
      const message = error instanceof Error ? error.message : String(error);
      setFeedback({ ok: false, message });
    }
  });

  const handleCopyPreview = async () => {
    if (!liveRenderedPrompt || typeof navigator === 'undefined' || !navigator.clipboard) return;
    try {
      await navigator.clipboard.writeText(liveRenderedPrompt);
      setCopiedPreview(true);
      window.setTimeout(() => setCopiedPreview(false), 1_800);
    } catch { /* ignore clipboard errors in restricted contexts */ }
  };

  const defaultRouteOptions = useMemo(
    () => enabledRoutes.map(route => ({
      value: route.id,
      label: route.name || route.id,
      meta: route.id
    })),
    [enabledRoutes]
  );

  const baselineSnapshot = useMemo(
    () => JSON.stringify(prepareRoutingPolicyPayload(policyQuery.data?.policy ?? DEFAULT_ROUTING_POLICY)),
    [policyQuery.data?.policy]
  );
  const draftSnapshot = useMemo(() => JSON.stringify(preparedPayload), [preparedPayload]);
  const dirty = hydrated && draftSnapshot !== baselineSnapshot;
  const canSave = validationIssues.length === 0 && !saveMutation.isPending && !resetMutation.isPending;

  const handleDiscard = () => {
    const baseline = cloneRoutingPolicy(policyQuery.data?.policy ?? DEFAULT_ROUTING_POLICY);
    syncRowKeys(baseline.routes, true);
    setDraft(baseline);
    setNewlyAddedRowKey(undefined);
    setFeedback(undefined);
  };

  const handleLocateInvalidSave = () => {
    const issue = validationIssues[0];
    if (!issue) return;
    if (issue.routeIndex !== undefined) {
      const idx = issue.routeIndex;
      setForcedExpand({ index: idx, nonce: Date.now() });
      const fieldId = issue.field === 'name'
        ? `routing-rule-name-${idx}`
        : issue.field === 'id'
          ? `routing-rule-id-${idx}`
          : issue.field === 'agentId'
            ? `routing-rule-agent-${idx}`
            : `routing-rule-fallback-${idx}`;
      focusInvalidField({ fieldId });
      return;
    }
    if (issue.field === 'defaultRouteId') {
      focusInvalidField({ fieldId: 'routing-default-route' });
      return;
    }
    if (issue.field === 'extraGuidance') {
      setAdvancedOpen(true);
      focusInvalidField({ fieldId: 'routing-extra-guidance' });
      return;
    }
    focusInvalidField({ fieldId: 'routing-global-issues' });
  };

  useSettingsDirtyGuard('side-task-routing', {
    dirty,
    label: L('侧边任务模型路由策略', 'Side-Task Model Routing'),
    onSave: async () => {
      if (!canSave) {
        handleLocateInvalidSave();
        return false;
      }
      try {
        await saveMutation.mutateAsync();
        return true;
      } catch {
        return false;
      }
    },
    onDiscard: handleDiscard
  });

  const { deepLink } = useSettingsDeepLink('automation');
  useEffect(() => {
    if (deepLink?.expandAdvancedGroup === 'routing-advanced') setAdvancedOpen(true);
  }, [deepLink?.expandAdvancedGroup, deepLink?.nonce]);
  const firstIssueReason = validationIssues[0]
    ? L(validationIssues[0].zh, validationIssues[0].en)
    : undefined;
  const advancedCustomizedCount = (draft.extraGuidance?.trim() ? 1 : 0);
  const showRoutingBody = draft.enabled || dirty || draft.routes.length > 0 || deepLink?.expandAdvancedGroup === 'routing-advanced';

  return (
    <section
      data-testid="side-task-routing-policy"
      data-settings-field="subtask-routing-policy"
      className="scroll-mt-4 border-t border-zinc-100 px-4 py-4 sm:px-5"
    >

      {/* Section header + Master Switch */}
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <GitBranch size={14} className="shrink-0 text-zinc-400"/>
            <h4 className="text-[13px] font-semibold tracking-[-.01em] text-zinc-900">
              {L('侧边任务模型路由', 'Side-Task Model Routing')}
            </h4>
            <span
              data-testid="routing-status-badge"
              className={`text-[11px] font-medium ${
                draft.enabled && enabledRoutes.length > 0
                  ? 'text-emerald-700'
                  : 'text-zinc-400'
              }`}
            >
              {draft.enabled && enabledRoutes.length > 0
                ? L(`已启用 · ${enabledRoutes.length} 条规则`, `Active · ${enabledRoutes.length} route(s)`)
                : draft.enabled
                  ? L('已启用', 'Enabled')
                  : L('默认继承主会话', 'Inherits main')}
            </span>
          </div>
          <p className="mt-0.5 text-[12px] leading-5 text-zinc-500">
            {L(
              '按任务类型自动分派给不同 Agent、模型与思考深度。',
              'Route delegated side tasks to specific Agents, models, and reasoning efforts by task role.'
            )}
          </p>
        </div>

        <Switch
          className="mt-0.5 shrink-0"
          checked={draft.enabled}
          aria-label={L('启用侧边任务模型路由策略', 'Enable side-task model routing policy')}
          data-testid="routing-master-toggle"
          onChange={checked => updateDraft(current => reconcileDefaultRoute({ ...current, enabled: checked }))}
        />
      </div>

      {policyQuery.isLoading ? (
        <div className="mt-3 flex items-center gap-2 py-4 text-[12px] text-zinc-400">
          <Spinner size={13}/>
          <span>{L('正在读取模型路由策略…', 'Loading routing policy…')}</span>
        </div>
      ) : !showRoutingBody ? (
        <div
          data-testid="routing-disabled-hint"
          className="mt-2.5 flex flex-wrap items-center gap-1.5 text-[12px] text-zinc-400"
        >
          <span>{L('快速启用模板：', 'Quick start:')}</span>
          {([
            { id: 'single_default' as const, title: L('单一默认', 'Single Default') },
            { id: 'plan_execute' as const, title: L('规划 / 执行分工', 'Plan / Execute') },
            { id: 'custom' as const, title: L('多角色模板', 'Multi-Role') }
          ]).map(preset => (
            <button
              key={preset.id}
              type="button"
              data-testid={`routing-preset-${preset.id}`}
              onClick={() => handleApplyPreset(preset.id)}
              className="ui-press rounded-md border border-zinc-200/80 bg-zinc-50/70 px-2 py-0.5 text-[11.5px] font-medium text-zinc-600 hover:border-zinc-300 hover:bg-white hover:text-zinc-900"
            >
              {preset.title}
            </button>
          ))}
        </div>
      ) : (
        <div className="mt-3.5 space-y-3.5">
          {/* Starter Presets */}
          <div className="flex flex-wrap items-center gap-1.5 text-[11.5px] text-zinc-500">
            <Sparkles size={12} className="shrink-0 text-zinc-400"/>
            <span>{L('套用模板：', 'Presets:')}</span>
            {([
              { id: 'single_default' as const, title: L('单一固定默认', 'Single Default') },
              { id: 'plan_execute' as const, title: L('规划 / 执行分工', 'Plan / Execute') },
              { id: 'custom' as const, title: L('多角色自定义', 'Multi-Role') }
            ]).map(preset => {
              const selected = draft.enabled && draft.preset === preset.id;
              return (
                <button
                  key={preset.id}
                  type="button"
                  data-testid={`routing-preset-${preset.id}`}
                  onClick={() => handleApplyPreset(preset.id)}
                  className={`ui-press rounded-lg border px-2.5 py-1 text-[11.5px] font-medium transition-colors ${
                    selected
                      ? 'border-zinc-900 bg-zinc-900 text-white'
                      : 'border-zinc-200 bg-white text-zinc-700 hover:border-zinc-300 hover:bg-zinc-50'
                  }`}
                >
                  {preset.title}
                </button>
              );
            })}
          </div>

          {/* Rules Editor */}
          <div className="space-y-2">
            <div className="flex items-center justify-between gap-2">
              <div className="text-[12px] font-medium text-zinc-700">
                {L('路由规则（按优先级从上到下）', 'Routing Rules (Priority order)')}
              </div>
              <button
                type="button"
                disabled={draft.routes.length >= ROUTING_POLICY_MAX_ROUTES}
                onClick={handleAddRoute}
                data-testid="routing-add-rule"
                className="ui-press inline-flex h-9 shrink-0 items-center gap-1 rounded-lg border border-zinc-200 bg-white px-2.5 text-[12px] font-medium text-zinc-700 hover:bg-zinc-50 hover:text-zinc-900 disabled:opacity-40 sm:h-7"
              >
                <Plus size={12}/>
                <span>{L('新增规则', 'Add Route')}</span>
              </button>
            </div>

            {draft.routes.length === 0 ? (
              <div className="rounded-xl border border-dashed border-zinc-200 px-3 py-3 text-center text-[12px] text-zinc-400">
                {L('暂无路由规则，点击「新增规则」或套用上方模板创建。', 'No routes yet. Click "Add Route" or pick a preset above.')}
              </div>
            ) : (
              <div className="space-y-2">
                {draft.routes.map((rule, index) => {
                  const rowKey = rowKeysRef.current[index] ?? `idx_${index}`;
                  const isDefault = draft.fallbackMode === 'default_route' && draft.defaultRouteId === rule.id;
                  const ruleWarnings = serverWarnings.filter(warning => warning.routeId === rule.id);
                  const ruleIssues = validationIssues.filter(issue => issue.routeIndex === index);
                  return (
                    <RoutingRuleCard
                      key={rowKey}
                      rule={rule}
                      index={index}
                      total={draft.routes.length}
                      isDefault={isDefault}
                      defaultExpanded={rowKey === newlyAddedRowKey}
                      forceExpandNonce={forcedExpand?.index === index ? forcedExpand.nonce : undefined}
                      allRoutes={draft.routes}
                      agents={agents}
                      runtimeStatus={statusByRouteId.get(rule.id)}
                      quotaAwareEnabled={effectiveQuotaPolicy.enabled}
                      serverWarnings={ruleWarnings}
                      validationIssues={ruleIssues}
                      onChange={patch => handleUpdateRule(index, patch)}
                      onNameChange={name => handleRuleNameChange(index, name)}
                      onIdChange={id => handleRuleIdChange(index, id)}
                      onSetDefault={() => handleSetDefaultRule(index)}
                      onMove={direction => handleMoveRule(index, direction)}
                      onDelete={() => handleDeleteRule(index)}
                    />
                  );
                })}
              </div>
            )}
          </div>

          {/* Global Policy Controls */}
          <div className="space-y-2.5 border-t border-zinc-100 pt-3">
            <Checkbox
              checked={draft.userOverrideFirst}
              data-testid="routing-user-override-checkbox"
              onChange={event => updateDraft(current => ({ ...current, userOverrideFirst: event.target.checked }))}
            >
              <span className="text-[12px] text-zinc-600">
                {L('优先遵循对话中显式指定的 Agent / 模型', 'Always respect explicit user agent/model requests')}
              </span>
            </Checkbox>

            <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
              <span className="text-[12px] font-medium text-zinc-700">{L('未匹配任务时', 'When unmatched')}</span>
              <Segmented
                value={draft.fallbackMode}
                data-testid="routing-fallback-mode"
                onChange={value => {
                  const nextMode = value as RoutingFallbackMode;
                  updateDraft(current => reconcileDefaultRoute({ ...current, fallbackMode: nextMode }));
                }}
                options={[
                  { value: 'default_route', label: L('使用默认路由', 'Default route') },
                  { value: 'inherit_main', label: L('继承主会话', 'Inherit main') }
                ]}
              />
            </div>

            {draft.fallbackMode === 'default_route' && (
              <div data-validation-field="routing-default-route">
                <label className={labelClass}>
                  {L('默认兜底路由', 'Default Fallback Route')}
                  {draft.enabled && enabledRoutes.length > 0 && <RequiredMark/>}
                </label>
                <CompactSelect
                  size="sm"
                  value={draft.defaultRouteId ?? ''}
                  onChange={value => updateDraft(current => ({ ...current, defaultRouteId: value || undefined }))}
                  options={defaultRouteOptions}
                  placeholder={L('选择一条已启用的默认路由', 'Select an enabled default route')}
                  disabledText={L('请先启用至少一条路由规则', 'Enable at least one route first')}
                />
                <InlineFieldError message={globalIssues.find(issue => issue.field === 'defaultRouteId') ? L(globalIssues.find(issue => issue.field === 'defaultRouteId')!.zh, globalIssues.find(issue => issue.field === 'defaultRouteId')!.en) : undefined}/>
              </div>
            )}
          </div>

          {/* 额度感知与 429 自动热备（Settings v2 极简折叠区，默认关闭保零干扰） */}
          <SettingsDisclosureSection
            groupId="routing-quota"
            icon={Gauge}
            title={L('额度感知与 429 自动热备', 'Quota-Aware & 429 Failover')}
            description={L(
              '优先按本地额度缓存避让紧张路由，并在启动期/首轮撞 429 时自动切热备；反代无余额时按中性处理。',
              'Avoid low-quota routes from local cache and fail over automatically on startup/first-turn 429s; unknown proxy quotas stay neutral.'
            )}
            customizedCount={
              (effectiveQuotaPolicy.enabled ? 1 : 0)
              + (activeBreakers.length > 0 ? 1 : 0)
            }
          >
            <div className="space-y-3" data-testid="routing-quota-panel">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <Switch
                    className="shrink-0"
                    size="small"
                    checked={effectiveQuotaPolicy.enabled}
                    aria-label={L('启用额度感知调度', 'Enable quota-aware routing')}
                    data-testid="routing-quota-toggle"
                    onChange={checked => updateQuotaPolicy({ enabled: checked })}
                  />
                  <span className="text-[12px] font-medium text-zinc-800">
                    {L('启用主动额度感知调度', 'Enable proactive quota-aware scheduling')}
                  </span>
                </div>
                <div className="flex flex-wrap items-center gap-1.5">
                  <button
                    type="button"
                    disabled={refreshQuotaMutation.isPending}
                    onClick={() => refreshQuotaMutation.mutate()}
                    data-testid="routing-quota-refresh"
                    className="ui-press inline-flex h-7 items-center gap-1 rounded-lg border border-zinc-200 bg-white px-2 text-[11.5px] font-medium text-zinc-600 hover:bg-zinc-50 hover:text-zinc-900 disabled:opacity-40"
                  >
                    <RefreshCw size={11} className={refreshQuotaMutation.isPending ? 'animate-spin' : ''}/>
                    <span>{L('刷新额度', 'Refresh Quota')}</span>
                  </button>
                  {activeBreakers.length > 0 && (
                    <button
                      type="button"
                      disabled={resetBreakersMutation.isPending}
                      onClick={() => resetBreakersMutation.mutate()}
                      data-testid="routing-breaker-reset"
                      className="ui-press inline-flex h-7 items-center gap-1 rounded-lg border border-amber-200 bg-amber-50 px-2 text-[11.5px] font-medium text-amber-800 hover:bg-amber-100/70 disabled:opacity-40"
                    >
                      <RotateCcw size={11}/>
                      <span>{L(`清除冷却 (${activeBreakers.length})`, `Reset Cooldown (${activeBreakers.length})`)}</span>
                    </button>
                  )}
                </div>
              </div>

              {effectiveQuotaPolicy.enabled && (
                <div className="space-y-2.5 border-t border-zinc-100 pt-2.5">
                  <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
                    <span className={labelClass}>{L('额度选择策略', 'Quota Strategy')}</span>
                    <Segmented
                      size="small"
                      value={effectiveQuotaPolicy.strategy}
                      data-testid="routing-quota-strategy"
                      onChange={value => updateQuotaPolicy({ strategy: value as RoutingQuotaStrategy })}
                      options={[
                        { value: 'threshold_backup', label: L('阈值切热备', 'Threshold backup') },
                        { value: 'least_remaining', label: L('按剩余优先', 'Most remaining') }
                      ]}
                    />
                  </div>

                  <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
                    <span className={labelClass}>{L('观察额度窗口', 'Quota Window')}</span>
                    <Segmented
                      size="small"
                      value={
                        effectiveQuotaPolicy.windows?.length === 1 && (effectiveQuotaPolicy.windows[0] === '5h' || effectiveQuotaPolicy.windows[0] === '7d')
                          ? effectiveQuotaPolicy.windows[0]
                          : 'all'
                      }
                      data-testid="routing-quota-window"
                      onChange={value => {
                        const key = String(value);
                        updateQuotaPolicy({ windows: key === 'all' ? undefined : [key] });
                      }}
                      options={[
                        { value: 'all', label: L('全部窗口', 'All') },
                        { value: '5h', label: L('5 小时', '5h') },
                        { value: '7d', label: L('7 天', '7d') }
                      ]}
                    />
                  </div>
                </div>
              )}

              <div className={`grid gap-2.5 border-t border-zinc-100 pt-2.5 ${effectiveQuotaPolicy.enabled ? 'grid-cols-2 sm:grid-cols-4' : 'grid-cols-1 sm:grid-cols-3'}`}>
                {effectiveQuotaPolicy.enabled && (
                  <div className="flex flex-col gap-1">
                    <label className={`block ${labelClass}`}>{L('最低阈值 (%)', 'Min Remaining (%)')}</label>
                    <InputNumber
                      size="small"
                      min={0}
                      max={99}
                      style={{ width: '100%' }}
                      className="font-mono text-[12px]"
                      value={effectiveQuotaPolicy.minRemainingPercent}
                      aria-label={L('最低剩余额度阈值', 'Minimum remaining quota percent')}
                      data-testid="routing-quota-min-percent"
                      onChange={value => {
                        if (typeof value === 'number' && Number.isFinite(value)) {
                          updateQuotaPolicy({ minRemainingPercent: Math.max(0, Math.min(99, Math.round(value))) });
                        }
                      }}
                    />
                  </div>
                )}
                <div className="flex flex-col gap-1">
                  <label className={`block ${labelClass}`}>{L('429 冷却 (秒)', '429 Cooldown (s)')}</label>
                  <InputNumber
                    size="small"
                    min={5}
                    max={3600}
                    style={{ width: '100%' }}
                    className="font-mono text-[12px]"
                    value={effectiveQuotaPolicy.cooldownSeconds}
                    aria-label={L('429 冷却时长（秒）', '429 cooldown seconds')}
                    data-testid="routing-quota-cooldown"
                    onChange={value => {
                      if (typeof value === 'number' && Number.isFinite(value)) {
                        updateQuotaPolicy({ cooldownSeconds: Math.max(5, Math.min(3600, Math.round(value))) });
                      }
                    }}
                  />
                </div>
                <div className="flex flex-col gap-1">
                  <label className={`block ${labelClass}`}>{L('连续 429 阈值', '429 Trip Count')}</label>
                  <InputNumber
                    size="small"
                    min={1}
                    max={5}
                    style={{ width: '100%' }}
                    className="font-mono text-[12px]"
                    value={effectiveQuotaPolicy.cooldownThreshold}
                    aria-label={L('连续 429 触发熔断次数', 'Consecutive 429 failures before cooldown')}
                    data-testid="routing-quota-trip-count"
                    onChange={value => {
                      if (typeof value === 'number' && Number.isFinite(value)) {
                        updateQuotaPolicy({ cooldownThreshold: Math.max(1, Math.min(5, Math.round(value))) });
                      }
                    }}
                  />
                </div>
                <div className="flex flex-col gap-1">
                  <label className={`block ${labelClass}`}>{L('首轮自动改派', 'First-Turn Failovers')}</label>
                  <InputNumber
                    size="small"
                    min={0}
                    max={3}
                    style={{ width: '100%' }}
                    className="font-mono text-[12px]"
                    value={effectiveQuotaPolicy.maxFailovers}
                    aria-label={L('首轮自动热备改派上限', 'Max automatic first-turn failovers')}
                    data-testid="routing-quota-max-failovers"
                    onChange={value => {
                      if (typeof value === 'number' && Number.isFinite(value)) {
                        updateQuotaPolicy({ maxFailovers: Math.max(0, Math.min(3, Math.round(value))) });
                      }
                    }}
                  />
                </div>
              </div>

              {activeBreakers.length > 0 && (
                <div className="space-y-1 border-t border-zinc-100 pt-2 text-[11.5px] text-amber-800" data-testid="routing-active-breakers">
                  {activeBreakers.map(breaker => (
                    <div key={breaker.key} className="flex flex-wrap items-center justify-between gap-2">
                      <span className="font-mono text-[11px]">
                        {breaker.model ? `${breaker.agentId}/${breaker.model}` : breaker.agentId}
                      </span>
                      <span className="text-[11px] text-amber-700">
                        {L(
                          `${breaker.lastErrorCode ?? 'HTTP_429'} · 冷却约 ${Math.max(1, Math.ceil((breaker.remainingCooldownSeconds ?? 0) / 60))}m`,
                          `${breaker.lastErrorCode ?? 'HTTP_429'} · ~${Math.max(1, Math.ceil((breaker.remainingCooldownSeconds ?? 0) / 60))}m left`
                        )}
                      </span>
                    </div>
                  ))}
                </div>
              )}

              <p className="text-[11.5px] leading-[1.45] text-zinc-400">
                {L(
                  '显式指定的 --agent / --model 始终优先（仅告警不改派）；反代拿不到余额时按未知中性处理，依赖首轮 429 熔断自动切热备（已调用工具后绝不重放）。',
                  'Explicit --agent / --model always takes precedence (warn only); unknown proxy quotas are treated neutrally with passive first-turn 429 failover (never replayed after tool calls).'
                )}
              </p>
            </div>
          </SettingsDisclosureSection>

          {/* 高级选项：补充路由说明与 XML 实时注入预览（默认折叠） */}
          <SettingsDisclosureSection
            groupId="routing-advanced"
            icon={SlidersHorizontal}
            open={advancedOpen}
            onOpenChange={setAdvancedOpen}
            title={L('高级：路由说明与 XML 预览', 'Advanced: Notes & XML Preview')}
            description={L('追加自定义路由补充说明，或查看实际注入到主会话上下文的 <agentdock-routing-policy> 原始文本。', 'Add optional guidance or inspect the rendered <agentdock-routing-policy> XML injected into the main session.')}
            customizedCount={advancedCustomizedCount}
          >
            <div className="space-y-3.5">
              <div>
                <div className="flex items-center justify-between">
                  <label className={labelClass}>{L('补充路由说明（可选，随策略注入）', 'Extra routing notes (optional)')}</label>
                  <span className="font-mono text-[10.5px] tabular-nums text-zinc-400">
                    {(draft.extraGuidance ?? '').length}/{ROUTING_POLICY_EXTRA_GUIDANCE_MAX_CHARS}
                  </span>
                </div>
                <Input.TextArea
                  rows={2}
                  className="mt-1 text-[12px]"
                  maxLength={ROUTING_POLICY_EXTRA_GUIDANCE_MAX_CHARS}
                  value={draft.extraGuidance ?? ''}
                  placeholder={L('例如：涉及改代码时思考深度至少用 medium；纯查日志优先轻量模型。', 'e.g. Prefer at least medium reasoning effort for code edits.')}
                  aria-label={L('补充路由说明', 'Extra routing notes')}
                  data-testid="routing-extra-guidance"
                  data-validation-field="routing-extra-guidance"
                  onChange={event => updateDraft(current => ({ ...current, extraGuidance: event.target.value }))}
                />
              </div>

              <div className="rounded-xl border border-zinc-200 bg-zinc-50/70 p-3" data-testid="routing-preview-body">
                <div className="mb-2 flex items-center justify-between gap-2">
                  <div className="flex min-w-0 items-center gap-1.5 text-[12px] font-medium text-zinc-700">
                    <Eye size={13} className="shrink-0 text-zinc-500"/>
                    <span className="truncate">{L('实时注入预览（<agentdock-routing-policy>）', 'Live Injection Preview (<agentdock-routing-policy>)')}</span>
                    <span
                      data-testid="routing-preview-char-count"
                      title={previewTokens.title}
                      className="shrink-0 rounded-full border border-zinc-200 bg-white px-2 py-px font-mono text-[10.5px] tabular-nums text-zinc-500"
                    >
                      {previewTokens.label}
                    </span>
                  </div>
                  {liveRenderedPrompt && (
                    <button
                      type="button"
                      onClick={() => void handleCopyPreview()}
                      className="inline-flex h-9 shrink-0 items-center gap-1 rounded border border-zinc-200 bg-white px-2.5 text-[12px] text-zinc-600 hover:bg-zinc-50 hover:text-zinc-900 sm:h-6 sm:px-2 sm:text-[11px]"
                    >
                      {copiedPreview ? <Check size={11} className="text-emerald-600"/> : <Copy size={11}/>}
                      <span>{copiedPreview ? L('已复制', 'Copied') : L('复制', 'Copy')}</span>
                    </button>
                  )}
                </div>
                {liveRenderedPrompt ? (
                  <pre className="max-h-64 overflow-auto whitespace-pre-wrap break-words rounded-lg bg-white p-2.5 font-mono text-[11px] leading-[1.55] text-zinc-700 ring-1 ring-zinc-200/70">
                    {liveRenderedPrompt}
                  </pre>
                ) : (
                  <p className="text-[12px] text-zinc-400">
                    {L('当前不会注入任何内容（策略已关闭或没有启用的规则）。', 'Zero text will be injected (policy disabled or no enabled routes).')}
                  </p>
                )}
              </div>
            </div>
          </SettingsDisclosureSection>

          {/* Global validation issues & server warnings */}
          {globalIssues.length > 0 && (
            <div data-validation-field="routing-global-issues" className="space-y-1 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-[12px] text-red-700">
              {globalIssues.map((issue, idx) => (
                <div key={idx} className="flex items-start gap-1.5">
                  <AlertTriangle size={13} className="mt-0.5 shrink-0"/>
                  <span>{L(issue.zh, issue.en)}</span>
                </div>
              ))}
            </div>
          )}

          {globalWarnings.length > 0 && (
            <div className="space-y-1 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-[12px] text-amber-800">
              {globalWarnings.map((warning, idx) => (
                <div key={idx} className="flex items-start gap-1.5">
                  <AlertTriangle size={13} className="mt-0.5 shrink-0"/>
                  <span>{warning.message}</span>
                </div>
              ))}
            </div>
          )}

          {/* 统一粘底保存条（替代会被父容器裁切的局部 Toast） */}
          <SettingsDirtyBar
            dirty={dirty}
            saving={saveMutation.isPending}
            saveDisabled={!canSave}
            disabledReason={firstIssueReason}
            savedMessage={feedback?.ok ? feedback.message : undefined}
            errorMessage={feedback && !feedback.ok ? feedback.message : undefined}
            saveLabel={L('保存策略并热生效', 'Save & Hot-Reload')}
            onSave={() => saveMutation.mutate()}
            onInvalidSave={handleLocateInvalidSave}
            onDiscard={handleDiscard}
            extraActions={
              <button
                type="button"
                disabled={resetMutation.isPending || saveMutation.isPending}
                onClick={() => resetMutation.mutate()}
                data-testid="routing-reset-button"
                className="ui-press inline-flex min-h-[44px] items-center justify-center gap-1.5 rounded-xl border border-zinc-200 bg-white px-3 text-[12.5px] font-medium text-zinc-700 hover:bg-zinc-50 disabled:opacity-40 sm:min-h-[34px] sm:rounded-lg sm:text-[12px]"
              >
                {resetMutation.isPending ? <Spinner size={12}/> : <RotateCcw size={12}/>}
                <span>{L('恢复默认', 'Reset Defaults')}</span>
              </button>
            }
          />

          {!dirty && (draft.enabled || draft.routes.length > 0) && (
            <div className="flex justify-end">
              <button
                type="button"
                disabled={resetMutation.isPending || saveMutation.isPending}
                onClick={() => resetMutation.mutate()}
                data-testid="routing-reset-button"
                className="ui-press inline-flex min-h-[38px] items-center gap-1.5 rounded-lg border border-zinc-200 bg-white px-3 text-[12px] font-medium text-zinc-600 hover:bg-zinc-50 hover:text-zinc-900 disabled:opacity-40 sm:min-h-[30px]"
              >
                {resetMutation.isPending ? <Spinner size={12}/> : <RotateCcw size={12}/>}
                <span>{L('恢复默认', 'Reset Defaults')}</span>
              </button>
            </div>
          )}
        </div>
      )}
    </section>
  );
}
