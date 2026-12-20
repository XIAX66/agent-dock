import { useCallback, useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import { createPortal } from 'react-dom';
import { Check, ChevronDown } from 'lucide-react';
import { useBi } from '../i18n';

export interface StewardSelectOption {
  value: string;
  label: string;
  sublabel?: string;
}

/**
 * 极简自定义 Popover/Listbox 选择器（彻底替代浏览器原生 `<select>`）：
 * - 支持键盘 ↑/↓/Home/End/Enter/Esc、外部点击收起与自动上下防裁切定位；
 * - 严格遵循 Copilot Hub v2 黑白灰美学，亮/暗双主题高对比，零 backdrop-filter。
 */
export function StewardSelect({
  value,
  options,
  disabled = false,
  ariaLabel,
  placeholder,
  testId,
  className = '',
  onChange
}: {
  value: string;
  options: readonly StewardSelectOption[];
  disabled?: boolean;
  ariaLabel: string;
  placeholder?: string;
  testId?: string;
  className?: string;
  onChange(value: string): void;
}) {
  const L = useBi();
  const [open, setOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(-1);
  const [coords, setCoords] = useState<{ left: number; top: number; width: number; placeAbove: boolean }>({
    left: 0,
    top: 0,
    width: 200,
    placeAbove: false
  });
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);

  const selected = options.find(opt => opt.value === value) ?? options[0];

  const updateCoords = useCallback(() => {
    const el = triggerRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const width = Math.max(rect.width, 196);
    const estHeight = Math.min(248, options.length * 36 + 12);
    const spaceBelow = window.innerHeight - rect.bottom - 10;
    const placeAbove = spaceBelow < estHeight && rect.top > estHeight + 10;
    const left = Math.max(8, Math.min(rect.left, window.innerWidth - width - 8));
    const top = placeAbove ? rect.top - 4 : rect.bottom + 4;
    setCoords({ left, top, width, placeAbove });
  }, [options.length]);

  useLayoutEffect(() => {
    if (!open) return;
    updateCoords();
    const idx = Math.max(0, options.findIndex(opt => opt.value === value));
    setActiveIndex(idx);
  }, [open, options, updateCoords, value]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (triggerRef.current?.contains(target) || menuRef.current?.contains(target)) return;
      setOpen(false);
    };
    const onResizeOrScroll = () => updateCoords();
    document.addEventListener('pointerdown', onPointerDown, true);
    window.addEventListener('resize', onResizeOrScroll);
    window.addEventListener('scroll', onResizeOrScroll, true);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true);
      window.removeEventListener('resize', onResizeOrScroll);
      window.removeEventListener('scroll', onResizeOrScroll, true);
    };
  }, [open, updateCoords]);

  const selectValue = (nextValue: string) => {
    onChange(nextValue);
    setOpen(false);
    triggerRef.current?.focus();
  };

  const onKeyDown = (event: ReactKeyboardEvent<HTMLElement>) => {
    if (disabled || options.length === 0) return;
    if (!open) {
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp' || event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        setOpen(true);
      }
      return;
    }
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      setOpen(false);
      triggerRef.current?.focus();
    } else if (event.key === 'ArrowDown') {
      event.preventDefault();
      setActiveIndex(idx => (idx + 1) % options.length);
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      setActiveIndex(idx => (idx <= 0 ? options.length - 1 : idx - 1));
    } else if (event.key === 'Home') {
      event.preventDefault();
      setActiveIndex(0);
    } else if (event.key === 'End') {
      event.preventDefault();
      setActiveIndex(options.length - 1);
    } else if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      const picked = options[activeIndex];
      if (picked) selectValue(picked.value);
    } else if (event.key === 'Tab') {
      setOpen(false);
    }
  };

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        role="combobox"
        aria-label={ariaLabel}
        aria-haspopup="listbox"
        aria-expanded={open}
        data-testid={testId}
        disabled={disabled || options.length === 0}
        onClick={() => setOpen(v => !v)}
        onKeyDown={onKeyDown}
        className={`inline-flex h-8 min-w-0 items-center justify-between gap-2 rounded-lg border border-zinc-200 bg-canvas px-2.5 text-left text-[12.5px] text-zinc-900 transition-colors hover:border-zinc-300 hover:bg-zinc-50 focus-visible:border-zinc-400 focus-visible:outline-none disabled:opacity-45 ${className}`}
      >
        <span className="min-w-0 flex-1 truncate">
          {selected ? (
            <>
              <span className="font-medium text-zinc-900">{selected.label}</span>
              {selected.sublabel && <span className="ml-1.5 text-[11.5px] text-zinc-400">{selected.sublabel}</span>}
            </>
          ) : (
            <span className="text-zinc-400">{placeholder ?? L('请选择', 'Select…')}</span>
          )}
        </span>
        <ChevronDown size={13} aria-hidden="true" className={`shrink-0 text-zinc-400 transition-transform duration-150 ${open ? 'rotate-180' : ''}`}/>
      </button>
      {open && typeof document !== 'undefined' && createPortal(
        <div
          ref={menuRef}
          role="listbox"
          aria-label={ariaLabel}
          data-testid={testId ? `${testId}-listbox` : 'steward-select-listbox'}
          onKeyDown={onKeyDown}
          style={{
            position: 'fixed',
            left: `${coords.left}px`,
            top: `${coords.top}px`,
            width: `${coords.width}px`,
            transform: coords.placeAbove ? 'translateY(-100%)' : undefined,
            zIndex: 95
          }}
          className="max-h-[248px] overflow-y-auto overscroll-contain rounded-xl border border-zinc-200 bg-[rgb(var(--elevated))] p-1 shadow-[0_12px_36px_rgba(0,0,0,0.14)]"
        >
          {options.map((opt, index) => {
            const isSelected = opt.value === value;
            const isActive = index === activeIndex;
            return (
              <button
                key={opt.value}
                type="button"
                role="option"
                aria-selected={isSelected}
                data-testid={testId ? `${testId}-option-${opt.value}` : undefined}
                onMouseEnter={() => setActiveIndex(index)}
                onClick={() => selectValue(opt.value)}
                className={`flex min-h-[34px] w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[12.5px] transition-colors ${
                  isSelected
                    ? 'bg-zinc-100 font-medium text-zinc-900'
                    : isActive
                      ? 'bg-zinc-50 text-zinc-900'
                      : 'text-zinc-700 hover:bg-zinc-50'
                }`}
              >
                <span className="min-w-0 flex-1">
                  <span className="block truncate">{opt.label}</span>
                  {opt.sublabel && (
                    <span className="block truncate text-[11px] font-normal text-zinc-400">{opt.sublabel}</span>
                  )}
                </span>
                {isSelected && <Check size={13} className="shrink-0 text-zinc-900"/>}
              </button>
            );
          })}
        </div>,
        document.body
      )}
    </>
  );
}
