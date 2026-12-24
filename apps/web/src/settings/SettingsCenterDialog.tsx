import {
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ComponentType,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  type RefObject
} from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Switch } from 'antd';
import { localizeThemeDisplay } from '@agent-dock/agent-dock-shared';
import {
  AlarmClock,
  Archive,
  ArrowRight,
  BarChart3,
  Bell,
  Bot,
  Check,
  ChevronRight,
  CornerDownLeft,
  Cpu,
  FolderOpen,
  Globe,
  LayoutGrid,
  MessagesSquare,
  MonitorDown,
  Palette,
  PawPrint,
  Plug,
  Power,
  Puzzle,
  Regex,
  RotateCcw,
  Search,
  Server,
  Settings,
  ShieldCheck,
  SlidersHorizontal,
  Smartphone,
  Sparkles,
  UserRound,
  Wand2,
  X
} from 'lucide-react';
import { api, type Agent, type Session, type TaskRecoveryMode } from '../api';
import { AgentsManagePanel } from '../AgentConfigDialog';
import { ExecutionEnginePanel } from '../ExecutionEnginePanel';
import { AssistantSettingsDialog } from '../AssistantSettingsDialog';
import { AutostartToggle } from '../AutostartToggle';
import { HoverTooltip } from '../HoverTooltip';
import { LanguageSegmented, useBi, useLocale, useLocalePreference, useT } from '../i18n';
import { KeepAwakeToggle } from '../KeepAwakeToggle';
import { describeLarkAvatarConnection } from '../lark-avatar-status';
import { LarkAvatarPanel } from '../LarkAvatarPanel';
import { LarkConfigPanel } from '../LarkConfigPanel';
import { LarkIcon } from '../LarkIcon';
import { LarkRegexTriggerDialog } from '../LarkRegexTriggerDialog';
import { LlmEndpointPanel } from '../LlmEndpointPanel';
import { Spinner } from '../Loaders';
import { NotificationSettingsDialog } from '../NotificationSettingsDialog';
import { NodesSettingsPanel } from '../NodesSettingsPanel';
import { summarizeNodeConnections } from '../nodes/node-onboarding';
import { useLocalNotificationPrefs } from '../notifications-local';
import { OutputPluginsCenterPanel } from '../output-plugins/OutputPluginsCenterPanel';
import { ScheduleDialog } from '../ScheduleDialog';
import { SelfUpdateNotice } from '../SelfUpdateNotice';
import { AutoUpdateSettingsPanel } from '../AutoUpdateSettingsPanel';
import { EditorModeSegmented } from '../EditorModeSegmented';
import { SendShortcutSegmented } from '../SendShortcutSegmented';
import { useComposerEditorMode, useComposerSendShortcut } from '../composer-prefs';
import { setCustomContextMenuEnabled, useCustomContextMenuEnabled } from '../context-menu/prefs';
import { isMac } from '../useShortcuts';
import { SideChatConfigPanel } from '../SideChatConfigPanel';
import { TaskRecoverySettingsDialog } from '../TaskRecoverySettingsDialog';
import { ThemeStudioDialog } from '../ThemeStudioDialog';
import { ThemeSegmented } from '../ThemeToggle';
import { useCompanion } from '../companion/useCompanion';
import { resolveDesktopUpdateBadge, useDesktopUpdate } from '../desktop-update';
import { triggerPwaInstall, usePwaInstall } from '../pwa-install';
import {
  resolveServerUpdateBadge,
  SELF_UPDATE_QUERY_KEY,
  SELF_UPDATE_REFETCH_INTERVAL_MS,
  useSelfUpdateClientState,
  type UpdateBadgeState
} from '../self-update-progress';
import { useActiveTheme, useThemesState } from '../theme';
import { useModalFocusTrap } from '../useModalFocusTrap';
import {
  SettingsDeepLinkProvider,
  SettingsDirtyGuardContext,
  SettingsDirtyGuardProvider,
  type SettingsDeepLinkTarget
} from './settings-context';
import { evaluateSettingsHealth, getEnabledLarkBots } from './settings-health';
import { SettingsOverviewPanel } from './SettingsOverviewPanel';
import { SettingsCard, SettingsStatusPill } from './SettingsPrimitives';
import {
  getSettingsCategories,
  getSettingsCategoryMap,
  getSettingsGroups,
  getSuggestedSearchTags,
  normalizeSettingsDeepLink,
  normalizeSettingsTarget,
  searchSettingsItems,
  type LegacySettingsCategoryId,
  type SettingsCategoryId,
  type SettingsQuickActionId,
  type SettingsSearchItem,
  type SettingsSectionId,
  type SettingsSubTab
} from './settings-registry';
import { SectionErrorBoundary } from '../error-boundary';

export interface SettingsCenterDialogProps {
  initialCategory?: SettingsCategoryId | LegacySettingsCategoryId | string;
  initialSection?: SettingsSectionId;
  /** 兼容历史外部调用传入的二级 Tab key，自动映射到单层扁平分类与平铺区块。 */
  initialSubTab?: SettingsSubTab | string;
  /** 兼容历史外部调用传入的 initialTab key。 */
  initialTab?: SettingsCategoryId | SettingsSubTab | string;
  webDenied: boolean;
  agents: Agent[];
  sessions: Session[];
  mainSessionId?: string;
  archivedCount: number;
  outputPluginsEnabledCount?: number;
  outputPluginsTotalCount?: number;
  taskRecoveryMode?: TaskRecoveryMode;
  onClose(): void;
  onNewConversation?(): void;
  onOpenSession(sessionId: string): void;
  onOpenMain(): void;
  onAdopt(): void;
  onOpenUsage(): void;
  onOpenArchived(): void;
  onOpenImport(): void;
  onOpenShare(): void;
}

type SettingsIconComponent = ComponentType<{ size?: number; className?: string }>;

const CATEGORY_ICON: Record<SettingsCategoryId, SettingsIconComponent> = {
  overview: ShieldCheck,
  general: SlidersHorizontal,
  'theme-studio': Palette,
  nodes: Server,
  'models-engines': Cpu,
  agents: Bot,
  capabilities: Puzzle,
  automation: PawPrint,
  schedules: AlarmClock,
  lark: LarkIcon,
  'lark-avatar': UserRound,
  'lark-regex': Regex,
  notifications: Bell
};

function searchItemIcon(item: SettingsSearchItem): SettingsIconComponent {
  if (item.kind === 'preset') return Wand2;
  switch (item.id) {
    case 'overview-health': return ShieldCheck;
    case 'language-region': return Globe;
    case 'appearance-mode': return SlidersHorizontal;
    case 'theme-studio':
    case 'theme-ai-generate':
    case 'theme-vscode-import':
    case 'theme-token-editor': return Palette;
    case 'autostart':
    case 'keep-awake': return Power;
    case 'pwa-install': return MonitorDown;
    case 'version-update':
    case 'auto-update': return Sparkles;
    case 'usage-dashboard': return BarChart3;
    case 'archived-sessions': return Archive;
    case 'import-session': return FolderOpen;
    case 'share-mobile': return Smartphone;
    case 'llm-endpoint':
    case 'llm-api-key':
    case 'llm-protocol-format': return Plug;
    case 'agents-manage':
    case 'agent-default-model':
    case 'agent-env-vars':
    case 'agent-extra-models':
    case 'agent-usage-quota':
    case 'agent-command-config':
    case 'agent-engine-scope': return Bot;
    case 'execution-engines':
    case 'engines-per-agent-override':
    case 'engines-herder-socket':
    case 'engines-adapters-matrix': return Cpu;
    case 'side-chat':
    case 'side-chat-open-mode': return MessagesSquare;
    case 'output-plugins':
    case 'output-plugins-reload': return Puzzle;
    case 'schedules':
    case 'schedule-advanced': return AlarmClock;
    case 'assistant':
    case 'assistant-pet-picker':
    case 'assistant-brand-logo-pet':
    case 'assistant-adopt-rename':
    case 'cat-lifecycle-thresholds':
    case 'cat-history-logs':
    case 'subtask-routing-policy':
    case 'subtask-routing-advanced':
    case 'subtask-cwd-policy':
    case 'subtask-cwd-advanced': return PawPrint;
    case 'task-recovery':
    case 'task-recovery-guardrails': return RotateCcw;
    case 'nodes-federation':
    case 'nodes-add-entry':
    case 'nodes-credentials-outbound': return Server;
    default:
      return CATEGORY_ICON[item.category] ?? Settings;
  }
}

function escapeAttrValue(value: string): string {
  if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') {
    return CSS.escape(value);
  }
  return value.replace(/["\\]/g, '\\$&');
}

function resolveInitialNavigationTarget(props: {
  initialCategory?: SettingsCategoryId | LegacySettingsCategoryId | string;
  initialSection?: SettingsSectionId;
  initialSubTab?: SettingsSubTab | string;
  initialTab?: SettingsCategoryId | SettingsSubTab | string;
}) {
  const hasExplicitTarget = Boolean(
    props.initialCategory ?? props.initialTab ?? props.initialSection ?? props.initialSubTab
  );
  if (!hasExplicitTarget) {
    return { category: 'overview' as SettingsCategoryId };
  }
  return normalizeSettingsTarget(
    props.initialCategory ?? props.initialTab ?? 'general',
    props.initialSection ?? props.initialSubTab
  );
}

/** 设置内容滚动区：隐藏会拖脏整层的原生滚动条，用独立小 thumb 提示位置。 */
function SettingsScrollPane({
  scrollRef,
  children,
  className = ''
}: {
  scrollRef?: RefObject<HTMLDivElement | null>;
  children: ReactNode;
  className?: string;
}) {
  const viewportRef = useRef<HTMLDivElement>(null);
  const trackRef = useRef<HTMLDivElement>(null);
  const thumbRef = useRef<HTMLSpanElement>(null);
  const idleTimer = useRef<number | undefined>(undefined);
  const attachRef = useCallback((node: HTMLDivElement | null) => {
    viewportRef.current = node;
    if (scrollRef) scrollRef.current = node;
  }, [scrollRef]);

  const syncThumb = () => {
    const viewport = viewportRef.current;
    const track = trackRef.current;
    const thumb = thumbRef.current;
    if (!viewport || !track || !thumb) return;
    const maxScroll = viewport.scrollHeight - viewport.clientHeight;
    if (maxScroll <= 4) {
      track.removeAttribute('data-visible');
      thumb.style.height = '0px';
      return;
    }
    const trackHeight = track.clientHeight;
    const thumbHeight = Math.max(28, Math.round(trackHeight * viewport.clientHeight / viewport.scrollHeight));
    const top = Math.round((trackHeight - thumbHeight) * (viewport.scrollTop / maxScroll));
    thumb.style.height = `${thumbHeight}px`;
    thumb.style.transform = `translate3d(0, ${top}px, 0)`;
  };
  const reveal = () => {
    const viewport = viewportRef.current;
    const track = trackRef.current;
    if (!viewport || !track || viewport.scrollHeight <= viewport.clientHeight + 4) return;
    track.dataset.visible = '';
    window.clearTimeout(idleTimer.current);
    idleTimer.current = window.setTimeout(() => track.removeAttribute('data-visible'), 700);
  };

  useLayoutEffect(() => { syncThumb(); });
  useEffect(() => {
    const viewport = viewportRef.current;
    if (!viewport) return;
    const observer = new ResizeObserver(syncThumb);
    observer.observe(viewport);
    if (viewport.firstElementChild) observer.observe(viewport.firstElementChild);
    return () => {
      observer.disconnect();
      window.clearTimeout(idleTimer.current);
    };
  }, []);

  return (
    <div className="relative min-h-0 flex-1">
      <div
        ref={attachRef}
        className={`ui-settings-scroller absolute inset-0 ${className}`}
        onScroll={() => { syncThumb(); reveal(); }}
        onPointerEnter={reveal}
        onPointerLeave={() => trackRef.current?.removeAttribute('data-visible')}
      >
        {children}
      </div>
      <div ref={trackRef} className="ui-settings-scrollbar" aria-hidden="true">
        <span ref={thumbRef} className="ui-settings-scrollbar-thumb"/>
      </div>
    </div>
  );
}

/** 统一平铺区块外壳：macOS / Linear 克制分组标题与锚点容器。 */
function SettingsFlatSection({
  sectionId,
  title,
  description,
  badge,
  divided = false,
  highlighted = false,
  testId,
  children
}: {
  sectionId: SettingsSectionId;
  title: string;
  description?: string;
  icon?: SettingsIconComponent;
  badge?: ReactNode;
  divided?: boolean;
  highlighted?: boolean;
  testId?: string;
  children: ReactNode;
}) {
  return (
    <section
      data-settings-section={sectionId}
      data-testid={testId}
      className={`scroll-mt-4 ${divided ? 'border-t border-zinc-100 pt-5' : ''}`}
    >
      <div className="mb-2.5 flex flex-wrap items-baseline justify-between gap-2 px-0.5">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <h4 className="text-[12.5px] font-semibold tracking-[-.01em] text-zinc-700">{title}</h4>
            {badge}
          </div>
          {description && (
            <p className="mt-0.5 text-[11.5px] leading-[1.45] text-zinc-400">{description}</p>
          )}
        </div>
      </div>
      <div
        className={`rounded-xl transition-opacity duration-200 ${
          highlighted ? 'ui-settings-flash' : ''
        }`}
      >
        {children}
      </div>
    </section>
  );
}

function GeneralFlatPanel({
  webDenied,
  archivedCount,
  updateBadge,
  highlightedSection,
  onOpenThemeStudio,
  onQuickAction
}: {
  webDenied: boolean;
  archivedCount: number;
  updateBadge: UpdateBadgeState | null;
  highlightedSection: SettingsSectionId | null;
  onOpenThemeStudio(): void;
  onQuickAction(action: SettingsQuickActionId): void;
}) {
  const locale = useLocale();
  const localePreference = useLocalePreference();
  const editorMode = useComposerEditorMode();
  const sendShortcut = useComposerSendShortcut();
  const customContextMenuEnabled = useCustomContextMenuEnabled();
  const modKey = isMac() ? '⌘' : 'Ctrl';
  const t = useT();
  const L = useBi();
  const activeTheme = useActiveTheme();
  const localizedActiveTheme = localizeThemeDisplay(activeTheme, locale);
  const { themes } = useThemesState();
  const desktopUpdate = useDesktopUpdate();
  const pwa = usePwaInstall();
  const [showPwaGuide, setShowPwaGuide] = useState(false);

  // 「系统与电源」卡片始终在非拒绝态展示（#32）：即使在非 macOS 或状态探测失败时也明确展示永不休眠状态与原因，
  // 保证用户无论点选还是搜索「永不休眠」都能稳定定位到可见入口。
  const showPowerSection = !webDenied;
  const showPwaRow = !desktopUpdate.api && pwa.visible;

  const handlePwaInstall = async () => {
    if (!pwa.canPrompt) {
      setShowPwaGuide(current => !current);
      return;
    }
    const result = await triggerPwaInstall();
    if (result === 'manual') setShowPwaGuide(true);
  };

  const quickTools: Array<{
    id: SettingsQuickActionId;
    title: string;
    description: string;
    icon: typeof BarChart3;
    badge?: string;
  }> = [
    { id: 'usage', title: t('settings.general.tools.usageTitle'), description: t('settings.general.tools.usageDesc'), icon: BarChart3 },
    { id: 'archived', title: t('settings.general.tools.archivedTitle'), description: t('settings.general.tools.archivedDesc'), icon: Archive, badge: String(archivedCount) },
    { id: 'import', title: t('settings.general.tools.importTitle'), description: t('settings.general.tools.importDesc'), icon: FolderOpen },
    { id: 'share', title: t('settings.general.tools.shareTitle'), description: t('settings.general.tools.shareDesc'), icon: Smartphone }
  ];

  const resolvedLocaleLabel = locale === 'en-US' ? t('locale.resolved.en-US') : t('locale.resolved.zh-CN');

  const versionBadge = updateBadge === 'available' ? (
    <SettingsStatusPill tone="ok" dot pulse size="xs">
      {t('settings.menu.updateAvailable')}
    </SettingsStatusPill>
  ) : updateBadge === 'updating' ? (
    <SettingsStatusPill tone="neutral" size="xs">
      <Spinner size={10} label={t('settings.menu.updatingAria')} className="text-zinc-500"/>
      {t('settings.menu.updating')}
    </SettingsStatusPill>
  ) : null;

  return (
    <div className="mx-auto max-w-3xl space-y-5">
      {/* 1. 系统与电源（开机自启 / 永不休眠 / 屏幕常亮 — 首屏最醒目位置） */}
      {showPowerSection && (
        <SettingsFlatSection
          sectionId="power"
          testId="settings-power-section"
          icon={Power}
          title={t('settings.general.power.title')}
          description={t('settings.general.power.desc')}
          highlighted={highlightedSection === 'power'}
        >
          <SettingsCard padding="none" className="overflow-hidden">
            <div className="divide-y divide-zinc-100 px-4 py-1 text-[12px] text-zinc-700">
              <div data-settings-field="autostart" className="scroll-mt-4">
                <AutostartToggle enabled={!webDenied}/>
              </div>
              <div data-settings-field="keep-awake" className="scroll-mt-4">
                <KeepAwakeToggle enabled={!webDenied}/>
              </div>
            </div>
          </SettingsCard>
        </SettingsFlatSection>
      )}

      {/* 2. 版本与更新 + 应用安装 */}
      <SettingsFlatSection
        sectionId="app"
        testId="settings-app-version-section"
        icon={Sparkles}
        title={t('settings.general.app.title')}
        description={t('settings.general.app.desc')}
        badge={versionBadge}
        highlighted={highlightedSection === 'app'}
      >
        <SettingsCard padding="none" className="overflow-hidden divide-y divide-zinc-100">
          <div className="px-4 py-3 text-[12px] text-zinc-500 empty:hidden">
            <SelfUpdateNotice enabled={!webDenied}/>
          </div>
          {!webDenied && !desktopUpdate.api && (
            <div data-settings-field="auto-update" className="scroll-mt-4 px-4 py-3 empty:hidden">
              <AutoUpdateSettingsPanel enabled={!webDenied}/>
            </div>
          )}

          {showPwaRow && (
            <div className="px-4 py-3" data-testid="settings-pwa-install-row">
              <div className="flex flex-col gap-2.5 sm:flex-row sm:items-center sm:justify-between sm:gap-3">
                <div className="flex min-w-0 items-center gap-2.5">
                  <span className="grid h-8 w-8 shrink-0 place-items-center rounded-xl border border-zinc-200 bg-zinc-50 text-zinc-600">
                    {pwa.installing
                      ? <Spinner size={14} label={L('正在打开安装弹窗', 'Opening install prompt')} className="text-zinc-500"/>
                      : <MonitorDown size={15}/>}
                  </span>
                  <div className="min-w-0">
                    <div className="flex items-center gap-1.5">
                      <span className="truncate text-[13px] font-medium text-zinc-900">
                        {pwa.installing ? L('等待确认安装…', 'Waiting for install confirmation…') : t('settings.general.app.pwaTitle')}
                      </span>
                      {pwa.canPrompt && (
                        <span className="shrink-0 whitespace-nowrap rounded bg-zinc-100 px-1.5 py-0.5 text-[10.5px] font-medium text-zinc-500">
                          PWA
                        </span>
                      )}
                    </div>
                    <div className="mt-0.5 truncate text-[12px] text-zinc-500">{t('settings.general.app.pwaDesc')}</div>
                  </div>
                </div>
                <button
                  type="button"
                  disabled={pwa.installing}
                  onClick={() => void handlePwaInstall()}
                  className="ui-press h-11 w-full shrink-0 whitespace-nowrap rounded-xl border border-zinc-200 bg-white px-3 text-[13px] font-medium text-zinc-700 hover:bg-zinc-50 hover:text-zinc-900 disabled:opacity-50 sm:h-8 sm:w-auto sm:rounded-lg sm:text-[12px]"
                >
                  {pwa.canPrompt ? t('settings.general.app.pwaInstallBtn') : showPwaGuide ? t('settings.general.app.pwaGuideHide') : t('settings.general.app.pwaGuideBtn')}
                </button>
              </div>
              {showPwaGuide && !pwa.canPrompt && Boolean(pwa.manualHint) && (
                <div className="mt-2.5 rounded-xl border border-zinc-200 bg-zinc-50 px-3 py-2 text-[12px] leading-5 text-zinc-600">
                  {pwa.manualHint}
                </div>
              )}
            </div>
          )}
        </SettingsCard>
      </SettingsFlatSection>

      {/* 3. 语言与外观 */}
      <SettingsFlatSection
        sectionId="appearance"
        icon={Globe}
        title={t('settings.section.langAppearance.title')}
        description={t('settings.section.langAppearance.desc')}
        highlighted={highlightedSection === 'appearance'}
      >
        <SettingsCard padding="none" className="overflow-hidden divide-y divide-zinc-100">
          <div
            data-testid="settings-language-section"
            data-settings-field="language-region"
            className="flex scroll-mt-4 flex-col gap-2.5 px-4 py-3.5 sm:flex-row sm:items-center sm:justify-between sm:gap-4 md:flex-col md:items-stretch lg:flex-row lg:items-center lg:justify-between lg:gap-4"
          >
            <div className="min-w-0 flex-1">
              <div className="text-[13px] font-medium text-zinc-900">{t('locale.row.title')}</div>
              <div className="mt-0.5 text-[12px] text-zinc-500">
                {localePreference === 'system'
                  ? t('locale.row.descSystem', { resolved: resolvedLocaleLabel })
                  : t('locale.row.descFixed')}
              </div>
            </div>
            <div className="w-full sm:w-[280px] sm:shrink-0 md:w-full md:max-w-[340px] lg:w-[280px] lg:max-w-none lg:shrink-0">
              <LanguageSegmented/>
            </div>
          </div>

          <div
            data-settings-field="appearance-mode"
            className="flex scroll-mt-4 flex-col gap-2.5 px-4 py-3.5 sm:flex-row sm:items-center sm:justify-between sm:gap-4 md:flex-col md:items-stretch lg:flex-row lg:items-center lg:justify-between lg:gap-4"
          >
            <div className="min-w-0 flex-1">
              <div className="text-[13px] font-medium text-zinc-900">{t('settings.general.appearance.modeLabel')}</div>
              <div className="mt-0.5 text-[12px] text-zinc-500">{t('settings.general.appearance.modeDesc')}</div>
            </div>
            <div className="w-full sm:w-[280px] sm:shrink-0 md:w-full md:max-w-[340px] lg:w-[280px] lg:max-w-none lg:shrink-0">
              <ThemeSegmented/>
            </div>
          </div>

          <div className="flex flex-col gap-3 px-4 py-3.5 sm:flex-row sm:items-center sm:justify-between">
            <div className="flex min-w-0 items-center gap-3">
              <div className="flex shrink-0 items-center gap-1 rounded-xl border border-zinc-200 bg-zinc-50 p-1.5" aria-hidden="true">
                <span className="h-4 w-4 rounded-md ring-1 ring-zinc-300/80" style={{ backgroundColor: activeTheme.tokens.bgCanvas }}/>
                <span className="h-4 w-4 rounded-md ring-1 ring-zinc-300/80" style={{ backgroundColor: activeTheme.tokens.bgSidebar }}/>
                <span className="h-4 w-4 rounded-md ring-1 ring-zinc-300/80" style={{ backgroundColor: activeTheme.tokens.accent }}/>
              </div>
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="truncate text-[13px] font-medium text-zinc-900">{localizedActiveTheme.name}</span>
                  <span className="rounded-full border border-zinc-200 bg-zinc-50 px-1.5 py-px text-[10.5px] tabular-nums text-zinc-500">
                    {t('settings.general.appearance.themeCount', { count: themes.length })}
                  </span>
                </div>
                <div className="mt-0.5 text-[12px] leading-[1.45] text-zinc-500">
                  {t('settings.general.appearance.studioDesc')}
                </div>
              </div>
            </div>
            <button
              type="button"
              data-testid="settings-open-theme-studio"
              onClick={onOpenThemeStudio}
              className="ui-press inline-flex h-11 w-full shrink-0 items-center justify-center gap-1.5 whitespace-nowrap rounded-xl border border-zinc-200 bg-white px-3 text-[13px] font-medium text-zinc-700 transition-colors hover:bg-zinc-50 hover:text-zinc-900 sm:h-8 sm:w-auto sm:rounded-lg sm:text-[12px]"
            >
              <Palette size={14} className="text-accent sm:h-[13px] sm:w-[13px]"/>
              <span>{t('settings.general.appearance.openStudio')}</span>
              <ChevronRight size={14} className="text-zinc-400 sm:h-[13px] sm:w-[13px]"/>
            </button>
          </div>
        </SettingsCard>
      </SettingsFlatSection>

      {/* 4. 输入与发送 */}
      <SettingsFlatSection
        sectionId="input"
        testId="settings-input-section"
        icon={CornerDownLeft}
        title={t('settings.general.input.title')}
        description={t('settings.general.input.desc')}
        highlighted={highlightedSection === 'input'}
      >
        <SettingsCard padding="none" className="overflow-hidden divide-y divide-zinc-100">
          <div
            data-testid="settings-editor-mode-row"
            data-settings-field="editor-mode"
            className="flex scroll-mt-4 flex-col gap-2.5 px-4 py-3.5 sm:flex-row sm:items-center sm:justify-between sm:gap-4 md:flex-col md:items-stretch lg:flex-row lg:items-center lg:justify-between lg:gap-4"
          >
            <div className="min-w-0 flex-1">
              <div className="text-[13px] font-medium text-zinc-900">{t('settings.general.input.editorModeLabel')}</div>
              <div className="mt-0.5 text-[12px] text-zinc-500">
                {editorMode === 'plain'
                  ? t('settings.general.input.editorModeDescPlain')
                  : t('settings.general.input.editorModeDescRich')}
              </div>
            </div>
            <div className="w-full sm:w-[280px] sm:shrink-0 md:w-full md:max-w-[340px] lg:w-[280px] lg:max-w-none lg:shrink-0">
              <EditorModeSegmented/>
            </div>
          </div>
          <div
            data-testid="settings-send-shortcut-row"
            data-settings-field="send-shortcut"
            className="flex scroll-mt-4 flex-col gap-2.5 px-4 py-3.5 sm:flex-row sm:items-center sm:justify-between sm:gap-4 md:flex-col md:items-stretch lg:flex-row lg:items-center lg:justify-between lg:gap-4"
          >
            <div className="min-w-0 flex-1">
              <div className="text-[13px] font-medium text-zinc-900">{t('settings.general.input.sendShortcutLabel')}</div>
              <div className="mt-0.5 text-[12px] text-zinc-500">
                {sendShortcut === 'mod-enter'
                  ? t('settings.general.input.sendShortcutDescModEnter', { mod: modKey })
                  : sendShortcut === 'button-only'
                    ? t('settings.general.input.sendShortcutDescButtonOnly')
                    : t('settings.general.input.sendShortcutDescEnter')}
              </div>
            </div>
            <div className="w-full sm:w-[280px] sm:shrink-0 md:w-full md:max-w-[340px] lg:w-[280px] lg:max-w-none lg:shrink-0">
              <SendShortcutSegmented/>
            </div>
          </div>
          <div
            data-testid="settings-custom-context-menu-row"
            data-settings-field="custom-context-menu"
            className="flex scroll-mt-4 items-center justify-between gap-3 px-4 py-3.5"
          >
            <div className="min-w-0 flex-1">
              <div className="text-[13px] font-medium text-zinc-900">{t('settings.general.input.contextMenuLabel')}</div>
              <div className="mt-0.5 text-[12px] text-zinc-500">
                {customContextMenuEnabled
                  ? t('settings.general.input.contextMenuDescOn')
                  : t('settings.general.input.contextMenuDescOff')}
              </div>
            </div>
            <Switch
              size="small"
              className="shrink-0"
              aria-label={t('settings.general.input.contextMenuLabel')}
              checked={customContextMenuEnabled}
              onChange={checked => setCustomContextMenuEnabled(checked)}
            />
          </div>
        </SettingsCard>
      </SettingsFlatSection>

      {/* 5. 工作区与数据工具 */}
      <SettingsFlatSection
        sectionId="tools"
        testId="settings-workspace-tools"
        icon={FolderOpen}
        title={t('settings.general.tools.title')}
        description={t('settings.general.tools.desc')}
        highlighted={highlightedSection === 'tools'}
      >
        <SettingsCard padding="sm">
          <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
            {quickTools.map(tool => {
              const Icon = tool.icon;
              return (
                <button
                  key={tool.id}
                  type="button"
                  data-testid={`settings-tool-${tool.id}`}
                  onClick={() => onQuickAction(tool.id)}
                  className="ui-press group flex min-h-[56px] min-w-0 items-center gap-3 rounded-xl border border-zinc-200/90 bg-white px-3.5 py-3 text-left transition-colors hover:border-zinc-300 hover:bg-zinc-50/80 sm:min-h-0 sm:px-3 sm:py-2.5"
                >
                  <span className="grid h-8 w-8 shrink-0 place-items-center rounded-lg border border-zinc-200/80 bg-zinc-50 text-zinc-600 transition-colors group-hover:text-zinc-900">
                    <Icon size={15}/>
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5">
                      <span className="truncate text-[13px] font-medium text-zinc-900">{tool.title}</span>
                      {tool.badge !== undefined && (
                        <span className="shrink-0 rounded-full border border-zinc-200 bg-zinc-50 px-1.5 py-px text-[10.5px] tabular-nums text-zinc-500">
                          {tool.badge}
                        </span>
                      )}
                    </div>
                    <div className="mt-0.5 truncate text-[11.5px] text-zinc-500">{tool.description}</div>
                  </div>
                  <ChevronRight size={14} className="shrink-0 text-zinc-300 transition-transform group-hover:translate-x-0.5 group-hover:text-zinc-500"/>
                </button>
              );
            })}
          </div>
        </SettingsCard>
      </SettingsFlatSection>
    </div>
  );
}

function SettingsCenterDialogInner({
  initialCategory,
  initialSection,
  initialSubTab,
  initialTab,
  webDenied,
  agents,
  sessions,
  mainSessionId,
  archivedCount,
  outputPluginsEnabledCount,
  outputPluginsTotalCount,
  taskRecoveryMode,
  onClose,
  onNewConversation,
  onOpenSession,
  onOpenMain,
  onAdopt,
  onOpenUsage,
  onOpenArchived,
  onOpenImport,
  onOpenShare
}: SettingsCenterDialogProps) {
  const locale = useLocale();
  const t = useT();
  const L = useBi();
  const queryClient = useQueryClient();
  const dirtyGuard = useContext(SettingsDirtyGuardContext);
  const [localNotifPrefs] = useLocalNotificationPrefs();

  const categories = useMemo(() => getSettingsCategories(locale), [locale]);
  const groups = useMemo(() => getSettingsGroups(locale), [locale]);
  const categoryMap = useMemo(() => getSettingsCategoryMap(locale), [locale]);
  const suggestedTags = useMemo(() => getSuggestedSearchTags(locale), [locale]);

  const initialTarget = resolveInitialNavigationTarget({
    initialCategory,
    initialSection,
    initialSubTab,
    initialTab
  });

  const [category, setCategory] = useState<SettingsCategoryId>(initialTarget.category);
  const [activeDeepLink, setActiveDeepLink] = useState<SettingsDeepLinkTarget | null>(
    initialTarget.section || initialTarget.subTab
      ? {
          category: initialTarget.category,
          ...(initialTarget.section ? { section: initialTarget.section } : {}),
          ...(initialTarget.subTab ? { subTab: initialTarget.subTab } : {}),
          nonce: 1
        }
      : null
  );
  const [highlightedSection, setHighlightedSection] = useState<SettingsSectionId | null>(null);
  const [searchQuery, setSearchQuery] = useState('');
  const [activeResultIdx, setActiveResultIdx] = useState(0);
  const [mobileDirectoryOpen, setMobileDirectoryOpen] = useState(false);
  const [mobileTabsAtEnd, setMobileTabsAtEnd] = useState(false);

  const panelRef = useRef<HTMLDivElement>(null);
  const contentScrollRef = useRef<HTMLDivElement>(null);
  const mobileTabsRef = useRef<HTMLDivElement>(null);
  const scrollingElRef = useRef<HTMLDivElement | null>(null);
  const scrollIdleTimerRef = useRef<number | undefined>(undefined);
  const deepLinkNonceRef = useRef(1);
  const activeFlashElRef = useRef<HTMLElement | null>(null);

  const activeTheme = useActiveTheme();
  const companion = useCompanion();
  const desktopUpdate = useDesktopUpdate();
  const pwa = usePwaInstall();
  const selfUpdateClient = useSelfUpdateClientState();

  // 轻量复用 React Query 缓存以驱动总览体检、场景预设与 12 个侧栏实时状态徽标（不引入高频轮询）
  const updateQuery = useQuery({
    queryKey: SELF_UPDATE_QUERY_KEY,
    queryFn: () => api.selfUpdateStatus(),
    enabled: !webDenied && !desktopUpdate.api,
    retry: false,
    refetchInterval: SELF_UPDATE_REFETCH_INTERVAL_MS,
    refetchOnWindowFocus: false
  });
  const llmQuery = useQuery({
    queryKey: ['llm'],
    queryFn: api.llm,
    enabled: !webDenied,
    retry: false,
    staleTime: 30_000,
    refetchOnWindowFocus: false
  });
  const enginesQuery = useQuery({
    queryKey: ['execution-engines'],
    queryFn: () => api.executionEngines(false),
    enabled: !webDenied,
    retry: false,
    staleTime: 30_000,
    refetchOnWindowFocus: false
  });
  const larkConfigQuery = useQuery({
    queryKey: ['lark-config'],
    queryFn: api.larkConfig,
    enabled: !webDenied,
    retry: false,
    staleTime: 30_000,
    refetchOnWindowFocus: false
  });
  const nodesQuery = useQuery({
    queryKey: ['nodes'],
    queryFn: api.nodes,
    enabled: !webDenied,
    retry: false,
    staleTime: 15_000,
    refetchOnWindowFocus: false
  });
  const larkAvatarStatusQuery = useQuery({
    queryKey: ['lark-avatar-status'],
    queryFn: api.larkAvatarStatus,
    enabled: !webDenied,
    retry: false,
    staleTime: 30_000,
    refetchOnWindowFocus: false
  });
  const larkAvatarConfigQuery = useQuery({
    queryKey: ['lark-avatar-config'],
    queryFn: api.larkAvatarConfig,
    enabled: !webDenied,
    retry: false,
    staleTime: 30_000,
    refetchOnWindowFocus: false
  });
  const larkRegexQuery = useQuery({
    queryKey: ['lark-regex-triggers'],
    queryFn: api.larkRegexTriggers,
    enabled: !webDenied,
    retry: false,
    staleTime: 30_000,
    refetchOnWindowFocus: false
  });
  const larkWatchQuery = useQuery({
    queryKey: ['lark-watch-rules'],
    queryFn: api.larkWatchRules,
    enabled: !webDenied,
    retry: false,
    staleTime: 30_000,
    refetchOnWindowFocus: false
  });
  const notificationsQuery = useQuery({
    queryKey: ['notifications-config'],
    queryFn: api.notificationsConfig,
    enabled: !webDenied,
    retry: false,
    staleTime: 30_000,
    refetchOnWindowFocus: false
  });
  const taskRecoveryQuery = useQuery({
    queryKey: ['task-recovery-config'],
    queryFn: api.taskRecoveryConfig,
    enabled: !webDenied,
    retry: false,
    staleTime: 30_000,
    refetchOnWindowFocus: false
  });
  const sideChatQuery = useQuery({
    queryKey: ['side-chat-config'],
    queryFn: api.sideChatConfig,
    enabled: !webDenied,
    retry: false,
    staleTime: 30_000,
    refetchOnWindowFocus: false
  });
  const schedulesQuery = useQuery({
    queryKey: ['schedules', 'all'],
    queryFn: () => api.schedules(),
    enabled: !webDenied,
    retry: false,
    staleTime: 30_000,
    refetchOnWindowFocus: false
  });

  const updateBadge = desktopUpdate.api
    ? resolveDesktopUpdateBadge(desktopUpdate.state, desktopUpdate.installing)
    : resolveServerUpdateBadge(updateQuery.data, selfUpdateClient);
  const showPwaInstall = !desktopUpdate.api && pwa.visible;

  const healthReport = useMemo(
    () =>
      evaluateSettingsHealth({
        agents,
        agentsLoaded: agents.length > 0 || !webDenied,
        larkConfig: larkConfigQuery.data ?? null,
        larkAvatarConfig: larkAvatarConfigQuery.data ?? null,
        larkAvatarStatus: larkAvatarStatusQuery.data ?? null,
        mainSessionId: mainSessionId ?? null,
        engineOverview: enginesQuery.data ?? null,
        llm: llmQuery.data ?? null,
        notifications: notificationsQuery.data ?? null,
        locale
      }),
    [
      agents,
      webDenied,
      larkConfigQuery.data,
      larkAvatarConfigQuery.data,
      larkAvatarStatusQuery.data,
      mainSessionId,
      enginesQuery.data,
      llmQuery.data,
      notificationsQuery.data,
      locale
    ]
  );

  // 滚轮/触摸滚动时暂时抑制过渡，保持滚动帧率稳定
  useEffect(() => {
    const panel = panelRef.current;
    if (!panel) return;
    const hold = (event: Event) => {
      const target = event.target;
      const el = target instanceof Element ? target.closest('.ui-settings-scroller') : null;
      if (!(el instanceof HTMLDivElement)) return;
      if (scrollingElRef.current && scrollingElRef.current !== el) delete scrollingElRef.current.dataset.scrolling;
      scrollingElRef.current = el;
      if (el.dataset.scrolling === undefined) el.dataset.scrolling = '';
      window.clearTimeout(scrollIdleTimerRef.current);
      scrollIdleTimerRef.current = window.setTimeout(() => {
        delete el.dataset.scrolling;
        if (scrollingElRef.current === el) scrollingElRef.current = null;
      }, 160);
    };
    panel.addEventListener('wheel', hold, { passive: true, capture: true });
    panel.addEventListener('touchmove', hold, { passive: true, capture: true });
    panel.addEventListener('scroll', hold, { passive: true, capture: true });
    return () => {
      panel.removeEventListener('wheel', hold, { capture: true });
      panel.removeEventListener('touchmove', hold, { capture: true });
      panel.removeEventListener('scroll', hold, { capture: true });
      window.clearTimeout(scrollIdleTimerRef.current);
      if (scrollingElRef.current) delete scrollingElRef.current.dataset.scrolling;
    };
  }, []);

  // 同步外部深链切换
  useEffect(() => {
    const next = resolveInitialNavigationTarget({
      initialCategory,
      initialSection,
      initialSubTab,
      initialTab
    });
    setCategory(next.category);
    setSearchQuery('');
    if (next.section || next.subTab) {
      deepLinkNonceRef.current += 1;
      setActiveDeepLink({
        category: next.category,
        ...(next.section ? { section: next.section } : {}),
        ...(next.subTab ? { subTab: next.subTab } : {}),
        nonce: deepLinkNonceRef.current
      });
    } else {
      setActiveDeepLink(null);
    }
  }, [initialCategory, initialSection, initialSubTab, initialTab]);

  // 抗 DeferredMount 与异步折叠区的 600ms MutationObserver DOM 就绪定位与伪元素脉冲高亮
  useEffect(() => {
    if (!activeDeepLink) return;
    const { fieldAnchor, expandAdvancedGroup, section } = activeDeepLink;
    if (!fieldAnchor && !expandAdvancedGroup && !section) return;

    const panel = panelRef.current;
    if (!panel) return;

    let stopped = false;
    let rafId = 0;
    let flashTimer: number | undefined;
    let fallbackTimer: number | undefined;
    let observer: MutationObserver | null = null;

    const clearPreviousFlash = () => {
      if (activeFlashElRef.current) {
        activeFlashElRef.current.removeAttribute('data-settings-flash');
        activeFlashElRef.current.classList.remove('ui-settings-flash');
        activeFlashElRef.current = null;
      }
    };

    const queryExact = (): HTMLElement | null => {
      if (fieldAnchor) {
        const el = panel.querySelector<HTMLElement>(`[data-settings-field="${escapeAttrValue(fieldAnchor)}"]`);
        if (el) return el;
      }
      if (expandAdvancedGroup) {
        const el = panel.querySelector<HTMLElement>(
          `[data-settings-disclosure="${escapeAttrValue(expandAdvancedGroup)}"]`
        );
        if (el) return el;
      }
      return null;
    };

    const querySection = (): HTMLElement | null => {
      if (!section) return null;
      return panel.querySelector<HTMLElement>(`[data-settings-section="${escapeAttrValue(section)}"]`);
    };

    const focusAndFlash = (el: HTMLElement) => {
      if (stopped) return;
      stopped = true;
      observer?.disconnect();
      window.cancelAnimationFrame(rafId);
      if (fallbackTimer !== undefined) window.clearTimeout(fallbackTimer);

      clearPreviousFlash();
      const reducedMotion =
        typeof window !== 'undefined' &&
        window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches;
      el.scrollIntoView?.({
        behavior: reducedMotion ? 'auto' : 'smooth',
        block: 'center'
      });
      el.setAttribute('data-settings-flash', 'true');
      el.classList.add('ui-settings-flash');
      activeFlashElRef.current = el;

      if (section) {
        setHighlightedSection(section);
      }

      flashTimer = window.setTimeout(() => {
        el.removeAttribute('data-settings-flash');
        el.classList.remove('ui-settings-flash');
        if (activeFlashElRef.current === el) activeFlashElRef.current = null;
        if (section) {
          setHighlightedSection(curr => (curr === section ? null : curr));
        }
      }, 1_500);
    };

    const tryLocate = () => {
      if (stopped) return;
      const exact = queryExact();
      if (exact) {
        focusAndFlash(exact);
        return;
      }
      if (!fieldAnchor && !expandAdvancedGroup) {
        const sec = querySection();
        if (sec) focusAndFlash(sec);
      }
    };

    rafId = window.requestAnimationFrame(tryLocate);

    if (typeof MutationObserver !== 'undefined') {
      observer = new MutationObserver(() => {
        if (!stopped) tryLocate();
      });
      observer.observe(panel, { childList: true, subtree: true, attributes: true });
    }

    // 最长等待 600ms（覆盖 DeferredMount 与折叠区展开动画），若精确字段未出现则平滑退化到 section
    fallbackTimer = window.setTimeout(() => {
      if (stopped) return;
      const fallback = queryExact() ?? querySection();
      if (fallback) {
        focusAndFlash(fallback);
      } else {
        stopped = true;
        observer?.disconnect();
      }
    }, 600);

    return () => {
      stopped = true;
      observer?.disconnect();
      window.cancelAnimationFrame(rafId);
      if (fallbackTimer !== undefined) window.clearTimeout(fallbackTimer);
      if (flashTimer !== undefined) window.clearTimeout(flashTimer);
      clearPreviousFlash();
    };
  }, [category, activeDeepLink]);

  // 切换分类且未指定深链锚点时回到顶部
  useEffect(() => {
    if (!activeDeepLink && contentScrollRef.current) {
      contentScrollRef.current.scrollTop = 0;
    }
  }, [category, activeDeepLink]);

  const requestClose = useCallback(() => {
    dirtyGuard.requestProceed(onClose);
  }, [dirtyGuard, onClose]);

  useModalFocusTrap({
    panel: panelRef,
    initial: panelRef,
    dismissible: true,
    onDismiss: () => {
      if (dirtyGuard.isPromptOpen) return;
      if (mobileDirectoryOpen) {
        setMobileDirectoryOpen(false);
        return;
      }
      if (searchQuery.trim()) {
        setSearchQuery('');
        return;
      }
      requestClose();
    }
  });

  const applyDeepLinkNow = useCallback((rawTarget: SettingsDeepLinkTarget) => {
    const target = normalizeSettingsDeepLink(rawTarget);
    deepLinkNonceRef.current += 1;
    const stamped: SettingsDeepLinkTarget = {
      ...target,
      nonce: deepLinkNonceRef.current
    };
    setCategory(target.category);
    setSearchQuery('');
    setMobileDirectoryOpen(false);
    if (
      target.section ||
      target.fieldAnchor ||
      target.subTab ||
      target.step ||
      target.itemId ||
      target.expandAdvancedGroup
    ) {
      setActiveDeepLink(stamped);
    } else {
      setActiveDeepLink(null);
      setHighlightedSection(null);
    }
  }, []);

  const navigateDeep = useCallback(
    (rawTarget: SettingsDeepLinkTarget) => {
      const target = normalizeSettingsDeepLink(rawTarget);
      // 同分类页内跳转/展开折叠区不打断编辑；跨分类跳转走全站脏状态拦截
      if (target.category === category) {
        applyDeepLinkNow(target);
        return;
      }
      dirtyGuard.requestProceed(() => applyDeepLinkNow(target));
    },
    [category, applyDeepLinkNow, dirtyGuard]
  );

  const navigate = useCallback(
    (nextCategory: SettingsCategoryId, nextSection?: SettingsSectionId) => {
      navigateDeep({
        category: nextCategory,
        ...(nextSection ? { section: nextSection } : {})
      });
    },
    [navigateDeep]
  );

  const triggerQuickAction = useCallback(
    (action: SettingsQuickActionId) => {
      dirtyGuard.requestProceed(() => {
        switch (action) {
          case 'usage': onOpenUsage(); break;
          case 'archived': onOpenArchived(); break;
          case 'import': onOpenImport(); break;
          case 'share': onOpenShare(); break;
        }
      });
    },
    [dirtyGuard, onOpenUsage, onOpenArchived, onOpenImport, onOpenShare]
  );

  const handlePresetMutated = useCallback(() => {
    void queryClient.invalidateQueries({ queryKey: ['lark-config'] });
    void queryClient.invalidateQueries({ queryKey: ['lark-avatar-config'] });
    void queryClient.invalidateQueries({ queryKey: ['lark-avatar-status'] });
    void queryClient.invalidateQueries({ queryKey: ['notifications-config'] });
    void queryClient.invalidateQueries({ queryKey: ['task-recovery-config'] });
    void queryClient.invalidateQueries({ queryKey: ['side-chat-config'] });
  }, [queryClient]);

  const searchResults = useMemo(
    () => searchSettingsItems(searchQuery, { showPwaInstall, locale }),
    [searchQuery, showPwaInstall, locale]
  );

  useEffect(() => {
    setActiveResultIdx(0);
  }, [searchQuery]);

  const syncMobileTabsEnd = useCallback(() => {
    const el = mobileTabsRef.current;
    if (!el) return;
    const atEnd = el.scrollWidth <= el.clientWidth + 4 || el.scrollLeft + el.clientWidth >= el.scrollWidth - 4;
    setMobileTabsAtEnd(prev => (prev === atEnd ? prev : atEnd));
  }, []);

  // 移动端切换分类或经由搜索跳转时，自动将当前激活的分类滚入可视区，并在滚到最右端时隐藏右边缘渐隐遮罩
  useEffect(() => {
    const el = mobileTabsRef.current;
    const activeMobileTab = el?.querySelector<HTMLElement>('[aria-selected="true"]');
    activeMobileTab?.scrollIntoView?.({ inline: 'nearest', block: 'nearest' });
    const raf = window.requestAnimationFrame(syncMobileTabsEnd);
    return () => window.cancelAnimationFrame(raf);
  }, [category, syncMobileTabsEnd]);

  useEffect(() => {
    const el = mobileTabsRef.current;
    if (!el) return;
    syncMobileTabsEnd();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(syncMobileTabsEnd);
    observer.observe(el);
    return () => observer.disconnect();
  }, [syncMobileTabsEnd]);

  const handleSelectSearchItem = (item: SettingsSearchItem) => {
    if (item.quickAction) {
      setSearchQuery('');
      triggerQuickAction(item.quickAction);
      return;
    }
    navigateDeep({
      category: item.category,
      ...(item.section ? { section: item.section } : {}),
      ...(item.fieldAnchor ? { fieldAnchor: item.fieldAnchor } : {}),
      ...(item.subTab ? { subTab: item.subTab } : {}),
      ...(item.step ? { step: item.step } : {}),
      ...(item.expandAdvancedGroup ? { expandAdvancedGroup: item.expandAdvancedGroup } : {})
    });
  };

  const handleSearchKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'Escape' && searchQuery.trim()) {
      event.preventDefault();
      event.stopPropagation();
      setSearchQuery('');
      return;
    }
    if (!searchResults.length) return;
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      setActiveResultIdx(idx => (idx + 1) % searchResults.length);
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      setActiveResultIdx(idx => (idx - 1 + searchResults.length) % searchResults.length);
    } else if (event.key === 'Enter') {
      event.preventDefault();
      const target = searchResults[activeResultIdx] ?? searchResults[0];
      if (target) handleSelectSearchItem(target);
    }
  };

  const activeCategoryMeta = categoryMap[category];
  const searching = searchQuery.trim().length > 0;
  const companionAttention = companion.counts.needsUser + companion.counts.planned + companion.pendingDrafts;

  const activeAgentsCount = agents.filter(a => !a.disabled).length;
  const enabledBots = getEnabledLarkBots(larkConfigQuery.data);
  const incompleteBotsCount = (larkConfigQuery.data?.bots ?? []).filter(b => b.listening && !b.setupComplete).length;
  const enabledRegexCount = (larkRegexQuery.data?.rules ?? []).filter(r => r.enabled).length
    + (larkWatchQuery.data?.rules ?? []).filter(r => r.enabled).length;
  const enabledSchedulesCount = (schedulesQuery.data ?? []).filter(s => s.enabled).length;
  const effectiveRecoveryMode = taskRecoveryQuery.data?.config.mode ?? taskRecoveryMode;
  const larkHasHealthWarning = healthReport.issues.some(
    i =>
      i.id === 'CHK-02' ||
      i.id === 'CHK-05' ||
      (i.id === 'CHK-03' && i.secondaryAction?.target?.category === 'lark')
  );
  const avatarHasHealthWarning = healthReport.issues.some(
    i => i.id === 'CHK-03' && i.secondaryAction?.target?.category === 'lark-avatar'
  );

  const formatRecoveryNavBadge = (mode: TaskRecoveryMode) =>
    mode === 'confirm' ? L('确认', 'Confirm') : mode === 'off' ? L('关闭', 'Off') : L('自动', 'Auto');

  const renderCategoryBadge = (id: SettingsCategoryId, active: boolean) => {
    if (id === 'overview') {
      if (healthReport.blockers.length > 0) {
        return (
          <span className="shrink-0 rounded-full bg-red-100 px-1.5 py-px text-[10.5px] font-semibold tabular-nums text-red-700">
            {healthReport.blockers.length}
          </span>
        );
      }
      if (healthReport.warnings.length > 0) {
        return <span className="h-2 w-2 shrink-0 rounded-full bg-amber-500" aria-hidden="true"/>;
      }
      return <Check size={12} className="shrink-0 text-emerald-600" aria-hidden="true"/>;
    }

    if (id === 'general') {
      if (updateBadge === 'available') {
        return <span className="h-2 w-2 shrink-0 rounded-full bg-emerald-500 ui-status-pulse" aria-label={t('settings.menu.updateAvailable')}/>;
      }
      if (updateBadge === 'updating') {
        return <Spinner size={11} label={t('settings.menu.updatingAria')} className="shrink-0 text-zinc-500"/>;
      }
      return null;
    }

    if (id === 'theme-studio') {
      return (
        <span
          aria-hidden="true"
          className="h-2 w-2 shrink-0 rounded-full ring-1 ring-zinc-300"
          style={{ backgroundColor: activeTheme.tokens.accent }}
        />
      );
    }

    if (id === 'models-engines') {
      const engineWarn =
        (enginesQuery.data?.settings.defaultEngine === 'herder' && !enginesQuery.data.herderStatus?.binaryFound) ||
        (llmQuery.data !== undefined && !llmQuery.data.configured);
      if (engineWarn) {
        return <span className="h-2 w-2 shrink-0 rounded-full bg-amber-500" aria-hidden="true"/>;
      }
      if (enginesQuery.data) {
        return (
          <span className="hidden shrink-0 whitespace-nowrap rounded-full border border-zinc-200 bg-zinc-50 px-1.5 py-px text-[10px] font-normal text-zinc-500 lg:inline">
            {enginesQuery.data.settings.defaultEngine === 'herder' ? 'Herdr' : 'Direct'}
          </span>
        );
      }
      return null;
    }

    if (id === 'agents' && agents.length > 0) {
      return (
        <span className={`shrink-0 rounded-full px-1.5 py-px text-[10.5px] font-normal tabular-nums ${
          activeAgentsCount === 0
            ? 'bg-red-100 font-medium text-red-700'
            : active
              ? 'border border-zinc-200 bg-zinc-50 text-zinc-600'
              : 'bg-zinc-200/70 text-zinc-500'
        }`}>
          {activeAgentsCount}/{agents.length}
        </span>
      );
    }

    if (id === 'capabilities' && outputPluginsTotalCount !== undefined && outputPluginsTotalCount > 0) {
      return (
        <span className={`shrink-0 rounded-full px-1.5 py-px text-[10.5px] font-normal tabular-nums ${
          active
            ? 'border border-zinc-200 bg-zinc-50 text-zinc-600'
            : 'bg-zinc-200/70 text-zinc-500'
        }`}>
          {outputPluginsEnabledCount ?? 0}/{outputPluginsTotalCount}
        </span>
      );
    }

    if (id === 'automation') {
      if (companionAttention > 0) {
        return (
          <span className="shrink-0 rounded-full bg-amber-100 px-1.5 py-px text-[10.5px] font-medium tabular-nums text-amber-800">
            {companionAttention}
          </span>
        );
      }
      if (effectiveRecoveryMode) {
        return (
          <span className="hidden shrink-0 whitespace-nowrap rounded-full border border-zinc-200 bg-zinc-50 px-1.5 py-px text-[10px] font-normal text-zinc-500 lg:inline">
            {formatRecoveryNavBadge(effectiveRecoveryMode)}
          </span>
        );
      }
      return null;
    }

    if (id === 'schedules' && enabledSchedulesCount > 0) {
      return (
        <span className={`shrink-0 rounded-full px-1.5 py-px text-[10.5px] font-normal tabular-nums ${
          active ? 'border border-zinc-200 bg-zinc-50 text-zinc-600' : 'bg-zinc-200/70 text-zinc-500'
        }`}>
          {enabledSchedulesCount}
        </span>
      );
    }

    if (id === 'nodes') {
      const summary = summarizeNodeConnections(nodesQuery.data?.nodes ?? [], nodesQuery.data?.self);
      if (!summary.hasAnyFederation) return null;
      if (summary.remote.length > 0) {
        const online = summary.onlineRemoteCount;
        return (
          <span className={`inline-flex shrink-0 items-center gap-1 text-[10.5px] tabular-nums ${online > 0 ? 'text-emerald-700' : 'text-zinc-500'}`}>
            <span className={`h-1.5 w-1.5 rounded-full ${online > 0 ? 'bg-emerald-500' : 'bg-zinc-400'}`} aria-hidden="true"/>
            <span>{online}/{summary.remote.length}</span>
          </span>
        );
      }
      const inboundOnline = summary.onlineInboundControllerCount;
      return (
        <span className={`inline-flex shrink-0 items-center gap-1 text-[10.5px] tabular-nums ${inboundOnline > 0 ? 'text-emerald-700' : 'text-zinc-500'}`}>
          <span className={`h-1.5 w-1.5 rounded-full ${inboundOnline > 0 ? 'bg-emerald-500' : 'bg-zinc-400'}`} aria-hidden="true"/>
          <span>{L(`${inboundOnline}/${summary.inboundControllerCount} 入站`, `${inboundOnline}/${summary.inboundControllerCount} in`)}</span>
        </span>
      );
    }

    if (id === 'lark') {
      if (incompleteBotsCount > 0) {
        return (
          <span className="shrink-0 rounded-full bg-amber-100 px-1.5 py-px text-[10px] font-medium text-amber-800">
            {L('待完善', 'Setup')}
          </span>
        );
      }
      if (larkHasHealthWarning) {
        if (enabledBots.length > 0) {
          return (
            <span className="inline-flex shrink-0 items-center gap-1 text-[10.5px] tabular-nums text-amber-700">
              <span className="h-1.5 w-1.5 rounded-full bg-amber-500" aria-hidden="true"/>
              <span>{enabledBots.length}</span>
            </span>
          );
        }
        return <span className="h-2 w-2 shrink-0 rounded-full bg-amber-500" aria-hidden="true"/>;
      }
      if (enabledBots.length > 0) {
        return (
          <span className="inline-flex shrink-0 items-center gap-1 text-[10.5px] tabular-nums text-emerald-700">
            <span className="h-1.5 w-1.5 rounded-full bg-emerald-500" aria-hidden="true"/>
            <span>{enabledBots.length}</span>
          </span>
        );
      }
      return null;
    }

    if (id === 'lark-avatar') {
      const avatarConn = describeLarkAvatarConnection(larkAvatarStatusQuery.data, locale);
      if (avatarHasHealthWarning || avatarConn.kind === 'unconnected' || avatarConn.kind === 'expired' || avatarConn.kind === 'disabled') {
        return <span className="h-2 w-2 shrink-0 rounded-full bg-amber-500" aria-hidden="true"/>;
      }
      if (avatarConn.kind === 'reconnecting') {
        return <span className="h-2 w-2 shrink-0 animate-pulse rounded-full bg-sky-500" aria-hidden="true"/>;
      }
      if (avatarConn.isLiveConnected) {
        return <span className="h-2 w-2 shrink-0 rounded-full bg-emerald-500" aria-hidden="true"/>;
      }
      return null;
    }

    if (id === 'lark-regex' && enabledRegexCount > 0) {
      return (
        <span className={`shrink-0 rounded-full px-1.5 py-px text-[10.5px] font-normal tabular-nums ${
          active ? 'border border-zinc-200 bg-zinc-50 text-zinc-600' : 'bg-zinc-200/70 text-zinc-500'
        }`}>
          {enabledRegexCount}
        </span>
      );
    }

    if (id === 'notifications' && notificationsQuery.data) {
      const enabled = notificationsQuery.data.config.enabled;
      const muted = enabled && !localNotifPrefs.soundEnabled;
      return (
        <span className="hidden shrink-0 whitespace-nowrap rounded-full border border-zinc-200 bg-zinc-50 px-1.5 py-px text-[10px] font-normal text-zinc-500 lg:inline">
          {!enabled ? L('关', 'Off') : muted ? L('静音', 'Quiet') : L('开', 'On')}
        </span>
      );
    }

    return null;
  };

  const renderFlatScrollPane = (content: ReactNode) => (
    <SettingsScrollPane
      scrollRef={contentScrollRef}
      className="overflow-y-auto overflow-x-hidden overscroll-contain px-4 py-4 pb-[max(1.25rem,env(safe-area-inset-bottom))] sm:px-6 sm:py-5"
    >
      {content}
    </SettingsScrollPane>
  );

  const renderActivePanel = () => {
    if (category === 'overview') {
      return renderFlatScrollPane(
        <SettingsOverviewPanel
          webDenied={webDenied}
          agents={agents}
          {...(mainSessionId ? { mainSessionId } : {})}
          larkConfig={larkConfigQuery.data}
          larkAvatarConfig={larkAvatarConfigQuery.data}
          larkAvatarStatus={larkAvatarStatusQuery.data}
          larkRegexEnabledCount={enabledRegexCount}
          engineOverview={enginesQuery.data}
          llm={llmQuery.data}
          notifications={notificationsQuery.data}
          taskRecovery={taskRecoveryQuery.data?.config}
          sideChat={sideChatQuery.data}
          schedulesEnabledCount={enabledSchedulesCount}
          healthReport={healthReport}
          onNavigateDeep={navigateDeep}
          onAdopt={onAdopt}
          onOpenMain={onOpenMain}
          onPresetMutated={handlePresetMutated}
        />
      );
    }

    if (category === 'general') {
      return renderFlatScrollPane(
        <GeneralFlatPanel
          webDenied={webDenied}
          archivedCount={archivedCount}
          updateBadge={updateBadge}
          highlightedSection={highlightedSection}
          onOpenThemeStudio={() => navigate('theme-studio')}
          onQuickAction={triggerQuickAction}
        />
      );
    }

    if (category === 'theme-studio') {
      return (
        <ThemeStudioDialog
          embedded
          onClose={requestClose}
          onOpenLlmSettings={() => navigateDeep({ category: 'models-engines', section: 'llm', fieldAnchor: 'llm-endpoint-form' })}
        />
      );
    }

    if (category === 'nodes') {
      return renderFlatScrollPane(
        <NodesSettingsPanel
          webDenied={webDenied}
          flat
          {...(onNewConversation ? { onQuickStartNewChat: onNewConversation } : {})}
        />
      );
    }

    if (category === 'models-engines') {
      return renderFlatScrollPane(
        <div className="mx-auto max-w-3xl space-y-6">
          <SettingsFlatSection
            sectionId="llm"
            icon={Plug}
            title={t('settings.section.llm.title')}
            description={t('settings.section.llm.desc')}
            highlighted={highlightedSection === 'llm'}
          >
            <LlmEndpointPanel flat/>
          </SettingsFlatSection>

          <SettingsFlatSection
            sectionId="engines"
            icon={Cpu}
            title={t('settings.section.engines.title')}
            description={t('settings.section.engines.desc')}
            divided
            highlighted={highlightedSection === 'engines'}
          >
            <ExecutionEnginePanel agents={agents} flat/>
          </SettingsFlatSection>
        </div>
      );
    }

    if (category === 'agents') {
      return <AgentsManagePanel embedded onClose={requestClose}/>;
    }

    if (category === 'capabilities') {
      return renderFlatScrollPane(
        <div className="mx-auto max-w-3xl space-y-6">
          <SettingsFlatSection
            sectionId="side-chat"
            icon={MessagesSquare}
            title={t('settings.section.sideChat.title')}
            description={t('settings.section.sideChat.desc')}
            highlighted={highlightedSection === 'side-chat'}
          >
            <SideChatConfigPanel flat/>
          </SettingsFlatSection>

          <SettingsFlatSection
            sectionId="output-plugins"
            icon={Puzzle}
            title={t('settings.section.outputPlugins.title')}
            description={t('settings.section.outputPlugins.desc')}
            divided
            badge={outputPluginsTotalCount !== undefined && outputPluginsTotalCount > 0 ? (
              <SettingsStatusPill tone="neutral" size="xs">
                {outputPluginsEnabledCount ?? 0}/{outputPluginsTotalCount}
              </SettingsStatusPill>
            ) : undefined}
            highlighted={highlightedSection === 'output-plugins'}
          >
            <OutputPluginsCenterPanel flat/>
          </SettingsFlatSection>
        </div>
      );
    }

    if (category === 'automation') {
      return renderFlatScrollPane(
        <div className="mx-auto max-w-3xl space-y-6">
          <SettingsFlatSection
            sectionId="assistant"
            icon={PawPrint}
            title={t('settings.section.assistant.title')}
            description={t('settings.section.assistant.desc')}
            badge={companionAttention > 0 ? (
              <SettingsStatusPill tone="warn" size="xs">
                {companionAttention}
              </SettingsStatusPill>
            ) : undefined}
            highlighted={highlightedSection === 'assistant'}
          >
            <AssistantSettingsDialog
              embedded
              flat
              onClose={requestClose}
              onOpenMain={onOpenMain}
              onAdopt={onAdopt}
              onOpenSession={id => { onClose(); onOpenSession(id); }}
            />
          </SettingsFlatSection>

          <SettingsFlatSection
            sectionId="task-recovery"
            icon={RotateCcw}
            title={t('settings.section.taskRecovery.title')}
            description={t('settings.section.taskRecovery.desc')}
            divided
            highlighted={highlightedSection === 'task-recovery'}
          >
            <TaskRecoverySettingsDialog
              embedded
              flat
              onClose={requestClose}
              onOpenSession={id => { onClose(); onOpenSession(id); }}
            />
          </SettingsFlatSection>
        </div>
      );
    }

    if (category === 'schedules') {
      return (
        <ScheduleDialog
          embedded
          sessions={sessions}
          {...(mainSessionId ? { mainSessionId } : {})}
          onClose={requestClose}
          onOpenSession={onOpenSession}
        />
      );
    }

    if (category === 'lark') {
      return (
        <LarkConfigPanel
          embedded
          agents={agents}
          onClose={requestClose}
          onOpenRegexTriggers={() => navigateDeep({ category: 'lark-regex' })}
        />
      );
    }

    if (category === 'lark-regex') {
      return (
        <LarkRegexTriggerDialog
          embedded
          onClose={requestClose}
          onOpenSession={id => { onClose(); onOpenSession(id); }}
          onOpenLarkSettings={() => navigateDeep({ category: 'lark', step: 2 })}
        />
      );
    }

    if (category === 'lark-avatar') {
      return (
        <div className="min-h-0 flex-1 overflow-hidden">
          <LarkAvatarPanel/>
        </div>
      );
    }

    return (
      <NotificationSettingsDialog
        embedded
        flat
        onClose={requestClose}
        onOpenLarkSettings={() => navigateDeep({ category: 'lark', step: 1 })}
      />
    );
  };

  return (
    <SettingsDeepLinkProvider
      activeCategory={category}
      deepLink={activeDeepLink}
      navigateDeep={navigateDeep}
      onAdopt={onAdopt}
      onOpenMain={onOpenMain}
      onCloseSettings={requestClose}
      onOpenSession={id => { onClose(); onOpenSession(id); }}
    >
      <div
        className="ui-overlay ui-overlay-sheet fixed inset-0 z-[60] grid place-items-center bg-scrim/35 p-0 md:p-4"
        onMouseDown={event => { if (event.currentTarget === event.target) requestClose(); }}
      >
        {/* 投影放在不裁剪的外层，入退场动画（ui-dialog）也挂在这一层。
            max-sm:bg-white 与面板同色，桌面外层保持透明只承载投影与独立绘制边界。 */}
        <div className="ui-dialog flex h-[100dvh] w-full min-w-0 rounded-none shadow-[0_28px_90px_rgba(0,0,0,.28)] [contain:paint] [transform:translateZ(0)] max-sm:bg-white md:h-[min(820px,calc(100dvh-2rem))] md:w-[min(1160px,calc(100vw-2rem))] md:rounded-2xl">
          <div
            ref={panelRef}
            tabIndex={-1}
            role="dialog"
            aria-modal="true"
            aria-labelledby="settings-center-title"
            data-testid="settings-center-dialog"
            className="flex h-full w-full max-w-none flex-col overflow-hidden rounded-none border-0 border-zinc-200 bg-white text-zinc-900 outline-none md:flex-row md:rounded-2xl md:border"
          >
            {/* ==================== 桌面 / 平板横屏：左侧 5 组 12 分类单层扁平导航栏 ==================== */}
            <aside
              aria-label={L('设置导航', 'Settings Navigation')}
              className="hidden w-[228px] shrink-0 flex-col border-r border-zinc-200/80 bg-rail md:flex lg:w-[268px]"
            >
              <div className="flex items-center gap-2.5 px-4 pb-2.5 pt-3.5">
                <span className="grid h-8 w-8 shrink-0 place-items-center rounded-xl bg-accent-soft text-accent ring-1 ring-inset ring-zinc-200/70">
                  <Settings size={16}/>
                </span>
                <div className="min-w-0">
                  <h2 id="settings-center-title" className="truncate text-[15px] font-semibold tracking-[-.01em] text-zinc-900">
                    {t('settings.center.title')}
                  </h2>
                  <p className="truncate text-[11px] text-zinc-500">{t('settings.center.subtitle')}</p>
                </div>
              </div>

              {/* 顶部配置项级全局搜索 */}
              <div className="px-3 pb-2.5">
                <div className="ui-field-within relative flex h-8 items-center rounded-lg border border-zinc-200/90 bg-white px-2.5">
                  <Search size={13} className="shrink-0 text-zinc-400"/>
                  <input
                    type="text"
                    data-testid="settings-search-input"
                    value={searchQuery}
                    onChange={event => setSearchQuery(event.target.value)}
                    onKeyDown={handleSearchKeyDown}
                    placeholder={t('settings.center.searchPlaceholder')}
                    aria-label={t('settings.center.searchAria')}
                    className="min-w-0 flex-1 bg-transparent pl-2 pr-1 text-[12px] text-zinc-900 placeholder:text-zinc-400"
                  />
                  {searchQuery && (
                    <HoverTooltip content={t('settings.center.clearSearchAria')}>
                      <button
                        type="button"
                        aria-label={t('settings.center.clearSearchAria')}
                        onClick={() => setSearchQuery('')}
                        className="grid h-5 w-5 shrink-0 place-items-center rounded text-zinc-400 hover:bg-zinc-100 hover:text-zinc-700"
                      >
                        <X size={11}/>
                      </button>
                    </HoverTooltip>
                  )}
                </div>
              </div>

              {/* 5 组 12 分类单层平级导航 */}
              <nav
                role="tablist"
                aria-label={t('settings.center.navAria')}
                aria-orientation="vertical"
                className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-2.5 pb-3"
              >
                {groups.map((group, groupIdx) => (
                  <div key={group.id} className={groupIdx > 0 ? 'mt-3' : 'mt-0.5'} data-testid={`settings-nav-group-${group.id}`}>
                    <div className="px-2.5 pb-1 text-[10.5px] font-semibold tracking-[.04em] text-zinc-400">
                      {group.label}
                    </div>
                    <div className="space-y-0.5">
                      {group.categories.map(cat => {
                        const Icon = CATEGORY_ICON[cat.id];
                        const active = !searching && category === cat.id;
                        return (
                          <button
                            key={cat.id}
                            type="button"
                            role="tab"
                            aria-selected={active}
                            data-testid={`settings-nav-${cat.id}`}
                            onClick={() => navigate(cat.id)}
                            className={`ui-press relative flex h-8 w-full min-w-0 items-center gap-2 rounded-lg px-2.5 text-left text-[12.5px] transition-colors ${
                              active
                                ? 'bg-white font-semibold text-zinc-900 shadow-[0_1px_2px_rgba(0,0,0,.05)] ring-1 ring-zinc-200/90'
                                : 'font-medium text-zinc-600 hover:bg-white/70 hover:text-zinc-900'
                            }`}
                          >
                            {active && (
                              <span
                                aria-hidden="true"
                                className="absolute left-1 top-1/2 h-3.5 w-[2.5px] -translate-y-1/2 rounded-full bg-accent"
                              />
                            )}
                            <Icon size={14} className={`shrink-0 ${active ? 'text-accent' : 'text-zinc-400'}`}/>
                            <span className="min-w-0 flex-1 truncate">{cat.label}</span>
                            {renderCategoryBadge(cat.id, active)}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                ))}
              </nav>

              {/* 侧栏底部快捷工具 */}
              <div className="mt-auto border-t border-zinc-200/75 px-3 py-2.5">
                <div className="grid grid-cols-2 gap-1.5">
                  <HoverTooltip content={t('settings.center.footer.usageTooltip')} side="top">
                    <button
                      type="button"
                      data-testid="settings-footer-usage"
                      onClick={() => triggerQuickAction('usage')}
                      className="ui-press flex h-8 min-w-0 items-center justify-center gap-1.5 rounded-lg border border-zinc-200/80 bg-white px-2 text-[11.5px] font-medium text-zinc-600 transition-colors hover:bg-zinc-50 hover:text-zinc-900"
                    >
                      <BarChart3 size={13} className="shrink-0 text-zinc-400"/>
                      <span className="truncate">{t('settings.center.footer.usage')}</span>
                    </button>
                  </HoverTooltip>
                  <HoverTooltip content={archivedCount > 0 ? t('settings.center.footer.archivedTooltip', { count: archivedCount }) : L('归档会话（查看或找回已归档对话）', 'Archived Sessions (Browse or restore archived chats)')} side="top">
                    <button
                      type="button"
                      data-testid="settings-footer-archived"
                      onClick={() => triggerQuickAction('archived')}
                      className="ui-press flex h-8 min-w-0 items-center justify-center gap-1.5 rounded-lg border border-zinc-200/80 bg-white px-2 text-[11.5px] font-medium text-zinc-600 transition-colors hover:bg-zinc-50 hover:text-zinc-900"
                    >
                      <Archive size={13} className="shrink-0 text-zinc-400"/>
                      <span className="truncate">{t('settings.center.footer.archived')}</span>
                      {archivedCount > 0 && (
                        <span className="shrink-0 text-[10.5px] tabular-nums text-zinc-400">{archivedCount}</span>
                      )}
                    </button>
                  </HoverTooltip>
                </div>
              </div>
            </aside>

            {/* ==================== 移动端：顶部标题 + 搜索 + 分组目录抽屉入口 + 单层横向分类栏 ==================== */}
            <div className="flex shrink-0 flex-col border-b border-zinc-200/80 bg-rail md:hidden">
              <div className="flex min-h-[50px] items-center justify-between gap-2 px-3 py-1">
                <div className="flex min-w-0 items-center gap-2">
                  <span className="grid h-8 w-8 shrink-0 place-items-center rounded-xl bg-accent-soft text-accent">
                    <Settings size={15}/>
                  </span>
                  <div className="min-w-0">
                    <h2 className="truncate text-[15px] font-semibold leading-tight text-zinc-900">{t('settings.center.title')}</h2>
                    {!searching && (
                      <p className="truncate text-[11px] leading-tight text-zinc-500">{activeCategoryMeta.label}</p>
                    )}
                  </div>
                </div>
                <HoverTooltip content={L('关闭设置中心（Esc）', 'Close Settings Center (Esc)')} side="bottom" align="end" hoverOnly>
                  <button
                    type="button"
                    onClick={requestClose}
                    data-testid="settings-mobile-close"
                    aria-label={t('settings.center.closeAria')}
                    className="ui-press grid h-11 w-11 shrink-0 place-items-center rounded-xl text-zinc-500 touch-manipulation hover:bg-zinc-100 hover:text-zinc-900"
                  >
                    <X size={18}/>
                  </button>
                </HoverTooltip>
              </div>

              <div className="flex items-center gap-2 px-3 pb-2">
                <div className="ui-field-within relative flex h-11 min-w-0 flex-1 items-center rounded-xl border border-zinc-200 bg-white px-3">
                  <Search size={15} className="shrink-0 text-zinc-400"/>
                  <input
                    type="text"
                    data-testid="settings-search-input-mobile"
                    value={searchQuery}
                    onChange={event => setSearchQuery(event.target.value)}
                    onKeyDown={handleSearchKeyDown}
                    placeholder={t('settings.center.searchMobilePlaceholder')}
                    aria-label={t('settings.center.searchAria')}
                    className="min-w-0 flex-1 bg-transparent pl-2 pr-1 text-[16px] text-zinc-900 placeholder:text-zinc-400"
                  />
                  {searchQuery && (
                    <HoverTooltip content={t('settings.center.clearSearchAria')} side="bottom">
                      <button
                        type="button"
                        aria-label={t('settings.center.clearSearchAria')}
                        onClick={() => setSearchQuery('')}
                        className="grid h-9 w-9 shrink-0 place-items-center rounded-lg text-zinc-400 hover:bg-zinc-100 hover:text-zinc-700"
                      >
                        <X size={15}/>
                      </button>
                    </HoverTooltip>
                  )}
                </div>
                <button
                  type="button"
                  data-testid="settings-mobile-directory-trigger"
                  aria-expanded={mobileDirectoryOpen}
                  aria-label={L('浏览全部分类', 'Browse all categories')}
                  onClick={() => setMobileDirectoryOpen(open => !open)}
                  className={`ui-press inline-flex h-11 shrink-0 items-center gap-1.5 rounded-xl border px-3 text-[13px] font-medium transition-colors touch-manipulation ${
                    mobileDirectoryOpen
                      ? 'border-accent bg-accent text-accent-fg shadow-sm'
                      : 'border-zinc-200 bg-white text-zinc-700 hover:bg-zinc-50'
                  }`}
                >
                  <LayoutGrid size={15} className="shrink-0"/>
                  <span>{L('全部', 'All')}</span>
                </button>
              </div>

              <div
                ref={mobileTabsRef}
                role="tablist"
                aria-label={t('settings.center.navAria')}
                onScroll={syncMobileTabsEnd}
                className={`${mobileTabsAtEnd ? '' : 'composer-toolbar-scroll '}flex min-w-0 max-w-full items-center gap-1.5 overflow-x-auto px-3 pb-2.5 pr-8 no-scrollbar`}
              >
                {categories.map(cat => {
                  const Icon = CATEGORY_ICON[cat.id];
                  const active = !searching && category === cat.id;
                  return (
                    <button
                      key={cat.id}
                      type="button"
                      role="tab"
                      aria-selected={active}
                      data-testid={`settings-mobile-nav-${cat.id}`}
                      onClick={() => navigate(cat.id)}
                      className={`ui-press flex h-11 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-xl px-3 text-[13px] transition-colors touch-manipulation ${
                        active
                          ? 'bg-accent font-medium text-accent-fg shadow-sm'
                          : 'border border-zinc-200/80 bg-white text-zinc-700'
                      }`}
                    >
                      <Icon size={14} className="shrink-0"/>
                      <span>{cat.mobileLabel}</span>
                      {renderCategoryBadge(cat.id, active)}
                    </button>
                  );
                })}
              </div>
            </div>

            {/* 移动端全部分类分组抽屉 */}
            {mobileDirectoryOpen && (
              <div
                data-testid="settings-mobile-directory-overlay"
                onClick={event => { if (event.target === event.currentTarget) setMobileDirectoryOpen(false); }}
                className="fixed inset-0 z-[65] flex flex-col justify-end bg-scrim/40 md:hidden"
              >
                <div
                  role="dialog"
                  aria-modal="true"
                  aria-label={L('全部设置分类', 'All Settings Categories')}
                  data-testid="settings-mobile-directory-sheet"
                  className="ui-bottom-sheet flex max-h-[82dvh] w-full flex-col overflow-hidden rounded-t-[20px] border-t border-zinc-200 bg-white pb-[max(0.75rem,env(safe-area-inset-bottom))] shadow-[0_-16px_48px_rgba(0,0,0,0.2)]"
                >
                  <div className="flex shrink-0 justify-center pb-1 pt-2.5" aria-hidden="true">
                    <span className="h-1 w-9 rounded-full bg-zinc-300/90"/>
                  </div>
                  <div className="flex shrink-0 items-center justify-between border-b border-zinc-100 px-4 py-2">
                    <span className="text-[15px] font-semibold text-zinc-900">{L('全部设置分类', 'All Settings')}</span>
                    <button
                      type="button"
                      aria-label={L('关闭分类菜单', 'Close category menu')}
                      onClick={() => setMobileDirectoryOpen(false)}
                      className="grid h-11 w-11 place-items-center rounded-xl text-zinc-500 hover:bg-zinc-100 hover:text-zinc-900"
                    >
                      <X size={18}/>
                    </button>
                  </div>
                  <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 py-3">
                    {groups.map((group, groupIdx) => (
                      <div key={group.id} className={groupIdx > 0 ? 'mt-4' : ''}>
                        <div className="px-1 pb-1.5 text-[11px] font-semibold tracking-[.04em] text-zinc-400">
                          {group.label}
                        </div>
                        <div className="space-y-1.5">
                          {group.categories.map(cat => {
                            const Icon = CATEGORY_ICON[cat.id];
                            const active = !searching && category === cat.id;
                            return (
                              <button
                                key={cat.id}
                                type="button"
                                data-testid={`settings-mobile-dir-${cat.id}`}
                                onClick={() => navigate(cat.id)}
                                className={`ui-press flex min-h-[52px] w-full items-center gap-3 rounded-xl border px-3 py-2.5 text-left transition-colors ${
                                  active
                                    ? 'border-accent/50 bg-accent-soft/50 text-zinc-900'
                                    : 'border-zinc-200/80 bg-white text-zinc-700 active:bg-zinc-50'
                                }`}
                              >
                                <span className={`grid h-9 w-9 shrink-0 place-items-center rounded-xl border ${
                                  active ? 'border-accent/30 bg-white text-accent' : 'border-zinc-200/80 bg-zinc-50 text-zinc-500'
                                }`}>
                                  <Icon size={16}/>
                                </span>
                                <div className="min-w-0 flex-1">
                                  <div className="flex items-center gap-1.5">
                                    <span className="truncate text-[14px] font-medium text-zinc-900">{cat.label}</span>
                                    {renderCategoryBadge(cat.id, active)}
                                  </div>
                                  <p className="mt-0.5 truncate text-[12px] text-zinc-500">{cat.description}</p>
                                </div>
                                <ChevronRight size={15} className="shrink-0 text-zinc-400"/>
                              </button>
                            );
                          })}
                        </div>
                      </div>
                    ))}
                    <div className="mt-4 grid grid-cols-2 gap-2 border-t border-zinc-100 pt-3">
                      <button
                        type="button"
                        onClick={() => { setMobileDirectoryOpen(false); triggerQuickAction('usage'); }}
                        className="ui-press flex h-11 min-w-0 items-center justify-center gap-1.5 rounded-xl border border-zinc-200 bg-zinc-50 px-3 text-[13px] font-medium text-zinc-700 active:bg-zinc-100"
                      >
                        <BarChart3 size={15} className="shrink-0 text-zinc-500"/>
                        <span className="truncate">{t('settings.center.footer.usage')}</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => { setMobileDirectoryOpen(false); triggerQuickAction('archived'); }}
                        className="ui-press flex h-11 min-w-0 items-center justify-center gap-1.5 rounded-xl border border-zinc-200 bg-zinc-50 px-3 text-[13px] font-medium text-zinc-700 active:bg-zinc-100"
                      >
                        <Archive size={15} className="shrink-0 text-zinc-500"/>
                        <span className="truncate">{t('settings.center.footer.archived')}</span>
                        {archivedCount > 0 && <span className="text-[11.5px] tabular-nums text-zinc-400">{archivedCount}</span>}
                      </button>
                    </div>
                  </div>
                </div>
              </div>
            )}

            {/* ==================== 右侧内容区（无二级 Tab 条，平铺 + 渐进式披露） ==================== */}
            <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-white">
              {/* 桌面 / 平板横屏内容顶栏 */}
              <header className="hidden shrink-0 items-center justify-between gap-3 border-b border-zinc-100 px-5 py-3 md:flex">
                <div className="min-w-0 flex-1">
                  {searching ? (
                    <>
                      <h3 className="truncate text-[15px] font-semibold text-zinc-900">
                        {L(`搜索结果：${searchQuery.trim()}`, `Search Results: ${searchQuery.trim()}`)}
                      </h3>
                      <p className="mt-0.5 truncate text-[12px] text-zinc-500">
                        {L(
                          `找到 ${searchResults.length} 项匹配设置，回车或点击直达并自动展开对应高级区`,
                          `Found ${searchResults.length} matching setting(s) — click or press Enter to jump and expand`
                        )}
                      </p>
                    </>
                  ) : (
                    <>
                      <div className="flex items-center gap-2">
                        <h3 className="truncate text-[15px] font-semibold text-zinc-900">
                          {activeCategoryMeta.label}
                        </h3>
                        {dirtyGuard.hasDirty && (
                          <SettingsStatusPill tone="warn" dot size="xs">
                            {L('有未保存改动', 'Unsaved edits')}
                          </SettingsStatusPill>
                        )}
                      </div>
                      <p className="mt-0.5 truncate text-[12px] text-zinc-500">
                        {activeCategoryMeta.description}
                      </p>
                    </>
                  )}
                </div>
                <HoverTooltip content={L('关闭设置中心（Esc）', 'Close Settings Center (Esc)')} hoverOnly>
                  <button
                    type="button"
                    onClick={requestClose}
                    aria-label={t('settings.center.closeAria')}
                    className="ui-press grid h-8 w-8 shrink-0 place-items-center rounded-lg text-zinc-400 transition-colors hover:bg-zinc-100 hover:text-zinc-900"
                  >
                    <X size={16}/>
                  </button>
                </HoverTooltip>
              </header>

              {/* 主面板区域：配置项级搜索结果 OR 单层分类内容 */}
              {searching ? (
                <SettingsScrollPane
                  className="ui-view-fade overflow-y-auto overflow-x-hidden overscroll-contain px-4 py-4 pb-[max(1.25rem,env(safe-area-inset-bottom))] sm:px-6"
                >
                  <div data-testid="settings-search-results">
                    <div className="mx-auto max-w-2xl">
                      <div className="mb-3 flex items-center justify-between gap-2 md:hidden">
                        <span className="text-[12px] font-medium text-zinc-500">
                          {L(`找到 ${searchResults.length} 项匹配设置`, `Found ${searchResults.length} matching setting(s)`)}
                        </span>
                        <button
                          type="button"
                          onClick={() => setSearchQuery('')}
                          className="text-[12px] font-medium text-accent hover:underline"
                        >
                          {t('settings.center.clearSearchAria')}
                        </button>
                      </div>
                      {searchResults.length > 0 ? (
                        <div className="space-y-2">
                          {searchResults.map((item, idx) => {
                            const Icon = searchItemIcon(item);
                            const highlighted = idx === activeResultIdx;
                            return (
                              <button
                                key={item.id}
                                type="button"
                                data-testid={`settings-search-result-${item.id}`}
                                onMouseEnter={() => setActiveResultIdx(idx)}
                                onClick={() => handleSelectSearchItem(item)}
                                className={`ui-press flex w-full min-w-0 items-center gap-3 rounded-xl border px-3.5 py-3 text-left transition-colors ${
                                  highlighted
                                    ? 'border-accent/60 bg-accent-soft/45 ring-1 ring-accent/25'
                                    : 'border-zinc-200 bg-white hover:border-zinc-300 hover:bg-zinc-50/80'
                                }`}
                              >
                                <span className={`grid h-9 w-9 shrink-0 place-items-center rounded-xl border ${
                                  highlighted
                                    ? 'border-accent/30 bg-white text-accent'
                                    : 'border-zinc-200/80 bg-zinc-50 text-zinc-600'
                                }`}>
                                  <Icon size={16}/>
                                </span>
                                <div className="min-w-0 flex-1">
                                  <div className="flex flex-wrap items-center gap-1.5">
                                    <span className="truncate text-[13.5px] font-semibold text-zinc-900">{item.title}</span>
                                    {item.inAdvanced && (
                                      <SettingsStatusPill tone="accent" size="xs">
                                        {t('settings.center.searchAdvancedBadge')}
                                      </SettingsStatusPill>
                                    )}
                                  </div>
                                  <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-[11px] text-zinc-400">
                                    <span className="truncate">{item.breadcrumb}</span>
                                  </div>
                                  <p className="mt-0.5 truncate text-[12px] text-zinc-500">{item.description}</p>
                                </div>
                                <ArrowRight size={14} className={`shrink-0 transition-transform ${highlighted ? 'translate-x-0.5 text-accent' : 'text-zinc-400'}`}/>
                              </button>
                            );
                          })}
                        </div>
                      ) : (
                        <div className="flex flex-col items-center justify-center rounded-2xl border border-dashed border-zinc-200 bg-zinc-50/50 px-6 py-12 text-center">
                          <span className="grid h-11 w-11 place-items-center rounded-2xl bg-zinc-100 text-zinc-400">
                            <Search size={18}/>
                          </span>
                          <div className="mt-3 text-[13.5px] font-semibold text-zinc-800">{t('settings.center.searchEmptyTitle', { query: searchQuery.trim() })}</div>
                          <p className="mt-1 max-w-sm text-[12px] leading-5 text-zinc-500">
                            {t('settings.center.searchEmptyHint')}
                          </p>
                          <div className="mt-4 flex flex-wrap justify-center gap-1.5">
                            {suggestedTags.map(tag => (
                              <button
                                key={tag}
                                type="button"
                                onClick={() => setSearchQuery(tag)}
                                className="ui-press rounded-full border border-zinc-200 bg-white px-2.5 py-1 text-[11.5px] font-medium text-zinc-600 hover:border-zinc-300 hover:bg-zinc-50 hover:text-zinc-900"
                              >
                                {tag}
                              </button>
                            ))}
                          </div>
                        </div>
                      )}
                    </div>
                  </div>
                </SettingsScrollPane>
              ) : (
                <div key={category} className="ui-view-fade flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
                  <SectionErrorBoundary scope={`settings:${category}`} resetKey={category}>
                    {renderActivePanel()}
                  </SectionErrorBoundary>
                </div>
              )}
            </div>
          </div>
        </div>
      </div>
    </SettingsDeepLinkProvider>
  );
}

/**
 * AgentDock 统一配置中心（5 组 12 分类 · 总览体检 · 配置项级深链搜索 · 全站脏状态拦截）：
 * - 零二级 Tab 嵌套，支持一键进入「总览与体检」查看前置依赖与安全可逆预设；
 * - 全站共享 SettingsDeepLinkContext 与 SettingsDirtyGuardContext；
 * - 抗 DeferredMount 的 600ms MutationObserver 锚点定位与合规伪元素脉冲高亮。
 */
export function SettingsCenterDialog(props: SettingsCenterDialogProps) {
  return (
    <SettingsDirtyGuardProvider>
      <SettingsCenterDialogInner {...props}/>
    </SettingsDirtyGuardProvider>
  );
}
