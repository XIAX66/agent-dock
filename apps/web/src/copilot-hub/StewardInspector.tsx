import { useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import { createPortal } from 'react-dom';
import { ArrowUpRight, Check, ChevronRight, GitBranch, Inbox, PanelRightOpen, RefreshCw, RotateCcw, ShieldAlert, Square, X } from 'lucide-react';
import {
  formatModelDisplayId,
  isReversibleStewardLog,
  STEWARD_PROPOSAL_PLUGIN_ID,
  type StewardActionProposal,
  type StewardApplyProposalInput,
  type StewardLogEntry,
  type StewardTriggerMode,
  type WorkstreamView,
  type WorkstreamsSnapshot
} from '@agent-dock/agent-dock-shared';
import { formatLocalizedRelativeTime, useBi, useLocale } from '../i18n';
import { HoverTooltip } from '../HoverTooltip';
import { StewardComposer } from './StewardComposer';
import { StewardSelect } from './StewardSelect';
import { StewardSessionTrace } from './StewardSessionTrace';
import {
  auditLogStatusLabel,
  formatCompactTokens,
  logVerb,
  resolveAuditLogMeta,
  stewardRuntimeSummary,
  unmergedOf
} from './workstream-model';
import type { WorkstreamsController } from './useWorkstreams';

export type HubPanelMode = 'docked' | 'overlay' | 'sheet';
export type StewardInspectorTab = 'trace' | 'changes';

function clock(iso: string) {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  const today = new Date();
  const sameDay = date.toDateString() === today.toDateString();
  const hm = `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
  return sameDay ? hm : `${date.getMonth() + 1}/${date.getDate()} ${hm}`;
}

function SwitchControl({
  checked,
  disabled,
  softGated,
  tooltip,
  testId,
  label,
  onToggle
}: {
  checked: boolean;
  disabled?: boolean;
  /** 前置依赖尚未开启（例如总开关关闭时的「后台自动追踪」）：保持可点以弹出引导确认卡，仅视觉呈现柔和引导态。 */
  softGated?: boolean;
  tooltip?: string;
  testId: string;
  label: string;
  onToggle(): void;
}) {
  const button = (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      data-testid={testId}
      data-gated={softGated ? 'true' : undefined}
      disabled={disabled}
      onClick={onToggle}
      className={`relative inline-flex h-[20px] w-[34px] shrink-0 items-center rounded-full transition-colors disabled:opacity-40 ${
        checked ? 'bg-accent' : softGated ? 'bg-zinc-300/75 hover:bg-zinc-300' : 'bg-zinc-300'
      }`}
    >
      <span
        aria-hidden="true"
        className={`inline-block h-[14px] w-[14px] rounded-full bg-canvas shadow-sm transition-transform ${
          checked ? 'translate-x-[17px]' : 'translate-x-[3px]'
        }`}
      />
    </button>
  );
  return tooltip ? <HoverTooltip content={tooltip} side="left">{button}</HoverTooltip> : button;
}

/**
 * 看板管家低侵入透视抽屉（方案 2A · 真实 ACP 管家会话 + 全开关可逆矩阵 + 双 Tab）：
 * - 顶部直给可逆开关矩阵（总开关 / 后台自动追踪 / 纳管普通会话），默认全关、开启需显式确认、关闭即刻中断且无损保留；
 * - 中部双 Tab：「实时会话与 Trace」（思考、只读工具、待确认建议卡、真实 Token）与「变更与偏好」（持久偏好、可撤销时间轴）；
 * - 右上角支持一键在副屏 PaneHost 完整打开托管 ACP 会话，绝不污染左侧普通会话列表。
 */
export function StewardInspector({
  mode,
  snapshot,
  hub,
  focusWorkstreamId,
  initialTab = 'trace',
  initialConfirmEnable = false,
  onClearFocus,
  onClose,
  onOpenInbox,
  onOpenStewardInPane,
  onUndoHint
}: {
  mode: HubPanelMode;
  snapshot: WorkstreamsSnapshot;
  hub: WorkstreamsController;
  focusWorkstreamId?: string;
  initialTab?: StewardInspectorTab;
  initialConfirmEnable?: boolean;
  onClearFocus(): void;
  onClose(): void;
  onOpenInbox?(cardKey?: string): void;
  onOpenStewardInPane?(sessionId: string): void;
  onUndoHint?(text: string, undo?: () => void): void;
}) {
  const L = useBi();
  const locale = useLocale();
  const panelRef = useRef<HTMLElement>(null);
  const confirmCardRef = useRef<HTMLDivElement>(null);
  const confirmSubmitRef = useRef<HTMLButtonElement>(null);
  const [tab, setTab] = useState<StewardInspectorTab>(focusWorkstreamId ? 'changes' : initialTab);
  const [focusProposal, setFocusProposal] = useState<{ id: string; nonce: number }>();
  const [guardLogId, setGuardLogId] = useState<string>();
  const [confirmMode, setConfirmMode] = useState<'none' | 'enable' | 'autotrack'>(
    initialConfirmEnable && !snapshot.steward.enabled ? 'enable' : 'none'
  );
  const [enableIntent, setEnableIntent] = useState<'master' | 'autotrack' | 'sync'>('master');
  const [confirmNonce, setConfirmNonce] = useState<number>(initialConfirmEnable && !snapshot.steward.enabled ? 1 : 0);
  const [confirmFlash, setConfirmFlash] = useState<boolean>(false);
  const [selectedAgentId, setSelectedAgentId] = useState<string>(
    snapshot.steward.agentId ?? snapshot.steward.availableAgents[0]?.id ?? ''
  );
  const [enableRegularWithMaster, setEnableRegularWithMaster] = useState<boolean>(
    snapshot.steward.includeRegularSessions
  );
  const [enableAutoTrackWithMaster, setEnableAutoTrackWithMaster] = useState<boolean>(false);
  const [pendingTriggerMode, setPendingTriggerMode] = useState<StewardTriggerMode>(
    snapshot.steward.mode === 'manual_only' ? 'hybrid' : snapshot.steward.mode
  );

  const { steward, prefs, logs, workstreams, proposals } = snapshot;
  const workstreamsById = useMemo(() => new Map(workstreams.map(ws => [ws.id, ws])), [workstreams]);
  const titles = useMemo(() => new Map(workstreams.map(ws => [ws.id, ws.title])), [workstreams]);
  const visibleLogs = focusWorkstreamId ? logs.filter(entry => entry.workstreamId === focusWorkstreamId) : logs;
  const focusTitle = focusWorkstreamId ? titles.get(focusWorkstreamId) : undefined;
  const pendingProposals = useMemo(() => proposals.filter(item => item.status === 'pending'), [proposals]);
  const pendingProposalCount = pendingProposals.length;
  const last = steward.lastSyncAt ? formatLocalizedRelativeTime(steward.lastSyncAt, Date.now(), locale) : '';
  const runtimeSummary = stewardRuntimeSummary(steward, L);

  useEffect(() => {
    if (focusWorkstreamId) setTab('changes');
  }, [focusWorkstreamId]);

  useEffect(() => {
    if (steward.enabled && confirmMode === 'enable') {
      setConfirmMode('none');
    }
  }, [confirmMode, steward.enabled]);

  useEffect(() => {
    if (steward.agentId && confirmMode !== 'enable') {
      setSelectedAgentId(steward.agentId);
    } else if (!selectedAgentId && steward.availableAgents[0]?.id) {
      setSelectedAgentId(steward.agentId ?? steward.availableAgents[0].id);
    }
  }, [confirmMode, selectedAgentId, steward.agentId, steward.availableAgents]);

  useEffect(() => {
    const frame = requestAnimationFrame(() => panelRef.current?.focus({ preventScroll: true }));
    return () => cancelAnimationFrame(frame);
  }, []);

  // Issue #134：确认卡展开或再次被底部/Trace/前置开关触发时，必须平滑滚入可视区并高亮聚焦，
  // 杜绝抽屉已下滚后确认卡展开在视口外、用户感知为「点了没反应」。
  useEffect(() => {
    if (confirmMode === 'none' || confirmNonce === 0) return;
    setConfirmFlash(true);
    const frame = requestAnimationFrame(() => {
      confirmCardRef.current?.scrollIntoView?.({ behavior: 'smooth', block: 'nearest' });
      (confirmSubmitRef.current ?? confirmCardRef.current)?.focus?.({ preventScroll: true });
    });
    const timer = window.setTimeout(() => setConfirmFlash(false), 1_150);
    return () => {
      cancelAnimationFrame(frame);
      window.clearTimeout(timer);
    };
  }, [confirmMode, confirmNonce]);

  const openConfirmEnable = (intent: 'master' | 'autotrack' | 'sync' = 'master') => {
    setSelectedAgentId(steward.agentId ?? steward.availableAgents[0]?.id ?? '');
    setEnableRegularWithMaster(steward.includeRegularSessions);
    setEnableAutoTrackWithMaster(intent === 'autotrack');
    setEnableIntent(intent);
    setConfirmMode('enable');
    setConfirmNonce(n => n + 1);
  };

  const openConfirmAutoTrack = () => {
    setConfirmMode('autotrack');
    setConfirmNonce(n => n + 1);
  };

  const onKeyDown = (event: ReactKeyboardEvent<HTMLElement>) => {
    if (event.key === 'Escape') {
      const typing = event.target instanceof HTMLElement && /^(INPUT|TEXTAREA|SELECT)$/.test(event.target.tagName);
      event.preventDefault();
      if (typing) (event.target as HTMLElement).blur();
      else onClose();
    }
  };

  const toggle = (entry: StewardLogEntry) => {
    hub.toggleLog.mutate(entry.id, {
      onSuccess: () => onUndoHint?.(entry.revertedAt ? L('已恢复这条变更', 'Change restored') : L('已撤销，事项同步回滚', 'Undone — workstream rolled back')),
      onError: error => onUndoHint?.(error instanceof Error ? error.message : String(error))
    });
  };

  const handleMasterSwitch = () => {
    if (steward.enabled) {
      setConfirmMode('none');
      hub.updateConfig.mutate({ enabled: false }, {
        onSuccess: () => onUndoHint?.(L('看板管家已关闭（0 后台消耗，数据无损保留）', 'Steward turned off (0 background tokens, data preserved)')),
        onError: error => onUndoHint?.(error instanceof Error ? error.message : String(error))
      });
    } else {
      openConfirmEnable('master');
    }
  };

  const handleConfirmEnable = () => {
    const shouldSyncAfter = enableIntent === 'sync';
    hub.updateConfig.mutate({
      enabled: true,
      confirmed: true,
      includeRegularSessions: enableRegularWithMaster,
      ...(enableAutoTrackWithMaster ? { autoTrack: true, mode: pendingTriggerMode } : {}),
      ...(selectedAgentId ? { agentId: selectedAgentId } : {})
    }, {
      onSuccess: () => {
        setConfirmMode('none');
        setEnableAutoTrackWithMaster(false);
        setEnableIntent('master');
        if (shouldSyncAfter) {
          onUndoHint?.(L('已开启看板管家并开始首次梳理', 'Steward enabled — starting sync'));
          setTab('trace');
          hub.sync.mutate(undefined, {
            onError: error => onUndoHint?.(error instanceof Error ? error.message : String(error))
          });
        } else {
          onUndoHint?.(
            enableAutoTrackWithMaster
              ? L('已开启看板管家与后台自动追踪（可随时无损关闭）', 'Steward & background auto-tracking enabled (reversible anytime)')
              : L('已开启看板管家（默认仅手动触发，可随时无损关闭）', 'Steward enabled (manual only by default, reversible anytime)')
          );
        }
      },
      onError: error => onUndoHint?.(error instanceof Error ? error.message : String(error))
    });
  };

  const handleAutoTrackSwitch = () => {
    if (!steward.enabled) {
      openConfirmEnable('autotrack');
      return;
    }
    if (steward.autoTrack) {
      setConfirmMode('none');
      hub.updateConfig.mutate({ autoTrack: false }, {
        onSuccess: () => onUndoHint?.(L('已关闭后台自动追踪，切回仅手动触发', 'Background auto-tracking turned off (manual only)')),
        onError: error => onUndoHint?.(error instanceof Error ? error.message : String(error))
      });
    } else {
      openConfirmAutoTrack();
    }
  };

  const handleSyncClick = () => {
    if (!steward.enabled) {
      openConfirmEnable('sync');
      return;
    }
    hub.sync.mutate(undefined, {
      onError: error => onUndoHint?.(error instanceof Error ? error.message : String(error))
    });
  };

  const handleConfirmAutoTrack = () => {
    hub.updateConfig.mutate({
      autoTrack: true,
      mode: pendingTriggerMode,
      confirmed: true
    }, {
      onSuccess: () => {
        setConfirmMode('none');
        onUndoHint?.(L('已开启后台自动追踪，可随时一键关闭', 'Background auto-tracking enabled (reversible anytime)'));
      },
      onError: error => onUndoHint?.(error instanceof Error ? error.message : String(error))
    });
  };

  const handleRegularSessionsSwitch = () => {
    hub.updateConfig.mutate({ includeRegularSessions: !steward.includeRegularSessions }, {
      onSuccess: next => onUndoHint?.(
        next.steward.includeRegularSessions
          ? L('已开启普通会话列表纳管', 'Regular session list tracking enabled')
          : L('已停止追踪新普通会话，已有快照无损保留', 'Stopped tracking regular sessions; existing snapshots preserved')
      ),
      onError: error => onUndoHint?.(error instanceof Error ? error.message : String(error))
    });
  };

  const handleApplyProposal = (proposal: StewardActionProposal, input: StewardApplyProposalInput) => {
    hub.applyProposal.mutate({ id: proposal.id, ...input }, {
      onSuccess: next => {
        const applied = next.applied;
        const closedCount = applied?.closedWorkstreamIds.length ?? 0;
        const archivedCount = applied?.archivedSessionIds.length ?? 0;
        const logId = applied?.auditLogId;
        const msg = closedCount > 0
          ? archivedCount > 0
            ? L(`已按确认完结 ${closedCount} 项并归档 ${archivedCount} 条会话`, `Closed ${closedCount} & archived ${archivedCount} session(s)`)
            : L(`已按确认完结 ${closedCount} 个事项`, `Closed ${closedCount} workstream(s)`)
          : L('已按确认执行建议', 'Proposal applied');
        onUndoHint?.(msg, logId ? () => hub.toggleLog.mutate(logId) : undefined);
      },
      onError: error => onUndoHint?.(error instanceof Error ? error.message : String(error))
    });
  };

  const handleDismissProposal = (proposal: StewardActionProposal) => {
    hub.dismissProposal.mutate({ id: proposal.id }, {
      onSuccess: () => onUndoHint?.(L('已暂不执行该建议（未改动任何事项）', 'Proposal dismissed (no changes made)')),
      onError: error => onUndoHint?.(error instanceof Error ? error.message : String(error))
    });
  };

  const handleRestoreProposal = (proposal: StewardActionProposal) => {
    hub.restoreProposal.mutate(proposal.id, {
      onSuccess: () => {
        setTab('trace');
        setFocusProposal({ id: proposal.id, nonce: Date.now() });
        onUndoHint?.(L('已重新打开该待确认提案', 'Proposal restored to pending'));
      },
      onError: error => onUndoHint?.(error instanceof Error ? error.message : String(error))
    });
  };

  const handleJumpToProposal = (proposalId: string) => {
    setTab('trace');
    setFocusProposal({ id: proposalId, nonce: Date.now() });
  };

  const handleCloseFromLog = (ws: WorkstreamView, logId: string, force = false) => {
    if (!force && unmergedOf(ws)) {
      setGuardLogId(logId);
      return;
    }
    hub.close.mutate({ id: ws.id, force }, {
      onSuccess: () => {
        setGuardLogId(undefined);
        onUndoHint?.(L(`「${ws.title}」已完结`, `"${ws.title}" closed`), () => hub.reopen.mutate(ws.id));
      },
      onError: error => onUndoHint?.(error instanceof Error ? error.message : String(error))
    });
  };

  const handleReopenFromLog = (ws: WorkstreamView) => {
    hub.reopen.mutate(ws.id, {
      onSuccess: () => onUndoHint?.(L(`已撤回「${ws.title}」的完结状态`, `Reopened "${ws.title}"`), () => hub.close.mutate({ id: ws.id, force: true })),
      onError: error => onUndoHint?.(error instanceof Error ? error.message : String(error))
    });
  };

  const body = (
    <section
      ref={panelRef}
      tabIndex={-1}
      role="dialog"
      aria-modal={mode !== 'docked'}
      aria-label={L('看板管家', 'Board steward')}
      data-testid="steward-inspector"
      data-mode={mode}
      onKeyDown={onKeyDown}
      className={
        mode === 'docked'
          ? 'ui-inbox-dock flex h-full w-[404px] xl:w-[424px] min-w-0 shrink-0 flex-col border-l border-zinc-200 bg-canvas outline-none'
          : mode === 'overlay'
            ? 'ui-steward-drawer absolute inset-y-0 right-0 z-40 flex w-[412px] max-w-[92%] flex-col border-l border-zinc-200 bg-canvas outline-none'
            : 'ui-inbox-sheet fixed inset-x-0 bottom-0 z-[70] flex h-[86dvh] flex-col rounded-t-[18px] bg-canvas outline-none'
      }
    >
      {mode === 'sheet' && <div aria-hidden="true" className="mx-auto mt-2 h-1 w-9 shrink-0 rounded-full bg-zinc-300"/>}
      <header className="flex shrink-0 items-start gap-2 pb-2.5 pl-5 pr-3 pt-4">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <h2 className="text-[15px] font-semibold tracking-tight text-zinc-900">{L('看板管家', 'Board steward')}</h2>
            <span className={`inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] font-medium ${
              !steward.enabled
                ? 'bg-zinc-100 text-zinc-500'
                : steward.syncing
                  ? 'ui-attn-soft ui-attn-text'
                  : 'bg-zinc-100 text-zinc-800'
            }`}>
              <i aria-hidden="true" className={`h-1.5 w-1.5 rounded-full ${
                !steward.enabled ? 'bg-zinc-400' : steward.syncing ? 'ui-hub-breathe ui-attn-dot' : 'bg-zinc-900'
              }`}/>
              {!steward.enabled
                ? L('已关闭', 'Off')
                : steward.syncing
                  ? L('运行中', 'Running')
                  : steward.autoTrack
                    ? L('自动追踪', 'Auto')
                    : L('仅手动', 'Manual')}
            </span>
          </div>
          <div data-testid="steward-inspector-subtitle" className="mt-0.5 truncate text-[12px] tabular-nums text-zinc-400">
            {[
              `Gen ${steward.generation}`,
              runtimeSummary.agentLabel,
              runtimeSummary.modelLabel,
              last ? L(`${last}梳理`, `synced ${last}`) : L('0 后台消耗', '0 background burn')
            ].filter(Boolean).join(' · ')}
          </div>
        </div>
        <span className="flex-1"/>
        {steward.sessionId && onOpenStewardInPane && (
          <HoverTooltip content={L('在副屏打开完整管家会话', 'Open full steward session in side pane')}>
            <button
              type="button"
              data-testid="steward-open-pane"
              onClick={() => onOpenStewardInPane(steward.sessionId!)}
              aria-label={L('在副屏打开完整管家会话', 'Open full steward session in side pane')}
              className="grid h-8 w-8 shrink-0 place-items-center rounded-lg text-zinc-400 transition-colors hover:bg-zinc-100 hover:text-zinc-800"
            >
              <PanelRightOpen size={16}/>
            </button>
          </HoverTooltip>
        )}
        <HoverTooltip content={L('关闭  Esc', 'Close  Esc')}>
          <button type="button" onClick={onClose} aria-label={L('关闭（Esc）', 'Close (Esc)')} className="grid h-8 w-8 shrink-0 place-items-center rounded-lg text-zinc-400 transition-colors hover:bg-zinc-100 hover:text-zinc-800">
            <X size={17}/>
          </button>
        </HoverTooltip>
      </header>

      {/* 单一主滚动区：开关矩阵 + Token 水位可自然上滚，双 Tab 吸顶，为实时 Trace 与提案卡留足阅读高度 */}
      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-5">
        <div className="pb-3">
          <div className="space-y-2 py-1 text-[12.5px]">
          <div className="flex items-center justify-between gap-3">
            <div className="min-w-0">
              <div className="font-medium text-zinc-900">{L('启用看板管家', 'Enable board steward')}</div>
              <div className="text-[11.5px] text-zinc-400">
                {steward.enabled
                  ? L('随时可无损关闭，不丢快照与历史 Trace', 'Turn off anytime; snapshots & traces stay intact')
                  : L('默认关闭 · 确认后才会启动托管 ACP 会话', 'Off by default · requires confirmation before spending tokens')}
              </div>
            </div>
            <SwitchControl
              checked={steward.enabled}
              disabled={hub.updateConfig.isPending}
              testId="steward-master-toggle"
              label={L('启用看板管家', 'Enable board steward')}
              onToggle={handleMasterSwitch}
            />
          </div>

          <div className="flex items-center justify-between gap-3">
            <div className="min-w-0">
              <div className={`font-medium ${steward.enabled ? 'text-zinc-800' : 'text-zinc-600'}`}>
                {L('后台自动会话追踪', 'Auto background tracking')}
              </div>
              <div className="text-[11.5px] text-zinc-400">
                {!steward.enabled
                  ? L('需先开启看板管家 · 点击可一并确认开启', 'Requires enabling steward · click to enable together')
                  : steward.autoTrack
                    ? L('变更时自动增量梳理（可随时切回仅手动）', 'Auto-syncs on updates (switch back to manual anytime)')
                    : L('默认关闭（仅手动触发，0 后台 Token 偷跑）', 'Off by default (manual only, zero background burn)')}
              </div>
            </div>
            <SwitchControl
              checked={steward.enabled && steward.autoTrack}
              disabled={hub.updateConfig.isPending}
              softGated={!steward.enabled}
              tooltip={!steward.enabled ? L('需先启用看板管家，点击将打开确认卡并预选一并开启', 'Requires enabling Board Steward first — click to open confirmation') : undefined}
              testId="steward-autotrack-toggle"
              label={L('后台自动会话追踪', 'Auto background tracking')}
              onToggle={handleAutoTrackSwitch}
            />
          </div>

          <div className="flex items-center justify-between gap-3">
            <div className="min-w-0">
              <div className="font-medium text-zinc-800">{L('纳管普通会话列表', 'Include regular sessions')}</div>
              <div className="text-[11.5px] text-zinc-400">
                {L('解耦主会话模式，普通对话也能聚类整理', 'Works without main session mode; clusters regular chats')}
              </div>
            </div>
            <SwitchControl
              checked={steward.includeRegularSessions}
              disabled={hub.updateConfig.isPending}
              testId="steward-regular-sessions-toggle"
              label={L('纳管普通会话列表', 'Include regular sessions')}
              onToggle={handleRegularSessionsSwitch}
            />
          </div>
        </div>

        {/* 显式开启确认卡（总开关 / 后台自动追踪） */}
        {confirmMode === 'enable' && (
          <div
            ref={confirmCardRef}
            tabIndex={-1}
            data-testid="steward-confirm-enable"
            data-intent={enableIntent}
            data-highlighted={confirmFlash ? 'true' : undefined}
            className={`mt-2.5 rounded-[10px] border border-zinc-200 bg-zinc-50 p-3 text-[12.5px] outline-none ${confirmFlash ? 'ui-steward-confirm-flash' : ''}`}
          >
            <div className="flex items-center gap-1.5 font-semibold text-zinc-900">
              <ShieldAlert size={14} className="ui-attn-text shrink-0"/>
              {enableIntent === 'autotrack'
                ? L('先启用看板管家，并开启后台自动追踪', 'Enable steward & background auto-tracking')
                : enableIntent === 'sync'
                  ? L('先启用看板管家，再执行立即梳理', 'Enable steward before syncing')
                  : L('确认开启看板管家', 'Confirm enabling board steward')}
            </div>
            <p className="mt-1 text-[12px] leading-[1.6] text-zinc-600">
              {enableIntent === 'autotrack'
                ? L(
                    '后台自动追踪依赖看板管家总开关。确认后将按需创建独立托管 ACP 会话，并在事项变更或定时窗口自动增量整理（随时可分别无损关闭）。',
                    'Background auto-tracking requires Board Steward to be enabled. Confirm to create a managed ACP session and enable auto-sync (both switches stay 100% reversible anytime).'
                  )
                : enableIntent === 'sync'
                  ? L(
                      '立即梳理依赖看板管家总开关。确认开启后将创建独立托管 ACP 会话并立即执行一次梳理（默认保持仅手动触发，随时可无损关闭）。',
                      'Manual sync requires Board Steward to be enabled. Confirm to enable the managed ACP session and run your first sync (stays manual-only and reversible anytime).'
                    )
                  : L(
                      '开启后将按需创建一条独立托管的真实 ACP 会话（不进入左侧会话列表）。每次梳理或对话都会消耗所选 Agent/模型的 Token；默认保持「仅手动触发」，且所有开关随时可 100% 无损关闭。',
                      'Creates a managed ACP steward session (hidden from the sidebar). Each sync or chat turn uses tokens on the selected agent/model. Stays manual-only by default and can be turned off losslessly anytime.'
                    )}
            </p>
            {steward.availableAgents.length > 0 && (
              <div className="mt-2 flex items-center justify-between gap-2 text-[12px] text-zinc-600">
                <span>{L('管家 Agent', 'Steward agent')}</span>
                <StewardSelect
                  testId="steward-agent-select"
                  ariaLabel={L('选择管家 Agent', 'Select steward agent')}
                  value={selectedAgentId}
                  onChange={setSelectedAgentId}
                  className="max-w-[200px]"
                  options={steward.availableAgents.map(agent => ({
                    value: agent.id,
                    label: agent.name,
                    sublabel: agent.model ? formatModelDisplayId(agent.model) : undefined
                  }))}
                />
              </div>
            )}
            <label className="mt-2 flex cursor-pointer items-center gap-2 text-[12px] text-zinc-700">
              <input
                type="checkbox"
                checked={enableRegularWithMaster}
                onChange={event => setEnableRegularWithMaster(event.target.checked)}
                className="h-3.5 w-3.5 rounded border-zinc-300 accent-zinc-900"
              />
              <span>{L('同时纳管普通会话列表（不用主会话模式也可用）', 'Also organize regular sessions (works without main session)')}</span>
            </label>
            <label className="mt-1.5 flex cursor-pointer items-center gap-2 text-[12px] text-zinc-700">
              <input
                type="checkbox"
                data-testid="steward-confirm-enable-autotrack-checkbox"
                checked={enableAutoTrackWithMaster}
                onChange={event => setEnableAutoTrackWithMaster(event.target.checked)}
                className="h-3.5 w-3.5 rounded border-zinc-300 accent-zinc-900"
              />
              <span>{L('同时开启后台自动会话追踪（会产生后台梳理 Token 消耗）', 'Also enable background auto-tracking (uses tokens on changes)')}</span>
            </label>
            {enableAutoTrackWithMaster && (
              <div className="mt-2 flex items-center justify-between gap-2 text-[12px] text-zinc-600">
                <span>{L('触发策略', 'Trigger policy')}</span>
                <StewardSelect
                  testId="steward-enable-mode"
                  ariaLabel={L('选择后台触发策略', 'Select trigger policy')}
                  value={pendingTriggerMode}
                  onChange={next => setPendingTriggerMode(next as StewardTriggerMode)}
                  className="max-w-[216px]"
                  options={[
                    { value: 'hybrid', label: L('混合（里程碑防抖 + 定期批处理）', 'Hybrid (debounce + batch)') },
                    { value: 'event_debounced', label: L('仅事件防抖 8 秒', 'Event debounce 8s') },
                    { value: 'periodic_batch', label: L('每 5 分钟批处理', 'Batch every 5 min') }
                  ]}
                />
              </div>
            )}
            <div className="mt-2.5 flex justify-end gap-1.5">
              <button
                type="button"
                onClick={() => setConfirmMode('none')}
                className="h-7 rounded-lg px-2.5 text-[12px] text-zinc-600 hover:bg-zinc-200/60 hover:text-zinc-900"
              >
                {L('先不了', 'Cancel')}
              </button>
              <button
                ref={confirmSubmitRef}
                type="button"
                data-testid="steward-confirm-enable-submit"
                disabled={hub.updateConfig.isPending}
                onClick={handleConfirmEnable}
                className="h-7 rounded-lg bg-accent px-3 text-[12px] font-medium text-accent-fg transition-opacity hover:opacity-90 disabled:opacity-50"
              >
                {enableIntent === 'sync'
                  ? L('确认开启并梳理', 'Confirm & sync')
                  : enableAutoTrackWithMaster
                    ? L('确认一并开启', 'Confirm & enable both')
                    : L('确认开启', 'Confirm & enable')}
              </button>
            </div>
          </div>
        )}

        {confirmMode === 'autotrack' && (
          <div
            ref={confirmCardRef}
            tabIndex={-1}
            data-testid="steward-confirm-autotrack"
            data-highlighted={confirmFlash ? 'true' : undefined}
            className={`mt-2.5 rounded-[10px] border border-zinc-200 bg-zinc-50 p-3 text-[12.5px] outline-none ${confirmFlash ? 'ui-steward-confirm-flash' : ''}`}
          >
            <div className="flex items-center gap-1.5 font-semibold text-zinc-900">
              <ShieldAlert size={14} className="ui-attn-text shrink-0"/>
              {L('确认开启后台自动追踪', 'Confirm background auto-tracking')}
            </div>
            <p className="mt-1 text-[12px] leading-[1.6] text-zinc-600">
              {L(
                '开启后，便签或会话发生里程碑变化时会自动触发托管 ACP 会话增量整理并消耗 Token（运行中可随时一键停止，关闭即 0 后台消耗）。',
                'Milestone changes will trigger incremental steward turns and consume tokens. You can stop running turns or switch back to manual anytime.'
              )}
            </p>
            <div className="mt-2 flex items-center justify-between gap-2 text-[12px] text-zinc-600">
              <span>{L('触发策略', 'Trigger policy')}</span>
              <StewardSelect
                testId="steward-mode"
                ariaLabel={L('选择后台触发策略', 'Select trigger policy')}
                value={pendingTriggerMode}
                onChange={next => setPendingTriggerMode(next as StewardTriggerMode)}
                className="max-w-[216px]"
                options={[
                  { value: 'hybrid', label: L('混合（里程碑防抖 + 定期批处理）', 'Hybrid (debounce + batch)') },
                  { value: 'event_debounced', label: L('仅事件防抖 8 秒', 'Event debounce 8s') },
                  { value: 'periodic_batch', label: L('每 5 分钟批处理', 'Batch every 5 min') }
                ]}
              />
            </div>
            <div className="mt-2.5 flex justify-end gap-1.5">
              <button
                type="button"
                onClick={() => setConfirmMode('none')}
                className="h-7 rounded-lg px-2.5 text-[12px] text-zinc-600 hover:bg-zinc-200/60 hover:text-zinc-900"
              >
                {L('取消', 'Cancel')}
              </button>
              <button
                ref={confirmSubmitRef}
                type="button"
                data-testid="steward-confirm-autotrack-submit"
                disabled={hub.updateConfig.isPending}
                onClick={handleConfirmAutoTrack}
                className="h-7 rounded-lg bg-accent px-3 text-[12px] font-medium text-accent-fg transition-opacity hover:opacity-90 disabled:opacity-50"
              >
                {L('确认开启自动追踪', 'Confirm auto-track')}
              </button>
            </div>
          </div>
        )}

        {/* 真实 Token 消耗 + 动作栏 */}
        <div className="mt-2.5 pt-2 border-t border-zinc-200/70">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11.5px] tabular-nums text-zinc-500">
            <span>{L('今日 Token', 'Today')} <b className="font-medium text-zinc-900">{formatCompactTokens(steward.usage.todayTotalTokens)}</b></span>
            <span>{L('本会话', 'Session')} <b className="font-medium text-zinc-900">{formatCompactTokens(steward.usage.sessionTotalTokens)}</b></span>
            <span><b className="font-medium text-zinc-900">{steward.rounds}</b>/{steward.maxRounds} {L('轮', 'rounds')}</span>
            <span>{L('今日', 'Calls')} <b className="font-medium text-zinc-900">{steward.callsToday}</b>/{steward.dailyBudget}</span>
          </div>
          <div role="progressbar" aria-label={L('上下文水位', 'Context level')} aria-valuenow={steward.contextPercent} aria-valuemin={0} aria-valuemax={100} className="mt-1.5 h-0.5 overflow-hidden rounded-full bg-zinc-200">
            <i className="ui-steward-meter block h-full w-full origin-left rounded-full bg-zinc-600" style={{ transform: `scaleX(${Math.min(100, Math.max(2, steward.contextPercent)) / 100})` }}/>
          </div>
          <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
            {steward.syncing ? (
              <button
                type="button"
                data-testid="steward-stop"
                disabled={hub.stop.isPending}
                onClick={() => hub.stop.mutate(undefined, { onError: error => onUndoHint?.(error instanceof Error ? error.message : String(error)) })}
                className="inline-flex h-7 items-center gap-1.5 rounded-[8px] border border-red-300 px-2.5 text-[12px] font-medium text-red-600 transition-colors hover:bg-red-50 disabled:opacity-50 dark:border-red-500/40 dark:text-red-400 dark:hover:bg-red-950/30"
              >
                <Square size={10} className="fill-current"/>{L('立即停止', 'Stop now')}
              </button>
            ) : (
              <HoverTooltip content={!steward.enabled ? L('需先启用看板管家，点击打开开启确认卡', 'Enable Board Steward first — click to open confirmation') : undefined}>
                <button
                  type="button"
                  data-testid="steward-sync"
                  data-gated={!steward.enabled ? 'true' : undefined}
                  disabled={hub.sync.isPending}
                  onClick={handleSyncClick}
                  className={`inline-flex h-7 items-center gap-1.5 rounded-[8px] border border-zinc-200 px-2.5 text-[12px] font-medium transition-colors hover:bg-zinc-50 disabled:opacity-40 ${
                    steward.enabled ? 'text-zinc-800' : 'text-zinc-500 hover:text-zinc-800'
                  }`}
                >
                  <RefreshCw size={12}/>{L('立即梳理', 'Sync now')}
                </button>
              </HoverTooltip>
            )}
            <HoverTooltip content={L('归档旧代管家会话并从 SQLite 重载事项与偏好，零失忆', 'Archive old steward session and reload state from SQLite with zero memory loss')}>
              <button
                type="button"
                data-testid="steward-regenerate"
                disabled={hub.regenerate.isPending || steward.syncing}
                onClick={() => hub.regenerate.mutate(undefined, {
                  onSuccess: next => onUndoHint?.(L(`已静默换代至 Gen ${next.steward.generation}，事项与偏好完整保留`, `Rotated silently to Gen ${next.steward.generation}; state preserved`)),
                  onError: error => onUndoHint?.(error instanceof Error ? error.message : String(error))
                })}
                className="inline-flex h-7 items-center rounded-[8px] border border-zinc-200 px-2.5 text-[12px] font-medium text-zinc-700 transition-colors hover:bg-zinc-50 disabled:opacity-40"
              >
                {L('静默换代', 'Silent handoff')}
              </button>
            </HoverTooltip>
            {steward.sessionId && onOpenStewardInPane && (
              <button
                type="button"
                data-testid="steward-open-pane-inline"
                onClick={() => onOpenStewardInPane(steward.sessionId!)}
                className="ml-auto inline-flex h-7 items-center gap-1 rounded-[8px] px-2 text-[12px] text-zinc-500 transition-colors hover:bg-zinc-100 hover:text-zinc-900"
              >
                <PanelRightOpen size={12}/>{L('副屏展开', 'Side pane')}
              </button>
            )}
          </div>
        </div>

        </div>

        {/* 吸顶双 Tab：实时会话与 Trace | 变更与偏好 */}
        <div role="tablist" aria-label={L('管家视图', 'Steward views')} className="sticky top-0 z-10 -mx-5 flex gap-4 border-y border-zinc-200 bg-canvas px-5 pb-2 pt-2.5 text-[12.5px]">
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'trace'}
            data-testid="steward-tab-trace"
            onClick={() => setTab('trace')}
            className={`relative pb-1 font-medium transition-colors ${tab === 'trace' ? 'ui-ws-seg-on text-zinc-900' : 'text-zinc-500 hover:text-zinc-800'}`}
          >
            {L('实时会话与 Trace', 'Live session & trace')}
            {pendingProposalCount > 0 && (
              <span className="ml-1.5 inline-flex h-4 min-w-4 items-center justify-center rounded-full bg-accent px-1 text-[10px] font-semibold tabular-nums text-accent-fg">
                {pendingProposalCount}
              </span>
            )}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'changes'}
            data-testid="steward-tab-changes"
            onClick={() => setTab('changes')}
            className={`relative pb-1 font-medium transition-colors ${tab === 'changes' ? 'ui-ws-seg-on text-zinc-900' : 'text-zinc-500 hover:text-zinc-800'}`}
          >
            {L('变更与偏好', 'Changes & prefs')}
            {visibleLogs.length > 0 && <span className="ml-1 text-[11.5px] tabular-nums text-zinc-400">{visibleLogs.length}</span>}
          </button>
        </div>

        {/* 主体内容区 */}
        <div className="py-4">
        {tab === 'trace' ? (
          <StewardSessionTrace
            steward={steward}
            proposals={proposals}
            {...(focusProposal ? { focusProposal } : {})}
            onRequestEnable={() => openConfirmEnable('master')}
            onSyncNow={handleSyncClick}
            onStopRun={() => hub.stop.mutate(undefined, { onError: error => onUndoHint?.(error instanceof Error ? error.message : String(error)) })}
            onApplyProposal={handleApplyProposal}
            onDismissProposal={handleDismissProposal}
            {...(onOpenInbox ? { onOpenInbox } : {})}
            applyingProposalId={hub.applyProposal.isPending ? hub.applyProposal.variables?.id : undefined}
          />
        ) : (
          <>
            {pendingProposals.length > 0 && (
              <div
                data-testid="steward-changes-pending-banner"
                className="ui-attn-soft mb-4 flex flex-wrap items-center gap-2 rounded-xl border border-amber-300/60 px-3 py-2 text-[12px] text-zinc-800 dark:border-amber-500/30"
              >
                <span className="ui-attn-text min-w-0 flex-1 font-medium">
                  {L(
                    `有 ${pendingProposals.length} 条待确认提案等待拍板`,
                    `${pendingProposals.length} pending proposal(s) awaiting confirmation`
                  )}
                </span>
                <button
                  type="button"
                  data-testid="steward-changes-jump-proposals"
                  onClick={() => handleJumpToProposal(pendingProposals[0]!.id)}
                  className="inline-flex h-6 shrink-0 items-center gap-1 rounded-md bg-accent px-2 text-[11.5px] font-medium text-accent-fg transition-opacity hover:opacity-90"
                >
                  {L('查看提案', 'View proposals')}
                  <ArrowUpRight size={11}/>
                </button>
                {onOpenInbox && (
                  <button
                    type="button"
                    data-testid="steward-changes-open-inbox"
                    onClick={() => onOpenInbox(`${STEWARD_PROPOSAL_PLUGIN_ID}:${pendingProposals[0]!.id}`)}
                    className="inline-flex h-6 shrink-0 items-center gap-1 rounded-md border border-zinc-300/80 bg-canvas px-2 text-[11.5px] font-medium text-zinc-700 transition-colors hover:bg-zinc-50 hover:text-zinc-900"
                  >
                    <Inbox size={11}/>
                    {L('待拍板', 'Inbox')}
                  </button>
                )}
              </div>
            )}
            <section className="mb-5">
              <h3 className="mb-1.5 flex gap-1.5 text-[11.5px] font-medium tracking-wide text-zinc-400">
                {L('持久偏好', 'Standing preferences')} <span className="tabular-nums">{prefs.length}</span>
              </h3>
              <ul className="-mx-2">
                {prefs.length === 0 && <li className="px-2 py-1.5 text-[13px] leading-[1.55] text-zinc-400">{L('还没有偏好。在下方对管家说「以后汇率问答别建事项」，换代后也会记得。', 'No preferences yet. Tell the steward below — it remembers across handoffs.')}</li>}
                {prefs.map(pref => (
                  <li key={pref.id} data-testid="steward-pref" className="group/pref flex items-start gap-2 rounded-lg px-2 py-1.5 text-[13.5px] leading-[1.55] text-zinc-900 hover:bg-zinc-50">
                    <span aria-hidden="true" className="shrink-0 text-zinc-400">“</span>
                    <span className="min-w-0 flex-1 break-words">{pref.text}</span>
                    <HoverTooltip content={L('删除这条偏好', 'Delete preference')}>
                      <button
                        type="button"
                        aria-label={L('删除这条偏好', 'Delete preference')}
                        onClick={() => hub.deletePref.mutate(pref.id, {
                          onSuccess: () => onUndoHint?.(L('已删除该条偏好', 'Preference removed')),
                          onError: error => onUndoHint?.(error instanceof Error ? error.message : String(error))
                        })}
                        className="-my-0.5 grid h-6 w-6 shrink-0 place-items-center rounded-md text-zinc-400 opacity-0 transition-opacity hover:bg-zinc-100 hover:text-zinc-800 focus-visible:opacity-100 group-focus-within/pref:opacity-100 group-hover/pref:opacity-100 [@media(hover:none)]:opacity-100"
                      >
                        <X size={13}/>
                      </button>
                    </HoverTooltip>
                  </li>
                ))}
              </ul>
            </section>

            <section className="mb-5">
              <h3 className="mb-2 flex items-center gap-1.5 text-[11.5px] font-medium tracking-wide text-zinc-400">
                {L('动态', 'Activity')}
                {focusTitle && (
                  <button type="button" onClick={onClearFocus} className="ml-1 inline-flex min-w-0 items-center gap-1 rounded-md bg-zinc-100 px-1.5 py-px text-[11.5px] font-normal text-zinc-600 hover:text-zinc-900">
                    <span className="max-w-[180px] truncate">{L(`只看「${focusTitle}」`, `Only "${focusTitle}"`)}</span><X size={11}/>
                  </button>
                )}
              </h3>
              {visibleLogs.length === 0
                ? <p className="text-[13px] text-zinc-400">{L('还没有动态。', 'No activity yet.')}</p>
                : (
                  <ol className="ui-steward-log relative pl-[18px]">
                    {visibleLogs.map(entry => {
                      const title = entry.workstreamId ? titles.get(entry.workstreamId) : undefined;
                      const reverted = Boolean(entry.revertedAt);
                      const meta = resolveAuditLogMeta(entry, workstreamsById, proposals, logs);
                      const statusInfo = meta.status ? auditLogStatusLabel(meta.status, L) : undefined;
                      const unmergedBranch = meta.workstream ? unmergedOf(meta.workstream) : undefined;
                      const showGuard = guardLogId === entry.id && Boolean(meta.workstream) && Boolean(unmergedBranch);
                      const reversible = isReversibleStewardLog(entry);
                      const alwaysShowUndo = reverted || entry.action === 'batch_close' || entry.action === 'close' || entry.action === 'archive_sessions';
                      const statusClass = statusInfo?.tone === 'attn' || statusInfo?.tone === 'warn'
                        ? 'ui-attn-soft ui-attn-text'
                        : statusInfo?.tone === 'ok'
                          ? 'bg-emerald-50 text-emerald-700 dark:bg-emerald-950/40 dark:text-emerald-300'
                          : 'bg-zinc-100 text-zinc-600';
                      const hasInlineActions = meta.canDirectClose
                        || meta.canReopenWorkstream
                        || Boolean(meta.proposal && meta.proposal.status === 'pending')
                        || Boolean(meta.appliedAuditLog && isReversibleStewardLog(meta.appliedAuditLog))
                        || meta.canRestoreProposal;
                      return (
                        <li key={entry.id} data-testid="steward-log" data-action={entry.action} data-reverted={reverted || undefined} className="group/log relative pb-4">
                          <i aria-hidden="true" className={`absolute -left-[18px] top-1.5 h-[7px] w-[7px] rounded-full ${entry.actor === 'user' ? 'bg-zinc-900' : 'ui-steward-ring'}`}/>
                          <div className="flex min-h-[22px] min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
                            <span className={`shrink-0 whitespace-nowrap text-[13px] font-semibold ${reverted ? 'text-zinc-400 line-through decoration-zinc-400' : 'text-zinc-900'}`}>{logVerb(entry.action, L)}</span>
                            {statusInfo && (
                              <span
                                data-testid={`steward-log-status-${meta.status}`}
                                className={`inline-flex shrink-0 items-center rounded-md px-1.5 py-px text-[10.5px] font-medium ${statusClass}`}
                              >
                                {statusInfo.text}
                              </span>
                            )}
                            {title && <span className="min-w-0 truncate text-[12.5px] text-zinc-500">{title}</span>}
                            <span className="flex-1"/>
                            {reversible && (
                              <button
                                type="button"
                                data-testid="steward-log-toggle"
                                disabled={hub.toggleLog.isPending}
                                onClick={() => toggle(entry)}
                                className={`-my-0.5 shrink-0 rounded-md px-1.5 py-0.5 text-[12px] text-zinc-500 transition-opacity hover:bg-zinc-100 hover:text-zinc-900 focus-visible:opacity-100 group-focus-within/log:opacity-100 [@media(hover:none)]:opacity-100 ${alwaysShowUndo ? 'opacity-100' : 'opacity-0 group-hover/log:opacity-100'}`}
                              >
                                {reverted ? L('恢复', 'Restore') : L('撤销', 'Undo')}
                              </button>
                            )}
                            <span className="shrink-0 whitespace-nowrap text-[11.5px] tabular-nums text-zinc-400">{clock(entry.createdAt)}</span>
                          </div>
                          <p className={`mt-0.5 break-words text-[13px] leading-[1.6] ${reverted ? 'text-zinc-400 line-through decoration-zinc-400' : 'text-zinc-700'}`}>{entry.summary}</p>
                          {hasInlineActions && (
                            <div data-testid="steward-log-actions" className="mt-1.5 flex flex-wrap items-center gap-1.5">
                              {meta.canDirectClose && meta.workstream && (
                                <button
                                  type="button"
                                  data-testid={`steward-log-confirm-close-${meta.workstream.id}`}
                                  disabled={hub.close.isPending}
                                  onClick={() => handleCloseFromLog(meta.workstream!, entry.id)}
                                  className="inline-flex h-6 items-center gap-1 rounded-md bg-accent px-2 text-[11.5px] font-medium text-accent-fg transition-opacity hover:opacity-90 disabled:opacity-45"
                                >
                                  <Check size={11}/>
                                  {L('确认完结', 'Confirm close')}
                                </button>
                              )}
                              {meta.proposal && meta.proposal.status === 'pending' && (
                                <>
                                  {meta.canDirectApplyProposal && (
                                    <button
                                      type="button"
                                      data-testid={`steward-log-apply-proposal-${meta.proposal.id}`}
                                      disabled={hub.applyProposal.isPending}
                                      onClick={() => handleApplyProposal(meta.proposal!, { force: false })}
                                      className="inline-flex h-6 items-center gap-1 rounded-md bg-accent px-2 text-[11.5px] font-medium text-accent-fg transition-opacity hover:opacity-90 disabled:opacity-45"
                                    >
                                      <Check size={11}/>
                                      {L('直接确认', 'Confirm')}
                                    </button>
                                  )}
                                  <button
                                    type="button"
                                    data-testid={`steward-log-view-proposal-${meta.proposal.id}`}
                                    onClick={() => handleJumpToProposal(meta.proposal!.id)}
                                    className={`inline-flex h-6 items-center gap-1 rounded-md border px-2 text-[11.5px] font-medium transition-colors ${
                                      meta.hasUnmergedRisk && !meta.canDirectApplyProposal
                                        ? 'border-red-300 text-red-600 hover:bg-red-50 dark:border-red-500/40 dark:text-red-400 dark:hover:bg-red-950/30'
                                        : 'border-zinc-200 bg-canvas text-zinc-700 hover:bg-zinc-50 hover:text-zinc-900'
                                    }`}
                                  >
                                    {meta.hasUnmergedRisk && !meta.canDirectApplyProposal
                                      ? L('审阅风险并确认', 'Review risk & confirm')
                                      : L('查看提案', 'View proposal')}
                                    <ArrowUpRight size={11}/>
                                  </button>
                                  {meta.canDismissProposal && (
                                    <button
                                      type="button"
                                      data-testid={`steward-log-dismiss-proposal-${meta.proposal.id}`}
                                      disabled={hub.dismissProposal.isPending}
                                      onClick={() => handleDismissProposal(meta.proposal!)}
                                      className="inline-flex h-6 items-center gap-1 rounded-md px-2 text-[11.5px] text-zinc-500 transition-colors hover:bg-zinc-100 hover:text-zinc-900 disabled:opacity-45"
                                    >
                                      <X size={11}/>
                                      {L('驳回', 'Dismiss')}
                                    </button>
                                  )}
                                  {onOpenInbox && (
                                    <button
                                      type="button"
                                      data-testid={`steward-log-open-inbox-${meta.proposal.id}`}
                                      onClick={() => onOpenInbox(`${STEWARD_PROPOSAL_PLUGIN_ID}:${meta.proposal!.id}`)}
                                      className="inline-flex h-6 items-center gap-1 rounded-md px-1.5 text-[11.5px] text-zinc-500 transition-colors hover:bg-zinc-100 hover:text-zinc-900"
                                    >
                                      <Inbox size={11}/>
                                      {L('待拍板', 'Inbox')}
                                    </button>
                                  )}
                                </>
                              )}
                              {meta.canReopenWorkstream && meta.workstream && (
                                <button
                                  type="button"
                                  data-testid={`steward-log-reopen-${meta.workstream.id}`}
                                  disabled={hub.reopen.isPending}
                                  onClick={() => handleReopenFromLog(meta.workstream!)}
                                  className="inline-flex h-6 items-center gap-1 rounded-md border border-zinc-200 bg-canvas px-2 text-[11.5px] font-medium text-zinc-700 transition-colors hover:bg-zinc-50 hover:text-zinc-900 disabled:opacity-45"
                                >
                                  <RotateCcw size={11}/>
                                  {L('撤回完结', 'Reopen')}
                                </button>
                              )}
                              {meta.appliedAuditLog && isReversibleStewardLog(meta.appliedAuditLog) && (
                                <button
                                  type="button"
                                  data-testid={`steward-log-undo-applied-${meta.appliedAuditLog.id}`}
                                  disabled={hub.toggleLog.isPending}
                                  onClick={() => toggle(meta.appliedAuditLog!)}
                                  className="inline-flex h-6 items-center gap-1 rounded-md border border-zinc-200 bg-canvas px-2 text-[11.5px] font-medium text-zinc-700 transition-colors hover:bg-zinc-50 hover:text-zinc-900 disabled:opacity-45"
                                >
                                  <RotateCcw size={11}/>
                                  {meta.appliedAuditLog.revertedAt ? L('恢复执行', 'Redo') : L('撤销执行', 'Undo')}
                                </button>
                              )}
                              {meta.canRestoreProposal && meta.proposal && (
                                <button
                                  type="button"
                                  data-testid={`steward-log-restore-proposal-${meta.proposal.id}`}
                                  disabled={hub.restoreProposal.isPending}
                                  onClick={() => handleRestoreProposal(meta.proposal!)}
                                  className="inline-flex h-6 items-center gap-1 rounded-md border border-zinc-200 bg-canvas px-2 text-[11.5px] font-medium text-zinc-700 transition-colors hover:bg-zinc-50 hover:text-zinc-900 disabled:opacity-45"
                                >
                                  <RotateCcw size={11}/>
                                  {L('重新打开提案', 'Restore proposal')}
                                </button>
                              )}
                            </div>
                          )}
                          {showGuard && meta.workstream && unmergedBranch && (
                            <div
                              data-testid="steward-log-close-guard"
                              className="ui-attn-soft mt-2 flex flex-wrap items-center gap-2 rounded-lg px-2.5 py-2 text-[12px] text-zinc-900"
                            >
                              <GitBranch size={13} className="ui-attn-text shrink-0"/>
                              <span className="min-w-0 flex-1">
                                <code className="font-mono text-[11.5px]">{unmergedBranch.label}</code>
                                {L(' 尚未合入，确定现在完结？', ' is unmerged — close anyway?')}
                              </span>
                              <button
                                type="button"
                                onClick={() => setGuardLogId(undefined)}
                                className="h-6 rounded-md px-2 text-[11.5px] text-zinc-600 hover:bg-zinc-200/60 hover:text-zinc-900"
                              >
                                {L('取消', 'Cancel')}
                              </button>
                              <button
                                type="button"
                                data-testid="steward-log-force-close"
                                disabled={hub.close.isPending}
                                onClick={() => handleCloseFromLog(meta.workstream!, entry.id, true)}
                                className="h-6 rounded-md border border-zinc-300 bg-canvas px-2 text-[11.5px] font-medium text-zinc-900 hover:bg-zinc-50"
                              >
                                {L('仍然完结', 'Close anyway')}
                              </button>
                            </div>
                          )}
                        </li>
                      );
                    })}
                  </ol>
                )}
            </section>

            <details className="group/more mb-4 text-[13px] text-zinc-500">
              <summary className="flex cursor-pointer list-none items-center gap-1.5 py-1.5 text-[12.5px] hover:text-zinc-900 [&::-webkit-details-marker]:hidden">
                <ChevronRight size={12} className="text-zinc-400 transition-transform duration-200 group-open/more:rotate-90"/>
                {L('权限边界与防偷跑说明', 'Permissions & token guardrails')}
              </summary>
              <p className="mt-2 text-[12.5px] leading-[1.7] text-zinc-500">
                {L('只读：便签与普通会话状态、未答决策卡、本地分支未合入提交。', 'Reads: tasks & regular sessions, unanswered cards, local unmerged commits.')}<br/>
                {L('可写：事项、交付物、待确认建议卡与可撤销审计日志。', 'Writes: workstreams, deliverables, confirmable proposals and undoable logs.')}<br/>
                {L('禁止：改业务代码、派发侧边会话、代答卡片、未经确认直接完结/归档、关闭后偷跑 Token。', 'Never: edits code, dispatches sessions, answers cards, closes/archives without confirmation, or spends tokens while off.')}
              </p>
            </details>
          </>
        )}
        </div>
      </div>

      {/* 吸底：统一接入全站标准 Agent Composer（与正常对话一致：多行、模型/思考深度非原生选择、/ 命令、停止与发送） */}
      <footer
        className="shrink-0 border-t border-zinc-200 px-3 py-2.5"
        style={{ paddingBottom: mode === 'sheet' ? 'max(10px, env(safe-area-inset-bottom))' : undefined }}
      >
        <StewardComposer
          steward={steward}
          hub={hub}
          onRequestEnable={() => openConfirmEnable('master')}
          onSent={() => setTab('trace')}
          onNotice={msg => onUndoHint?.(msg)}
        />
      </footer>
    </section>
  );

  if (mode === 'docked') return body;
  const scrim = (
    <div
      aria-hidden="true"
      onClick={onClose}
      className={mode === 'sheet' ? 'ui-overlay-in fixed inset-0 z-[69] bg-scrim/30' : 'ui-overlay-in absolute inset-0 z-30 bg-scrim/10'}
    />
  );
  if (mode === 'sheet') return createPortal(<>{scrim}{body}</>, document.body);
  return <>{scrim}{body}</>;
}
