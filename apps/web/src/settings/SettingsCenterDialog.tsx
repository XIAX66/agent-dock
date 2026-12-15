import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ComponentType, type KeyboardEvent as ReactKeyboardEvent, type ReactNode, type RefObject } from 'react';
import { useQuery } from '@tanstack/react-query';
import { localizeThemeDisplay } from '@agent-dock/agent-dock-shared';
import {
  AlarmClock,
  Archive,
  ArrowRight,
  BarChart3,
  Bell,
  Bot,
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
  Settings,
  SlidersHorizontal,
  Smartphone,
  Sparkles,
  UserRound,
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
import { LarkAvatarPanel } from '../LarkAvatarPanel';
import { LarkConfigPanel } from '../LarkConfigPanel';
import { LarkIcon } from '../LarkIcon';
import { LarkRegexTriggerDialog } from '../LarkRegexTriggerDialog';
import { LlmEndpointPanel } from '../LlmEndpointPanel';
import { Spinner } from '../Loaders';
import { NotificationSettingsDialog } from '../NotificationSettingsDialog';
import { OutputPluginsCenterPanel } from '../output-plugins/OutputPluginsCenterPanel';
import { ScheduleDialog } from '../ScheduleDialog';
import { SelfUpdateNotice } from '../SelfUpdateNotice';
import { EditorModeSegmented } from '../EditorModeSegmented';
import { SendShortcutSegmented } from '../SendShortcutSegmented';
import { useComposerEditorMode, useComposerSendShortcut } from '../composer-prefs';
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
  getSettingsCategories,
  getSettingsCategoryMap,
  getSettingsGroups,
  getSuggestedSearchTags,
  normalizeSettingsTarget,
  searchSettingsItems,
  type LegacySettingsCategoryId,
  type SettingsCategoryId,
  type SettingsQuickActionId,
  type SettingsSearchItem,
  type SettingsSectionId,
  type SettingsSubTab
} from './settings-registry';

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
  general: SlidersHorizontal,
  'theme-studio': Palette,
  'models-engines': Cpu,
  agents: Bot,
  capabilities: Puzzle,
  automation: PawPrint,
  schedules: AlarmClock,
  lark: LarkIcon,
  'lark-regex': Regex,
  'lark-avatar': UserRound,
  notifications: Bell
};

function searchItemIcon(item: SettingsSearchItem): SettingsIconComponent {
  switch (item.id) {
    case 'language-region': return Globe;
    case 'appearance-mode': return SlidersHorizontal;
    case 'theme-studio': return Palette;
    case 'autostart':
    case 'keep-awake': return Power;
    case 'pwa-install': return MonitorDown;
    case 'version-update': return Sparkles;
    case 'usage-dashboard': return BarChart3;
    case 'archived-sessions': return Archive;
    case 'import-session': return FolderOpen;
    case 'share-mobile': return Smartphone;
    case 'llm-endpoint': return Plug;
    case 'agents-manage': return Bot;
    case 'execution-engines': return Cpu;
    case 'side-chat': return MessagesSquare;
    case 'output-plugins': return Puzzle;
    case 'schedules': return AlarmClock;
    case 'assistant': return PawPrint;
    case 'task-recovery': return RotateCcw;
    case 'lark-bots': return LarkIcon;
    case 'lark-regex': return Regex;
    case 'lark-avatar': return UserRound;
    case 'notifications': return Bell;
    default: return Settings;
  }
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

/** 统一平铺区块外壳：精致小节标题、轻量图标、状态徽标与锚点高亮。 */
function SettingsFlatSection({
  sectionId,
  title,
  description,
  icon: Icon,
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
      className={`scroll-mt-4 ${divided ? 'border-t border-zinc-200/75 pt-6' : ''}`}
    >
      <div className="mb-2.5 flex items-start justify-between gap-2 px-0.5">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            {Icon && <Icon size={14} className="shrink-0 text-accent"/>}
            <h4 className="text-[13.5px] font-semibold tracking-[-.01em] text-zinc-900">{title}</h4>
            {badge}
          </div>
          {description && (
            <p className="mt-0.5 text-[12px] leading-[1.45] text-zinc-500">{description}</p>
          )}
        </div>
      </div>
      <div
        className={`rounded-2xl transition-shadow duration-300 ${
          highlighted ? 'ring-2 ring-accent/35 ring-offset-2 ring-offset-white' : ''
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
    <span className="inline-flex items-center gap-1 rounded-full border border-emerald-200 bg-emerald-50 px-2 py-0.5 text-[10.5px] font-medium text-emerald-700">
      <span className="h-1.5 w-1.5 rounded-full bg-emerald-500 ui-status-pulse"/>
      {t('settings.menu.updateAvailable')}
    </span>
  ) : updateBadge === 'updating' ? (
    <span className="inline-flex items-center gap-1 rounded-full border border-zinc-200 bg-zinc-50 px-2 py-0.5 text-[10.5px] font-medium text-zinc-600">
      <Spinner size={10} label={t('settings.menu.updatingAria')} className="text-zinc-500"/>
      {t('settings.menu.updating')}
    </span>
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
          <div className="overflow-hidden rounded-2xl border border-zinc-200 bg-white">
            <div className="divide-y divide-zinc-100 px-4 py-1 text-[12px] text-zinc-700">
              <AutostartToggle enabled={!webDenied}/>
              <KeepAwakeToggle enabled={!webDenied}/>
            </div>
          </div>
        </SettingsFlatSection>
      )}

      {/* 2. 版本与更新 + 应用安装（首屏直见，不再深藏） */}
      <SettingsFlatSection
        sectionId="app"
        testId="settings-app-version-section"
        icon={Sparkles}
        title={t('settings.general.app.title')}
        description={t('settings.general.app.desc')}
        badge={versionBadge}
        highlighted={highlightedSection === 'app'}
      >
        <div className="overflow-hidden rounded-2xl border border-zinc-200 bg-white divide-y divide-zinc-100">
          <div className="px-4 py-3 text-[12px] text-zinc-500 empty:hidden">
            <SelfUpdateNotice enabled={!webDenied}/>
          </div>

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
        </div>
      </SettingsFlatSection>

      {/* 3. 语言与外观（合并语言、深浅模式与主题工坊快捷入口为一张紧凑卡片） */}
      <SettingsFlatSection
        sectionId="appearance"
        icon={Globe}
        title={t('settings.section.langAppearance.title')}
        description={t('settings.section.langAppearance.desc')}
        highlighted={highlightedSection === 'appearance'}
      >
        <div className="overflow-hidden rounded-2xl border border-zinc-200 bg-white divide-y divide-zinc-100">
          <div
            data-testid="settings-language-section"
            className="flex flex-col gap-2.5 px-4 py-3.5 sm:flex-row sm:items-center sm:justify-between"
          >
            <div className="min-w-0">
              <div className="text-[13px] font-medium text-zinc-900">{t('locale.row.title')}</div>
              <div className="mt-0.5 text-[12px] text-zinc-500">
                {localePreference === 'system'
                  ? t('locale.row.descSystem', { resolved: resolvedLocaleLabel })
                  : t('locale.row.descFixed')}
              </div>
            </div>
            <div className="w-full sm:w-[244px] sm:shrink-0">
              <LanguageSegmented/>
            </div>
          </div>

          <div className="flex flex-col gap-2.5 px-4 py-3.5 sm:flex-row sm:items-center sm:justify-between">
            <div className="min-w-0">
              <div className="text-[13px] font-medium text-zinc-900">{t('settings.general.appearance.modeLabel')}</div>
              <div className="mt-0.5 text-[12px] text-zinc-500">{t('settings.general.appearance.modeDesc')}</div>
            </div>
            <div className="w-full sm:w-[244px] sm:shrink-0">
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
        </div>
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
        <div className="overflow-hidden rounded-2xl border border-zinc-200 bg-white divide-y divide-zinc-100">
          <div
            data-testid="settings-editor-mode-row"
            className="flex flex-col gap-2.5 px-4 py-3.5 sm:flex-row sm:items-center sm:justify-between"
          >
            <div className="min-w-0">
              <div className="text-[13px] font-medium text-zinc-900">{t('settings.general.input.editorModeLabel')}</div>
              <div className="mt-0.5 text-[12px] text-zinc-500">
                {editorMode === 'plain'
                  ? t('settings.general.input.editorModeDescPlain')
                  : t('settings.general.input.editorModeDescRich')}
              </div>
            </div>
            <div className="w-full sm:w-[244px] sm:shrink-0">
              <EditorModeSegmented/>
            </div>
          </div>
          <div
            data-testid="settings-send-shortcut-row"
            className="flex flex-col gap-2.5 px-4 py-3.5 sm:flex-row sm:items-center sm:justify-between"
          >
            <div className="min-w-0">
              <div className="text-[13px] font-medium text-zinc-900">{t('settings.general.input.sendShortcutLabel')}</div>
              <div className="mt-0.5 text-[12px] text-zinc-500">
                {sendShortcut === 'mod-enter'
                  ? t('settings.general.input.sendShortcutDescModEnter', { mod: modKey })
                  : sendShortcut === 'button-only'
                    ? t('settings.general.input.sendShortcutDescButtonOnly')
                    : t('settings.general.input.sendShortcutDescEnter')}
              </div>
            </div>
            <div className="w-full sm:w-[244px] sm:shrink-0">
              <SendShortcutSegmented/>
            </div>
          </div>
        </div>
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
        <div className="overflow-hidden rounded-2xl border border-zinc-200 bg-white p-3.5">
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
        </div>
      </SettingsFlatSection>
    </div>
  );
}

/**
 * AgentDock 统一设置中心（扁平单层平铺版）：
 * - 彻底移除「一级导航 + 二级 Tab」嵌套结构；
 * - 桌面端左侧按 4 个轻量分组标题陈列 11 个单层平级分类，一键直达；
 * - 移动端自适应单层横向紧凑分类栏，390px 零横向溢出；
 * - 右侧将所属配置模块按精致小节标题与分隔线直接垂直平铺展示，支持跨分类搜索与历史深链锚点平滑滚动。
 */
export function SettingsCenterDialog({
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
  const categories = useMemo(() => getSettingsCategories(locale), [locale]);
  const groups = useMemo(() => getSettingsGroups(locale), [locale]);
  const categoryMap = useMemo(() => getSettingsCategoryMap(locale), [locale]);
  const suggestedTags = useMemo(() => getSuggestedSearchTags(locale), [locale]);

  const initialTarget = normalizeSettingsTarget(
    initialCategory ?? initialTab ?? 'general',
    initialSection ?? initialSubTab
  );
  const [category, setCategory] = useState<SettingsCategoryId>(initialTarget.category);
  const [scrollRequest, setScrollRequest] = useState<{ section: SettingsSectionId; nonce: number } | null>(
    initialTarget.section ? { section: initialTarget.section, nonce: 1 } : null
  );
  const [highlightedSection, setHighlightedSection] = useState<SettingsSectionId | null>(null);
  const [searchQuery, setSearchQuery] = useState('');
  const [activeResultIdx, setActiveResultIdx] = useState(0);
  const [mobileDirectoryOpen, setMobileDirectoryOpen] = useState(false);

  const panelRef = useRef<HTMLDivElement>(null);
  const contentScrollRef = useRef<HTMLDivElement>(null);
  const mobileTabsRef = useRef<HTMLDivElement>(null);
  const scrollingElRef = useRef<HTMLDivElement | null>(null);
  const scrollIdleTimerRef = useRef<number | undefined>(undefined);
  const activeTheme = useActiveTheme();
  const companion = useCompanion();
  const desktopUpdate = useDesktopUpdate();
  const pwa = usePwaInstall();
  const selfUpdateClient = useSelfUpdateClientState();
  const updateQuery = useQuery({
    queryKey: SELF_UPDATE_QUERY_KEY,
    queryFn: () => api.selfUpdateStatus(),
    enabled: !webDenied && !desktopUpdate.api,
    retry: false,
    refetchInterval: SELF_UPDATE_REFETCH_INTERVAL_MS,
    refetchOnWindowFocus: false
  });
  const updateBadge = desktopUpdate.api
    ? resolveDesktopUpdateBadge(desktopUpdate.state, desktopUpdate.installing)
    : resolveServerUpdateBadge(updateQuery.data, selfUpdateClient);
  const showPwaInstall = !desktopUpdate.api && pwa.visible;

  // 滚轮/触摸滚动时，指针下的元素会不停进出 hover；哪怕每次只过渡颜色或阴影，Chromium 也会
  // 重绘整块 dialog 合成层（Electron 45 实测每轮 50+ 次）。滚动期间暂时关掉内容区 transition，
  // 停稳 160ms 后恢复。必须用原生 capture：React 合成 wheel 回调晚于合成线程的滚动起始。
  useEffect(() => {
    const panel = panelRef.current;
    if (!panel) return;
    const hold = (event: Event) => {
      const target = event.target;
      const el = target instanceof Element ? target.closest('.ui-settings-scroller') : null;
      if (!(el instanceof HTMLDivElement)) return;
      if (scrollingElRef.current && scrollingElRef.current !== el) delete scrollingElRef.current.dataset.scrolling;
      scrollingElRef.current = el;
      // 同一个值也重复写会触发 style invalidation；只在首次滚动时写一次。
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

  // 同步外部深链切换（如点击飞书快捷入口、通知页「前往飞书设置」、或外部传入历史二级 tab）
  useEffect(() => {
    const next = normalizeSettingsTarget(
      initialCategory ?? initialTab ?? 'general',
      initialSection ?? initialSubTab
    );
    setCategory(next.category);
    setSearchQuery('');
    if (next.section) {
      setScrollRequest(prev => ({ section: next.section!, nonce: (prev?.nonce ?? 0) + 1 }));
    } else {
      setScrollRequest(null);
    }
  }, [initialCategory, initialSection, initialSubTab, initialTab]);

  // 定位到指定平铺区块并给予短暂高亮反馈
  useEffect(() => {
    if (!scrollRequest) return;
    let highlightTimer: number | undefined;
    const raf = window.requestAnimationFrame(() => {
      const targetEl = panelRef.current?.querySelector<HTMLElement>(`[data-settings-section="${scrollRequest.section}"]`);
      if (targetEl) {
        targetEl.scrollIntoView?.({ behavior: 'smooth', block: 'start' });
        setHighlightedSection(scrollRequest.section);
        highlightTimer = window.setTimeout(() => {
          setHighlightedSection(current => (current === scrollRequest.section ? null : current));
        }, 1_400);
      }
    });
    return () => {
      window.cancelAnimationFrame(raf);
      if (highlightTimer !== undefined) window.clearTimeout(highlightTimer);
    };
  }, [category, scrollRequest]);

  // 切换分类且未指定区块锚点时回到顶部
  useEffect(() => {
    if (!scrollRequest && contentScrollRef.current) {
      contentScrollRef.current.scrollTop = 0;
    }
  }, [category, scrollRequest]);

  useModalFocusTrap({
    panel: panelRef,
    initial: panelRef,
    dismissible: true,
    onDismiss: () => {
      if (mobileDirectoryOpen) {
        setMobileDirectoryOpen(false);
        return;
      }
      if (searchQuery.trim()) {
        setSearchQuery('');
        return;
      }
      onClose();
    }
  });

  const navigate = (nextCategory: SettingsCategoryId, nextSection?: SettingsSectionId) => {
    setCategory(nextCategory);
    setSearchQuery('');
    setMobileDirectoryOpen(false);
    if (nextSection) {
      setScrollRequest(prev => ({ section: nextSection, nonce: (prev?.nonce ?? 0) + 1 }));
    } else {
      setScrollRequest(null);
      setHighlightedSection(null);
    }
  };

  const triggerQuickAction = (action: SettingsQuickActionId) => {
    switch (action) {
      case 'usage': onOpenUsage(); break;
      case 'archived': onOpenArchived(); break;
      case 'import': onOpenImport(); break;
      case 'share': onOpenShare(); break;
    }
  };

  const searchResults = useMemo(
    () => searchSettingsItems(searchQuery, { showPwaInstall, locale }),
    [searchQuery, showPwaInstall, locale]
  );

  useEffect(() => {
    setActiveResultIdx(0);
  }, [searchQuery]);

  // 移动端切换分类或经由搜索跳转时，自动将当前激活的分类滚入可视区
  useEffect(() => {
    const activeMobileTab = mobileTabsRef.current?.querySelector<HTMLElement>('[aria-selected="true"]');
    activeMobileTab?.scrollIntoView?.({ inline: 'nearest', block: 'nearest' });
  }, [category]);

  const handleSelectSearchItem = (item: SettingsSearchItem) => {
    if (item.quickAction) {
      setSearchQuery('');
      triggerQuickAction(item.quickAction);
      return;
    }
    navigate(item.category, item.section);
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

  const formatRecoveryNavBadge = (mode: TaskRecoveryMode) =>
    mode === 'confirm' ? L('确认', 'Confirm') : mode === 'off' ? L('关闭', 'Off') : L('自动', 'Auto');

  const renderCategoryBadge = (id: SettingsCategoryId, active: boolean) => {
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
      if (taskRecoveryMode) {
        return (
          <span className="hidden shrink-0 whitespace-nowrap rounded-full border border-zinc-200 bg-zinc-50 px-1.5 py-px text-[10px] font-normal text-zinc-500 lg:inline">
            {formatRecoveryNavBadge(taskRecoveryMode)}
          </span>
        );
      }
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
          onClose={onClose}
          onOpenLlmSettings={() => navigate('models-engines', 'llm')}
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
      return <AgentsManagePanel embedded onClose={onClose}/>;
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
              <span className="rounded-full border border-zinc-200 bg-zinc-50 px-2 py-0.5 text-[10.5px] font-medium tabular-nums text-zinc-600">
                {outputPluginsEnabledCount ?? 0}/{outputPluginsTotalCount}
              </span>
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
              <span className="rounded-full bg-amber-100 px-2 py-0.5 text-[10.5px] font-medium tabular-nums text-amber-800">
                {companionAttention}
              </span>
            ) : undefined}
            highlighted={highlightedSection === 'assistant'}
          >
            <AssistantSettingsDialog
              embedded
              flat
              onClose={onClose}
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
              onClose={onClose}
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
          onClose={onClose}
          onOpenSession={onOpenSession}
        />
      );
    }

    if (category === 'lark') {
      return (
        <LarkConfigPanel
          embedded
          agents={agents}
          onClose={onClose}
          onOpenRegexTriggers={() => navigate('lark-regex')}
        />
      );
    }

    if (category === 'lark-regex') {
      return (
        <LarkRegexTriggerDialog
          embedded
          onClose={onClose}
          onOpenSession={id => { onClose(); onOpenSession(id); }}
          onOpenLarkSettings={() => navigate('lark')}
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
        onClose={onClose}
        onOpenLarkSettings={() => navigate('lark')}
      />
    );
  };

  return (
    <div
      className="ui-overlay ui-overlay-sheet fixed inset-0 z-[60] grid place-items-center bg-scrim/35 p-0 md:p-4"
      onMouseDown={event => { if (event.currentTarget === event.target) onClose(); }}
    >
      {/* 投影放在不裁剪的外层，入退场动画（ui-dialog）也挂在这一层。
          阴影和 overflow-hidden 的白底面板放在同一个元素上时，Chromium 每滚一帧都要更新一次
          整块视口大的遮罩合成层（实测 Electron 45 / Chrome 158），设置页滚动发闪就出在这里。
          max-sm:bg-white：手机端的 safe-area padding-top 落在这一层（见 index.css），
          这一条必须和面板同色，否则会透出遮罩。 */}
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
        {/* ==================== 桌面 / 平板横屏：左侧单层扁平导航栏 ==================== */}
        <aside
          aria-label={L('设置导航', 'Settings Navigation')}
          className="hidden w-[248px] shrink-0 flex-col border-r border-zinc-200/80 bg-rail md:flex lg:w-[272px]"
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

          {/* 顶部关键字搜索 */}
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

          {/* 轻分组单层平级导航（点击即直达，无二级 Tab） */}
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
        {/* 注意：外层 .ui-dialog 在 index.css 已处理顶部安全区 padding-top，此处不再重复叠加 env(safe-area-inset-top) */}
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
                onClick={onClose}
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
            className="composer-toolbar-scroll flex min-w-0 max-w-full items-center gap-1.5 overflow-x-auto px-3 pb-2.5 pr-6 no-scrollbar"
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

        {/* 移动端全部分类分组抽屉：一键直达任意设置页，无需在 11 个横向标签里反复滑动寻找 */}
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

        {/* ==================== 右侧内容区（彻底无二级 Tab 条，直接平铺渲染） ==================== */}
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
                    {L(`找到 ${searchResults.length} 项匹配设置，回车或点击直达对应区块`, `Found ${searchResults.length} matching setting(s) — press Enter or click to jump`)}
                  </p>
                </>
              ) : (
                <>
                  <h3 className="truncate text-[15px] font-semibold text-zinc-900">
                    {activeCategoryMeta.label}
                  </h3>
                  <p className="mt-0.5 truncate text-[12px] text-zinc-500">
                    {activeCategoryMeta.description}
                  </p>
                </>
              )}
            </div>
            <HoverTooltip content={L('关闭设置中心（Esc）', 'Close Settings Center (Esc)')} hoverOnly>
              <button
                type="button"
                onClick={onClose}
                aria-label={t('settings.center.closeAria')}
                className="ui-press grid h-8 w-8 shrink-0 place-items-center rounded-lg text-zinc-400 transition-colors hover:bg-zinc-100 hover:text-zinc-900"
              >
                <X size={16}/>
              </button>
            </HoverTooltip>
          </header>

          {/* 主面板区域：搜索结果 OR 单层分类直接平铺内容 */}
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
                        const catMeta = categoryMap[item.category];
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
                                <span className="shrink-0 rounded-full border border-zinc-200 bg-zinc-50 px-2 py-px text-[10.5px] font-medium text-zinc-500">
                                  {catMeta.label}
                                </span>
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
              {renderActivePanel()}
            </div>
          )}
        </div>
      </div>
      </div>
    </div>
  );
}
