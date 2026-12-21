import { memo, useState } from 'react';
import { AtSign, Check, ChevronLeft, Copy, CornerUpLeft, FileText, FolderGit, GitBranch, GitPullRequest, Image as ImageIcon, MessageSquare, MoreHorizontal, Pencil, RotateCcw } from 'lucide-react';
import type { StewardLogEntry, WorkstreamDeliverable, WorkstreamView } from '@agent-dock/agent-dock-shared';
import { formatLocalizedRelativeTime, useBi, useLocale } from '../i18n';
import { registerSessionNode } from '../nodes/node-routing';
import { copyText } from '../session-context-menu';
import type { WorkstreamsController } from '../copilot-hub/useWorkstreams';
import { ballTone, groupOf, logVerb, sessionStateLabel, taskStateLabel, unmergedOf } from '../copilot-hub/workstream-model';
import { useMobileSheetStore } from './sheet-store';

const DELIVERABLE_ICON: Record<WorkstreamDeliverable['kind'], typeof GitBranch> = {
  branch: GitBranch,
  worktree: FolderGit,
  screenshot: ImageIcon,
  doc: FileText,
  pr: GitPullRequest,
  file: FileText
};

function clock(iso: string) {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
}

/**
 * Mobile Push Detail Page for a single Workstream (`z-30+`):
 * - Clean `‹ 事项` back nav bar + `⋯` actions sheet
 * - Amber Next-Step callout when ball is on user
 * - Deliverables (monospace branches with unmerged amber warnings), linked notes & ordinary sessions
 * - Inline unmerged-branch close guard + sticky bottom action bar (`@ 追问` + `完结… / 确认完结`)
 */
export const MobileWorkstreamDetailPage = memo(function MobileWorkstreamDetailPage({
  workstream,
  logs,
  hasMainSession,
  hub,
  onBack,
  onAsk,
  onOpenSession,
  onToast
}: {
  workstream: WorkstreamView;
  logs: readonly StewardLogEntry[];
  hasMainSession: boolean;
  hub: WorkstreamsController;
  onBack(): void;
  onAsk(ws: WorkstreamView): void;
  onOpenSession(sessionId: string): void;
  onToast(text: string, undo?: () => void): void;
}) {
  const L = useBi();
  const locale = useLocale();
  const [guardOpen, setGuardOpen] = useState(false);
  const [renaming, setRenaming] = useState(false);
  const [titleDraft, setTitleDraft] = useState(workstream.title);

  const unmerged = unmergedOf(workstream);
  const group = groupOf(workstream);
  const tone = ballTone(workstream.ball);
  const wsLogs = logs.filter(entry => entry.workstreamId === workstream.id).slice(0, 8);
  const isClosed = workstream.status !== 'open';
  const rel = formatLocalizedRelativeTime(workstream.updatedAt, Date.now(), locale);

  const handleClose = (force = false) => {
    hub.close.mutate({ id: workstream.id, force }, {
      onSuccess: () => {
        setGuardOpen(false);
        onBack();
        onToast(
          L(`「${workstream.title}」已完结`, `"${workstream.title}" closed`),
          () => hub.reopen.mutate(workstream.id)
        );
      },
      onError: error => onToast(error instanceof Error ? error.message : String(error))
    });
  };

  const handleRequestClose = () => {
    if (isClosed) {
      hub.reopen.mutate(workstream.id, {
        onSuccess: () => onToast(
          L('已撤回完结状态，事项回到进行中', 'Workstream reopened'),
          () => hub.close.mutate({ id: workstream.id, force: true })
        )
      });
      return;
    }
    if (unmerged) {
      setGuardOpen(true);
      return;
    }
    handleClose(false);
  };

  const openReworkSheet = () => {
    const ReworkSheetBody = () => {
      const [reason, setReason] = useState('');
      const presets = [
        L('请重新核查并补充验证证据', 'Recheck and add evidence'),
        L('边缘场景未覆盖，请再完善', 'Cover remaining edge cases'),
        L('体验细节不够顺手，再打磨一轮', 'Polish UX details')
      ];
      const submit = () => {
        const clean = reason.trim();
        if (!clean || hub.rework.isPending) return;
        hub.rework.mutate({ id: workstream.id, reason: clean }, {
          onSuccess: () => {
            useMobileSheetStore.getState().closeSheet();
            onToast(L('已打回重看，事项回到 AI 推进中', 'Sent back for rework'));
          },
          onError: error => onToast(error instanceof Error ? error.message : String(error))
        });
      };
      return (
        <div data-testid="mobile-rework-sheet-body" className="space-y-3 pb-2">
          <div className="flex flex-wrap gap-1.5">
            {presets.map(preset => (
              <button
                key={preset}
                type="button"
                onClick={() => setReason(preset)}
                className="rounded-full border border-zinc-200 px-3 py-1 text-[12.5px] text-zinc-600 active:bg-zinc-100"
              >
                {preset}
              </button>
            ))}
          </div>
          <textarea
            data-testid="mobile-rework-input"
            data-mobile-keyboard-trigger=""
            rows={3}
            value={reason}
            onChange={event => setReason(event.target.value)}
            placeholder={L('写明打回重看 / 返工意见…', 'Describe what needs rework…')}
            className="block w-full resize-none rounded-xl border border-zinc-200 bg-zinc-50/70 px-3 py-2.5 text-[16px] leading-[1.5] text-zinc-900 outline-none placeholder:text-zinc-400 focus:border-zinc-500"
          />
          <div className="flex gap-2.5 pt-1">
            <button
              type="button"
              onClick={() => useMobileSheetStore.getState().closeSheet()}
              className="h-[46px] flex-1 rounded-2xl bg-zinc-100 text-[15px] font-semibold text-zinc-800"
            >
              {L('取消', 'Cancel')}
            </button>
            <button
              type="button"
              data-testid="mobile-rework-submit"
              disabled={!reason.trim() || hub.rework.isPending}
              onClick={submit}
              className="h-[46px] flex-1 rounded-2xl bg-accent text-[15px] font-semibold text-accent-fg disabled:opacity-45"
            >
              {hub.rework.isPending ? L('派发中…', 'Sending…') : L('提交打回重看', 'Send for rework')}
            </button>
          </div>
        </div>
      );
    };
    useMobileSheetStore.getState().openSheet({
      id: `rework-${workstream.id}`,
      title: L('打回重看', 'Send for rework'),
      testId: 'mobile-rework-sheet',
      content: <ReworkSheetBody/>
    });
  };

  const commitRename = () => {
    const trimmed = titleDraft.trim();
    setRenaming(false);
    if (!trimmed || trimmed === workstream.title) return;
    hub.update.mutate({ id: workstream.id, patch: { title: trimmed } }, {
      onSuccess: () => onToast(L('已锁定新标题', 'Title renamed & locked'))
    });
  };

  const openMoreSheet = () => {
    const targetSessionId = workstream.sessions[0]?.id ?? workstream.tasks.find(t => t.sessionId)?.sessionId;
    useMobileSheetStore.getState().openSheet({
      id: `ws-detail-more-${workstream.id}`,
      title: L('事项操作', 'Workstream actions'),
      content: (
        <div className="flex flex-col divide-y divide-zinc-200/70">
          <button
            type="button"
            onClick={() => {
              useMobileSheetStore.getState().closeSheet();
              setTitleDraft(workstream.title);
              setRenaming(true);
            }}
            className="flex min-h-[52px] w-full items-center gap-3 text-left text-[15.5px] text-zinc-900 active:bg-zinc-100"
          >
            <Pencil size={18} className="text-zinc-500"/>
            <span>{L('改名并锁定标题', 'Rename & lock title')}</span>
          </button>
          {unmerged && (
            <button
              type="button"
              onClick={() => {
                useMobileSheetStore.getState().closeSheet();
                void copyText(unmerged.label).then(() => onToast(L('已复制分支名', 'Branch name copied')));
              }}
              className="flex min-h-[52px] w-full items-center gap-3 text-left text-[15.5px] text-zinc-900 active:bg-zinc-100"
            >
              <Copy size={18} className="text-zinc-500"/>
              <span>{L(`复制分支名 · ${unmerged.label}`, `Copy branch · ${unmerged.label}`)}</span>
            </button>
          )}
          {targetSessionId && (
            <button
              type="button"
              onClick={() => {
                useMobileSheetStore.getState().closeSheet();
                onOpenSession(targetSessionId);
              }}
              className="flex min-h-[52px] w-full items-center gap-3 text-left text-[15.5px] text-zinc-900 active:bg-zinc-100"
            >
              <MessageSquare size={18} className="text-zinc-500"/>
              <span>{L('打开关联会话', 'Open linked session')}</span>
            </button>
          )}
        </div>
      )
    });
  };

  return (
    <div data-testid="mobile-workstream-detail" className="flex h-full min-h-0 flex-col bg-canvas text-zinc-900">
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
          {workstream.title}
        </span>
        <button
          type="button"
          onClick={openMoreSheet}
          aria-label={L('更多事项操作', 'More workstream actions')}
          className="ml-auto grid h-11 w-11 place-items-center rounded-xl text-zinc-600 active:bg-zinc-100"
        >
          <MoreHorizontal size={21}/>
        </button>
      </header>

      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 pb-28 pt-4">
        <div className="flex flex-wrap items-center gap-1.5 text-[13px] text-zinc-500">
          <i
            aria-hidden="true"
            className={`h-2 w-2 rounded-full ${
              tone === 'attn'
                ? 'ui-attn-dot'
                : tone === 'danger'
                  ? 'bg-red-500'
                  : tone === 'done'
                    ? 'bg-zinc-300'
                    : 'bg-zinc-500'
            }`}
          />
          <span>
            {group === 'mine'
              ? L('轮到你', 'Your turn')
              : group === 'ready'
                ? L('可以收尾', 'Ready to close')
                : group === 'done'
                  ? L('已完结', 'Done')
                  : L('AI 推进中', 'AI working')}
          </span>
          <span>·</span>
          <span>{workstream.stage}</span>
          <span>·</span>
          <span className="tabular-nums">{rel}</span>
        </div>

        {renaming ? (
          <div className="mt-2 flex items-center gap-2">
            <input
              autoFocus
              value={titleDraft}
              onChange={event => setTitleDraft(event.target.value)}
              onKeyDown={event => {
                if (event.key === 'Enter') commitRename();
                else if (event.key === 'Escape') setRenaming(false);
              }}
              className="ui-field h-11 min-w-0 flex-1 rounded-xl border border-zinc-300 bg-canvas px-3 text-[16px] font-semibold text-zinc-900"
            />
            <button
              type="button"
              onClick={commitRename}
              className="h-11 rounded-xl bg-accent px-4 text-[14px] font-semibold text-accent-fg"
            >
              {L('保存', 'Save')}
            </button>
          </div>
        ) : (
          <h2 className="m-0 mt-1.5 text-[23px] font-bold leading-[1.28] tracking-[-0.02em] text-zinc-900">
            {workstream.title}
          </h2>
        )}

        {workstream.progress && (
          <p className="mt-2 text-[15px] leading-[1.55] text-zinc-600">{workstream.progress}</p>
        )}

        {workstream.nextAction && (
          <div
            className="mt-4 rounded-2xl px-3.5 py-3 text-[14.5px] leading-[1.5] text-zinc-900"
            style={{ background: 'var(--m-amber-soft)' }}
          >
            <div className="mb-0.5 text-[12px] font-semibold" style={{ color: 'var(--m-amber)' }}>
              {L('下一步 · 需要你', 'Next step · Your turn')}
            </div>
            <div>{workstream.nextAction}</div>
          </div>
        )}

        {workstream.deliverables.length > 0 && (
          <div className="mt-6">
            <div className="mb-1.5 text-[12.5px] font-medium text-zinc-400">{L('交付物', 'Deliverables')}</div>
            <div className="divide-y divide-zinc-200/70">
              {workstream.deliverables.map((item, idx) => {
                const Icon = DELIVERABLE_ICON[item.kind] ?? FileText;
                const isUnmerged = item.kind === 'branch' && item.unmerged;
                return (
                  <div key={`${item.kind}:${item.label}:${idx}`} className="flex min-h-[46px] items-center gap-2.5 py-2 text-[14px]">
                    <Icon size={16} className="shrink-0 text-zinc-400"/>
                    <span className="min-w-0 flex-1 truncate font-mono text-[13.5px] text-zinc-800">{item.label}</span>
                    {isUnmerged && (
                      <span className="shrink-0 text-[12.5px] font-medium tabular-nums" style={{ color: 'var(--m-amber)' }}>
                        {item.aheadCount ? `+${item.aheadCount} · ` : ''}{L('未合入', 'Unmerged')}
                      </span>
                    )}
                  </div>
                );
              })}
            </div>
          </div>
        )}

        {workstream.tasks.length > 0 && (
          <div className="mt-6">
            <div className="mb-1.5 text-[12.5px] font-medium text-zinc-400">
              {L(`执行便签 · ${workstream.tasks.length}`, `Execution notes · ${workstream.tasks.length}`)}
            </div>
            <div className="divide-y divide-zinc-200/70">
              {workstream.tasks.map(task => (
                <button
                  key={task.id}
                  type="button"
                  disabled={!task.sessionId}
                  onClick={() => {
                    if (!task.sessionId) return;
                    if (task.nodeId && task.nodeId !== 'local') {
                      registerSessionNode(task.sessionId, { nodeId: task.nodeId, nodeName: task.nodeName || task.nodeId });
                    }
                    onOpenSession(task.sessionId);
                  }}
                  className="flex min-h-[48px] w-full items-center gap-2.5 py-2 text-left text-[14.5px] text-zinc-800 active:bg-zinc-100 disabled:opacity-75"
                >
                  <span className="min-w-0 flex-1 truncate">{task.title}</span>
                  {task.nodeId && task.nodeId !== 'local' && (
                    <span className="shrink-0 rounded-md bg-zinc-100 px-1.5 py-0.5 text-[11px] font-medium text-zinc-600">
                      @{task.nodeName || task.nodeId}
                    </span>
                  )}
                  <span className="inline-flex shrink-0 items-center gap-1 text-[12.5px] text-zinc-400">
                    {task.outcome === 'accepted' && <Check size={13}/>}
                    {taskStateLabel(task, L).text}
                  </span>
                </button>
              ))}
            </div>
          </div>
        )}

        {workstream.sessions.length > 0 && (
          <div className="mt-6">
            <div className="mb-1.5 text-[12.5px] font-medium text-zinc-400">
              {L(`关联普通会话 · ${workstream.sessions.length}`, `Linked sessions · ${workstream.sessions.length}`)}
            </div>
            <div className="divide-y divide-zinc-200/70">
              {workstream.sessions.map(item => (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => {
                    if (item.nodeId && item.nodeId !== 'local') {
                      registerSessionNode(item.id, { nodeId: item.nodeId, nodeName: item.nodeName || item.nodeId });
                    }
                    onOpenSession(item.id);
                  }}
                  className="flex min-h-[48px] w-full items-center gap-2.5 py-2 text-left text-[14.5px] text-zinc-800 active:bg-zinc-100"
                >
                  <MessageSquare size={15} className="shrink-0 text-zinc-400"/>
                  <span className="min-w-0 flex-1 truncate">{item.title}</span>
                  {item.nodeId && item.nodeId !== 'local' && (
                    <span className="shrink-0 rounded-md bg-zinc-100 px-1.5 py-0.5 text-[11px] font-medium text-zinc-600">
                      @{item.nodeName || item.nodeId}
                    </span>
                  )}
                  <span className="shrink-0 text-[12.5px] text-zinc-400">{sessionStateLabel(item, L).text}</span>
                </button>
              ))}
            </div>
          </div>
        )}

        {wsLogs.length > 0 && (
          <div className="mt-6">
            <div className="mb-2 text-[12.5px] font-medium text-zinc-400">{L('管家动态', 'Steward activity')}</div>
            <div className="relative space-y-2.5 pl-5 before:absolute before:bottom-2 before:left-[4px] before:top-2 before:w-px before:bg-zinc-200">
              {wsLogs.map(entry => {
                const isUser = entry.actor === 'user';
                return (
                  <div key={entry.id} className="relative text-[13.5px]">
                    <span
                      aria-hidden="true"
                      className={`absolute -left-[19.5px] top-1.5 h-2 w-2 rounded-full border ${
                        isUser ? 'border-zinc-900 bg-zinc-900' : 'border-zinc-400 bg-canvas'
                      }`}
                    />
                    <div className="flex items-center gap-2">
                      <b className="font-semibold text-zinc-900">{logVerb(entry.action, L)}</b>
                      <span className="min-w-0 flex-1 truncate text-[12.5px] text-zinc-500">{entry.summary}</span>
                      <span className="shrink-0 text-[12px] tabular-nums text-zinc-400">{clock(entry.createdAt)}</span>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        )}

        {guardOpen && unmerged && (
          <div
            data-testid="mobile-workstream-close-guard"
            className="mt-5 rounded-2xl p-3.5 text-[14px] leading-[1.5] text-zinc-900"
            style={{ background: 'var(--m-amber-soft)' }}
          >
            <div>
              <b className="font-mono">{unmerged.label}</b>{' '}
              {L('还没合入主分支，确定现在完结？', 'is not merged yet. Close this workstream anyway?')}
            </div>
            <div className="mt-3 flex gap-2.5">
              <button
                type="button"
                onClick={() => setGuardOpen(false)}
                className="h-10 flex-1 rounded-xl bg-canvas text-[14px] font-semibold text-zinc-800 active:opacity-80"
              >
                {L('再想想', 'Keep open')}
              </button>
              <button
                type="button"
                data-testid="mobile-workstream-force-close"
                disabled={hub.close.isPending}
                onClick={() => handleClose(true)}
                className="h-10 flex-1 rounded-xl bg-accent text-[14px] font-semibold text-accent-fg active:opacity-85 disabled:opacity-45"
              >
                {L('仍然完结', 'Close anyway')}
              </button>
            </div>
          </div>
        )}
      </div>

      <footer className="ui-phone-actionbar fixed inset-x-0 bottom-0 z-10 flex gap-2 border-t border-zinc-200 bg-canvas/95 px-4 pt-2.5">
        <button
          type="button"
          data-testid="mobile-workstream-rework-btn"
          onClick={openReworkSheet}
          className="inline-flex h-[46px] flex-1 items-center justify-center gap-1.5 rounded-2xl border border-zinc-200 bg-canvas text-[14.5px] font-semibold text-zinc-800 active:bg-zinc-100"
        >
          <CornerUpLeft size={16}/>
          <span>{L('打回重看', 'Rework')}</span>
        </button>
        <button
          type="button"
          data-testid="mobile-workstream-ask-btn"
          onClick={() => onAsk(workstream)}
          className="inline-flex h-[46px] shrink-0 items-center justify-center gap-1 rounded-2xl bg-zinc-100 px-3.5 text-[14.5px] font-semibold text-zinc-900 active:bg-zinc-200"
        >
          <AtSign size={16}/>
          <span>{hasMainSession ? L('追问', 'Ask') : L('会话', 'Chat')}</span>
        </button>
        <button
          type="button"
          data-testid="mobile-workstream-close-btn"
          disabled={hub.close.isPending || hub.reopen.isPending}
          onClick={handleRequestClose}
          className={`inline-flex h-[46px] flex-1 items-center justify-center gap-1 rounded-2xl text-[14.5px] font-semibold active:opacity-85 disabled:opacity-45 ${
            group === 'ready'
              ? 'bg-accent text-accent-fg'
              : 'border border-zinc-300 bg-transparent text-zinc-900'
          }`}
        >
          {isClosed && <RotateCcw size={15}/>}
          <span>
            {isClosed
              ? L('撤回完结', 'Reopen')
              : group === 'ready'
                ? L('确认完结', 'Close now')
                : L('完结…', 'Close…')}
          </span>
        </button>
      </footer>
    </div>
  );
});
