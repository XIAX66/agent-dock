import { memo } from 'react';
import { Inbox, ListChecks, MessagesSquare } from 'lucide-react';
import { useBi } from '../i18n';

export type MobileRootTab = 'chat' | 'work' | 'inbox' | 'sessions';

/** Minimal line-art kitten silhouette matching Opus's mobile prototype & AgentDock brand mark. */
export function MobileKittenIcon({ size = 23, className = '' }: { size?: number; className?: string }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.65}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={className}
    >
      <path d="M5 9.5 4.2 3.8l4.6 3a8.4 8.4 0 0 1 6.4 0l4.6-3L19 9.5a7.6 7.6 0 0 1 1 3.8c0 4-3.6 6.7-8 6.7s-8-2.7-8-6.7a7.6 7.6 0 0 1 1-3.8Z"/>
      <path d="M9 13.2v.6M15 13.2v.6M10.8 16.2c.7.5 1.7.5 2.4 0"/>
    </svg>
  );
}

/**
 * Bottom 4-Tab Thumb Navigation (`z-40`):
 * - 对话 (Chat — tapping again jumps straight back to main kitten session or scrolls to bottom)
 * - 事项 (Workstreams — shows 8px amber dot when any workstream ball is on user)
 * - 待拍板 (Decisions — SOLE numeric amber badge in the entire mobile UI)
 * - 会话 (Sessions — no badge clutter)
 */
export const MobileTabBar = memo(function MobileTabBar({
  activeTab,
  mainBusy,
  workNeedsUser,
  pendingDecisionCount,
  onSelectTab
}: {
  activeTab: MobileRootTab;
  mainBusy: boolean;
  workNeedsUser: boolean;
  pendingDecisionCount: number;
  onSelectTab(tab: MobileRootTab): void;
}) {
  const L = useBi();

  const items: Array<{
    key: MobileRootTab;
    label: string;
    renderIcon: () => React.ReactNode;
  }> = [
    {
      key: 'chat',
      label: L('对话', 'Chat'),
      renderIcon: () => (
        <span className={`relative grid h-[27px] w-[27px] place-items-center rounded-full ${mainBusy ? 'ui-phone-breathe-ring' : ''}`}>
          <MobileKittenIcon size={23}/>
        </span>
      )
    },
    {
      key: 'work',
      label: L('事项', 'Work'),
      renderIcon: () => (
        <span className="relative grid h-[27px] w-[27px] place-items-center">
          <ListChecks size={22} strokeWidth={1.7}/>
          {workNeedsUser && (
            <i
              aria-hidden="true"
              data-testid="mobile-tab-work-dot"
              className="ui-phone-tab-badge absolute -right-0.5 top-0.5 h-2 w-2 rounded-full"
            />
          )}
        </span>
      )
    },
    {
      key: 'inbox',
      label: L('待拍板', 'Decisions'),
      renderIcon: () => (
        <span className="relative grid h-[27px] w-[27px] place-items-center">
          <Inbox size={22} strokeWidth={1.7}/>
          {pendingDecisionCount > 0 && (
            <span
              data-testid="mobile-tab-inbox-badge"
              className="ui-phone-tab-badge absolute -right-2.5 -top-0.5 grid h-[17px] min-w-[17px] place-items-center rounded-full px-1 text-[11px] font-bold tabular-nums leading-none"
            >
              {pendingDecisionCount > 99 ? '99+' : pendingDecisionCount}
            </span>
          )}
        </span>
      )
    },
    {
      key: 'sessions',
      label: L('会话', 'Sessions'),
      renderIcon: () => (
        <span className="relative grid h-[27px] w-[27px] place-items-center">
          <MessagesSquare size={22} strokeWidth={1.7}/>
        </span>
      )
    }
  ];

  return (
    <nav
      role="tablist"
      aria-label={L('主导航', 'Main navigation')}
      data-testid="mobile-tabbar"
      className="ui-phone-tabbar absolute inset-x-0 bottom-0 z-40 flex items-stretch"
    >
      {items.map(item => {
        const active = activeTab === item.key;
        return (
          <button
            key={item.key}
            type="button"
            role="tab"
            aria-selected={active}
            aria-label={item.label}
            data-testid={`mobile-tab-${item.key}`}
            onClick={() => onSelectTab(item.key)}
            className={`flex min-h-[44px] flex-1 flex-col items-center justify-center gap-0.5 pt-1 text-[10.5px] font-medium transition-colors ${
              active ? 'text-zinc-900' : 'text-zinc-400 active:text-zinc-700'
            }`}
          >
            {item.renderIcon()}
            <span>{item.label}</span>
          </button>
        );
      })}
    </nav>
  );
});
