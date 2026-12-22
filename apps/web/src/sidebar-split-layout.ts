import {
  normalizeSidebarSectionCollapsed,
  type SidebarListSectionKey,
  type SidebarSectionCollapseState
} from './session-list-sections';

/**
 * 侧栏时间视图固定分区独立滚动与拖拽分栏纯状态模型（Issue #152）。
 *
 * 设计要点：
 * - 普通会话（regular）与主会话任务（mainTasks）各自拥有常驻分区头与独立虚拟化滚动区；
 * - 两者均非空且均展开时，共享中间容器并按持久化比例 `splitRatio` 上下分栏，支持拖拽与键盘微调；
 * - 任一区折叠或为空时，另一区自动回收 100% 剩余高度；
 * - 某区条目很少时按内容自然高度封顶（`maxHeight`），避免在大屏下留出尴尬空白；
 * - 自动 / 机器会话（machine）常驻底部，默认折叠，展开时占独立有界虚拟滚动区（若上两区均折叠则撑满）。
 */

export const SIDEBAR_TIME_SPLIT_RATIO_KEY = 'agentdock:sidebar-time-split-ratio';

export const DEFAULT_SIDEBAR_TIME_SPLIT_RATIO = 0.58;
export const MIN_SIDEBAR_TIME_SPLIT_RATIO = 0.22;
export const MAX_SIDEBAR_TIME_SPLIT_RATIO = 0.78;
export const MIN_SPLIT_PANE_HEIGHT_PX = 64;

export const DESKTOP_SECTION_HEADER_HEIGHT_PX = 28;
export const DESKTOP_PINNED_MAX_VISIBLE_ROWS = 2.5;
export const DESKTOP_MACHINE_MIN_HEIGHT_PX = 68;
export const DESKTOP_MACHINE_MAX_HEIGHT_PX = 188;

export function clampSidebarSplitRatio(raw: unknown): number {
  const numeric = typeof raw === 'number' ? raw : Number(raw);
  if (!Number.isFinite(numeric)) return DEFAULT_SIDEBAR_TIME_SPLIT_RATIO;
  const clamped = Math.max(MIN_SIDEBAR_TIME_SPLIT_RATIO, Math.min(MAX_SIDEBAR_TIME_SPLIT_RATIO, numeric));
  return Math.round(clamped * 1000) / 1000;
}

export function computeSplitRatioFromPointer(input: {
  pointerY: number;
  containerTop: number;
  containerHeight: number;
}): number {
  if (!Number.isFinite(input.containerHeight) || input.containerHeight <= 0) {
    return DEFAULT_SIDEBAR_TIME_SPLIT_RATIO;
  }
  const raw = (input.pointerY - input.containerTop) / input.containerHeight;
  return clampSidebarSplitRatio(raw);
}

export function nudgeSidebarSplitRatio(current: number, delta: number): number {
  return clampSidebarSplitRatio(clampSidebarSplitRatio(current) + delta);
}

export type SidebarSplitFocusTarget = 'regular' | 'mainTasks';

export interface SidebarFocusToggleMeta {
  /** 当前是否处于「仅看该区」状态（自身展开且另一区已收起）。 */
  readonly isFocusedSolo: boolean;
}

/**
 * 判断「仅看某区 / 恢复双区」快捷切换态。
 */
export function getSidebarFocusToggleMeta(
  sectionCollapsed: Partial<SidebarSectionCollapseState> | null | undefined,
  target: SidebarSplitFocusTarget
): SidebarFocusToggleMeta {
  const state = normalizeSidebarSectionCollapsed(sectionCollapsed);
  const other: SidebarSplitFocusTarget = target === 'regular' ? 'mainTasks' : 'regular';
  return {
    isFocusedSolo: !state[target] && state[other]
  };
}

/**
 * 一键切换「仅看某区 ↔ 恢复双区同屏」（复用既有 `sectionCollapsed` 持久化态，零状态分叉）。
 */
export function toggleSidebarFocusSection(
  sectionCollapsed: Partial<SidebarSectionCollapseState> | null | undefined,
  target: SidebarSplitFocusTarget
): SidebarSectionCollapseState {
  const state = normalizeSidebarSectionCollapsed(sectionCollapsed);
  const other: SidebarSplitFocusTarget = target === 'regular' ? 'mainTasks' : 'regular';
  if (!state[target] && state[other]) {
    return { ...state, regular: false, mainTasks: false };
  }
  return { ...state, [target]: false, [other]: true };
}

export type TimePaneMode = 'hidden' | 'collapsed' | 'split' | 'fill';

export interface SidebarTimeViewPaneLayout {
  readonly showPinned: boolean;
  readonly pinnedListHeightPx: number;
  readonly regularMode: TimePaneMode;
  readonly mainTasksMode: TimePaneMode;
  readonly showSplitResizer: boolean;
  readonly regularFlexGrow: number;
  readonly mainTasksFlexGrow: number;
  /** 双区同屏时若内容极少则按自然高度封顶，把多余空间让给另一区；`undefined` 表示不封顶。 */
  readonly regularMaxHeightPx: number | undefined;
  readonly mainTasksMaxHeightPx: number | undefined;
  readonly machineMode: 'hidden' | 'collapsed' | 'bounded' | 'fill';
  readonly machineNaturalHeightPx: number;
}

/**
 * 计算桌面侧栏时间视图四个固定区域的布局模式与尺寸约束。
 */
export function computeSidebarTimeViewPaneLayout(input: {
  pinnedCount: number;
  regularCount: number;
  mainTasksCount: number;
  machineCount: number;
  regularContentHeightPx: number;
  mainTasksContentHeightPx: number;
  machineContentHeightPx: number;
  sectionCollapsed: Partial<SidebarSectionCollapseState> | null | undefined;
  splitRatio: number;
  rowHeightPx?: number;
}): SidebarTimeViewPaneLayout {
  const rowH = input.rowHeightPx ?? 34;
  const collapsed = normalizeSidebarSectionCollapsed(input.sectionCollapsed);
  const ratio = clampSidebarSplitRatio(input.splitRatio);

  const showPinned = input.pinnedCount > 0;
  const pinnedListHeightPx = showPinned
    ? Math.round(Math.min(input.pinnedCount, DESKTOP_PINNED_MAX_VISIBLE_ROWS) * rowH)
    : 0;

  const hasRegular = input.regularCount > 0;
  const hasMainTasks = input.mainTasksCount > 0;
  const hasMachine = input.machineCount > 0;

  const regularOpen = hasRegular && !collapsed.regular;
  const mainTasksOpen = hasMainTasks && !collapsed.mainTasks;
  const machineOpen = hasMachine && !collapsed.machine;

  let regularMode: TimePaneMode = 'hidden';
  let mainTasksMode: TimePaneMode = 'hidden';
  let showSplitResizer = false;

  if (regularOpen && mainTasksOpen) {
    regularMode = 'split';
    mainTasksMode = 'split';
    showSplitResizer = true;
  } else {
    if (hasRegular) regularMode = regularOpen ? 'fill' : 'collapsed';
    if (hasMainTasks) mainTasksMode = mainTasksOpen ? 'fill' : 'collapsed';
  }

  // 头部 + 内边距缓冲（6px），用于双区同屏时在条目很少的情况下避免大面积留白。
  const paneChromePx = DESKTOP_SECTION_HEADER_HEIGHT_PX + 8;
  const regularNaturalPx = paneChromePx + Math.max(0, input.regularContentHeightPx);
  const mainTasksNaturalPx = paneChromePx + Math.max(0, input.mainTasksContentHeightPx);
  const machineNaturalHeightPx = paneChromePx + Math.max(0, input.machineContentHeightPx);

  const regularFlexGrow = Math.round(ratio * 1000);
  const mainTasksFlexGrow = Math.max(1, 1000 - regularFlexGrow);

  const machineMode: 'hidden' | 'collapsed' | 'bounded' | 'fill' = !hasMachine
    ? 'hidden'
    : !machineOpen
      ? 'collapsed'
      : !regularOpen && !mainTasksOpen
        ? 'fill'
        : 'bounded';

  return {
    showPinned,
    pinnedListHeightPx,
    regularMode,
    mainTasksMode,
    showSplitResizer,
    regularFlexGrow,
    mainTasksFlexGrow,
    regularMaxHeightPx: showSplitResizer ? regularNaturalPx : undefined,
    mainTasksMaxHeightPx: showSplitResizer ? mainTasksNaturalPx : undefined,
    machineMode,
    machineNaturalHeightPx
  };
}

/**
 * 移动端时间视图的分区切换降级（避免窄屏双垂直滚动冲突，1 次点击即可在三区间直达）。
 * 当当前选中的分区变空（例如全部归档或筛选切空）时，自动回落到首个非空分区。
 */
export function resolveMobileTimeSectionTab(
  requested: SidebarListSectionKey,
  counts: { regular: number; pinned: number; mainTasks: number; machine: number }
): SidebarListSectionKey {
  const regularTotal = counts.pinned + counts.regular;
  const has = (key: SidebarListSectionKey) =>
    key === 'regular' ? regularTotal > 0 : key === 'mainTasks' ? counts.mainTasks > 0 : counts.machine > 0;

  if (has(requested)) return requested;
  if (regularTotal > 0) return 'regular';
  if (counts.mainTasks > 0) return 'mainTasks';
  if (counts.machine > 0) return 'machine';
  return 'regular';
}
