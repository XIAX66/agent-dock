import { memo, useEffect, useMemo, useRef, useState } from 'react';
import { AlertTriangle, ArrowUpRight, Check, ChevronLeft, ChevronRight, Coins, Eye, GitBranch, Hand, Inbox, ListChecks, Pencil, RefreshCw, Repeat2, RotateCcw, ShieldCheck, Square, X } from 'lucide-react';
import {
  formatModelDisplayId,
  isReversibleStewardLog,
  type StewardActionProposal,
  type StewardApplyProposalInput,
  type StewardLogEntry,
  type StewardTriggerMode,
  type WorkstreamView,
  type WorkstreamsSnapshot
} from '@agent-dock/agent-dock-shared';
import { formatLocalizedRelativeTime, useBi, useLocale } from '../i18n';
import type { WorkstreamsController } from '../copilot-hub/useWorkstreams';
import { StewardComposer } from '../copilot-hub/StewardComposer';
import { StewardProposalCard } from '../copilot-hub/StewardProposalCard';
import { StewardSessionTrace } from '../copilot-hub/StewardSessionTrace';
import {
  auditLogStatusLabel,
  formatCompactTokens,
  logVerb,
  resolveAuditLogMeta,
  stewardRuntimeSummary,
  unmergedOf
} from '../copilot-hub/workstream-model';
import { useMobileSheetStore } from './sheet-store';

function clock(iso: string) {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
}

/**
 * Mobile Board Steward 2A Push Page (`z-30+`) + Singleton Trace & Confirmation Sheets:
 * - Enforces all 2A hard guarantees:
 *   1. All switches default OFF -> explicit confirmation Sheet before enabling master or auto-track.
 *   2. 100% lossless reversibility -> turning off immediately interrupts any running ACP turn and keeps data intact.
 *   3. Real managed ACP session Trace rendered live inside a draggable half->full Singleton Sheet (never stacked).
 *   4. Decoupled from main session mode via independent reversible regular-sessions switch.
 */
export const MobileStewardPage = memo(function MobileStewardPage({
  snapshot,
  hub,
  initialOpenTrace = false,
  onBack,
  onOpenInbox,
  onToast
}: {
  snapshot: WorkstreamsSnapshot;
  hub: WorkstreamsController;
  initialOpenTrace?: boolean;
  onBack(): void;
  onOpenInbox?(): void;
  onToast(text: string, undo?: () => void): void;
}) {
  const L = useBi();
  const locale = useLocale();
  const { steward, prefs, logs, workstreams, proposals } = snapshot;
  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const [selectedAgentId, setSelectedAgentId] = useState(
    steward.agentId ?? steward.availableAgents[0]?.id ?? ''
  );
  const [highlightedProposalId, setHighlightedProposalId] = useState<string>();
  const [guardLogId, setGuardLogId] = useState<string>();
  const [visibleLogsCount, setVisibleLogsCount] = useState(15);

  useEffect(() => {
    if (steward.agentId) {
      setSelectedAgentId(steward.agentId);
    } else if (!selectedAgentId && steward.availableAgents[0]?.id) {
      setSelectedAgentId(steward.availableAgents[0].id);
    }
  }, [selectedAgentId, steward.agentId, steward.availableAgents]);

  const workstreamsById = useMemo(() => new Map(workstreams.map(ws => [ws.id, ws])), [workstreams]);
  const titles = useMemo(() => new Map(workstreams.map(ws => [ws.id, ws.title])), [workstreams]);
  const lastSyncLabel = steward.lastSyncAt
    ? formatLocalizedRelativeTime(steward.lastSyncAt, Date.now(), locale)
    : L('尚未梳理', 'Never synced');
  const runtimeSummary = stewardRuntimeSummary(steward, L);

  const handleApplyProposal = (proposal: StewardActionProposal, input: StewardApplyProposalInput) => {
    hub.applyProposal.mutate({ id: proposal.id, ...input }, {
      onSuccess: next => {
        const applied = next.applied;
        const closedCount = applied?.closedWorkstreamIds.length ?? 0;
        const archivedCount = applied?.archivedSessionIds.length ?? 0;
        const logId = applied?.auditLogId;
        const text = closedCount > 0
          ? archivedCount > 0
            ? L(`已按确认完结 ${closedCount} 项并归档 ${archivedCount} 条会话`, `Closed ${closedCount} & archived ${archivedCount} session(s)`)
            : L(`已按确认完结 ${closedCount} 个事项`, `Closed ${closedCount} workstream(s)`)
          : L('已按确认执行建议', 'Proposal applied');
        onToast(text, logId ? () => hub.toggleLog.mutate(logId) : undefined);
      },
      onError: error => onToast(error instanceof Error ? error.message : String(error))
    });
  };

  const handleDismissProposal = (proposal: StewardActionProposal) => {
    hub.dismissProposal.mutate({ id: proposal.id }, {
      onSuccess: () => onToast(L('已暂不执行建议', 'Proposal dismissed')),
      onError: error => onToast(error instanceof Error ? error.message : String(error))
    });
  };

  const handleRestoreProposal = (proposal: StewardActionProposal) => {
    hub.restoreProposal.mutate(proposal.id, {
      onSuccess: () => {
        onToast(L('已重新打开提案', 'Proposal restored'));
        scrollToProposal(proposal.id);
      },
      onError: error => onToast(error instanceof Error ? error.message : String(error))
    });
  };

  const scrollToProposal = (proposalId: string) => {
    setHighlightedProposalId(proposalId);
    requestAnimationFrame(() => {
      const escaped = typeof CSS !== 'undefined' && CSS.escape ? CSS.escape(proposalId) : proposalId.replace(/"/g, '\\"');
      scrollContainerRef.current?.querySelector<HTMLElement>(`[data-proposal-id="${escaped}"]`)?.scrollIntoView({
        block: 'center',
        behavior: window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth'
      });
    });
    setTimeout(() => setHighlightedProposalId(current => (current === proposalId ? undefined : current)), 1_500);
  };

  const handleCloseFromLog = (ws: WorkstreamView, logId: string, force = false) => {
    if (!force && unmergedOf(ws)) {
      setGuardLogId(logId);
      return;
    }
    hub.close.mutate({ id: ws.id, force }, {
      onSuccess: () => {
        setGuardLogId(undefined);
        onToast(L(`「${ws.title}」已完结`, `"${ws.title}" closed`), () => hub.reopen.mutate(ws.id));
      },
      onError: error => onToast(error instanceof Error ? error.message : String(error))
    });
  };

  const handleReopenFromLog = (ws: WorkstreamView) => {
    hub.reopen.mutate(ws.id, {
      onSuccess: () => onToast(L(`已撤回「${ws.title}」的完结状态`, `Reopened "${ws.title}"`), () => hub.close.mutate({ id: ws.id, force: true })),
      onError: error => onToast(error instanceof Error ? error.message : String(error))
    });
  };

  const pendingProposals = proposals.filter(item => item.status === 'pending');

  const openTraceSheet = () => {
    useMobileSheetStore.getState().openSheet({
      id: 'steward-trace',
      title: L('管家 Trace', 'Steward Trace'),
      subtitle: steward.syncing ? L('运行中', 'Running') : `Gen ${steward.generation}`,
      detent: 'half',
      expandable: true,
      testId: 'mobile-steward-trace-sheet',
      headerRight: steward.enabled ? (
        <button
          type="button"
          data-testid={steward.syncing ? 'mobile-trace-stop-btn' : 'mobile-trace-run-btn'}
          disabled={steward.syncing ? hub.stop.isPending : hub.sync.isPending}
          onClick={() => {
            if (steward.syncing) {
              hub.stop.mutate(undefined, {
                onSuccess: () => onToast(L('已停止本次管家运行', 'Stopped steward run')),
                onError: error => onToast(error instanceof Error ? error.message : String(error))
              });
            } else {
              hub.sync.mutate(undefined, {
                onError: (error: unknown) => onToast(error instanceof Error ? error.message : String(error))
              });
            }
          }}
          className="inline-flex h-9 items-center gap-1.5 rounded-xl border border-zinc-200 px-3 text-[13px] font-medium text-zinc-800 active:bg-zinc-100 disabled:opacity-45"
        >
          {steward.syncing ? <Square size={12} fill="currentColor"/> : <RefreshCw size={13}/>}
          <span>{steward.syncing ? L('停止', 'Stop') : L('立即梳理', 'Sync')}</span>
        </button>
      ) : undefined,
      content: (
        <div className="pb-4">
          <StewardSessionTrace
            steward={steward}
            proposals={proposals}
            mobileHold
            onRequestEnable={() => openConfirmEnableSheet()}
            onSyncNow={() => hub.sync.mutate(undefined, {
              onError: error => onToast(error instanceof Error ? error.message : String(error))
            })}
            onStopRun={() => hub.stop.mutate(undefined, {
              onError: error => onToast(error instanceof Error ? error.message : String(error))
            })}
            onApplyProposal={handleApplyProposal}
            onDismissProposal={handleDismissProposal}
            {...(onOpenInbox ? {
              onOpenInbox: () => {
                useMobileSheetStore.getState().closeSheet();
                onOpenInbox();
              }
            } : {})}
            applyingProposalId={hub.applyProposal.isPending ? hub.applyProposal.variables?.id : undefined}
          />
          <p className="mt-3 text-[12px] text-zinc-400">
            {L('按住顶部拖拽条上拉可全屏查看完整 ACP 会话', 'Drag handle up for full-height ACP trace')}
          </p>
        </div>
      )
    });
  };

  // Auto-open Trace sheet when navigated directly from the Workstreams live shimmer strip.
  useEffect(() => {
    if (initialOpenTrace && steward.enabled) {
      openTraceSheet();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Keep open Trace sheet live-synced when steward running state or proposals update.
  useEffect(() => {
    const sheetState = useMobileSheetStore.getState();
    if (sheetState.stack.at(-1)?.id === 'steward-trace') {
      openTraceSheet();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [steward.syncing, steward.generation, steward.usage.todayTotalTokens, steward.lastDirectiveWarning, proposals.length]);

  const openConfirmEnableSheet = (options?: { autoTrack?: boolean }) => {
    let localAgent = steward.agentId || selectedAgentId || steward.availableAgents[0]?.id || '';
    let localIncludeRegular = steward.includeRegularSessions;
    const defaultAutoTrack = options?.autoTrack === true;

    const EnableConfirmBody = () => {
      const [agentVal, setAgentVal] = useState(localAgent);
      const [includeReg, setIncludeReg] = useState(localIncludeRegular);
      const [enableAutoTrack, setEnableAutoTrack] = useState(defaultAutoTrack);
      return (
        <div data-testid="mobile-steward-confirm-body" className="space-y-4 pb-2">
          <ul className="m-0 list-none space-y-2.5 p-0 text-[14px] leading-[1.5] text-zinc-700">
            <li className="flex items-start gap-2.5">
              <Eye size={17} className="mt-0.5 shrink-0 text-zinc-500"/>
              <span>
                {L(
                  '使用独立托管的 ACP 会话，绝不污染左侧普通会话列表；每一步思考、只读工具与 Token 在 Trace 中实时可见。',
                  'Runs in a managed ACP session hidden from regular session lists; thinking, tools, and tokens stay transparent in Trace.'
                )}
              </span>
            </li>
            <li className="flex items-start gap-2.5">
              <Coins size={17} className="mt-0.5 shrink-0 text-zinc-500"/>
              <span>
                {L(
                  '开启后默认「仅手动触发」（0 自动后台消耗）；需你手动点击梳理或二次确认开启后台追踪。',
                  'Starts in manual-only mode (0 background burn) until you click Sync or explicitly opt into auto-tracking.'
                )}
              </span>
            </li>
            <li className="flex items-start gap-2.5">
              <ShieldCheck size={17} className="mt-0.5 shrink-0 text-zinc-500"/>
              <span>
                {L(
                  '只提议、不替你完结，绝不改动业务代码；每次变更都支持一键撤销。',
                  'Only proposes closures, never modifies code, and every change is one-tap undoable.'
                )}
              </span>
            </li>
            <li className="flex items-start gap-2.5">
              <Hand size={17} className="mt-0.5 shrink-0 text-zinc-500"/>
              <span>
                {L(
                  '随时可关闭开关：立即中断运行并无损保留已有事项与历史 Trace。',
                  'Turn off anytime: stops active runs immediately while preserving all workstreams and history.'
                )}
              </span>
            </li>
          </ul>

          {steward.availableAgents.length > 0 && (() => {
            const picked = steward.availableAgents.find(a => a.id === agentVal) ?? steward.availableAgents[0]!;
            const openAgentPicker = () => {
              useMobileSheetStore.getState().pushSheet({
                id: 'steward-agent-picker',
                title: L('选择管家执行 Agent', 'Select Steward Agent'),
                testId: 'mobile-steward-agent-picker-sheet',
                content: (
                  <div className="divide-y divide-zinc-200/70">
                    {steward.availableAgents.map(agent => {
                      const active = agent.id === agentVal;
                      return (
                        <button
                          key={agent.id}
                          type="button"
                          data-testid={`mobile-steward-agent-option-${agent.id}`}
                          onClick={() => {
                            setAgentVal(agent.id);
                            localAgent = agent.id;
                            setSelectedAgentId(agent.id);
                            useMobileSheetStore.getState().popSheet();
                          }}
                          className="flex min-h-[52px] w-full items-center gap-3 py-2 text-left active:bg-zinc-100"
                        >
                          <div className="min-w-0 flex-1">
                            <div className="truncate text-[15px] font-medium text-zinc-900">{agent.name}</div>
                            {agent.model && <div className="truncate text-[12.5px] text-zinc-400">{formatModelDisplayId(agent.model)}</div>}
                          </div>
                          {active && <Check size={17} className="shrink-0 text-zinc-900"/>}
                        </button>
                      );
                    })}
                  </div>
                )
              });
            };
            return (
              <div>
                <div className="mb-1 text-[12.5px] font-medium text-zinc-500">
                  {L('管家执行 Agent', 'Steward Agent')}
                </div>
                <button
                  type="button"
                  data-testid="mobile-steward-agent-trigger"
                  onClick={openAgentPicker}
                  className="flex h-11 w-full items-center justify-between gap-2 rounded-xl border border-zinc-200 bg-canvas px-3.5 text-left text-[15px] text-zinc-900 active:bg-zinc-100"
                >
                  <span className="min-w-0 flex-1 truncate">
                    <span className="font-medium">{picked.name}</span>
                    {picked.model && <span className="ml-1.5 text-[13px] text-zinc-400">{picked.model}</span>}
                  </span>
                  <ChevronRight size={16} aria-hidden="true" className="shrink-0 text-zinc-400"/>
                </button>
              </div>
            );
          })()}

          <label className="flex min-h-[44px] items-center gap-3 rounded-xl bg-zinc-100/80 px-3 py-2 text-[14px] text-zinc-800">
            <input
              type="checkbox"
              checked={includeReg}
              onChange={event => {
                setIncludeReg(event.target.checked);
                localIncludeRegular = event.target.checked;
              }}
              className="h-4 w-4 accent-zinc-900"
            />
            <span>{L('同时纳管普通会话列表（独立于主会话模式）', 'Also track ordinary sessions (decoupled from main session)')}</span>
          </label>

          <label className="flex min-h-[44px] items-center gap-3 rounded-xl bg-zinc-100/80 px-3 py-2 text-[14px] text-zinc-800">
            <input
              type="checkbox"
              data-testid="mobile-steward-enable-autotrack-checkbox"
              checked={enableAutoTrack}
              onChange={event => setEnableAutoTrack(event.target.checked)}
              className="h-4 w-4 accent-zinc-900"
            />
            <span>{L('同时开启后台自动会话追踪（变更时自动梳理）', 'Also enable background auto-tracking')}</span>
          </label>

          <div className="flex gap-2.5 pt-1">
            <button
              type="button"
              onClick={() => useMobileSheetStore.getState().closeSheet()}
              className="h-[46px] flex-1 rounded-2xl bg-zinc-100 text-[15px] font-semibold text-zinc-800 active:bg-zinc-200"
            >
              {L('再想想', 'Not now')}
            </button>
            <button
              type="button"
              data-testid="mobile-steward-confirm-enable-btn"
              disabled={hub.updateConfig.isPending}
              onClick={() => {
                hub.updateConfig.mutate({
                  enabled: true,
                  confirmed: true,
                  includeRegularSessions: includeReg,
                  ...(enableAutoTrack ? { autoTrack: true, mode: 'hybrid' as const } : {}),
                  ...(agentVal ? { agentId: agentVal } : {})
                }, {
                  onSuccess: () => {
                    useMobileSheetStore.getState().closeSheet();
                    onToast(
                      enableAutoTrack
                        ? L('管家与后台自动追踪已开启（随时可关）', 'Steward & auto-tracking enabled (reversible)')
                        : L('管家已开启（默认仅手动，随时可关）', 'Steward enabled (manual only, reversible)'),
                      () => hub.updateConfig.mutate({ enabled: false })
                    );
                  },
                  onError: error => onToast(error instanceof Error ? error.message : String(error))
                });
              }}
              className="h-[46px] flex-1 rounded-2xl bg-accent text-[15px] font-semibold text-accent-fg active:opacity-85 disabled:opacity-45"
            >
              {enableAutoTrack ? L('确认一并开启', 'Enable Both') : L('确认开启', 'Confirm & Enable')}
            </button>
          </div>
        </div>
      );
    };

    useMobileSheetStore.getState().openSheet({
      id: 'steward-confirm-enable',
      title: L('开启看板管家？', 'Enable Board Steward?'),
      testId: 'mobile-steward-confirm-sheet',
      content: <EnableConfirmBody/>
    });
  };

  const openConfirmAutoTrackSheet = () => {
    const AutoTrackConfirmBody = () => {
      const [mode, setMode] = useState<StewardTriggerMode>(
        steward.mode === 'manual_only' ? 'hybrid' : steward.mode
      );
      return (
        <div className="space-y-4 pb-2">
          <p className="m-0 text-[14.5px] leading-[1.55] text-zinc-600">
            {L(
              '开启后台自动追踪后，管家会在事项变化或定时窗口自动唤醒 ACP 会话梳理，产生后台模型 Token 消耗。关闭开关将立刻切回仅手动触发。',
              'Background auto-tracking periodically invokes the Steward ACP session and consumes model tokens. Turning it off reverts immediately to manual-only.'
            )}
          </p>
          <div className="flex gap-2">
            {([
              ['hybrid', L('变化+定时', 'Hybrid')],
              ['event_debounced', L('仅变化触发', 'On change')],
              ['periodic_batch', L('仅定时', 'Periodic')]
            ] as const).map(([value, label]) => (
              <button
                key={value}
                type="button"
                onClick={() => setMode(value)}
                className={`h-10 flex-1 rounded-xl text-[13.5px] font-medium ${
                  mode === value
                    ? 'bg-accent text-accent-fg'
                    : 'border border-zinc-200 text-zinc-700'
                }`}
              >
                {label}
              </button>
            ))}
          </div>
          <div className="flex gap-2.5">
            <button
              type="button"
              onClick={() => useMobileSheetStore.getState().closeSheet()}
              className="h-[46px] flex-1 rounded-2xl bg-zinc-100 text-[15px] font-semibold text-zinc-800"
            >
              {L('保持仅手动', 'Stay manual')}
            </button>
            <button
              type="button"
              data-testid="mobile-steward-confirm-autotrack-btn"
              onClick={() => {
                hub.updateConfig.mutate({ autoTrack: true, mode, confirmed: true }, {
                  onSuccess: () => {
                    useMobileSheetStore.getState().closeSheet();
                    onToast(
                      L('已开启后台自动追踪', 'Auto-tracking enabled'),
                      () => hub.updateConfig.mutate({ autoTrack: false })
                    );
                  },
                  onError: error => onToast(error instanceof Error ? error.message : String(error))
                });
              }}
              className="h-[46px] flex-1 rounded-2xl bg-accent text-[15px] font-semibold text-accent-fg"
            >
              {L('确认开启', 'Enable')}
            </button>
          </div>
        </div>
      );
    };

    useMobileSheetStore.getState().openSheet({
      id: 'steward-confirm-autotrack',
      title: L('开启后台自动追踪？', 'Enable Auto-Tracking?'),
      testId: 'mobile-steward-autotrack-sheet',
      content: <AutoTrackConfirmBody/>
    });
  };

  const handleToggleMaster = () => {
    if (steward.enabled) {
      hub.updateConfig.mutate({ enabled: false }, {
        onSuccess: () => onToast(
          L('管家已关闭 · 0 后台消耗', 'Steward off · 0 background burn'),
          () => openConfirmEnableSheet()
        ),
        onError: error => onToast(error instanceof Error ? error.message : String(error))
      });
    } else {
      openConfirmEnableSheet();
    }
  };

  const handleToggleAutoTrack = () => {
    if (!steward.enabled) {
      openConfirmEnableSheet({ autoTrack: true });
      return;
    }
    if (steward.autoTrack) {
      hub.updateConfig.mutate({ autoTrack: false }, {
        onSuccess: () => onToast(L('已切回仅手动触发', 'Switched back to manual only')),
        onError: error => onToast(error instanceof Error ? error.message : String(error))
      });
    } else {
      openConfirmAutoTrackSheet();
    }
  };

  const handleToggleRegular = () => {
    const nextVal = !steward.includeRegularSessions;
    hub.updateConfig.mutate({ includeRegularSessions: nextVal }, {
      onSuccess: () => onToast(
        nextVal
          ? L('已开启普通会话纳管', 'Regular sessions tracking on')
          : L('已关闭普通会话纳管（历史无损保留）', 'Regular sessions tracking off (history preserved)'),
        () => hub.updateConfig.mutate({ includeRegularSessions: !nextVal })
      ),
      onError: error => onToast(error instanceof Error ? error.message : String(error))
    });
  };

  const toggleLog = (entry: StewardLogEntry) => {
    hub.toggleLog.mutate(entry.id, {
      onSuccess: () => onToast(entry.revertedAt ? L('已恢复变更', 'Change restored') : L('已撤销此次改动', 'Change undone')),
      onError: error => onToast(error instanceof Error ? error.message : String(error))
    });
  };

  const ctxPct = Math.min(100, Math.max(0, Math.round(steward.contextPercent)));

  return (
    <div data-testid="mobile-steward-page" className="flex h-full min-h-0 flex-col bg-canvas text-zinc-900">
      <header className="ui-phone-topbar relative flex shrink-0 items-center border-b border-zinc-200/80 bg-canvas px-1">
        <button
          type="button"
          data-testid="mobile-push-back"
          onClick={onBack}
          className="inline-flex h-11 items-center gap-0.5 rounded-xl px-2 text-[15.5px] font-medium text-zinc-900 active:bg-zinc-100"
        >
          <ChevronLeft size={22}/>
          <span>{L('事项', 'Work')}</span>
        </button>
        <span className="pointer-events-none absolute inset-x-24 truncate text-center text-[15.5px] font-semibold text-zinc-900">
          {L('看板管家', 'Board Steward')}
        </span>
        {(steward.enabled || Boolean(steward.sessionId)) && (
          <button
            type="button"
            data-testid="mobile-steward-open-trace-top"
            onClick={openTraceSheet}
            aria-label={L('查看管家 Trace', 'View Steward Trace')}
            className="ml-auto grid h-11 w-11 place-items-center rounded-xl text-zinc-600 active:bg-zinc-100"
          >
            <Eye size={20}/>
          </button>
        )}
      </header>

      <div ref={scrollContainerRef} className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 pb-12 pt-3">
        {!steward.enabled ? (
          <>
            <div data-testid="mobile-steward-off-card" className="rounded-2xl bg-zinc-100/85 p-4">
              <h2 className="m-0 text-[17.5px] font-semibold text-zinc-900">
                {L('管家默认关闭', 'Steward is off by default')}
              </h2>
              <p className="mt-1.5 text-[14px] leading-[1.55] text-zinc-600">
                {L(
                  '开启后，管家会使用一个独立的 ACP 会话按需梳理事项（默认仅手动触发），每一步思考、工具调用与 Token 消耗实时透明可见，随时可无损关闭。',
                  'When enabled, Steward uses an isolated ACP session (manual-only by default). Every thought, tool call, and token is visible live and reversible anytime.'
                )}
              </p>
              <div className="mt-2.5 flex flex-wrap gap-3 text-[12.5px] tabular-nums text-zinc-500">
                <span>{L('当前后台消耗：0 token', 'Background burn: 0 tokens')}</span>
                <span>{L(`Agent：${runtimeSummary.agentLabel}`, `Agent: ${runtimeSummary.agentLabel}`)}</span>
                {runtimeSummary.modelLabel && (
                  <span>{L(`模型：${runtimeSummary.modelLabel}`, `Model: ${runtimeSummary.modelLabel}`)}</span>
                )}
              </div>
              <button
                type="button"
                data-testid="mobile-steward-enable-btn"
                onClick={() => openConfirmEnableSheet()}
                className="mt-4 h-[46px] w-full rounded-2xl bg-accent text-[15.5px] font-semibold text-accent-fg active:opacity-85"
              >
                {L('开启管家…', 'Enable Steward…')}
              </button>
            </div>

            <div className="mt-5 text-[13px] font-medium text-zinc-400">
              {L('前置开关（开启管家后生效）', 'Requires enabling Steward')}
            </div>
            <div className="mt-1 divide-y divide-zinc-200/70">
              <div className="flex min-h-[60px] items-center gap-3 py-2">
                <div className="min-w-0 flex-1">
                  <div className="text-[14.5px] font-medium text-zinc-700">
                    {L('后台自动会话追踪', 'Background auto-tracking')}
                  </div>
                  <div className="mt-0.5 text-[12.5px] leading-[1.4] text-zinc-400">
                    {L('需先启用看板管家 · 点击可一步确认一并开启', 'Requires enabling Steward · tap to confirm enabling both')}
                  </div>
                </div>
                <button
                  type="button"
                  role="switch"
                  aria-checked={false}
                  aria-label={L('切换后台自动会话追踪（需先开启管家）', 'Toggle background auto-tracking (requires enabling Steward)')}
                  data-testid="mobile-steward-off-autotrack-switch"
                  onClick={() => openConfirmEnableSheet({ autoTrack: true })}
                  className="ui-phone-switch opacity-75"
                />
              </div>
              <div className="flex min-h-[60px] items-center gap-3 py-2">
                <div className="min-w-0 flex-1">
                  <div className="text-[14.5px] font-medium text-zinc-800">
                    {L('纳管普通会话列表', 'Track ordinary session list')}
                  </div>
                  <div className="mt-0.5 text-[12.5px] leading-[1.4] text-zinc-500">
                    {L('解耦主会话模式，提前开启后启用管家即可直接整理普通会话', 'Decoupled from main-session mode; ready as soon as Steward is enabled')}
                  </div>
                </div>
                <button
                  type="button"
                  role="switch"
                  aria-checked={steward.includeRegularSessions}
                  aria-label={L('切换纳管普通会话列表', 'Toggle ordinary sessions tracking')}
                  data-testid="mobile-steward-off-regular-switch"
                  disabled={hub.updateConfig.isPending}
                  onClick={handleToggleRegular}
                  className="ui-phone-switch disabled:opacity-45"
                />
              </div>
            </div>

            <div className="mt-6 text-[13px] font-medium text-zinc-400">
              {L('关闭时仍然可用', 'Still available while off')}
            </div>
            <div className="mt-1 divide-y divide-zinc-200/70">
              <div className="flex min-h-[46px] items-center gap-3 text-[14.5px] text-zinc-800">
                <ListChecks size={17} className="shrink-0 text-zinc-400"/>
                <span>{L('事项按球权分组（本地规则，0 token）', 'Workstreams grouped by ball (local rules, 0 tokens)')}</span>
              </div>
              <div className="flex min-h-[46px] items-center gap-3 text-[14.5px] text-zinc-800">
                <Inbox size={17} className="shrink-0 text-zinc-400"/>
                <span>{L('待拍板收件箱与事项联动', 'Decision inbox linkage')}</span>
              </div>
              <div className="flex min-h-[46px] items-center gap-3 text-[14.5px] text-zinc-800">
                <Pencil size={17} className="shrink-0 text-zinc-400"/>
                <span>{L('手动改名、完结、@追问', 'Manual rename, close, and @ask')}</span>
              </div>
            </div>
          </>
        ) : (
          <>
            <div data-testid="mobile-steward-on-hero" className="pt-1">
              <div className="flex items-center gap-3">
                <div className="min-w-0 flex-1">
                  <div className="text-[17px] font-semibold text-zinc-900">
                    {L('管家已开启', 'Steward active')}
                  </div>
                  <div data-testid="mobile-steward-subtitle" className="mt-0.5 text-[13px] text-zinc-500">
                    {runtimeSummary.agentLabel}
                    {runtimeSummary.modelLabel ? ` · ${runtimeSummary.modelLabel}` : ''}
                    {' · '}Gen {steward.generation} ·{' '}
                    {steward.syncing ? (
                      <span className="ui-hub-shimmer font-medium text-zinc-700">{L('梳理中', 'Syncing')}</span>
                    ) : lastSyncLabel}
                  </div>
                </div>
                <button
                  type="button"
                  role="switch"
                  aria-checked={steward.enabled}
                  aria-label={L('关闭看板管家', 'Turn off Board Steward')}
                  data-testid="mobile-steward-master-switch"
                  onClick={handleToggleMaster}
                  className="ui-phone-switch"
                />
              </div>

              <div className="mt-3.5 h-[2px] w-full overflow-hidden rounded-full bg-zinc-200">
                <div className="h-full bg-zinc-900 transition-[width] duration-500" style={{ width: `${ctxPct}%` }}/>
              </div>
              <div className="mt-2 flex flex-wrap gap-x-3.5 gap-y-1 text-[12.5px] tabular-nums text-zinc-500">
                <span>{L(`上下文 ${ctxPct}%`, `Ctx ${ctxPct}%`)}</span>
                <span>{L(`今日 ${formatCompactTokens(steward.usage.todayTotalTokens)} tok`, `Today ${formatCompactTokens(steward.usage.todayTotalTokens)} tok`)}</span>
                <span>{L(`本代 ${formatCompactTokens(steward.usage.sessionTotalTokens)} tok`, `Session ${formatCompactTokens(steward.usage.sessionTotalTokens)} tok`)}</span>
              </div>

              <div className="mt-3.5 flex gap-2">
                {steward.syncing ? (
                  <button
                    type="button"
                    data-testid="mobile-steward-stop-btn"
                    disabled={hub.stop.isPending}
                    onClick={() => hub.stop.mutate(undefined, {
                      onSuccess: () => onToast(L('已停止本次梳理', 'Stopped steward run')),
                      onError: error => onToast(error instanceof Error ? error.message : String(error))
                    })}
                    className="inline-flex h-10 flex-1 items-center justify-center gap-1.5 rounded-xl border border-red-300 bg-red-50 text-[13.5px] font-medium text-red-700 active:opacity-80 dark:border-red-500/40 dark:bg-red-500/15 dark:text-red-300"
                  >
                    <Square size={13} fill="currentColor"/>
                    <span>{L('停止梳理', 'Stop')}</span>
                  </button>
                ) : (
                  <button
                    type="button"
                    data-testid="mobile-steward-run-btn"
                    disabled={hub.sync.isPending}
                    onClick={() => hub.sync.mutate(undefined, {
                      onSuccess: () => openTraceSheet(),
                      onError: (error: unknown) => onToast(error instanceof Error ? error.message : String(error))
                    })}
                    className="inline-flex h-10 flex-1 items-center justify-center gap-1.5 rounded-xl border border-zinc-200 text-[13.5px] font-medium text-zinc-800 active:bg-zinc-100 disabled:opacity-45"
                  >
                    <RefreshCw size={14} className={hub.sync.isPending ? 'animate-spin' : ''}/>
                    <span>{L('立即梳理', 'Sync now')}</span>
                  </button>
                )}
                <button
                  type="button"
                  disabled={hub.regenerate.isPending}
                  onClick={() => hub.regenerate.mutate(undefined, {
                    onSuccess: () => onToast(L('已静默换代，偏好与事项完整保留', 'Rotated silently; state preserved')),
                    onError: error => onToast(error instanceof Error ? error.message : String(error))
                  })}
                  className="inline-flex h-10 items-center justify-center gap-1.5 rounded-xl border border-zinc-200 px-3 text-[13.5px] font-medium text-zinc-800 active:bg-zinc-100 disabled:opacity-45"
                >
                  <Repeat2 size={14}/>
                  <span>{L('换代', 'Rotate')}</span>
                </button>
                <button
                  type="button"
                  data-testid="mobile-steward-trace-btn"
                  onClick={openTraceSheet}
                  className="inline-flex h-10 items-center justify-center gap-1.5 rounded-xl border border-zinc-200 px-3 text-[13.5px] font-medium text-zinc-800 active:bg-zinc-100"
                >
                  <Eye size={14}/>
                  <span>Trace</span>
                </button>
              </div>
            </div>

            <button
              type="button"
              onClick={openTraceSheet}
              className="mt-4 flex min-h-[48px] w-full items-center justify-between rounded-2xl bg-zinc-100/80 px-3.5 text-left text-[14px] font-medium text-zinc-800 active:bg-zinc-200/70"
            >
              <span>{L('查看实时 ACP 会话与完整 Trace', 'Inspect live ACP session & Trace')}</span>
              <ChevronRight size={16} className="text-zinc-400"/>
            </button>

            {steward.lastDirectiveWarning && (
              <div
                data-testid="mobile-steward-directive-warning"
                className="ui-attn-soft mt-4 flex items-start gap-2 rounded-2xl border border-amber-300/60 px-3.5 py-2.5 text-[13px] leading-[1.5] text-zinc-800 dark:border-amber-500/30"
              >
                <AlertTriangle size={15} className="ui-attn-text mt-0.5 shrink-0"/>
                <div className="min-w-0 flex-1 break-words">
                  <div className="ui-attn-text font-semibold">
                    {L('指令解析提醒', 'Directive parse notice')}
                  </div>
                  <div className="mt-0.5 text-zinc-700">{steward.lastDirectiveWarning}</div>
                </div>
              </div>
            )}

            {pendingProposals.length > 0 && (
              <div data-testid="mobile-steward-pending-proposals" className="mt-5 space-y-2.5">
                <div className="text-[13px] font-medium text-zinc-400">
                  {L(`待确认 Agentic 提案 · ${pendingProposals.length}`, `Pending agentic proposals · ${pendingProposals.length}`)}
                </div>
                {pendingProposals.map(proposal => (
                  <StewardProposalCard
                    key={proposal.id}
                    proposal={proposal}
                    busy={hub.applyProposal.isPending && hub.applyProposal.variables?.id === proposal.id}
                    mobileHold
                    highlighted={highlightedProposalId === proposal.id}
                    onApply={handleApplyProposal}
                    onDismiss={handleDismissProposal}
                    {...(onOpenInbox ? { onOpenInbox } : {})}
                  />
                ))}
              </div>
            )}

            <div className="mt-6 text-[13px] font-medium text-zinc-400">
              {L('可逆开关 · 随时可关闭（无损保留数据）', 'Reversible switches · Safe to toggle anytime')}
            </div>
            <div className="mt-1 divide-y divide-zinc-200/70">
              <div className="flex min-h-[64px] items-center gap-3 py-2">
                <div className="min-w-0 flex-1">
                  <div className="text-[15px] font-medium text-zinc-900">
                    {L('后台自动会话追踪', 'Background auto-tracking')}
                  </div>
                  <div className="mt-0.5 text-[12.5px] leading-[1.4] text-zinc-500">
                    {steward.autoTrack
                      ? L('开启中：事项变更或定时自动梳理（会消耗 Token）', 'On: syncs automatically on changes / interval')
                      : L('已关闭：仅在你点击「立即梳理」或提问时消耗 Token', 'Off: 0 background burn; manual sync only')}
                  </div>
                </div>
                <button
                  type="button"
                  role="switch"
                  aria-checked={steward.autoTrack}
                  aria-label={L('切换后台自动会话追踪', 'Toggle background auto-tracking')}
                  data-testid="mobile-steward-autotrack-switch"
                  onClick={handleToggleAutoTrack}
                  className="ui-phone-switch"
                />
              </div>

              <div className="flex min-h-[64px] items-center gap-3 py-2">
                <div className="min-w-0 flex-1">
                  <div className="text-[15px] font-medium text-zinc-900">
                    {L('纳管普通会话列表', 'Track ordinary session list')}
                  </div>
                  <div className="mt-0.5 text-[12.5px] leading-[1.4] text-zinc-500">
                    {L(
                      '未开启主会话模式也能聚类整理普通会话；关闭后无损保留已有事项快照',
                      'Clusters ordinary sessions even without main-session mode; lossless when turned off'
                    )}
                  </div>
                </div>
                <button
                  type="button"
                  role="switch"
                  aria-checked={steward.includeRegularSessions}
                  aria-label={L('切换纳管普通会话列表', 'Toggle ordinary sessions tracking')}
                  data-testid="mobile-steward-regular-switch"
                  onClick={handleToggleRegular}
                  className="ui-phone-switch"
                />
              </div>
            </div>

            <div className="mt-5">
              <div className="mb-1.5 text-[13px] font-medium text-zinc-400">
                {L('跟管家对话 / 纠偏（标准 Agent 输入框）', 'Instruct Steward (standard Agent Composer)')}
              </div>
              <StewardComposer
                steward={steward}
                hub={hub}
                onRequestEnable={openConfirmEnableSheet}
                onSent={openTraceSheet}
                onNotice={msg => onToast(msg)}
              />
            </div>

            {prefs.length > 0 && (
              <div className="mt-6">
                <div className="mb-1 text-[13px] font-medium text-zinc-400">
                  {L(`持久偏好 · ${prefs.length}`, `Persistent preferences · ${prefs.length}`)}
                </div>
                <div className="divide-y divide-zinc-200/70">
                  {prefs.map(pref => (
                    <div key={pref.id} className="flex min-h-[46px] items-center gap-2 py-1.5 text-[14px] text-zinc-800">
                      <span className="text-[18px] leading-none text-zinc-400">“</span>
                      <span className="min-w-0 flex-1 break-words">{pref.text}</span>
                      <button
                        type="button"
                        onClick={() => hub.deletePref.mutate(pref.id, {
                          onSuccess: () => onToast(L('已删除偏好', 'Preference removed')),
                          onError: error => onToast(error instanceof Error ? error.message : String(error))
                        })}
                        aria-label={L('删除偏好', 'Delete preference')}
                        className="grid h-9 w-9 shrink-0 place-items-center rounded-lg text-zinc-400 active:bg-zinc-100"
                      >
                        <X size={16}/>
                      </button>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {logs.length > 0 && (
              <div className="mt-6" data-testid="mobile-steward-logs">
                <div className="mb-2 text-[13px] font-medium text-zinc-400">
                  {L(`变更动态 · ${logs.length}`, `Activity · ${logs.length}`)}
                </div>
                <div className="relative space-y-2.5 pl-5 before:absolute before:bottom-2 before:left-[4px] before:top-2 before:w-px before:bg-zinc-200">
                  {logs.slice(0, visibleLogsCount).map(entry => {
                    const isUser = entry.actor === 'user';
                    const reversible = isReversibleStewardLog(entry);
                    const undone = Boolean(entry.revertedAt);
                    const title = entry.workstreamId ? titles.get(entry.workstreamId) : undefined;
                    const meta = resolveAuditLogMeta(entry, workstreamsById, proposals, logs);
                    const statusInfo = meta.status ? auditLogStatusLabel(meta.status, L) : undefined;
                    const unmergedBranch = meta.workstream ? unmergedOf(meta.workstream) : undefined;
                    const showGuard = guardLogId === entry.id && Boolean(meta.workstream) && Boolean(unmergedBranch);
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
                      <div key={entry.id} data-testid="mobile-steward-log" data-action={entry.action} className="relative border-b border-zinc-200/70 pb-3 last:border-b-0">
                        <span
                          aria-hidden="true"
                          className={`absolute -left-[19.5px] top-1.5 h-2 w-2 rounded-full border ${
                            isUser ? 'border-zinc-900 bg-zinc-900' : 'border-zinc-400 bg-canvas'
                          }`}
                        />
                        <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[14px]">
                          <b className={`font-semibold text-zinc-900 ${undone ? 'line-through opacity-55' : ''}`}>
                            {logVerb(entry.action, L)}
                          </b>
                          {statusInfo && (
                            <span
                              data-testid={`mobile-steward-log-status-${meta.status}`}
                              className={`inline-flex shrink-0 items-center rounded-md px-1.5 py-0.5 text-[11px] font-medium ${statusClass}`}
                            >
                              {statusInfo.text}
                            </span>
                          )}
                          {title && (
                            <span className={`min-w-0 flex-1 truncate text-[13px] text-zinc-500 ${undone ? 'line-through opacity-55' : ''}`}>
                              {title}
                            </span>
                          )}
                          {reversible && (
                            <button
                              type="button"
                              data-testid="mobile-steward-log-toggle"
                              onClick={() => toggleLog(entry)}
                              className="h-8 shrink-0 rounded-lg bg-zinc-100 px-2.5 text-[12.5px] font-medium text-zinc-700 active:bg-zinc-200"
                            >
                              {undone ? L('恢复', 'Redo') : L('撤销', 'Undo')}
                            </button>
                          )}
                          <span className="ml-auto shrink-0 text-[12px] tabular-nums text-zinc-400">{clock(entry.createdAt)}</span>
                        </div>
                        {entry.summary && (
                          <div className={`mt-0.5 text-[13px] leading-[1.45] text-zinc-500 ${undone ? 'line-through opacity-55' : ''}`}>
                            {entry.summary}
                          </div>
                        )}
                        {hasInlineActions && (
                          <div data-testid="mobile-steward-log-actions" className="mt-2 flex flex-wrap items-center gap-2">
                            {meta.canDirectClose && meta.workstream && (
                              <button
                                type="button"
                                data-testid={`mobile-steward-log-confirm-close-${meta.workstream.id}`}
                                disabled={hub.close.isPending}
                                onClick={() => handleCloseFromLog(meta.workstream!, entry.id)}
                                className="inline-flex h-9 items-center gap-1 rounded-xl bg-accent px-3 text-[13px] font-medium text-accent-fg active:opacity-85 disabled:opacity-45"
                              >
                                <Check size={13}/>
                                {L('确认完结', 'Confirm close')}
                              </button>
                            )}
                            {meta.proposal && meta.proposal.status === 'pending' && (
                              <>
                                {meta.canDirectApplyProposal && (
                                  <button
                                    type="button"
                                    data-testid={`mobile-steward-log-apply-proposal-${meta.proposal.id}`}
                                    disabled={hub.applyProposal.isPending}
                                    onClick={() => handleApplyProposal(meta.proposal!, { force: false })}
                                    className="inline-flex h-9 items-center gap-1 rounded-xl bg-accent px-3 text-[13px] font-medium text-accent-fg active:opacity-85 disabled:opacity-45"
                                  >
                                    <Check size={13}/>
                                    {L('直接确认', 'Confirm')}
                                  </button>
                                )}
                                <button
                                  type="button"
                                  data-testid={`mobile-steward-log-view-proposal-${meta.proposal.id}`}
                                  onClick={() => scrollToProposal(meta.proposal!.id)}
                                  className={`inline-flex h-9 items-center gap-1 rounded-xl border px-3 text-[13px] font-medium active:bg-zinc-100 ${
                                    meta.hasUnmergedRisk && !meta.canDirectApplyProposal
                                      ? 'border-red-300 text-red-600 dark:border-red-500/40 dark:text-red-400'
                                      : 'border-zinc-200 bg-canvas text-zinc-800'
                                  }`}
                                >
                                  {meta.hasUnmergedRisk && !meta.canDirectApplyProposal
                                    ? L('审阅风险并确认', 'Review risk')
                                    : L('查看提案', 'View proposal')}
                                  <ArrowUpRight size={13}/>
                                </button>
                                {meta.canDismissProposal && (
                                  <button
                                    type="button"
                                    data-testid={`mobile-steward-log-dismiss-proposal-${meta.proposal.id}`}
                                    disabled={hub.dismissProposal.isPending}
                                    onClick={() => handleDismissProposal(meta.proposal!)}
                                    className="inline-flex h-9 items-center gap-1 rounded-xl border border-zinc-200 px-3 text-[13px] text-zinc-600 active:bg-zinc-100 disabled:opacity-45"
                                  >
                                    <X size={13}/>
                                    {L('驳回', 'Dismiss')}
                                  </button>
                                )}
                                {onOpenInbox && (
                                  <button
                                    type="button"
                                    data-testid={`mobile-steward-log-open-inbox-${meta.proposal.id}`}
                                    onClick={onOpenInbox}
                                    className="inline-flex h-9 items-center gap-1 rounded-xl px-2.5 text-[13px] text-zinc-600 active:bg-zinc-100"
                                  >
                                    <Inbox size={13}/>
                                    {L('待拍板', 'Inbox')}
                                  </button>
                                )}
                              </>
                            )}
                            {meta.canReopenWorkstream && meta.workstream && (
                              <button
                                type="button"
                                data-testid={`mobile-steward-log-reopen-${meta.workstream.id}`}
                                disabled={hub.reopen.isPending}
                                onClick={() => handleReopenFromLog(meta.workstream!)}
                                className="inline-flex h-9 items-center gap-1 rounded-xl border border-zinc-200 bg-canvas px-3 text-[13px] font-medium text-zinc-800 active:bg-zinc-100 disabled:opacity-45"
                              >
                                <RotateCcw size={13}/>
                                {L('撤回完结', 'Reopen')}
                              </button>
                            )}
                            {meta.appliedAuditLog && isReversibleStewardLog(meta.appliedAuditLog) && (
                              <button
                                type="button"
                                data-testid={`mobile-steward-log-undo-applied-${meta.appliedAuditLog.id}`}
                                disabled={hub.toggleLog.isPending}
                                onClick={() => toggleLog(meta.appliedAuditLog!)}
                                className="inline-flex h-9 items-center gap-1 rounded-xl border border-zinc-200 bg-canvas px-3 text-[13px] font-medium text-zinc-800 active:bg-zinc-100 disabled:opacity-45"
                              >
                                <RotateCcw size={13}/>
                                {meta.appliedAuditLog.revertedAt ? L('恢复执行', 'Redo') : L('撤销执行', 'Undo')}
                              </button>
                            )}
                            {meta.canRestoreProposal && meta.proposal && (
                              <button
                                type="button"
                                data-testid={`mobile-steward-log-restore-proposal-${meta.proposal.id}`}
                                disabled={hub.restoreProposal.isPending}
                                onClick={() => handleRestoreProposal(meta.proposal!)}
                                className="inline-flex h-9 items-center gap-1 rounded-xl border border-zinc-200 bg-canvas px-3 text-[13px] font-medium text-zinc-800 active:bg-zinc-100 disabled:opacity-45"
                              >
                                <RotateCcw size={13}/>
                                {L('重新打开提案', 'Restore proposal')}
                              </button>
                            )}
                          </div>
                        )}
                        {showGuard && meta.workstream && unmergedBranch && (
                          <div
                            data-testid="mobile-steward-log-close-guard"
                            className="ui-attn-soft mt-2 space-y-2 rounded-xl p-2.5 text-[13px] text-zinc-900"
                          >
                            <div className="flex items-center gap-1.5">
                              <GitBranch size={14} className="ui-attn-text shrink-0"/>
                              <span>
                                <code className="font-mono text-[12px]">{unmergedBranch.label}</code>
                                {L(' 尚未合入，确定现在完结？', ' is unmerged — close anyway?')}
                              </span>
                            </div>
                            <div className="flex gap-2">
                              <button
                                type="button"
                                onClick={() => setGuardLogId(undefined)}
                                className="h-9 flex-1 rounded-xl bg-zinc-100 text-[13px] font-medium text-zinc-700"
                              >
                                {L('取消', 'Cancel')}
                              </button>
                              <button
                                type="button"
                                data-testid="mobile-steward-log-force-close"
                                disabled={hub.close.isPending}
                                onClick={() => handleCloseFromLog(meta.workstream!, entry.id, true)}
                                className="h-9 flex-1 rounded-xl border border-zinc-300 bg-canvas text-[13px] font-semibold text-zinc-900"
                              >
                                {L('仍然完结', 'Close anyway')}
                              </button>
                            </div>
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
                {logs.length > visibleLogsCount && (
                  <button
                    type="button"
                    data-testid="mobile-steward-logs-more"
                    onClick={() => setVisibleLogsCount(count => count + 20)}
                    className="mt-2 flex h-10 w-full items-center justify-center rounded-xl border border-zinc-200 text-[13.5px] font-medium text-zinc-600 active:bg-zinc-100"
                  >
                    {L(`查看更多动态（还有 ${logs.length - visibleLogsCount} 条）`, `Show more activity (${logs.length - visibleLogsCount} left)`)}
                  </button>
                )}
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );
});
