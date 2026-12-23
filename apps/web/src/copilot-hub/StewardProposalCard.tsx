import { useEffect, useMemo, useState } from 'react';
import { AlertTriangle, Check, GitBranch, Inbox, Search, X } from 'lucide-react';
import type { StewardActionProposal, StewardApplyProposalInput } from '@agent-dock/agent-dock-shared';
import { useBi } from '../i18n';
import {
  archivableSessionCountForSelection,
  selectedProposalRisk,
  selectedProposalWorkstreamIds
} from '../decision-inbox/inbox-model';
import { useHoldToConfirm } from '../mobile/gestures';

function formatInactiveLabel(hours: number, L: (zh: string, en: string) => string): string | undefined {
  if (hours >= 48) {
    const days = Math.floor(hours / 24);
    return L(`${days} 天未动`, `${days}d idle`);
  }
  if (hours >= 24) return L('1 天未动', '1d idle');
  return undefined;
}

/**
 * 管家提案逐项勾选清单 + 联动归档普通会话勾选（被 StewardProposalCard、Desktop DecisionInboxPanel 与 MobileDecisionsPage 共同复用）。
 */
export function StewardProposalItemsList({
  proposal,
  selectedIds,
  archiveLinkedSessions,
  compact = false,
  touch = false,
  disabled = false,
  onSelectedIdsChange,
  onArchiveLinkedChange
}: {
  proposal: StewardActionProposal;
  selectedIds: readonly string[];
  archiveLinkedSessions: boolean;
  compact?: boolean;
  touch?: boolean;
  disabled?: boolean;
  onSelectedIdsChange(next: string[]): void;
  onArchiveLinkedChange(next: boolean): void;
}) {
  const L = useBi();
  const items = proposal.items ?? [];
  const selectedSet = useMemo(() => new Set(selectedIds), [selectedIds]);
  const [query, setQuery] = useState('');
  const PAGE_SIZE = 40;
  const [visibleCount, setVisibleCount] = useState(PAGE_SIZE);
  const archivableCount = useMemo(
    () => archivableSessionCountForSelection(proposal, selectedIds),
    [proposal, selectedIds]
  );

  useEffect(() => {
    setVisibleCount(PAGE_SIZE);
    setQuery('');
  }, [proposal.id]);

  const riskyCount = useMemo(
    () => items.filter(item => item.unmerged || item.activeTaskCount > 0 || item.activeSessionCount > 0).length,
    [items]
  );

  const filteredItems = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return items;
    return items.filter(item =>
      item.title.toLowerCase().includes(q)
      || (item.branch?.toLowerCase().includes(q) ?? false)
      || (item.stage?.toLowerCase().includes(q) ?? false)
    );
  }, [items, query]);

  if (proposal.kind !== 'close_workstreams' && proposal.kind !== 'reopen_workstreams') {
    return null;
  }
  if (items.length === 0) return null;

  const isLargeBatch = items.length > 6;
  const showSearch = items.length >= 12;
  const renderedItems = isLargeBatch ? filteredItems.slice(0, visibleCount) : filteredItems;
  const remainingCount = Math.max(0, filteredItems.length - renderedItems.length);

  const toggleItem = (id: string) => {
    if (selectedSet.has(id)) {
      onSelectedIdsChange(selectedIds.filter(item => item !== id));
    } else {
      onSelectedIdsChange([...selectedIds, id]);
    }
  };

  const selectAll = () => onSelectedIdsChange(items.map(item => item.id));
  const selectNone = () => onSelectedIdsChange([]);
  const selectSafeOnly = () => onSelectedIdsChange(
    items.filter(item => !item.unmerged && item.activeTaskCount === 0 && item.activeSessionCount === 0).map(item => item.id)
  );

  return (
    <div data-testid="steward-proposal-items" className={compact ? 'mt-2' : 'mt-2.5'}>
      {isLargeBatch && (
        <div data-testid="steward-proposal-batch-toolbar" className="mb-1.5 space-y-1.5">
          <div className="flex flex-wrap items-center gap-1.5 text-[11.5px] text-zinc-500">
            <span className="tabular-nums font-medium text-zinc-700">
              {L(`已选 ${selectedIds.length} / ${items.length} 项`, `${selectedIds.length} / ${items.length} selected`)}
            </span>
            <span className="flex-1"/>
            <button
              type="button"
              data-testid="steward-proposal-select-all"
              disabled={disabled}
              onClick={selectAll}
              className="rounded-md px-1.5 py-0.5 text-zinc-600 transition-colors hover:bg-zinc-200/70 hover:text-zinc-900 disabled:opacity-45"
            >
              {L('全选', 'All')}
            </button>
            <button
              type="button"
              data-testid="steward-proposal-select-none"
              disabled={disabled}
              onClick={selectNone}
              className="rounded-md px-1.5 py-0.5 text-zinc-600 transition-colors hover:bg-zinc-200/70 hover:text-zinc-900 disabled:opacity-45"
            >
              {L('全不选', 'None')}
            </button>
            {riskyCount > 0 && (
              <button
                type="button"
                data-testid="steward-proposal-select-safe"
                disabled={disabled}
                onClick={selectSafeOnly}
                className="rounded-md px-1.5 py-0.5 text-red-600 transition-colors hover:bg-red-50 disabled:opacity-45 dark:text-red-400 dark:hover:bg-red-950/30"
              >
                {L(`剔除 ${riskyCount} 风险项`, `Exclude ${riskyCount} risky`)}
              </button>
            )}
          </div>
          {showSearch && (
            <div className="relative">
              <Search size={12} aria-hidden="true" className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-zinc-400"/>
              <input
                type="text"
                data-testid="steward-proposal-search"
                disabled={disabled}
                value={query}
                onChange={event => { setQuery(event.target.value); setVisibleCount(PAGE_SIZE); }}
                placeholder={L(`在 ${items.length} 个事项中搜索标题或分支…`, `Filter ${items.length} workstreams by title or branch…`)}
                aria-label={L('搜索提案内的事项', 'Filter workstreams in proposal')}
                className={`w-full rounded-lg border border-zinc-200 bg-canvas pl-7 pr-7 text-zinc-900 outline-none placeholder:text-zinc-400 focus:border-zinc-400 disabled:opacity-50 ${
                  touch ? 'h-9 text-[13.5px]' : 'h-7 text-[12px]'
                }`}
              />
              {query && !disabled && (
                <button
                  type="button"
                  onClick={() => setQuery('')}
                  aria-label={L('清除搜索', 'Clear search')}
                  className="absolute right-1.5 top-1/2 grid h-5 w-5 -translate-y-1/2 place-items-center rounded text-zinc-400 hover:bg-zinc-100 hover:text-zinc-700"
                >
                  <X size={11}/>
                </button>
              )}
            </div>
          )}
        </div>
      )}
      <div className={`divide-y divide-zinc-200/70 border-y border-zinc-200/70 ${isLargeBatch ? (touch ? 'max-h-[260px] overflow-y-auto overscroll-contain' : 'max-h-[230px] overflow-y-auto overscroll-contain') : ''}`}>
        {renderedItems.length === 0 && (
          <div className="py-3 text-center text-[12px] text-zinc-400">
            {L('没有匹配的事项', 'No matching workstreams')}
          </div>
        )}
        {renderedItems.map(item => {
          const checked = selectedSet.has(item.id);
          const idleLabel = formatInactiveLabel(item.inactiveHours, L);
          const hasRisk = item.unmerged || item.activeTaskCount > 0 || item.activeSessionCount > 0;
          return (
            <label
              key={item.id}
              data-testid={`steward-proposal-item-${item.id}`}
              className={`flex cursor-pointer items-start gap-2.5 transition-colors hover:bg-zinc-50/80 ${
                touch ? 'min-h-[44px] py-2.5' : 'py-1.5'
              }`}
            >
              <input
                type="checkbox"
                data-testid={`steward-proposal-check-${item.id}`}
                disabled={disabled}
                checked={checked}
                onChange={() => toggleItem(item.id)}
                className={`shrink-0 rounded border-zinc-300 accent-zinc-900 disabled:opacity-50 ${touch ? 'mt-0.5 h-4 w-4' : 'mt-0.5 h-3.5 w-3.5'}`}
              />
              <span className="min-w-0 flex-1">
                <span className={`flex flex-wrap items-center gap-x-1.5 gap-y-0.5 ${touch ? 'text-[14px]' : 'text-[12.5px]'}`}>
                  <span className={`font-medium ${checked ? 'text-zinc-900' : 'text-zinc-400 line-through'}`}>
                    {item.title}
                  </span>
                  {item.stage && (
                    <span className="text-[11.5px] text-zinc-400">· {item.stage}</span>
                  )}
                  {idleLabel && (
                    <span className="text-[11.5px] tabular-nums text-zinc-400">· {idleLabel}</span>
                  )}
                </span>
                {hasRisk && (
                  <span className="mt-0.5 flex flex-wrap items-center gap-1.5 text-[11.5px] text-red-600 dark:text-red-400">
                    {item.unmerged && (
                      <span data-testid="steward-proposal-unmerged-tag" className="inline-flex items-center gap-1 font-medium">
                        <GitBranch size={11} className="shrink-0"/>
                        {item.branch ?? L('未合入分支', 'unmerged')}
                        {item.aheadCount ? ` +${item.aheadCount}` : ''}
                      </span>
                    )}
                    {item.activeTaskCount > 0 && (
                      <span>{L(`${item.activeTaskCount} 个进行中便签`, `${item.activeTaskCount} active task(s)`)}</span>
                    )}
                    {item.activeSessionCount > 0 && (
                      <span>{L(`${item.activeSessionCount} 个活跃会话`, `${item.activeSessionCount} active session(s)`)}</span>
                    )}
                  </span>
                )}
              </span>
            </label>
          );
        })}
      </div>

      {remainingCount > 0 && (
        <div className="mt-1.5 flex items-center justify-between gap-2 text-[11.5px] text-zinc-500">
          <button
            type="button"
            data-testid="steward-proposal-show-more"
            onClick={() => setVisibleCount(count => count + PAGE_SIZE)}
            className="rounded-md px-1.5 py-0.5 font-medium text-zinc-700 transition-colors hover:bg-zinc-200/70 hover:text-zinc-900"
          >
            {L(`再显示 ${Math.min(PAGE_SIZE, remainingCount)} 项（还有 ${remainingCount} 项）`, `Show ${Math.min(PAGE_SIZE, remainingCount)} more (${remainingCount} left)`)}
          </button>
          <button
            type="button"
            onClick={() => setVisibleCount(filteredItems.length)}
            className="rounded-md px-1.5 py-0.5 text-zinc-500 transition-colors hover:bg-zinc-200/70 hover:text-zinc-900"
          >
            {L('展开全部', 'Show all')}
          </button>
        </div>
      )}

      {proposal.kind === 'close_workstreams' && archivableCount > 0 && (
        <label
          data-testid="steward-proposal-archive-linked"
          className={`flex cursor-pointer items-center gap-2 text-zinc-600 ${
            touch ? 'mt-2 min-h-[40px] text-[13.5px]' : 'mt-2 text-[12px]'
          }`}
        >
          <input
            type="checkbox"
            disabled={disabled}
            checked={archiveLinkedSessions}
            onChange={event => onArchiveLinkedChange(event.target.checked)}
            className={`shrink-0 rounded border-zinc-300 accent-zinc-900 disabled:opacity-50 ${touch ? 'h-4 w-4' : 'h-3.5 w-3.5'}`}
          />
          <span>
            {L(
              `同时归档 ${archivableCount} 条已结束关联普通会话（可一键撤销）`,
              `Also archive ${archivableCount} finished regular session(s) (undoable)`
            )}
          </span>
        </label>
      )}
    </div>
  );
}

/**
 * 看板管家 Agentic 提案确认卡（默认必须经用户确认放行，绝不静默执行）：
 * - 支持逐项勾选/剔除目标事项、显式高亮未合入分支/活跃任务风险、可选联动归档已结束普通会话；
 * - 移动端遇高风险（未合入分支/活跃任务）自动启用 0.8s 按住确认防误触（保留 Enter/Space 无障碍二次确认兜底）。
 */
export function StewardProposalCard({
  proposal,
  busy = false,
  compact = false,
  mobileHold = false,
  highlighted = false,
  onApply,
  onDismiss,
  onOpenInbox
}: {
  proposal: StewardActionProposal;
  busy?: boolean;
  compact?: boolean;
  mobileHold?: boolean;
  highlighted?: boolean;
  onApply(proposal: StewardActionProposal, input: StewardApplyProposalInput): void;
  onDismiss(proposal: StewardActionProposal): void;
  onOpenInbox?(): void;
}) {
  const L = useBi();
  const availableIds = useMemo(() => selectedProposalWorkstreamIds(proposal), [proposal]);
  const [selectedIds, setSelectedIds] = useState<string[]>(availableIds);
  const [archiveLinked, setArchiveLinked] = useState<boolean>(Boolean(proposal.archiveLinkedSessions));

  useEffect(() => {
    setSelectedIds(current => {
      const availSet = new Set(availableIds);
      const kept = current.filter(id => availSet.has(id));
      return kept.length > 0 ? kept : availableIds;
    });
  }, [availableIds]);

  const effectiveSelected = useMemo(
    () => selectedProposalWorkstreamIds(proposal, selectedIds),
    [proposal, selectedIds]
  );
  const risk = useMemo(
    () => selectedProposalRisk(proposal, effectiveSelected, archiveLinked),
    [proposal, effectiveSelected, archiveLinked]
  );
  const isClose = proposal.kind === 'close_workstreams';
  const emptySelection = isClose && availableIds.length > 0 && effectiveSelected.length === 0;
  const highRisk = risk === 'high';
  const useHold = mobileHold && highRisk;

  const submitApply = () => {
    if (busy || emptySelection) return;
    onApply(proposal, {
      force: highRisk,
      ...(isClose && availableIds.length > 0 ? { workstreamIds: effectiveSelected } : {}),
      ...(isClose ? { archiveLinkedSessions: archiveLinked } : {})
    });
  };

  const hold = useHoldToConfirm({
    disabled: busy || emptySelection,
    onConfirm: submitApply
  });

  const confirmText = isClose
    ? highRisk
      ? L(`确认风险并完结 ${effectiveSelected.length} 项`, `Confirm risk & close ${effectiveSelected.length}`)
      : L(`确认完结 ${effectiveSelected.length} 项`, `Confirm close (${effectiveSelected.length})`)
    : proposal.kind === 'archive_sessions'
      ? L('确认归档', 'Confirm archive')
      : L('确认执行', 'Confirm');

  return (
    <div
      data-testid="steward-proposal-card"
      data-proposal-id={proposal.id}
      data-risk={risk}
      className={`rounded-xl border px-3.5 py-3 text-zinc-900 ${
        highRisk
          ? 'border-red-200/80 bg-red-50/40 dark:border-red-500/30 dark:bg-red-950/20'
          : 'border-zinc-200 bg-zinc-50/70'
      } ${highlighted ? 'ui-locate-flash' : ''}`}
    >
      <div className="flex items-start gap-2">
        <span className="mt-1 shrink-0">
          {highRisk
            ? <AlertTriangle size={14} className="text-red-600 dark:text-red-400"/>
            : <i aria-hidden="true" className="ui-attn-dot block h-2 w-2 rounded-full"/>}
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className={`font-semibold leading-[1.4] text-zinc-900 ${mobileHold ? 'text-[15px]' : 'text-[13px]'}`}>
              {proposal.summary}
            </span>
            {highRisk && (
              <span className="inline-flex items-center gap-1 rounded-md bg-red-100/80 px-1.5 py-0.5 text-[11px] font-medium text-red-700 dark:bg-red-950/60 dark:text-red-300">
                {L('高风险', 'High risk')}
              </span>
            )}
          </div>
          {proposal.reason && (
            <p className={`mt-0.5 leading-[1.55] text-zinc-600 ${mobileHold ? 'text-[13.5px]' : 'text-[12px]'}`}>
              {proposal.reason}
            </p>
          )}
        </div>
        {onOpenInbox && (
          <button
            type="button"
            data-testid="steward-proposal-open-inbox"
            onClick={onOpenInbox}
            className="inline-flex shrink-0 items-center gap-1 rounded-lg px-2 py-1 text-[11.5px] font-medium text-zinc-500 transition-colors hover:bg-zinc-200/60 hover:text-zinc-900"
          >
            <Inbox size={12}/>
            <span>{L('待拍板', 'Inbox')}</span>
          </button>
        )}
      </div>

      <StewardProposalItemsList
        proposal={proposal}
        selectedIds={effectiveSelected}
        archiveLinkedSessions={archiveLinked}
        compact={compact}
        touch={mobileHold}
        disabled={busy}
        onSelectedIdsChange={setSelectedIds}
        onArchiveLinkedChange={setArchiveLinked}
      />

      <div className={`mt-2.5 flex flex-wrap items-center gap-2 ${mobileHold ? 'pt-0.5' : ''}`}>
        {useHold ? (
          <button
            type="button"
            data-testid="steward-proposal-apply-hold"
            data-holding={hold.holding ? 'true' : undefined}
            disabled={busy || emptySelection}
            {...hold.handlers}
            className="ui-phone-hold-btn relative inline-flex h-11 flex-1 items-center justify-center gap-1.5 overflow-hidden rounded-xl border border-red-300 bg-red-50/70 px-3.5 text-[14px] font-semibold text-red-700 disabled:opacity-45 dark:border-red-500/40 dark:bg-red-950/30 dark:text-red-300"
          >
            <span aria-hidden="true" className="ui-phone-hold-fill bg-red-600/20 dark:bg-red-500/30"/>
            <span className="relative z-10 inline-flex items-center gap-1.5 whitespace-nowrap">
              <Check size={14} className="shrink-0"/>
              {hold.keyboardArmed
                ? L('再按一次 Enter/Space 确认', 'Press Enter/Space again')
                : hold.holding
                  ? L('按住确认风险并完结…', 'Hold to confirm…')
                  : L(`按住 0.8 秒完结 (${effectiveSelected.length})`, `Hold 0.8s to close (${effectiveSelected.length})`)}
            </span>
          </button>
        ) : (
          <button
            type="button"
            data-testid="steward-proposal-apply"
            disabled={busy || emptySelection}
            onClick={submitApply}
            className={`inline-flex items-center justify-center gap-1 font-medium transition-opacity hover:opacity-90 disabled:opacity-45 ${
              mobileHold ? 'h-11 flex-1 rounded-xl px-4 text-[14px]' : 'h-7 rounded-lg px-2.5 text-[12px]'
            } ${
              highRisk
                ? 'bg-red-600 text-white'
                : 'bg-accent text-accent-fg'
            }`}
          >
            <Check size={mobileHold ? 14 : 12}/>
            <span>{confirmText}</span>
          </button>
        )}

        <button
          type="button"
          data-testid="steward-proposal-dismiss"
          disabled={busy}
          onClick={() => onDismiss(proposal)}
          className={`inline-flex items-center justify-center gap-1 text-zinc-600 transition-colors hover:bg-zinc-200/60 hover:text-zinc-900 disabled:opacity-45 ${
            mobileHold ? 'h-11 rounded-xl border border-zinc-200 px-3.5 text-[14px] font-medium' : 'h-7 rounded-lg px-2 text-[12px]'
          }`}
        >
          <X size={mobileHold ? 14 : 12}/>
          <span>{L('暂不执行', 'Dismiss')}</span>
        </button>
      </div>
    </div>
  );
}
