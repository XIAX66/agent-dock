import { useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import { createPortal } from 'react-dom';
import { ArrowUp, ChevronRight, RefreshCw, X } from 'lucide-react';
import { isReversibleStewardLog, type StewardLogEntry, type StewardTriggerMode, type WorkstreamsSnapshot } from '@agent-dock/agent-dock-shared';
import { formatLocalizedRelativeTime, useBi, useLocale } from '../i18n';
import { HoverTooltip } from '../HoverTooltip';
import { isMac } from '../useShortcuts';
import { logVerb, stewardModelLabel } from './workstream-model';
import type { WorkstreamsController } from './useWorkstreams';

export type HubPanelMode = 'docked' | 'overlay' | 'sheet';

function clock(iso: string) {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  const today = new Date();
  const sameDay = date.toDateString() === today.toDateString();
  const hm = `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
  return sameDay ? hm : `${date.getMonth() + 1}/${date.getDate()} ${hm}`;
}

/**
 * 看板管家透视：一行元信息 + 2px 水位线 → 持久偏好 → 动态时间轴（你的操作实心墨点、管家的操作空心环，
 * 已撤销条目删除线 + 「恢复」）→ 折叠的「触发策略与权限边界」→ 吸底「告诉管家怎么改…」。
 */
export function StewardInspector({
  mode,
  snapshot,
  hub,
  focusWorkstreamId,
  onClearFocus,
  onClose,
  onUndoHint
}: {
  mode: HubPanelMode;
  snapshot: WorkstreamsSnapshot;
  hub: WorkstreamsController;
  focusWorkstreamId?: string;
  onClearFocus(): void;
  onClose(): void;
  onUndoHint?(text: string): void;
}) {
  const L = useBi();
  const locale = useLocale();
  const panelRef = useRef<HTMLElement>(null);
  const [draft, setDraft] = useState('');
  const [freshPrefId, setFreshPrefId] = useState<string>();
  const { steward, prefs, logs, workstreams } = snapshot;
  const titles = useMemo(() => new Map(workstreams.map(ws => [ws.id, ws.title])), [workstreams]);
  const visibleLogs = focusWorkstreamId ? logs.filter(entry => entry.workstreamId === focusWorkstreamId) : logs;
  const focusTitle = focusWorkstreamId ? titles.get(focusWorkstreamId) : undefined;
  const mod = isMac() ? '⌘' : 'Ctrl';
  const last = steward.lastSyncAt ? formatLocalizedRelativeTime(steward.lastSyncAt, Date.now(), locale) : '';

  useEffect(() => {
    const frame = requestAnimationFrame(() => panelRef.current?.focus({ preventScroll: true }));
    return () => cancelAnimationFrame(frame);
  }, []);

  const sendCorrection = () => {
    const text = draft.trim();
    if (!text || hub.addPref.isPending) return;
    hub.addPref.mutate(text, {
      onSuccess: next => {
        setDraft('');
        setFreshPrefId(next.prefs[0]?.id);
      }
    });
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
      onSuccess: () => onUndoHint?.(entry.revertedAt ? L('已恢复这条变更', 'Change restored') : L('已撤销，事项同步回滚', 'Undone — workstream rolled back'))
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
          ? 'ui-inbox-dock flex h-full w-[388px] xl:w-[400px] min-w-0 shrink-0 flex-col border-l border-zinc-200 bg-canvas outline-none'
          : mode === 'overlay'
            ? 'ui-steward-drawer absolute inset-y-0 right-0 z-40 flex w-[400px] max-w-[92%] flex-col border-l border-zinc-200 bg-canvas outline-none'
            : 'ui-inbox-sheet fixed inset-x-0 bottom-0 z-[70] flex h-[84dvh] flex-col rounded-t-[18px] bg-canvas outline-none'
      }
    >
      {mode === 'sheet' && <div aria-hidden="true" className="mx-auto mt-2 h-1 w-9 shrink-0 rounded-full bg-zinc-300"/>}
      <header className="flex shrink-0 items-start gap-2 pb-2 pl-5 pr-3 pt-4">
        <div className="min-w-0">
          <h2 className="text-[15px] font-semibold tracking-tight text-zinc-900">{L('看板管家', 'Board steward')}</h2>
          <div className="mt-0.5 truncate text-[12px] tabular-nums text-zinc-400">
            {[L('独立后台梳理', 'Background steward'), `Gen ${steward.generation}`, stewardModelLabel(steward.model, steward.llm, L),
              steward.syncing ? L('梳理中…', 'Syncing…') : last ? L(`${last}梳理`, `synced ${last}`) : L('尚未梳理', 'not synced yet')].join(' · ')}
          </div>
        </div>
        <span className="flex-1"/>
        <HoverTooltip content={L('关闭  Esc', 'Close  Esc')}>
          <button type="button" onClick={onClose} aria-label={L('关闭（Esc）', 'Close (Esc)')} className="grid h-8 w-8 shrink-0 place-items-center rounded-lg text-zinc-400 transition-colors hover:bg-zinc-100 hover:text-zinc-800">
            <X size={17}/>
          </button>
        </HoverTooltip>
      </header>
      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-5 pb-4">
        <div className="mb-3.5 mt-1">
          <div role="progressbar" aria-label={L('上下文水位', 'Context level')} aria-valuenow={steward.contextPercent} aria-valuemin={0} aria-valuemax={100} className="h-0.5 overflow-hidden rounded-full bg-zinc-200">
            <i className="ui-steward-meter block h-full w-full origin-left rounded-full bg-zinc-600" style={{ transform: `scaleX(${Math.min(100, Math.max(2, steward.contextPercent)) / 100})` }}/>
          </div>
          <div className="mt-2 flex flex-wrap gap-x-3.5 gap-y-1 text-[12px] tabular-nums text-zinc-500">
            <span>{L('上下文', 'Context')} <b className="font-medium text-zinc-900">{steward.contextPercent}%</b></span>
            <span><b className="font-medium text-zinc-900">{steward.rounds}</b>/{steward.maxRounds} {L('轮', 'rounds')}</span>
            <span>{L('今日', 'Today')} <b className="font-medium text-zinc-900">{steward.callsToday}</b>/{steward.dailyBudget} {L('次', 'calls')}</span>
          </div>
        </div>
        <div className="mb-5 flex gap-1.5">
          <button
            type="button"
            data-testid="steward-sync"
            disabled={steward.syncing || hub.sync.isPending}
            onClick={() => hub.sync.mutate()}
            className="inline-flex h-8 items-center gap-1.5 rounded-[9px] border border-zinc-200 px-3 text-[12.5px] font-medium text-zinc-800 transition-colors hover:bg-zinc-50 disabled:opacity-50"
          >
            <RefreshCw size={13} className={steward.syncing ? 'animate-spin' : ''}/>{L('立即梳理', 'Sync now')}
          </button>
          <HoverTooltip content={L('上下文 ≥70% 或满 80 轮时自动执行', 'Runs automatically at ≥70% context or 80 rounds')}>
            <button
              type="button"
              data-testid="steward-regenerate"
              disabled={hub.regenerate.isPending}
              onClick={() => hub.regenerate.mutate()}
              className="inline-flex h-8 items-center rounded-[9px] border border-zinc-200 px-3 text-[12.5px] font-medium text-zinc-800 transition-colors hover:bg-zinc-50 disabled:opacity-50"
            >
              {L('静默换代', 'Silent handoff')}
            </button>
          </HoverTooltip>
        </div>

        <section className="mb-5">
          <h3 className="mb-1.5 flex gap-1.5 text-[11.5px] font-medium tracking-wide text-zinc-400">
            {L('持久偏好', 'Standing preferences')} <span className="tabular-nums">{prefs.length}</span>
          </h3>
          <ul className="-mx-2">
            {prefs.length === 0 && <li className="px-2 py-1.5 text-[13px] leading-[1.55] text-zinc-400">{L('还没有偏好。在下方告诉管家怎么改，换代后也会记得。', 'No preferences yet. Tell the steward below — it remembers across handoffs.')}</li>}
            {prefs.map(pref => (
              <li key={pref.id} data-testid="steward-pref" className={`group/pref flex items-start gap-2 rounded-lg px-2 py-1.5 text-[13.5px] leading-[1.55] text-zinc-900 hover:bg-zinc-50 ${freshPrefId === pref.id ? 'ui-hub-row-in' : ''}`}>
                <span aria-hidden="true" className="shrink-0 text-zinc-400">“</span>
                <span className="min-w-0 flex-1 break-words">{pref.text}</span>
                <HoverTooltip content={L('删除这条偏好', 'Delete preference')}>
                  <button
                    type="button"
                    aria-label={L('删除这条偏好', 'Delete preference')}
                    onClick={() => hub.deletePref.mutate(pref.id)}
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
                  return (
                    <li key={entry.id} data-testid="steward-log" data-reverted={reverted || undefined} className="group/log relative pb-4">
                      <i aria-hidden="true" className={`absolute -left-[18px] top-1.5 h-[7px] w-[7px] rounded-full ${entry.actor === 'user' ? 'bg-zinc-900' : 'ui-steward-ring'}`}/>
                      <div className="flex min-h-[22px] min-w-0 items-center gap-2">
                        <span className={`shrink-0 whitespace-nowrap text-[13px] font-semibold ${reverted ? 'text-zinc-400 line-through decoration-zinc-400' : 'text-zinc-900'}`}>{logVerb(entry.action, L)}</span>
                        {title && <span className="min-w-0 truncate text-[12.5px] text-zinc-500">{title}</span>}
                        <span className="flex-1"/>
                        {isReversibleStewardLog(entry) && (
                          <button
                            type="button"
                            data-testid="steward-log-toggle"
                            disabled={hub.toggleLog.isPending}
                            onClick={() => toggle(entry)}
                            className={`-my-0.5 shrink-0 rounded-md px-1.5 py-0.5 text-[12px] text-zinc-500 transition-opacity hover:bg-zinc-100 hover:text-zinc-900 focus-visible:opacity-100 group-focus-within/log:opacity-100 [@media(hover:none)]:opacity-100 ${reverted ? 'opacity-100' : 'opacity-0 group-hover/log:opacity-100'}`}
                          >
                            {reverted ? L('恢复', 'Restore') : L('撤销', 'Undo')}
                          </button>
                        )}
                        <span className="shrink-0 whitespace-nowrap text-[11.5px] tabular-nums text-zinc-400">{clock(entry.createdAt)}</span>
                      </div>
                      <p className={`mt-0.5 break-words text-[13px] leading-[1.6] ${reverted ? 'text-zinc-400 line-through decoration-zinc-400' : 'text-zinc-700'}`}>{entry.summary}</p>
                    </li>
                  );
                })}
              </ol>
            )}
        </section>

        <details className="group/more mb-6 text-[13px] text-zinc-500">
          <summary className="flex cursor-pointer list-none items-center gap-1.5 py-1.5 text-[12.5px] hover:text-zinc-900 [&::-webkit-details-marker]:hidden">
            <ChevronRight size={12} className="text-zinc-400 transition-transform duration-200 group-open/more:rotate-90"/>
            {L('触发策略与权限边界', 'Triggers & permissions')}
          </summary>
          <label className="flex items-center justify-between gap-2.5 border-b border-zinc-200 py-2">
            <span>{L('触发方式', 'Trigger mode')}</span>
            <select
              data-testid="steward-mode"
              value={steward.mode}
              onChange={event => hub.setMode.mutate(event.target.value as StewardTriggerMode)}
              className="rounded-[7px] border-0 bg-zinc-100 px-2 py-1 text-[12.5px] text-zinc-900 outline-none max-md:text-[16px]"
            >
              <option value="hybrid">{L('混合（推荐）', 'Hybrid (recommended)')}</option>
              <option value="event_debounced">{L('事件防抖 8 秒', 'Event debounce 8s')}</option>
              <option value="periodic_batch">{L('每 5 分钟批处理', 'Batch every 5 min')}</option>
              <option value="manual_only">{L('仅手动', 'Manual only')}</option>
            </select>
          </label>
          <p className="mt-2.5 text-[12.5px] leading-[1.7] text-zinc-500">
            {L('只读：便签状态、主会话未答卡片、本地分支的未合入提交。', 'Reads: task states, unanswered cards, unmerged commits on local branches.')}<br/>
            {L('可写：事项、交付物、审计日志（每条都能撤销）。', 'Writes: workstreams, deliverables and an undoable audit log.')}<br/>
            {L('禁止：改代码、派发侧边会话、代答卡片、把事项标为完结。', 'Never: edits code, dispatches sessions, answers cards or closes workstreams.')}
          </p>
        </details>
      </div>
      <footer className="shrink-0 border-t border-zinc-200 px-5 pb-3 pt-2" style={{ paddingBottom: mode === 'sheet' ? 'max(12px, env(safe-area-inset-bottom))' : undefined }}>
        <div className="flex items-end gap-1.5">
          <textarea
            data-testid="steward-correction"
            rows={1}
            value={draft}
            onChange={event => {
              setDraft(event.target.value);
              event.target.style.height = 'auto';
              event.target.style.height = `${Math.min(event.target.scrollHeight, 120)}px`;
            }}
            onKeyDown={event => {
              if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) { event.preventDefault(); sendCorrection(); }
            }}
            placeholder={L('告诉管家怎么改，如：汇率问答别建事项', 'Tell the steward what to change…')}
            aria-label={L('纠偏指令', 'Correction')}
            className="min-h-[32px] flex-1 resize-none border-0 bg-transparent py-1.5 text-[13.5px] leading-[1.55] text-zinc-900 outline-none placeholder:text-zinc-400 max-md:text-[16px]"
          />
          <HoverTooltip content={L(`发送  ${mod}↵`, `Send  ${mod}↵`)}>
            <button
              type="button"
              aria-label={L('发送纠偏', 'Send correction')}
              disabled={!draft.trim() || hub.addPref.isPending}
              onClick={sendCorrection}
              className="mb-0.5 grid h-7 w-7 shrink-0 place-items-center rounded-full bg-accent text-accent-fg transition-opacity hover:opacity-90 disabled:bg-zinc-200 disabled:text-zinc-400"
            >
              <ArrowUp size={15}/>
            </button>
          </HoverTooltip>
        </div>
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
