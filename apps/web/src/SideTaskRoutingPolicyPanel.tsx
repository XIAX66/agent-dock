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
  GitBranch,
  Plus,
  RefreshCw,
  RotateCcw,
  SlidersHorizontal,
  Sparkles,
  Star,
  Trash2
} from 'lucide-react';
import { Checkbox, Input, Segmented, Switch } from 'antd';
import {
  getEnabledRoutes,
  renderRoutingPolicyPrompt,
  ROUTING_POLICY_EXTRA_GUIDANCE_MAX_CHARS,
  ROUTING_POLICY_MAX_ROUTES,
  slugifyRouteId,
  type AssistantRoutingPolicy,
  type ModelRouteRule,
  type RoutingFallbackMode,
  type RoutingPolicyPreset,
  type RoutingPolicyWarning
} from '@agent-dock/agent-dock-shared';
import { api, type Agent } from './api';
import { CompactSelect } from './CompactSelect';
import { Disclosure } from './Disclosure';
import { HoverTooltip } from './HoverTooltip';
import { Spinner } from './Loaders';
import { useBi, useLocale } from './i18n';
import { agentModelsQueryKey, loadAgentModels, readCachedAgentModels } from './model-cache';
import { SettingsDirtyBar, SettingsDisclosureSection } from './settings/SettingsPrimitives';
import { useSettingsDirtyGuard } from './settings/settings-context';
import {
  applyStarterPreset,
  cloneRoutingPolicy,
  computeRouteHealthBadges,
  createBlankRoute,
  DEFAULT_ROUTING_POLICY,
  defaultPolicyAgentId,
  prepareRoutingPolicyPayload,
  reconcileDefaultRoute,
  reorderRoutes,
  validateRoutingPolicyDraft,
  type DraftValidationIssue
} from './side-task-routing-policy';

const CUSTOM_MODEL_SENTINEL = '__custom_model_input__';
const COMMON_EFFORTS = ['low', 'medium', 'high'] as const;

const labelClass = 'text-[11.5px] font-medium text-zinc-700';
const hintClass = 'text-[11.5px] leading-[1.45] text-zinc-400';

interface RoutingRuleCardProps {
  rule: ModelRouteRule;
  index: number;
  total: number;
  isDefault: boolean;
  defaultExpanded?: boolean;
  agents: Agent[];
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
  agents,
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
  const queryClient = useQueryClient();
  const [customModelMode, setCustomModelMode] = useState(false);
  const [expanded, setExpanded] = useState(defaultExpanded || validationIssues.length > 0);

  useEffect(() => {
    if (validationIssues.length > 0) setExpanded(true);
  }, [validationIssues.length]);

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

  const modelOptions = useMemo(() => {
    const discovered = (models.data?.models ?? []).map(item => ({
      value: item.id,
      label: item.name,
      ...(item.name !== item.id ? { meta: item.id } : {})
    }));
    if (rule.model && !discovered.some(item => item.value === rule.model)) {
      discovered.unshift({
        value: rule.model,
        label: rule.model,
        meta: L('当前配置', 'Current')
      });
    }
    return [
      {
        value: '',
        label: models.data?.defaultModel
          ? L(`跟随 Agent 默认（${models.data.defaultModel}）`, `Agent Default (${models.data.defaultModel})`)
          : L('跟随 Agent 默认模型', 'Agent Default Model')
      },
      ...discovered,
      {
        value: CUSTOM_MODEL_SENTINEL,
        label: L('自定义输入模型 ID…', 'Enter custom model ID…')
      }
    ];
  }, [models.data?.models, models.data?.defaultModel, rule.model, L]);

  const reasoningOptions = useMemo(() => {
    const discovered = (models.data?.reasoningEfforts ?? []).map(item => ({
      value: item.id,
      label: item.name
    }));
    const fallbackItems = discovered.length
      ? discovered
      : COMMON_EFFORTS.map(level => ({ value: level, label: level, meta: L('常用', 'Common') }));
    if (rule.reasoningEffort && !fallbackItems.some(item => item.value === rule.reasoningEffort)) {
      fallbackItems.unshift({
        value: rule.reasoningEffort,
        label: L(`${rule.reasoningEffort}（当前配置）`, `${rule.reasoningEffort} (Current)`)
      });
    }
    return [
      {
        value: '',
        label: models.data?.defaultReasoningEffort
          ? L(`跟随默认（${models.data.defaultReasoningEffort}）`, `Default (${models.data.defaultReasoningEffort})`)
          : L('跟随默认思考深度', 'Default Reasoning Effort')
      },
      ...fallbackItems
    ];
  }, [models.data?.reasoningEfforts, models.data?.defaultReasoningEffort, rule.reasoningEffort, L]);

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

  const summaryTarget = [
    selectedAgent?.name ?? (rule.agentId || L('未选 Agent', 'No Agent')),
    rule.model || L('默认模型', 'Default model'),
    ...(rule.reasoningEffort ? [rule.reasoningEffort] : [])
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
        <span className="inline-flex h-5 min-w-5 items-center justify-center rounded-md bg-zinc-100 px-1.5 font-mono text-[10.5px] font-semibold tabular-nums text-zinc-500">
          #{index + 1}
        </span>

        <div className="flex items-center gap-0.5">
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
          <code className="rounded bg-zinc-100 px-1.5 py-0.5 font-mono text-[10.5px] font-medium text-zinc-700">
            {rule.id.trim() || L('未命名', 'unnamed')}
          </code>
          {!expanded && (
            <span className="truncate text-[11px] text-zinc-500">
              {summaryTarget}
            </span>
          )}
        </button>

        {isDefault && (
          <span className="inline-flex items-center gap-1 rounded-full border border-sky-200 bg-sky-50 px-2 py-0.5 text-[10.5px] font-medium text-sky-700">
            <Star size={10} className="fill-current"/>
            {L('默认兜底', 'Default')}
          </span>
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

        <div className="ml-auto flex items-center gap-2">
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

      {/* Card Body: Collapsible fields */}
      <Disclosure open={expanded}>
      <div className="space-y-2.5 p-3">
        <div className="grid gap-2.5 sm:grid-cols-2">
          <div>
            <div className="flex h-5 items-center">
              <label className={labelClass}>{L('规则名称', 'Display Name')}</label>
            </div>
            <Input
              size="middle"
              className="mt-1 text-[12px]"
              maxLength={80}
              value={rule.name}
              placeholder={L('例如：规划与架构设计', 'e.g. Planning & Architecture')}
              aria-label={L('规则名称', 'Display Name')}
              data-testid={`routing-rule-name-${index}`}
              onChange={event => onNameChange(event.target.value)}
            />
          </div>
          <div>
            <div className="flex h-5 items-center justify-between gap-1">
              <label className={labelClass}>{L('路由 ID（--profile）', 'Route ID (--profile)')}</label>
              <span className="font-mono text-[10.5px] text-zinc-400">a-z 0-9 - _</span>
            </div>
            <Input
              size="middle"
              className="mt-1 font-mono text-[12px]"
              maxLength={48}
              value={rule.id}
              placeholder="planning"
              aria-label={L('路由 ID', 'Route ID')}
              data-testid={`routing-rule-id-${index}`}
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
          <div>
            <div className="flex h-5 items-center">
              <label className={labelClass}>{L('目标 Agent', 'Target Agent')}</label>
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
                value={rule.model ?? ''}
                onChange={value => {
                  if (value === CUSTOM_MODEL_SENTINEL) {
                    setCustomModelMode(true);
                    return;
                  }
                  onChange({ model: value || undefined });
                }}
                options={modelOptions}
                placeholder={L('跟随 Agent 默认', 'Agent Default')}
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
              value={rule.reasoningEffort ?? ''}
              onChange={value => onChange({ reasoningEffort: value || undefined })}
              options={reasoningOptions}
              placeholder={L('跟随默认', 'Default')}
              disabledText={L('暂无选项', 'No options')}
            />
          </div>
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
    queryFn: api.assistantRoutingPolicy,
    refetchOnWindowFocus: false
  });
  const agentsQuery = useQuery({
    queryKey: ['agents', 'include-disabled'],
    queryFn: () => api.agents(true),
    refetchOnWindowFocus: false
  });

  const [draft, setDraft] = useState<AssistantRoutingPolicy>(() => cloneRoutingPolicy(DEFAULT_ROUTING_POLICY));
  const [hydrated, setHydrated] = useState(false);
  const [copiedPreview, setCopiedPreview] = useState(false);
  const [feedback, setFeedback] = useState<{ ok: boolean; message: string }>();
  const [newlyAddedRowKey, setNewlyAddedRowKey] = useState<string>();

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

  const serverWarnings = policyQuery.data?.warnings ?? [];
  const globalWarnings = useMemo(
    () => serverWarnings.filter(warning => !warning.routeId),
    [serverWarnings]
  );

  const updateDraft = (updater: (current: AssistantRoutingPolicy) => AssistantRoutingPolicy) => {
    setDraft(current => updater(current));
    setFeedback(undefined);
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
      const nextRoutes = current.routes.map((route, idx) => (
        idx === index ? { ...route, name: nextName, id: nextId } : route
      ));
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
      const nextRoutes = current.routes.map((route, idx) => (
        idx === index ? { ...route, id: nextId } : route
      ));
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
    updateDraft(current => reconcileDefaultRoute({
      ...current,
      preset: 'custom',
      routes: current.routes.filter((_, idx) => idx !== index)
    }));
  };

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

  useSettingsDirtyGuard('side-task-routing', {
    dirty,
    label: L('侧边任务模型路由策略', 'Side-Task Model Routing'),
    onSave: async () => {
      if (!canSave) return false;
      try {
        await saveMutation.mutateAsync();
        return true;
      } catch {
        return false;
      }
    },
    onDiscard: handleDiscard
  });

  const firstIssueReason = validationIssues[0]
    ? L(validationIssues[0].zh, validationIssues[0].en)
    : undefined;
  const advancedCustomizedCount = (draft.extraGuidance?.trim() ? 1 : 0);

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
            <GitBranch size={14} className="shrink-0 text-accent"/>
            <h4 className="text-[13.5px] font-semibold tracking-[-.01em] text-zinc-900">
              {L('侧边任务模型路由策略', 'Side-Task Model Routing')}
            </h4>
            <span
              data-testid="routing-status-badge"
              className={`rounded-full border px-2 py-0.5 text-[10.5px] font-medium ${
                draft.enabled && enabledRoutes.length > 0
                  ? 'border-emerald-200 bg-emerald-50 text-emerald-700'
                  : 'border-zinc-200 bg-zinc-50 text-zinc-500'
              }`}
            >
              {draft.enabled && enabledRoutes.length > 0
                ? L(`已启用 · ${enabledRoutes.length} 条规则`, `Active · ${enabledRoutes.length} route(s)`)
                : draft.enabled
                  ? L('已启用 · 无可用规则', 'Enabled · No active routes')
                  : L('已关闭 · 继承主会话', 'Disabled · Inherit Main')}
            </span>
          </div>
          <p className="mt-1 text-[12px] leading-5 text-zinc-500">
            {L(
              '为不同任务类型（如规划架构、日常实现、评审验收）配置目标 Agent、模型与思考深度。保存后通过 <agentdock-routing-policy> 在主会话下一轮热生效，并支持 task start/plan --profile <id> 确定性展开。',
              'Route delegated side tasks to specific Agents, models, and reasoning efforts by task role. Changes hot-reload into the next main-session turn via <agentdock-routing-policy> and resolve deterministically via --profile <id>.'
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
      ) : (
        <div className="mt-3.5 space-y-3.5">
          {/* Starter Presets */}
          <div className="rounded-xl border border-zinc-200/90 bg-zinc-50/70 p-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-1.5 text-[11.5px] font-medium text-zinc-700">
                <Sparkles size={12} className="text-accent"/>
                <span>{L('开箱模板（一键套用后可自由微调）', 'Starter Presets (One-click templates)')}</span>
              </div>
            </div>
            <div className="mt-2 grid grid-cols-1 gap-2 sm:grid-cols-3">
              {([
                {
                  id: 'single_default' as const,
                  title: L('单一固定默认', 'Single Default'),
                  desc: L('所有侧边任务固定路由到一个目标模型', 'Route all side tasks to one fixed target')
                },
                {
                  id: 'plan_execute' as const,
                  title: L('规划 / 执行分工', 'Plan / Execute Split'),
                  desc: L('planning + execution 两条经典分工规则', 'Two starter routes: planning + execution')
                },
                {
                  id: 'custom' as const,
                  title: L('多角色自定义', 'Custom Multi-Rule'),
                  desc: L('规划 / 实现 / 评审 / 调研 4 角色模板', 'planning, execution, review, research roles')
                }
              ]).map(preset => {
                const selected = draft.enabled && draft.preset === preset.id;
                return (
                  <button
                    key={preset.id}
                    type="button"
                    data-testid={`routing-preset-${preset.id}`}
                    onClick={() => handleApplyPreset(preset.id)}
                    className={`ui-press flex flex-col rounded-lg border px-2.5 py-2 text-left transition-colors ${
                      selected
                        ? 'border-zinc-900 bg-white ring-1 ring-zinc-900/10'
                        : 'border-zinc-200 bg-white hover:border-zinc-300 hover:bg-zinc-50'
                    }`}
                  >
                    <span className="text-[12px] font-semibold text-zinc-900">{preset.title}</span>
                    <span className="mt-0.5 text-[11px] leading-4 text-zinc-500">{preset.desc}</span>
                  </button>
                );
              })}
            </div>
          </div>

          {!draft.enabled && (
            <div
              data-testid="routing-disabled-hint"
              className="rounded-xl border border-dashed border-zinc-200 bg-zinc-50/60 px-3 py-2.5 text-[12px] leading-5 text-zinc-500"
            >
              {L(
                '当前策略已关闭：主会话不会注入任何路由提示词（零额外 token），所有侧边任务保持 100% 继承主会话配置。打开右上角开关或点击上方任一模板即可开始配置。',
                'Routing policy is disabled: zero routing text is injected into the main session, and delegated tasks inherit the main session as before. Toggle the switch above or pick a starter preset to configure rules.'
              )}
            </div>
          )}

          {/* Rules Editor */}
          <div className="space-y-2.5">
            <div className="flex items-center justify-between gap-2">
              <div>
                <div className="text-[12px] font-semibold text-zinc-800">
                  {L('路由规则列表（按优先级从上到下匹配）', 'Routing Rules (Priority order)')}
                </div>
                <p className={hintClass}>
                  {L('规则 ID 用于 CLI 参数 --profile <id>；可随时开关单条规则或调整优先级顺序。', 'Route IDs map directly to --profile <id>; reorder or toggle individual rules anytime.')}
                </p>
              </div>
              <button
                type="button"
                disabled={draft.routes.length >= ROUTING_POLICY_MAX_ROUTES}
                onClick={handleAddRoute}
                data-testid="routing-add-rule"
                className="ui-press inline-flex h-10 shrink-0 items-center gap-1 rounded-lg border border-zinc-200 bg-white px-3 text-[12.5px] font-medium text-zinc-700 hover:bg-zinc-50 hover:text-zinc-900 disabled:opacity-40 sm:h-8 sm:px-2.5 sm:text-[12px]"
              >
                <Plus size={13}/>
                <span>{L('新增规则', 'Add Route')}</span>
              </button>
            </div>

            {draft.routes.length === 0 ? (
              <div className="rounded-xl border border-dashed border-zinc-200 px-3 py-4 text-center text-[12px] text-zinc-400">
                {L('暂无路由规则。点击「新增规则」或选择上方开箱模板快速创建。', 'No routes configured yet. Click "Add Route" or pick a starter preset above.')}
              </div>
            ) : (
              <div className="space-y-2.5">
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
                      agents={agents}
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
          <div className="space-y-3 rounded-xl border border-zinc-200 bg-white p-3">
            <div className="text-[12px] font-semibold text-zinc-800">
              {L('全局路由行为', 'Global Policy Controls')}
            </div>

            <div>
              <Checkbox
                checked={draft.userOverrideFirst}
                data-testid="routing-user-override-checkbox"
                onChange={event => updateDraft(current => ({ ...current, userOverrideFirst: event.target.checked }))}
              >
                <span className="text-[12px] text-zinc-700">
                  {L('始终优先遵循用户在对话中显式指定的 Agent / 模型 / 思考深度', 'Always respect explicit user agent/model/effort requests')}
                </span>
              </Checkbox>
            </div>

            <div className="space-y-2">
              <div className={labelClass}>{L('未匹配任务 / 未传 --profile 时的默认行为', 'Unmatched task behavior')}</div>
              <Segmented
                block
                value={draft.fallbackMode}
                data-testid="routing-fallback-mode"
                onChange={value => {
                  const nextMode = value as RoutingFallbackMode;
                  updateDraft(current => reconcileDefaultRoute({ ...current, fallbackMode: nextMode }));
                }}
                options={[
                  { value: 'default_route', label: L('使用默认路由', 'Use default route') },
                  { value: 'inherit_main', label: L('继承主会话配置', 'Inherit main session') }
                ]}
              />

              {draft.fallbackMode === 'default_route' && (
                <div>
                  <label className={labelClass}>{L('默认兜底路由', 'Default Fallback Route')}</label>
                  <CompactSelect
                    size="sm"
                    value={draft.defaultRouteId ?? ''}
                    onChange={value => updateDraft(current => ({ ...current, defaultRouteId: value || undefined }))}
                    options={defaultRouteOptions}
                    placeholder={L('选择一条已启用的默认路由', 'Select an enabled default route')}
                    disabledText={L('请先启用至少一条路由规则', 'Enable at least one route first')}
                  />
                </div>
              )}
            </div>
          </div>

          {/* 高级选项：补充路由说明与 XML 实时注入预览（默认折叠） */}
          <SettingsDisclosureSection
            groupId="routing-advanced"
            icon={SlidersHorizontal}
            title={L('高级：补充路由说明与 XML 注入预览', 'Advanced: Extra Guidance & XML Injection Preview')}
            description={L('追加自定义路由补充说明，或查看实际注入到主会话上下文的 <agentdock-routing-policy> 原始文本。', 'Add optional guidance or inspect the rendered <agentdock-routing-policy> XML injected into the main session.')}
            customizedCount={advancedCustomizedCount}
            summaryChips={[
              L(`${liveRenderedPrompt.length} 字符预览`, `${liveRenderedPrompt.length} chars preview`)
            ]}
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
                      className="shrink-0 rounded-full border border-zinc-200 bg-white px-2 py-px font-mono text-[10.5px] tabular-nums text-zinc-500"
                    >
                      {liveRenderedPrompt.length} {L('字符', 'chars')}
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
            <div className="space-y-1 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-[12px] text-red-700">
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
