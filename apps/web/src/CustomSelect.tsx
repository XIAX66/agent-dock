import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode
} from 'react';
import { createPortal } from 'react-dom';
import { Check, ChevronDown, LoaderCircle, Search, X } from 'lucide-react';
import { HoverTooltip } from './HoverTooltip';
import { useBi } from './i18n';
import { blurActiveEditableElement, shouldAutoFocusPanelInput, useIsTouchOrMobile } from './mobile-ui';

export interface CustomSelectOption {
  value: string;
  label: string;
  badge?: string;
  sublabel?: string;
  /** Additional search tokens (e.g. raw chatId or model id). */
  keywords?: string;
  disabled?: boolean;
  icon?: ReactNode;
}

export interface CustomSelectProps {
  value: string;
  options: readonly CustomSelectOption[];
  onChange(value: string): void;
  ariaLabel?: string;
  placeholder?: string;
  disabled?: boolean;
  loading?: boolean;
  loadingText?: string;
  /** `true`: always show search box; `false`: never; `'auto'` (default): show when options > 8. */
  searchable?: boolean | 'auto';
  searchPlaceholder?: string;
  emptyText?: string;
  id?: string;
  testId?: string;
  className?: string;
  popupMinWidth?: number;
  popupMaxWidth?: number;
  matchTriggerWidth?: boolean;
}

function findFirstEnabledIndex(options: readonly CustomSelectOption[], preferredValue?: string): number {
  if (preferredValue !== undefined) {
    const matched = options.findIndex(opt => !opt.disabled && opt.value === preferredValue);
    if (matched >= 0) return matched;
  }
  return options.findIndex(opt => !opt.disabled);
}

function stepEnabledIndex(options: readonly CustomSelectOption[], current: number, delta: 1 | -1): number {
  const len = options.length;
  if (len === 0) return -1;
  let idx = current;
  for (let i = 0; i < len; i += 1) {
    idx = idx < 0
      ? (delta === 1 ? 0 : len - 1)
      : (idx + delta + len) % len;
    if (!options[idx]?.disabled) return idx;
  }
  return -1;
}

/**
 * 全站通用自定义下拉选择器（Portal Popover + Listbox，彻底替代浏览器原生 `<select>`）：
 * - Portal 挂载到 document.body（z-[1150]），不受弹窗 overflow 裁切，贴边自动翻转与高度限幅滚动；
 * - 长选项自动截断并附带完整文案悬浮提示，内置搜索过滤（桌面端自动聚焦、移动端不误弹软键盘）；
 * - 完整键盘无障碍导航（↑/↓/Home/End/Enter/Space/Esc/Tab）与全 20 套亮/暗主题高对比度。
 */
export function CustomSelect({
  value,
  options,
  onChange,
  ariaLabel,
  placeholder,
  disabled = false,
  loading = false,
  loadingText,
  searchable = 'auto',
  searchPlaceholder,
  emptyText,
  id,
  testId,
  className = '',
  popupMinWidth,
  popupMaxWidth,
  matchTriggerWidth = false
}: CustomSelectProps) {
  const L = useBi();
  const isTouchOrMobile = useIsTouchOrMobile();
  const listboxId = useId();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [activeIndex, setActiveIndex] = useState(-1);
  const [coords, setCoords] = useState<{
    left: number;
    top: number;
    width: number;
    listMaxHeight: number;
    placeAbove: boolean;
  }>({
    left: 0,
    top: 0,
    width: 200,
    listMaxHeight: 248,
    placeAbove: false
  });

  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);

  const selected = useMemo(() => options.find(opt => opt.value === value), [options, value]);
  const showSearch = searchable === true || (searchable !== false && options.length > 8);

  const filteredOptions = useMemo(() => {
    const trimmed = query.trim().toLowerCase();
    if (!showSearch || !trimmed) return options;
    return options.filter(opt => {
      if (opt.label.toLowerCase().includes(trimmed)) return true;
      if (opt.sublabel?.toLowerCase().includes(trimmed)) return true;
      if (opt.keywords?.toLowerCase().includes(trimmed)) return true;
      if (opt.value.toLowerCase().includes(trimmed)) return true;
      return false;
    });
  }, [options, query, showSearch]);

  const updateCoords = useCallback(() => {
    const el = triggerRef.current;
    if (!el || typeof window === 'undefined') return;
    const rect = el.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const maxAllowedW = Math.max(184, Math.min(popupMaxWidth ?? Math.max(rect.width, 380), vw - 16));
    const minDesiredW = matchTriggerWidth ? rect.width : Math.max(rect.width, popupMinWidth ?? 184);
    const width = Math.min(minDesiredW, maxAllowedW);
    const searchHeight = showSearch ? 44 : 0;
    const rowEst = isTouchOrMobile ? 44 : 36;
    const estListHeight = Math.min(256, Math.max(1, filteredOptions.length) * rowEst + 12);
    const spaceBelow = vh - rect.bottom - 12;
    const spaceAbove = rect.top - 12;
    const placeAbove = spaceBelow < Math.min(estListHeight + searchHeight, 210) && spaceAbove > spaceBelow;
    const listMaxHeight = Math.max(120, Math.min(260, (placeAbove ? spaceAbove : spaceBelow) - searchHeight));
    const left = Math.max(8, Math.min(rect.left, vw - width - 8));
    const top = placeAbove ? rect.top - 4 : rect.bottom + 4;
    setCoords({ left, top, width, listMaxHeight, placeAbove });
  }, [filteredOptions.length, isTouchOrMobile, matchTriggerWidth, popupMaxWidth, popupMinWidth, showSearch]);

  const closeMenu = useCallback((restoreFocus = false) => {
    setOpen(false);
    setQuery('');
    if (restoreFocus) triggerRef.current?.focus();
  }, []);

  const openMenu = useCallback(() => {
    if (disabled) return;
    if (isTouchOrMobile) blurActiveEditableElement();
    setOpen(true);
  }, [disabled, isTouchOrMobile]);

  useLayoutEffect(() => {
    if (!open) return;
    updateCoords();
  }, [open, updateCoords]);

  useEffect(() => {
    if (!open) return;
    setActiveIndex(findFirstEnabledIndex(filteredOptions, value));
  }, [open, filteredOptions, value]);

  useEffect(() => {
    if (!open || !showSearch) return;
    if (!shouldAutoFocusPanelInput()) return;
    const frame = requestAnimationFrame(() => searchInputRef.current?.focus());
    return () => cancelAnimationFrame(frame);
  }, [open, showSearch]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (triggerRef.current?.contains(target) || menuRef.current?.contains(target)) return;
      closeMenu(false);
    };
    const onResizeOrScroll = (event: Event) => {
      const target = event.target as Node | null;
      if (target && menuRef.current?.contains(target)) return;
      updateCoords();
    };
    const onDocumentKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation();
        closeMenu(true);
      }
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    document.addEventListener('keydown', onDocumentKeyDown, true);
    window.addEventListener('resize', onResizeOrScroll);
    window.addEventListener('scroll', onResizeOrScroll, true);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true);
      document.removeEventListener('keydown', onDocumentKeyDown, true);
      window.removeEventListener('resize', onResizeOrScroll);
      window.removeEventListener('scroll', onResizeOrScroll, true);
    };
  }, [closeMenu, open, updateCoords]);

  useEffect(() => {
    if (!open || activeIndex < 0) return;
    const el = listRef.current?.querySelector<HTMLElement>(`[data-option-index="${activeIndex}"]`);
    el?.scrollIntoView?.({ block: 'nearest' });
  }, [activeIndex, open]);

  const selectOption = (opt: CustomSelectOption) => {
    if (opt.disabled) return;
    onChange(opt.value);
    closeMenu(true);
  };

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLElement>) => {
    if (disabled) return;
    const inSearch = event.currentTarget === searchInputRef.current;
    if (!open) {
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp' || event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        openMenu();
      }
      return;
    }
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      closeMenu(true);
    } else if (event.key === 'ArrowDown') {
      event.preventDefault();
      setActiveIndex(idx => stepEnabledIndex(filteredOptions, idx, 1));
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      setActiveIndex(idx => stepEnabledIndex(filteredOptions, idx, -1));
    } else if (event.key === 'Home' && !inSearch) {
      event.preventDefault();
      setActiveIndex(findFirstEnabledIndex(filteredOptions));
    } else if (event.key === 'End' && !inSearch) {
      event.preventDefault();
      let last = -1;
      for (let i = filteredOptions.length - 1; i >= 0; i -= 1) {
        if (!filteredOptions[i]?.disabled) { last = i; break; }
      }
      setActiveIndex(last);
    } else if (event.key === 'Enter' || (event.key === ' ' && !inSearch)) {
      event.preventDefault();
      const picked = filteredOptions[activeIndex];
      if (picked && !picked.disabled) selectOption(picked);
    } else if (event.key === 'Tab') {
      closeMenu(false);
    }
  };

  const displayPlaceholder = loading
    ? (loadingText ?? L('加载中…', 'Loading…'))
    : (placeholder ?? L('请选择', 'Select…'));

  return (
    <>
      <button
        ref={triggerRef}
        id={id}
        type="button"
        role="combobox"
        aria-label={ariaLabel}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? listboxId : undefined}
        data-testid={testId}
        disabled={disabled}
        onClick={() => (open ? closeMenu(false) : openMenu())}
        onKeyDown={handleKeyDown}
        className={`inline-flex min-w-0 items-center justify-between gap-2 rounded-lg border border-zinc-200 bg-white px-2.5 text-left text-zinc-900 transition-colors hover:border-zinc-300 hover:bg-zinc-50 focus-visible:border-zinc-400 focus-visible:outline-none disabled:cursor-not-allowed disabled:bg-zinc-100 disabled:text-zinc-400 disabled:opacity-60 ${className}`}
      >
        <span className="flex min-w-0 flex-1 items-center gap-1.5 overflow-hidden">
          {selected?.icon && <span className="shrink-0">{selected.icon}</span>}
          {selected ? (
            <span className="flex min-w-0 flex-1 items-center gap-1.5 overflow-hidden">
              <span className="min-w-0 flex-1 truncate" title={selected.label}>
                {selected.label}
              </span>
              {selected.badge && (
                <span className="shrink-0 rounded-full border border-zinc-200 bg-zinc-50 px-1.5 py-px text-[10px] font-medium leading-4 text-zinc-500">
                  {selected.badge}
                </span>
              )}
            </span>
          ) : (
            <span className="min-w-0 flex-1 truncate text-zinc-400" title={displayPlaceholder}>
              {displayPlaceholder}
            </span>
          )}
        </span>
        {loading ? (
          <LoaderCircle size={13} aria-hidden="true" className="shrink-0 animate-spin text-zinc-400"/>
        ) : (
          <ChevronDown
            size={13}
            aria-hidden="true"
            className={`shrink-0 text-zinc-400 transition-transform duration-150 ${open ? 'rotate-180' : ''}`}
          />
        )}
      </button>

      {open && typeof document !== 'undefined' && createPortal(
        <div
          ref={menuRef}
          id={listboxId}
          role="listbox"
          aria-label={ariaLabel}
          data-custom-select-listbox="true"
          data-testid={testId ? `${testId}-listbox` : 'custom-select-listbox'}
          onKeyDown={handleKeyDown}
          style={{
            position: 'fixed',
            left: `${coords.left}px`,
            top: `${coords.top}px`,
            width: `${coords.width}px`,
            transform: coords.placeAbove ? 'translateY(-100%)' : undefined,
            zIndex: 1150
          }}
          className="overflow-hidden rounded-xl border border-zinc-200 bg-[rgb(var(--elevated))] shadow-[0_14px_38px_rgba(0,0,0,0.16)]"
        >
          {showSearch && (
            <div className="flex items-center gap-1.5 border-b border-zinc-200/80 px-2.5 py-2">
              <Search size={13} aria-hidden="true" className="shrink-0 text-zinc-400"/>
              <input
                ref={searchInputRef}
                type="text"
                value={query}
                onChange={event => setQuery(event.target.value)}
                onKeyDown={handleKeyDown}
                aria-label={searchPlaceholder ?? L('搜索选项…', 'Search options…')}
                placeholder={searchPlaceholder ?? L('搜索选项…', 'Search options…')}
                data-testid={testId ? `${testId}-search` : 'custom-select-search'}
                className="h-7 min-w-0 flex-1 bg-transparent text-[16px] text-zinc-900 placeholder:text-zinc-400 focus:outline-none sm:h-6 sm:text-[12px]"
              />
              {query && (
                <HoverTooltip content={L('清空搜索', 'Clear search')}>
                  <button
                    type="button"
                    aria-label={L('清空搜索', 'Clear search')}
                    onClick={() => {
                      setQuery('');
                      if (shouldAutoFocusPanelInput()) searchInputRef.current?.focus();
                    }}
                    className="grid h-6 w-6 shrink-0 place-items-center rounded-md text-zinc-400 hover:bg-zinc-100 hover:text-zinc-700"
                  >
                    <X size={12}/>
                  </button>
                </HoverTooltip>
              )}
            </div>
          )}

          <div
            ref={listRef}
            style={{ maxHeight: `${coords.listMaxHeight}px` }}
            className="overflow-y-auto overscroll-contain p-1"
          >
            {loading && options.length === 0 ? (
              <div className="flex items-center justify-center gap-2 px-3 py-4 text-[12px] text-zinc-400">
                <LoaderCircle size={13} className="animate-spin"/>
                <span>{loadingText ?? L('加载中…', 'Loading…')}</span>
              </div>
            ) : filteredOptions.length === 0 ? (
              <div className="px-3 py-4 text-center text-[12px] text-zinc-400">
                {emptyText ?? L('未找到匹配选项', 'No matching options')}
              </div>
            ) : (
              filteredOptions.map((opt, index) => {
                const isSelected = opt.value === value;
                const isActive = index === activeIndex;
                return (
                  <button
                    key={`${index}:${opt.value}`}
                    type="button"
                    role="option"
                    aria-selected={isSelected}
                    disabled={opt.disabled}
                    data-option-index={index}
                    data-testid={testId ? `${testId}-option-${opt.value}` : undefined}
                    onMouseEnter={() => { if (!opt.disabled) setActiveIndex(index); }}
                    onClick={() => selectOption(opt)}
                    className={`flex min-h-[40px] w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[12.5px] transition-colors disabled:cursor-not-allowed disabled:opacity-45 sm:min-h-[34px] ${
                      isSelected
                        ? 'bg-zinc-100 font-medium text-zinc-900'
                        : isActive
                          ? 'bg-zinc-50 text-zinc-900'
                          : 'text-zinc-700 hover:bg-zinc-50'
                    }`}
                  >
                    {opt.icon && <span className="shrink-0">{opt.icon}</span>}
                    <span className="min-w-0 flex-1">
                      <span className="flex min-w-0 items-center gap-1.5">
                        <span className="min-w-0 truncate" title={opt.label}>{opt.label}</span>
                        {opt.badge && (
                          <span className="shrink-0 rounded-full border border-zinc-200 bg-zinc-50 px-1.5 py-px text-[10px] font-medium leading-4 text-zinc-500">
                            {opt.badge}
                          </span>
                        )}
                      </span>
                      {opt.sublabel && (
                        <span className="block truncate font-mono text-[11px] font-normal text-zinc-400" title={opt.sublabel}>
                          {opt.sublabel}
                        </span>
                      )}
                    </span>
                    {isSelected && <Check size={13} aria-hidden="true" className="shrink-0 text-zinc-900"/>}
                  </button>
                );
              })
            )}
          </div>
        </div>,
        document.body
      )}
    </>
  );
}
