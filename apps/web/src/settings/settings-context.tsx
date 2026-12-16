import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode
} from 'react';
import { createPortal } from 'react-dom';
import { AlertTriangle, Save, Trash2, X } from 'lucide-react';
import { useBi } from '../i18n';
import { Spinner } from '../Loaders';
import type { SettingsCategoryId, SettingsSectionId } from './settings-registry';

/**
 * 配置中心精准深链目标协议（跨分类 / 区块 / 具体字段 / 子 Tab / 分步向导 / 列表条目 / 折叠高级区）。
 */
export interface SettingsDeepLinkTarget {
  category: SettingsCategoryId;
  section?: SettingsSectionId;
  /** 页面内具体控件/卡片的 DOM data-settings-field 值 */
  fieldAnchor?: string;
  /** 页面内部子视图（如 LarkAvatarPanel 的 'settings' / ThemeStudioDialog 的 'vscode'） */
  subTab?: string;
  /** 分步向导步骤号（如 LarkConfigPanel 的 step 1 | 2） */
  step?: 1 | 2;
  /** 列表型面板的目标条目 ID（如 LarkConfigPanel 的 botAppId） */
  itemId?: string;
  /** 命中后必须自动展开的 SettingsDisclosureSection ID */
  expandAdvancedGroup?: string;
  /** 每次触发递增，确保重复跳往同一锚点也会重新滚动并闪烁高亮 */
  nonce?: number;
}

export interface SettingsDeepLinkContextValue {
  /** 是否运行在 SettingsCenterDialog 内部（独立弹窗模式下为 false） */
  inSettingsCenter: boolean;
  activeCategory: SettingsCategoryId | null;
  deepLink: SettingsDeepLinkTarget | null;
  navigateDeep: (target: SettingsDeepLinkTarget) => void;
  onAdopt?: () => void;
  onOpenMain?: () => void;
  onCloseSettings?: () => void;
  onOpenSession?: (sessionId: string) => void;
}

const FALLBACK_DEEP_LINK_CONTEXT: SettingsDeepLinkContextValue = {
  inSettingsCenter: false,
  activeCategory: null,
  deepLink: null,
  navigateDeep: () => undefined
};

export const SettingsDeepLinkContext = createContext<SettingsDeepLinkContextValue>(FALLBACK_DEEP_LINK_CONTEXT);

export interface SettingsDeepLinkProviderProps {
  activeCategory: SettingsCategoryId;
  deepLink: SettingsDeepLinkTarget | null;
  navigateDeep: (target: SettingsDeepLinkTarget) => void;
  onAdopt?: () => void;
  onOpenMain?: () => void;
  onCloseSettings?: () => void;
  onOpenSession?: (sessionId: string) => void;
  children: ReactNode;
}

export function SettingsDeepLinkProvider({
  activeCategory,
  deepLink,
  navigateDeep,
  onAdopt,
  onOpenMain,
  onCloseSettings,
  onOpenSession,
  children
}: SettingsDeepLinkProviderProps) {
  const value = useMemo<SettingsDeepLinkContextValue>(
    () => ({
      inSettingsCenter: true,
      activeCategory,
      deepLink,
      navigateDeep,
      onAdopt,
      onOpenMain,
      onCloseSettings,
      onOpenSession
    }),
    [activeCategory, deepLink, navigateDeep, onAdopt, onOpenMain, onCloseSettings, onOpenSession]
  );

  return (
    <SettingsDeepLinkContext.Provider value={value}>
      {children}
    </SettingsDeepLinkContext.Provider>
  );
}

/**
 * 订阅配置中心深链与跨页动作上下文。
 * - 传入 `expectedCategory` 时仅在当前深链指向该分类时返回 `deepLink`，避免跨页误触发；
 * - 未在 SettingsCenterDialog 内（独立弹窗）时安全返回空兜底对象，绝不抛错。
 */
export function useSettingsDeepLink(expectedCategory?: SettingsCategoryId): SettingsDeepLinkContextValue {
  const ctx = useContext(SettingsDeepLinkContext);
  return useMemo(() => {
    if (!expectedCategory) return ctx;
    const matchedDeepLink = ctx.deepLink?.category === expectedCategory ? ctx.deepLink : null;
    if (matchedDeepLink === ctx.deepLink) return ctx;
    return { ...ctx, deepLink: matchedDeepLink };
  }, [ctx, expectedCategory]);
}

/* ============================================================================
 * 全站未保存改动拦截防护（SettingsDirtyGuardContext）
 * ============================================================================ */

export interface SettingsDirtySourceState {
  dirty: boolean;
  saving?: boolean;
  label: string;
  /** 返回 false 或抛出异常将中止跳转并留在此页；返回 true / void 则继续跳转 */
  onSave?: () => Promise<boolean | void> | boolean | void;
  onDiscard?: () => void;
}

interface RegisteredDirtySource {
  id: string;
  getState: () => SettingsDirtySourceState;
}

export interface SettingsDirtyGuardContextValue {
  /** 是否运行在 SettingsDirtyGuardProvider 内 */
  inProvider: boolean;
  /** 当前是否存在未保存的改动 */
  hasDirty: boolean;
  /** 当前所有处于脏态的来源标签列表 */
  dirtyLabels: readonly string[];
  /** 拦截确认弹窗是否正在打开（供外层 Esc 监听避免误关配置中心） */
  isPromptOpen: boolean;
  registerSource: (id: string, getState: () => SettingsDirtySourceState) => () => void;
  notifySourceChanged: () => void;
  /** 若有未保存改动则弹出三按钮确认框，否则立即执行 onProceed */
  requestProceed: (onProceed: () => void, options?: { sourceId?: string }) => void;
}

const FALLBACK_DIRTY_GUARD_CONTEXT: SettingsDirtyGuardContextValue = {
  inProvider: false,
  hasDirty: false,
  dirtyLabels: [],
  isPromptOpen: false,
  registerSource: () => () => undefined,
  notifySourceChanged: () => undefined,
  requestProceed: onProceed => {
    onProceed();
  }
};

export const SettingsDirtyGuardContext = createContext<SettingsDirtyGuardContextValue>(FALLBACK_DIRTY_GUARD_CONTEXT);

interface PendingGuardPrompt {
  sources: Array<{ id: string; state: SettingsDirtySourceState }>;
  onProceed: () => void;
}

export function SettingsDirtyGuardProvider({ children }: { children: ReactNode }) {
  const L = useBi();
  const sourcesRef = useRef<Map<string, RegisteredDirtySource>>(new Map());
  const [dirtySnapshot, setDirtySnapshot] = useState<{ hasDirty: boolean; labels: string[] }>({
    hasDirty: false,
    labels: []
  });
  const [pending, setPending] = useState<PendingGuardPrompt | null>(null);
  const [busyAction, setBusyAction] = useState<'save' | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);

  const recomputeSnapshot = useCallback(() => {
    const labels: string[] = [];
    for (const entry of sourcesRef.current.values()) {
      const state = entry.getState();
      if (state.dirty) labels.push(state.label);
    }
    const nextHasDirty = labels.length > 0;
    setDirtySnapshot(prev => {
      if (prev.hasDirty === nextHasDirty && prev.labels.length === labels.length && prev.labels.every((v, i) => v === labels[i])) {
        return prev;
      }
      return { hasDirty: nextHasDirty, labels };
    });
  }, []);

  const registerSource = useCallback(
    (id: string, getState: () => SettingsDirtySourceState) => {
      sourcesRef.current.set(id, { id, getState });
      recomputeSnapshot();
      return () => {
        sourcesRef.current.delete(id);
        recomputeSnapshot();
      };
    },
    [recomputeSnapshot]
  );

  const requestProceed = useCallback((onProceed: () => void, options?: { sourceId?: string }) => {
    const dirtySources: Array<{ id: string; state: SettingsDirtySourceState }> = [];
    for (const entry of sourcesRef.current.values()) {
      if (options?.sourceId && entry.id !== options.sourceId) continue;
      const state = entry.getState();
      if (state.dirty) {
        dirtySources.push({ id: entry.id, state });
      }
    }
    if (dirtySources.length === 0) {
      onProceed();
      return;
    }
    setSaveError(null);
    setBusyAction(null);
    setPending({ sources: dirtySources, onProceed });
  }, []);

  const closePrompt = useCallback(() => {
    if (busyAction) return;
    setPending(null);
    setSaveError(null);
  }, [busyAction]);

  // 确认框打开期间优先捕获 Esc，防止同时触发外层 SettingsCenterDialog 的关闭
  useEffect(() => {
    if (!pending) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        closePrompt();
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [pending, closePrompt]);

  const handleSaveAndContinue = useCallback(async () => {
    if (!pending || busyAction) return;
    setBusyAction('save');
    setSaveError(null);
    try {
      for (const item of pending.sources) {
        // 重新读取最新状态，确保调用到最新的 onSave 闭包
        const latest = sourcesRef.current.get(item.id)?.getState() ?? item.state;
        if (!latest.dirty) continue;
        if (!latest.onSave) {
          setSaveError(
            L(
              `「${latest.label}」需要先在页面内手动完成校验与保存`,
              `"${latest.label}" requires saving directly in the current panel first`
            )
          );
          setBusyAction(null);
          return;
        }
        const ok = await latest.onSave();
        if (ok === false) {
          setSaveError(
            L(
              `「${latest.label}」保存未通过，请留在当前页检查必填项或错误提示`,
              `Could not save "${latest.label}". Stay on this page to check validation errors.`
            )
          );
          setBusyAction(null);
          return;
        }
      }
      const proceed = pending.onProceed;
      setPending(null);
      setBusyAction(null);
      setSaveError(null);
      recomputeSnapshot();
      proceed();
    } catch (err) {
      const msg = err instanceof Error && err.message ? err.message : L('保存失败，请留在当前页检查配置', 'Save failed. Stay on this page to review your changes.');
      setSaveError(msg);
      setBusyAction(null);
    }
  }, [pending, busyAction, L, recomputeSnapshot]);

  const handleDiscardAndContinue = useCallback(() => {
    if (!pending || busyAction) return;
    for (const item of pending.sources) {
      const latest = sourcesRef.current.get(item.id)?.getState() ?? item.state;
      latest.onDiscard?.();
    }
    const proceed = pending.onProceed;
    setPending(null);
    setSaveError(null);
    recomputeSnapshot();
    proceed();
  }, [pending, busyAction, recomputeSnapshot]);

  const value = useMemo<SettingsDirtyGuardContextValue>(
    () => ({
      inProvider: true,
      hasDirty: dirtySnapshot.hasDirty,
      dirtyLabels: dirtySnapshot.labels,
      isPromptOpen: pending !== null,
      registerSource,
      notifySourceChanged: recomputeSnapshot,
      requestProceed
    }),
    [dirtySnapshot, pending, registerSource, recomputeSnapshot, requestProceed]
  );

  const canSaveAll = Boolean(
    pending?.sources.length &&
    pending.sources.every(item => {
      const latest = sourcesRef.current.get(item.id)?.getState() ?? item.state;
      return typeof latest.onSave === 'function';
    })
  );

  const joinedLabel = pending
    ? pending.sources.map(item => item.state.label).filter(Boolean).join(L('、', ', '))
    : '';

  const promptNode = pending ? (
    <div
      data-testid="settings-dirty-guard-overlay"
      className="ui-overlay fixed inset-0 z-[80] grid place-items-center bg-scrim/35 p-4"
      onMouseDown={event => {
        if (event.target === event.currentTarget) closePrompt();
      }}
    >
      <div
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="settings-dirty-guard-title"
        aria-describedby="settings-dirty-guard-desc"
        data-testid="settings-dirty-guard-dialog"
        className="ui-dialog w-full max-w-[440px] min-w-0 overflow-hidden rounded-2xl border border-zinc-200 bg-white shadow-[0_24px_64px_rgba(0,0,0,.24)]"
      >
        <div className="flex items-start gap-3 px-5 pb-3 pt-5">
          <span className="mt-0.5 grid h-9 w-9 shrink-0 place-items-center rounded-xl border border-amber-200 bg-amber-50 text-amber-700">
            <AlertTriangle size={17}/>
          </span>
          <div className="min-w-0 flex-1">
            <h3 id="settings-dirty-guard-title" className="text-[15px] font-semibold tracking-[-.01em] text-zinc-900">
              {joinedLabel
                ? L(`「${joinedLabel}」有未保存的改动`, `Unsaved changes in "${joinedLabel}"`)
                : L('当前页面有未保存的改动', 'You have unsaved changes')}
            </h3>
            <p id="settings-dirty-guard-desc" className="mt-1 text-[12.5px] leading-[1.55] text-zinc-500">
              {L(
                '直接离开会丢失刚刚修改的内容。你可以先保存再继续，或放弃改动。',
                'Leaving now will discard your recent edits. Save before continuing, or discard your changes.'
              )}
            </p>
          </div>
          <button
            type="button"
            disabled={busyAction !== null}
            onClick={closePrompt}
            aria-label={L('留在此页', 'Stay on this page')}
            className="ui-press -mr-1 -mt-1 grid h-8 w-8 shrink-0 place-items-center rounded-lg text-zinc-400 hover:bg-zinc-100 hover:text-zinc-700 disabled:opacity-40"
          >
            <X size={15}/>
          </button>
        </div>

        {saveError && (
          <div
            role="alert"
            data-testid="settings-dirty-guard-error"
            className="mx-5 mb-3 rounded-xl border border-red-200 bg-red-50 px-3 py-2 text-[12px] leading-[1.5] text-red-700"
          >
            {saveError}
          </div>
        )}

        <div className="flex flex-col-reverse gap-2 border-t border-zinc-100 bg-zinc-50/70 px-5 py-3.5 pb-[max(0.875rem,env(safe-area-inset-bottom))] sm:flex-row sm:items-center sm:justify-end sm:pb-3.5">
          <button
            type="button"
            data-testid="settings-dirty-guard-stay"
            disabled={busyAction !== null}
            onClick={closePrompt}
            className="ui-press inline-flex min-h-[44px] items-center justify-center rounded-xl border border-zinc-200 bg-white px-3.5 text-[13px] font-medium text-zinc-700 hover:bg-zinc-50 hover:text-zinc-900 disabled:opacity-50 sm:min-h-[34px] sm:rounded-lg sm:text-[12.5px]"
          >
            {L('留在此页', 'Stay here')}
          </button>
          <button
            type="button"
            data-testid="settings-dirty-guard-discard"
            disabled={busyAction !== null}
            onClick={handleDiscardAndContinue}
            className="ui-press inline-flex min-h-[44px] items-center justify-center gap-1.5 rounded-xl border border-red-200 bg-red-50 px-3.5 text-[13px] font-medium text-red-700 hover:bg-red-100 disabled:opacity-50 sm:min-h-[34px] sm:rounded-lg sm:text-[12.5px]"
          >
            <Trash2 size={13}/>
            <span>{L('放弃改动并继续', 'Discard & continue')}</span>
          </button>
          {canSaveAll && (
            <button
              type="button"
              data-testid="settings-dirty-guard-save"
              disabled={busyAction !== null}
              onClick={() => void handleSaveAndContinue()}
              className="ui-press inline-flex min-h-[44px] items-center justify-center gap-1.5 rounded-xl bg-accent px-4 text-[13px] font-medium text-accent-fg hover:opacity-90 disabled:opacity-50 sm:min-h-[34px] sm:rounded-lg sm:text-[12.5px]"
            >
              {busyAction === 'save' ? <Spinner size={13}/> : <Save size={13}/>}
              <span>{L('保存并继续', 'Save & continue')}</span>
            </button>
          )}
        </div>
      </div>
    </div>
  ) : null;

  return (
    <SettingsDirtyGuardContext.Provider value={value}>
      {children}
      {promptNode && typeof document !== 'undefined' ? createPortal(promptNode, document.body) : promptNode}
    </SettingsDirtyGuardContext.Provider>
  );
}

export interface SettingsDirtyGuardHandle {
  /** 面板内部切换条目（如切换 Agent / Bot / 正则规则）前调用 */
  confirmSwitch: (onProceed: () => void) => void;
  /** confirmSwitch 别名 */
  confirmBeforeSwitch: (onProceed: () => void) => void;
  hasDirty: boolean;
}

/**
 * 向配置中心注册当前子面板的未保存改动状态。
 * - 当在 SettingsCenterDialog 内渲染时，导航切换、搜索跳转、Esc、遮罩关闭与面板内切条目均受统一确认框保护；
 * - 当在独立弹窗模式（无 SettingsDirtyGuardProvider）下渲染时安全降级为直接执行，不抛错。
 */
export function useSettingsDirtyGuard(
  sourceId: string,
  state: SettingsDirtySourceState
): SettingsDirtyGuardHandle {
  const ctx = useContext(SettingsDirtyGuardContext);
  const stateRef = useRef<SettingsDirtySourceState>(state);
  stateRef.current = state;

  useEffect(() => {
    if (!ctx.inProvider) return;
    return ctx.registerSource(sourceId, () => stateRef.current);
  }, [ctx.inProvider, ctx.registerSource, sourceId]);

  useEffect(() => {
    if (!ctx.inProvider) return;
    ctx.notifySourceChanged();
  }, [ctx.inProvider, ctx.notifySourceChanged, state.dirty, state.saving, state.label]);

  const confirmSwitch = useCallback(
    (onProceed: () => void) => {
      if (!ctx.inProvider) {
        onProceed();
        return;
      }
      ctx.requestProceed(onProceed, { sourceId });
    },
    [ctx, sourceId]
  );

  return useMemo(
    () => ({
      confirmSwitch,
      confirmBeforeSwitch: confirmSwitch,
      hasDirty: ctx.hasDirty
    }),
    [confirmSwitch, ctx.hasDirty]
  );
}
