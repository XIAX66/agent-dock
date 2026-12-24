import { MAX_LARK_REACTION_TRIGGER_EMOJIS } from '@agent-dock/agent-dock-shared';
import { Check, ChevronDown, Plus, Search, X } from 'lucide-react';
import { useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { createPortal } from 'react-dom';
import {
  QUICK_PICK_REACTION_EMOJIS,
  filterReactionEmojiRows,
  reactionEmojiCustomValues,
  reactionEmojiListRows,
  reactionEmojiRows,
  reactionEmojiSelection,
  reactionEmojiSelections,
  removeReactionEmojiValue,
  resolveCustomReactionEmojiCandidate,
  toggleReactionEmojiValue
} from './lark-avatar-emoji';
import { InlineFieldError, RequiredMark } from './settings/SettingsPrimitives';
import { useBi, useLocale } from './i18n';
import {
  blurActiveEditableElement,
  shouldAutoFocusPanelInput,
  useIsMobileViewport,
  useVisualViewportOverlayStyle
} from './mobile-ui';

/** 页面/面板滚动时收起菜单；菜单自己的滚动不能触发收起，否则列表一滚就消失。 */
export function shouldCloseEmojiMenuOnScroll(menu: Pick<HTMLElement, 'contains'> | null, target: EventTarget | null): boolean {
  return !(menu && target && menu.contains(target as Node));
}

export type ReactionEmojiOptionListProps =
  | {
      multiple?: false;
      value: string;
      onPick(code: string): void;
      /** 是否展示顶部「未选择」空项（默认 true 兼容旧调用；必填场景如确认表情传 false）。 */
      allowEmpty?: boolean;
      searchQuery?: string;
      onSearchChange?(value: string): void;
    }
  | {
      multiple: true;
      values: readonly string[];
      onToggle(code: string): void;
      max?: number;
      searchQuery?: string;
      onSearchChange?(value: string): void;
      onClear?(): void;
      onDone?(): void;
    };

/**
 * 表情选项列表（支持单选与多选模式）；单独导出便于用 renderToStaticMarkup 做渲染测试。
 */
export function ReactionEmojiOptionList(props: ReactionEmojiOptionListProps) {
  const L = useBi();
  const locale = useLocale();

  if (props.multiple) {
    const max = props.max ?? MAX_LARK_REACTION_TRIGGER_EMOJIS;
    const query = props.searchQuery ?? '';
    const allRows = reactionEmojiListRows(props.values, locale);
    const filteredRows = filterReactionEmojiRows(allRows, query);
    const customCandidate = resolveCustomReactionEmojiCandidate(query, props.values);
    const selectedKeys = new Set(
      reactionEmojiSelections(props.values, locale).map(item => item.code.toLowerCase())
    );
    const atLimit = selectedKeys.size >= max;
    const quickPickRows = QUICK_PICK_REACTION_EMOJIS
      .map(code => allRows.find(row => row.code === code))
      .filter((row): row is NonNullable<typeof row> => Boolean(row));

    const handleAddCustom = () => {
      if (!customCandidate || atLimit) return;
      props.onToggle(customCandidate.code);
      props.onSearchChange?.('');
    };

    return (
      <div className="flex min-h-0 flex-1 flex-col">
        {props.onSearchChange && (
          <div className="shrink-0 border-b border-zinc-100 px-2.5 pb-2 pt-2">
            <div className="relative flex items-center">
              <Search size={14} className="pointer-events-none absolute left-2.5 text-zinc-400" aria-hidden="true" />
              <input
                type="text"
                value={query}
                autoFocus={shouldAutoFocusPanelInput()}
                data-testid="reaction-emoji-search-input"
                aria-label={L('搜索触发表情', 'Search trigger emojis')}
                placeholder={L('搜索名称或输入飞书代码（如 OnIt / OK / DONE）', 'Search name or enter Lark code (e.g. OnIt, OK, DONE)...')}
                onChange={event => props.onSearchChange?.(event.target.value)}
                onKeyDown={event => {
                  if (event.key === 'Enter' && filteredRows.length === 0 && customCandidate && !atLimit) {
                    event.preventDefault();
                    handleAddCustom();
                  }
                }}
                className="h-10 w-full rounded-lg border border-zinc-200 bg-zinc-50/70 pl-8 pr-8 text-[16px] text-zinc-900 placeholder:text-zinc-400 outline-none transition-colors focus:border-zinc-400 focus:bg-white sm:h-8 sm:text-[12px]"
              />
              {query && (
                <button
                  type="button"
                  aria-label={L('清空搜索', 'Clear search')}
                  onClick={() => props.onSearchChange?.('')}
                  className="absolute right-1.5 grid h-7 w-7 place-items-center rounded-md text-zinc-400 hover:bg-zinc-200/70 hover:text-zinc-700 sm:h-5 sm:w-5"
                >
                  <X size={12} />
                </button>
              )}
            </div>
            {!query.trim() && quickPickRows.length > 0 && (
              <div className="mt-2 flex flex-wrap items-center gap-1.5" data-testid="reaction-emoji-quick-picks">
                <span className="text-[10.5px] font-medium text-zinc-400">{L('常用快选', 'Quick pick')}</span>
                {quickPickRows.map(row => {
                  const active = selectedKeys.has(row.code.toLowerCase());
                  const disabled = !active && atLimit;
                  return (
                    <button
                      key={row.code}
                      type="button"
                      disabled={disabled}
                      data-testid={`reaction-emoji-quick-${row.code}`}
                      aria-pressed={active}
                      onClick={() => props.onToggle(row.code)}
                      className={`inline-flex min-h-[32px] items-center gap-1 rounded-full border px-2.5 py-0.5 text-[11.5px] font-medium transition-colors sm:min-h-0 sm:px-2 sm:py-0.5 sm:text-[11px] ${
                        active
                          ? 'border-accent bg-accent text-accent-fg'
                          : disabled
                            ? 'cursor-not-allowed border-zinc-200 bg-zinc-50 text-zinc-400 opacity-50'
                            : 'border-zinc-200 bg-white text-zinc-700 hover:border-zinc-300 hover:bg-zinc-50'
                      }`}
                    >
                      <span aria-hidden="true" className="text-[13px] leading-none">{row.emoji}</span>
                      <span>{row.code}</span>
                    </button>
                  );
                })}
              </div>
            )}
            {atLimit && (
              <p
                data-testid="reaction-emoji-limit-notice"
                className="mt-2 rounded-lg border border-amber-200/80 bg-amber-50 px-2.5 py-1 text-[11px] leading-4 text-amber-700"
              >
                {L(`已达上限（最多 ${max} 个），取消部分后可继续添加。`, `Limit reached (max ${max}); deselect one to add another.`)}
              </p>
            )}
          </div>
        )}
        <div
          role="listbox"
          aria-multiselectable="true"
          aria-label={L('常用飞书 emoji（可多选）', 'Common Lark Emojis (multi-select)')}
          className="min-h-0 flex-1 overflow-y-auto overscroll-contain p-1.5"
        >
          {filteredRows.length === 0 && !customCandidate ? (
            <p className="px-3 py-6 text-center text-[12px] text-zinc-400">
              {L(
                '未找到匹配的飞书表情；自定义代码仅支持字母、数字与下划线（如 OnIt / Typing）',
                'No matching Lark emojis found; custom codes accept letters, digits, and underscores (e.g. OnIt, Typing)'
              )}
            </p>
          ) : (
            <>
              {filteredRows.map(row => {
                const active = selectedKeys.has(row.code.toLowerCase());
                const disabled = !active && atLimit;
                return (
                  <button
                    key={row.code}
                    type="button"
                    role="option"
                    disabled={disabled}
                    aria-selected={active}
                    data-emoji-code={row.code}
                    onClick={() => props.onToggle(row.code)}
                    className={`flex min-h-[44px] w-full items-center gap-2.5 rounded-xl px-3 py-2 text-left transition-colors focus-visible:outline-none sm:min-h-0 sm:rounded-lg sm:px-2.5 sm:py-1.5 ${
                      active
                        ? 'bg-accent-soft/80'
                        : disabled
                          ? 'cursor-not-allowed opacity-45'
                          : 'hover:bg-zinc-50 focus-visible:bg-zinc-50'
                    }`}
                  >
                    <span
                      aria-hidden="true"
                      className={`grid h-4 w-4 shrink-0 place-items-center rounded border transition-colors ${
                        active
                          ? 'border-accent bg-accent text-accent-fg'
                          : 'border-zinc-300 bg-white text-transparent'
                      }`}
                    >
                      <Check size={11} />
                    </span>
                    <span aria-hidden="true" className="grid h-7 w-7 shrink-0 place-items-center rounded-md bg-white text-[17px] shadow-[0_1px_3px_rgba(24,24,27,.08)] sm:h-6 sm:w-6 sm:text-[16px]">
                      {row.emoji}
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className={`block truncate text-[13px] font-medium sm:text-[12px] ${row.custom ? 'text-amber-700' : 'text-zinc-800'}`}>
                        {row.label}
                      </span>
                      {row.custom && (
                        <span className="block text-[10px] leading-4 text-amber-600">
                          {L('不在常用集合，仍会保留', 'Custom emoji (preserved)')}
                        </span>
                      )}
                    </span>
                    <span className="shrink-0 font-mono text-[10px] text-zinc-400">{row.code}</span>
                  </button>
                );
              })}
              {customCandidate && (
                <div className={filteredRows.length > 0 ? 'mt-1 border-t border-zinc-100 pt-1' : ''}>
                  <button
                    type="button"
                    disabled={atLimit}
                    data-testid="reaction-emoji-add-custom"
                    data-custom-emoji-code={customCandidate.code}
                    onClick={handleAddCustom}
                    className={`flex min-h-[44px] w-full items-center gap-2.5 rounded-xl border px-3 py-2 text-left transition-colors focus-visible:outline-none sm:min-h-0 sm:rounded-lg sm:px-2.5 sm:py-1.5 ${
                      atLimit
                        ? 'cursor-not-allowed border-zinc-200 bg-zinc-50 opacity-45'
                        : 'border-zinc-200 bg-zinc-50/90 hover:border-zinc-300 hover:bg-zinc-100/80 focus-visible:bg-zinc-100/80'
                    }`}
                  >
                    <span
                      aria-hidden="true"
                      className="grid h-6 w-6 shrink-0 place-items-center rounded-md bg-accent text-accent-fg"
                    >
                      <Plus size={13} />
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-[13px] font-medium text-zinc-900 sm:text-[12px]">
                        {L(
                          `添加自定义表情代码「${customCandidate.code}」`,
                          `Add custom emoji code "${customCandidate.code}"`
                        )}
                      </span>
                      <span className="block text-[10px] leading-4 text-zinc-500">
                        {L('按飞书 emoji_type 原样保存，与 /reaction emoji add 一致', 'Saved as raw Lark emoji_type, matching /reaction emoji add')}
                      </span>
                    </span>
                    <span className="shrink-0 font-mono text-[10px] text-zinc-500">{customCandidate.code}</span>
                  </button>
                </div>
              )}
            </>
          )}
          <p className="px-2.5 pb-1 pt-1.5 text-[10px] leading-4 text-zinc-400">
            {L(
              '可勾选多个触发表情，命中任意一个即触发；可直接输入飞书 emoji_type 代码添加自定义表情。',
              'Select multiple trigger emojis; any match fires a turn. Type any valid Lark emoji_type code to add a custom emoji.'
            )}
          </p>
        </div>
        {(props.onClear || props.onDone) && (
          <div className="flex shrink-0 items-center justify-between gap-2 border-t border-zinc-100 bg-zinc-50/70 px-3 py-2">
            <span className="text-[11px] font-medium text-zinc-500">
              {L(`已选 ${selectedKeys.size} / ${max}`, `${selectedKeys.size} / ${max} selected`)}
            </span>
            <div className="flex items-center gap-1.5">
              {props.onClear && selectedKeys.size > 0 && (
                <button
                  type="button"
                  data-testid="reaction-emoji-clear-all"
                  onClick={props.onClear}
                  className="inline-flex min-h-[36px] items-center rounded-lg border border-zinc-200 bg-white px-2.5 text-[12px] font-medium text-zinc-600 transition-colors hover:bg-zinc-100 sm:min-h-0 sm:h-7 sm:px-2 sm:text-[11px]"
                >
                  {L('清空', 'Clear')}
                </button>
              )}
              {props.onDone && (
                <button
                  type="button"
                  data-testid="reaction-emoji-done-btn"
                  onClick={props.onDone}
                  className="inline-flex min-h-[36px] items-center rounded-lg bg-accent px-3 text-[12px] font-medium text-accent-fg transition-opacity hover:opacity-90 sm:min-h-0 sm:h-7 sm:px-2.5 sm:text-[11px]"
                >
                  {L('完成', 'Done')}
                </button>
              )}
            </div>
          </div>
        )}
      </div>
    );
  }

  const allowEmpty = props.allowEmpty !== false;
  const query = props.searchQuery ?? '';
  const allRows = reactionEmojiRows(props.value, locale);
  const filteredRows = props.onSearchChange ? filterReactionEmojiRows(allRows, query) : allRows;
  const customCandidate = props.onSearchChange
    ? resolveCustomReactionEmojiCandidate(query, props.value ? [props.value] : [])
    : undefined;
  const selected = reactionEmojiSelection(props.value, locale);
  const quickPickRows = props.onSearchChange
    ? QUICK_PICK_REACTION_EMOJIS
        .map(code => allRows.find(row => row.code === code))
        .filter((row): row is NonNullable<typeof row> => Boolean(row))
    : [];

  const handleUseCustom = () => {
    if (!customCandidate) return;
    props.onPick(customCandidate.code);
  };

  if (props.onSearchChange) {
    return (
      <div className="flex min-h-0 flex-1 flex-col">
        <div className="shrink-0 border-b border-zinc-100 px-2.5 pb-2 pt-2">
          <div className="relative flex items-center">
            <Search size={14} className="pointer-events-none absolute left-2.5 text-zinc-400" aria-hidden="true" />
            <input
              type="text"
              value={query}
              autoFocus={shouldAutoFocusPanelInput()}
              data-testid="reaction-emoji-search-input"
              aria-label={L('搜索飞书表情', 'Search Lark emojis')}
              placeholder={L('搜索名称或输入飞书代码（如 OnIt / OK / DONE）', 'Search name or enter Lark code (e.g. OnIt, OK, DONE)...')}
              onChange={event => props.onSearchChange?.(event.target.value)}
              onKeyDown={event => {
                if (event.key === 'Enter' && filteredRows.length === 0 && customCandidate) {
                  event.preventDefault();
                  handleUseCustom();
                }
              }}
              className="h-10 w-full rounded-lg border border-zinc-200 bg-zinc-50/70 pl-8 pr-8 text-[16px] text-zinc-900 placeholder:text-zinc-400 outline-none transition-colors focus:border-zinc-400 focus:bg-white sm:h-8 sm:text-[12px]"
            />
            {query && (
              <button
                type="button"
                aria-label={L('清空搜索', 'Clear search')}
                onClick={() => props.onSearchChange?.('')}
                className="absolute right-1.5 grid h-7 w-7 place-items-center rounded-md text-zinc-400 hover:bg-zinc-200/70 hover:text-zinc-700 sm:h-5 sm:w-5"
              >
                <X size={12} />
              </button>
            )}
          </div>
          {!query.trim() && quickPickRows.length > 0 && (
            <div className="mt-2 flex flex-wrap items-center gap-1.5" data-testid="reaction-emoji-quick-picks">
              <span className="text-[10.5px] font-medium text-zinc-400">{L('常用快选', 'Quick pick')}</span>
              {quickPickRows.map(row => {
                const active = selected?.code.toLowerCase() === row.code.toLowerCase();
                return (
                  <button
                    key={row.code}
                    type="button"
                    data-testid={`reaction-emoji-quick-${row.code}`}
                    aria-pressed={active}
                    onClick={() => props.onPick(row.code)}
                    className={`inline-flex min-h-[32px] items-center gap-1 rounded-full border px-2.5 py-0.5 text-[11.5px] font-medium transition-colors sm:min-h-0 sm:px-2 sm:py-0.5 sm:text-[11px] ${
                      active
                        ? 'border-accent bg-accent text-accent-fg'
                        : 'border-zinc-200 bg-white text-zinc-700 hover:border-zinc-300 hover:bg-zinc-50'
                    }`}
                  >
                    <span aria-hidden="true" className="text-[13px] leading-none">{row.emoji}</span>
                    <span>{row.code}</span>
                  </button>
                );
              })}
            </div>
          )}
        </div>
        <div
          role="listbox"
          aria-label={L('常用飞书 emoji', 'Common Lark Emojis')}
          className="min-h-0 flex-1 overflow-y-auto overscroll-contain p-1.5"
        >
          {allowEmpty && !query.trim() && (
            <button
              type="button"
              role="option"
              aria-selected={!selected}
              data-emoji-code=""
              onClick={() => props.onPick('')}
              className="flex min-h-[44px] w-full items-center gap-2.5 rounded-xl px-3 py-2 text-left text-zinc-600 transition-colors hover:bg-zinc-100 focus-visible:bg-zinc-100 focus-visible:outline-none sm:min-h-0 sm:rounded-lg sm:px-2.5"
            >
              <span aria-hidden="true" className="grid h-7 w-7 shrink-0 place-items-center rounded-md bg-zinc-100 text-[14px] text-zinc-400 sm:h-6 sm:w-6 sm:text-[13px]">＋</span>
              <span className="min-w-0 flex-1 text-[13px] font-medium sm:text-[12px]">{L('未选择', 'Not selected')}</span>
              <span className="font-mono text-[10px] text-zinc-400">--</span>
            </button>
          )}
          {filteredRows.length === 0 && !customCandidate ? (
            <p className="px-3 py-6 text-center text-[12px] text-zinc-400">
              {L(
                '未找到匹配的飞书表情；自定义代码仅支持字母、数字与下划线（如 OnIt / Typing）',
                'No matching Lark emojis found; custom codes accept letters, digits, and underscores (e.g. OnIt, Typing)'
              )}
            </p>
          ) : (
            <>
              {filteredRows.map(row => {
                const active = selected?.code.toLowerCase() === row.code.toLowerCase();
                return (
                  <button
                    key={row.code}
                    type="button"
                    role="option"
                    aria-selected={active}
                    data-emoji-code={row.code}
                    onClick={() => props.onPick(row.code)}
                    className={`flex min-h-[44px] w-full items-center gap-2.5 rounded-xl px-3 py-2 text-left transition-colors focus-visible:outline-none sm:min-h-0 sm:rounded-lg sm:px-2.5 sm:py-1.5 ${active ? 'bg-accent-soft/80' : 'hover:bg-zinc-50 focus-visible:bg-zinc-50'}`}
                  >
                    <span aria-hidden="true" className="grid h-7 w-7 shrink-0 place-items-center rounded-md bg-white text-[17px] shadow-[0_1px_3px_rgba(24,24,27,.08)] sm:h-6 sm:w-6 sm:text-[16px]">{row.emoji}</span>
                    <span className="min-w-0 flex-1">
                      <span className={`block truncate text-[13px] font-medium sm:text-[12px] ${row.custom ? 'text-amber-700' : 'text-zinc-800'}`}>{row.label}</span>
                      {row.custom && <span className="block text-[10px] leading-4 text-amber-600">{L('不在常用集合，仍会保留', 'Custom emoji (preserved)')}</span>}
                    </span>
                    <span className="shrink-0 font-mono text-[10px] text-zinc-400">{row.code}</span>
                    <span className={`grid h-4 w-4 shrink-0 place-items-center ${active ? 'text-zinc-700' : 'text-transparent'}`}><Check size={13} /></span>
                  </button>
                );
              })}
              {customCandidate && (
                <div className={filteredRows.length > 0 ? 'mt-1 border-t border-zinc-100 pt-1' : ''}>
                  <button
                    type="button"
                    data-testid="reaction-emoji-add-custom"
                    data-custom-emoji-code={customCandidate.code}
                    onClick={handleUseCustom}
                    className="flex min-h-[44px] w-full items-center gap-2.5 rounded-xl border border-zinc-200 bg-zinc-50/90 px-3 py-2 text-left transition-colors hover:border-zinc-300 hover:bg-zinc-100/80 focus-visible:bg-zinc-100/80 focus-visible:outline-none sm:min-h-0 sm:rounded-lg sm:px-2.5 sm:py-1.5"
                  >
                    <span aria-hidden="true" className="grid h-6 w-6 shrink-0 place-items-center rounded-md bg-accent text-accent-fg">
                      <Plus size={13} />
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-[13px] font-medium text-zinc-900 sm:text-[12px]">
                        {L(
                          `使用自定义表情代码「${customCandidate.code}」`,
                          `Use custom emoji code "${customCandidate.code}"`
                        )}
                      </span>
                      <span className="block text-[10px] leading-4 text-zinc-500">
                        {L('按飞书 emoji_type 原样保存', 'Saved as raw Lark emoji_type')}
                      </span>
                    </span>
                    <span className="shrink-0 font-mono text-[10px] text-zinc-500">{customCandidate.code}</span>
                  </button>
                </div>
              )}
            </>
          )}
          <p className="px-2.5 pb-1 pt-1.5 text-[10px] leading-4 text-zinc-400">
            {L(
              '支持从常用飞书表情选择，或直接输入任意合法飞书 emoji_type 代码。',
              'Pick a preset Lark emoji or type any valid Lark emoji_type code.'
            )}
          </p>
        </div>
      </div>
    );
  }

  return (
    <div role="listbox" aria-label={L('常用飞书 emoji', 'Common Lark Emojis')} className="p-0.5">
      {allowEmpty && (
        <button
          type="button"
          role="option"
          aria-selected={!selected}
          data-emoji-code=""
          onClick={() => props.onPick('')}
          className="flex min-h-[44px] w-full items-center gap-2.5 rounded-xl px-3 py-2 text-left text-zinc-600 transition-colors hover:bg-zinc-100 focus-visible:bg-zinc-100 focus-visible:outline-none sm:min-h-0 sm:rounded-lg sm:px-2.5"
        >
          <span aria-hidden="true" className="grid h-7 w-7 shrink-0 place-items-center rounded-md bg-zinc-100 text-[14px] text-zinc-400 sm:h-6 sm:w-6 sm:text-[13px]">＋</span>
          <span className="min-w-0 flex-1 text-[13px] font-medium sm:text-[12px]">{L('未选择', 'Not selected')}</span>
          <span className="font-mono text-[10px] text-zinc-400">--</span>
        </button>
      )}
      {allRows.map(row => {
        const active = selected?.code === row.code;
        return (
          <button
            key={row.code}
            type="button"
            role="option"
            aria-selected={active}
            data-emoji-code={row.code}
            onClick={() => props.onPick(row.code)}
            className={`flex min-h-[44px] w-full items-center gap-2.5 rounded-xl px-3 py-2 text-left transition-colors focus-visible:outline-none sm:min-h-0 sm:rounded-lg sm:px-2.5 ${active ? 'bg-zinc-100' : 'hover:bg-zinc-50 focus-visible:bg-zinc-50'}`}
          >
            <span aria-hidden="true" className="grid h-7 w-7 shrink-0 place-items-center rounded-md bg-white text-[17px] shadow-[0_1px_3px_rgba(24,24,27,.08)] sm:h-6 sm:w-6 sm:text-[16px]">{row.emoji}</span>
            <span className="min-w-0 flex-1">
              <span className={`block truncate text-[13px] font-medium sm:text-[12px] ${row.custom ? 'text-amber-700' : 'text-zinc-800'}`}>{row.label}</span>
              {row.custom && <span className="block text-[10px] leading-4 text-amber-600">{L('不在常用集合，仍会保留', 'Custom emoji (preserved)')}</span>}
            </span>
            <span className="shrink-0 font-mono text-[10px] text-zinc-400">{row.code}</span>
            <span className={`grid h-4 w-4 shrink-0 place-items-center ${active ? 'text-zinc-700' : 'text-transparent'}`}><Check size={13} /></span>
          </button>
        );
      })}
      <p className="px-2.5 pb-1 pt-1.5 text-[10px] leading-4 text-zinc-400">{L('只列出常用飞书 emoji 代码；已有配置不在列表时会置顶保留。', 'Shows common Lark emoji codes; custom configured values stay pinned on top.')}</p>
    </div>
  );
}

export type ReactionEmojiPickerProps =
  | {
      multiple?: false;
      value: string;
      onChange(value: string): void;
      allowEmpty?: boolean;
      searchable?: boolean;
      testId?: string;
      ariaLabel?: string;
      className?: string;
    }
  | {
      multiple: true;
      values: string[];
      onChange(values: string[]): void;
      max?: number;
      testId?: string;
      ariaLabel?: string;
      className?: string;
    };

/**
 * 表情触发的 emoji 选择器（支持单选兼容与多选模式）。
 * 用 portal + fixed 定位（桌面）与底部抽屉（移动端），避免被设置页的滚动容器裁掉；
 * 历史自定义值置顶显示，不会被静默清空。
 */
export function ReactionEmojiPicker(props: ReactionEmojiPickerProps) {
  const L = useBi();
  const locale = useLocale();
  const isMobile = useIsMobileViewport();
  const trigger = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [style, setStyle] = useState<CSSProperties>({});
  const mobileOverlayStyle = useVisualViewportOverlayStyle(open && isMobile);

  const isMultiple = props.multiple === true;
  const allowEmpty = !isMultiple ? props.allowEmpty !== false : true;
  const singleSearchable = !isMultiple ? props.searchable !== false : false;
  const max = isMultiple ? (props.max ?? MAX_LARK_REACTION_TRIGGER_EMOJIS) : 1;
  const singleSelected = !isMultiple ? reactionEmojiSelection(props.value, locale) : undefined;
  const multiSelections = useMemo(
    () => (isMultiple ? reactionEmojiSelections(props.values, locale) : []),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [isMultiple, isMultiple ? props.values : null, locale]
  );

  const closeMenu = () => {
    setOpen(false);
    setSearchQuery('');
  };

  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape') closeMenu(); };
    document.addEventListener('keydown', onKey);
    if (isMobile) {
      return () => { document.removeEventListener('keydown', onKey); };
    }
    const dismiss = (event: PointerEvent) => {
      const target = event.target as Node;
      if (trigger.current?.contains(target) || menu.current?.contains(target)) return;
      closeMenu();
    };
    const close = () => closeMenu();
    const onScroll = (event: Event) => {
      if (shouldCloseEmojiMenuOnScroll(menu.current, event.target)) close();
    };
    document.addEventListener('pointerdown', dismiss);
    window.addEventListener('scroll', onScroll, true);
    window.addEventListener('resize', close);
    return () => {
      document.removeEventListener('pointerdown', dismiss);
      window.removeEventListener('scroll', onScroll, true);
      window.removeEventListener('resize', close);
      document.removeEventListener('keydown', onKey);
    };
  }, [open, isMobile]);

  const activate = () => {
    if (open) { closeMenu(); return; }
    if (isMobile) blurActiveEditableElement();
    const rect = trigger.current?.getBoundingClientRect();
    if (rect && !isMobile) {
      const width = isMultiple || singleSearchable
        ? Math.min(410, Math.max(340, rect.width), window.innerWidth - 16)
        : Math.min(380, Math.max(320, rect.width), window.innerWidth - 16);
      const below = window.innerHeight - rect.bottom - 12;
      const desiredHeight = isMultiple || singleSearchable ? 420 : 340;
      const openUp = below < 260 && rect.top > 280;
      setStyle({
        position: 'fixed',
        left: Math.max(8, Math.min(rect.left, window.innerWidth - width - 8)),
        width,
        maxHeight: Math.max(200, Math.min(desiredHeight, openUp ? rect.top - 12 : below)),
        ...(openUp ? { bottom: window.innerHeight - rect.top + 6 } : { top: rect.bottom + 6 })
      });
    }
    setOpen(true);
  };

  const handleToggle = (code: string) => {
    if (!isMultiple) return;
    props.onChange(toggleReactionEmojiValue(props.values, code, max));
  };

  const handleRemove = (code: string) => {
    if (!isMultiple) return;
    props.onChange(removeReactionEmojiValue(props.values, code));
  };

  const handleClear = () => {
    if (!isMultiple) return;
    props.onChange([]);
  };

  const sheetTitle = isMultiple
    ? L('选择目标触发表情（可多选）', 'Select Target Trigger Emojis')
    : (props.ariaLabel ?? L('选择飞书表情', 'Select Lark emoji'));

  return (
    <div className={props.className ?? 'mt-2'} data-testid={props.testId ?? (isMultiple ? 'reaction-emoji-multi-picker' : 'reaction-emoji-single-picker')}>
      {isMultiple ? (
        <div className="space-y-2">
          {multiSelections.length > 0 && (
            <div className="flex flex-wrap items-center gap-1.5" data-testid="reaction-emoji-selected-chips">
              {multiSelections.map(item => (
                <span
                  key={item.code}
                  data-testid={`reaction-emoji-chip-${item.code}`}
                  className={`inline-flex min-h-[34px] items-center gap-1.5 rounded-lg border pl-2 pr-1 text-[12px] font-medium transition-colors sm:min-h-[28px] ${
                    item.custom
                      ? 'border-amber-200 bg-amber-50 text-amber-800'
                      : 'border-zinc-200 bg-zinc-100/90 text-zinc-800'
                  }`}
                >
                  <span aria-hidden="true" className="text-[14px] leading-none">{item.emoji}</span>
                  <span className="max-w-[110px] truncate">{item.label}</span>
                  <span className={`font-mono text-[10px] ${item.custom ? 'text-amber-700' : 'text-zinc-500'}`}>{item.code}</span>
                  <button
                    type="button"
                    data-testid={`reaction-emoji-remove-${item.code}`}
                    aria-label={L(`移除 ${item.label} (${item.code})`, `Remove ${item.label} (${item.code})`)}
                    onClick={() => handleRemove(item.code)}
                    className={`ml-0.5 grid h-7 w-7 place-items-center rounded-md transition-colors sm:h-5 sm:w-5 ${
                      item.custom
                        ? 'text-amber-700 hover:bg-amber-200/60'
                        : 'text-zinc-500 hover:bg-zinc-200/80 hover:text-zinc-900'
                    }`}
                  >
                    <X size={12} />
                  </button>
                </span>
              ))}
            </div>
          )}

          <div className="flex items-center gap-2">
            <button
              ref={trigger}
              type="button"
              data-testid="reaction-emoji-picker-trigger"
              aria-label={L('选择目标触发表情（可多选）', 'Select target trigger emojis')}
              aria-haspopup="listbox"
              aria-expanded={open}
              onClick={activate}
              className="flex h-11 min-w-0 flex-1 items-center gap-2 rounded-xl border border-zinc-300 bg-white px-3 text-left outline-none transition-colors hover:border-zinc-400 focus-visible:border-zinc-500 sm:h-9 sm:flex-none sm:min-w-[230px] sm:rounded-lg sm:px-2.5"
            >
              <span aria-hidden="true" className="grid h-6 w-6 shrink-0 place-items-center rounded-md bg-zinc-100 text-zinc-600 sm:h-5 sm:w-5">
                <Plus size={13} />
              </span>
              <span className="min-w-0 flex-1 truncate text-[13px] font-medium text-zinc-800 sm:text-[12px]">
                {multiSelections.length === 0
                  ? L('选择触发表情（可多选）', 'Select trigger emojis')
                  : multiSelections.length >= max
                    ? L('已达上限，点击管理', 'Limit reached, manage')
                    : L('添加 / 调整触发表情', 'Add or adjust emojis')}
              </span>
              <span className="shrink-0 rounded-md bg-zinc-100 px-1.5 py-0.5 font-mono text-[10px] font-medium text-zinc-600">
                {multiSelections.length}/{max}
              </span>
              <ChevronDown size={15} className={`shrink-0 text-zinc-400 transition-transform sm:h-[14px] sm:w-[14px] ${open ? 'rotate-180' : ''}`} />
            </button>

            {multiSelections.length > 0 && (
              <button
                type="button"
                data-testid="reaction-emoji-inline-clear"
                onClick={handleClear}
                className="inline-flex min-h-[44px] shrink-0 items-center rounded-xl border border-zinc-200 bg-white px-3 text-[12px] font-medium text-zinc-600 transition-colors hover:bg-zinc-50 hover:text-zinc-900 sm:min-h-0 sm:h-9 sm:rounded-lg sm:px-2.5 sm:text-[11.5px]"
              >
                {L('清空全部', 'Clear all')}
              </button>
            )}
          </div>
        </div>
      ) : (
        <button
          ref={trigger}
          type="button"
          data-testid={props.testId ? `${props.testId}-trigger` : 'reaction-emoji-single-trigger'}
          aria-label={props.ariaLabel ?? L('选择触发 emoji', 'Select trigger emoji')}
          aria-haspopup="listbox"
          aria-expanded={open}
          onClick={activate}
          className="flex h-11 w-full items-center gap-2 rounded-xl border border-zinc-300 bg-white px-3 text-left outline-none transition-colors hover:border-zinc-400 focus-visible:border-zinc-500 sm:h-9 sm:max-w-[280px] sm:rounded-lg sm:px-2.5"
        >
          <span aria-hidden="true" className="grid h-7 w-7 shrink-0 place-items-center rounded-md bg-zinc-100 text-[16px] sm:h-6 sm:w-6 sm:text-[15px]">{singleSelected?.emoji ?? '＋'}</span>
          <span className="min-w-0 flex-1 truncate text-[13px] font-medium text-zinc-800 sm:text-[12px]">{singleSelected ? singleSelected.label : L('选择 emoji', 'Select emoji')}</span>
          <span className="shrink-0 font-mono text-[10px] text-zinc-400">{singleSelected?.code ?? L('未选择', 'Not selected')}</span>
          <ChevronDown size={15} className={`shrink-0 text-zinc-400 transition-transform sm:h-[14px] sm:w-[14px] ${open ? 'rotate-180' : ''}`} />
        </button>
      )}

      {open && createPortal(
        isMobile ? (
          <div
            onClick={event => { if (event.target === event.currentTarget) closeMenu(); }}
            style={mobileOverlayStyle}
            className="ui-overlay fixed inset-0 z-[75] flex flex-col justify-end bg-scrim/40 !p-0"
          >
            <div
              ref={menu}
              data-testid="reaction-emoji-mobile-sheet"
              role="dialog"
              aria-modal="true"
              aria-label={sheetTitle}
              className="ui-bottom-sheet flex max-h-[76dvh] w-full flex-col overflow-hidden rounded-t-[20px] border-t border-zinc-200 bg-elevated pb-[max(0.75rem,env(safe-area-inset-bottom))] shadow-[0_-16px_48px_rgba(0,0,0,0.2)]"
            >
              <div className="flex shrink-0 justify-center pb-1 pt-2.5" aria-hidden="true">
                <span className="h-1 w-9 rounded-full bg-zinc-300/90" />
              </div>
              <div className="flex shrink-0 items-center justify-between border-b border-zinc-100 px-4 py-2">
                <span className="text-[14px] font-semibold text-zinc-900">{sheetTitle}</span>
                <button
                  type="button"
                  aria-label={L('关闭表情选择', 'Close emoji picker')}
                  onClick={closeMenu}
                  className="grid h-11 w-11 place-items-center rounded-xl text-zinc-500 hover:bg-zinc-100 hover:text-zinc-900"
                >
                  <X size={18} />
                </button>
              </div>
              {isMultiple ? (
                <ReactionEmojiOptionList
                  multiple
                  values={props.values}
                  max={max}
                  searchQuery={searchQuery}
                  onSearchChange={setSearchQuery}
                  onToggle={handleToggle}
                  onClear={handleClear}
                  onDone={closeMenu}
                />
              ) : singleSearchable ? (
                <ReactionEmojiOptionList
                  value={props.value}
                  allowEmpty={allowEmpty}
                  searchQuery={searchQuery}
                  onSearchChange={setSearchQuery}
                  onPick={code => { props.onChange(code); closeMenu(); }}
                />
              ) : (
                <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain p-2">
                  <ReactionEmojiOptionList value={props.value} allowEmpty={allowEmpty} onPick={code => { props.onChange(code); closeMenu(); }} />
                </div>
              )}
            </div>
          </div>
        ) : (
          <div
            ref={menu}
            style={style}
            data-testid="reaction-emoji-popover"
            className="ui-popover z-[75] flex flex-col overflow-hidden rounded-xl border border-zinc-200 bg-elevated shadow-[0_16px_48px_rgba(0,0,0,.16)]"
          >
            {isMultiple ? (
              <ReactionEmojiOptionList
                multiple
                values={props.values}
                max={max}
                searchQuery={searchQuery}
                onSearchChange={setSearchQuery}
                onToggle={handleToggle}
                onClear={handleClear}
                onDone={closeMenu}
              />
            ) : singleSearchable ? (
              <ReactionEmojiOptionList
                value={props.value}
                allowEmpty={allowEmpty}
                searchQuery={searchQuery}
                onSearchChange={setSearchQuery}
                onPick={code => { props.onChange(code); closeMenu(); }}
              />
            ) : (
              <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
                <ReactionEmojiOptionList value={props.value} allowEmpty={allowEmpty} onPick={code => { props.onChange(code); closeMenu(); }} />
              </div>
            )}
          </div>
        ),
        document.body
      )}
    </div>
  );
}

/**
 * 可复用的「目标触发表情」设置卡片（支持多选、自定义值保留提示与空态告警）。
 * 抽成独立组件后，LarkAvatarPanel（main）与归位后的 LarkReactionTriggerPanel（#143）均可直接无损复用。
 */
export function ReactionTriggerEmojiCard({
  values,
  onChange,
  enabled,
  error,
  max = MAX_LARK_REACTION_TRIGGER_EMOJIS
}: {
  values: string[];
  onChange(values: string[]): void;
  enabled: boolean;
  error?: string;
  max?: number;
}) {
  const L = useBi();
  const customCodes = reactionEmojiCustomValues(values);

  return (
    <div
      className={`rounded-xl border px-3.5 py-3 transition-colors ${error ? 'border-red-300 ring-2 ring-red-500/15' : 'border-zinc-200'}`}
      data-settings-field="reaction-trigger-emoji"
      data-validation-field="reaction-trigger-emoji"
    >
      <div className="flex flex-wrap items-baseline justify-between gap-x-2 gap-y-0.5">
        <span className="text-[13px] font-medium text-zinc-900">
          {L('目标触发表情（Trigger Emoji）', 'Target Trigger Emojis')}
          {enabled && <RequiredMark />}
        </span>
        <span className="text-[11px] text-zinc-500">
          {L(`可多选（最多 ${max} 个）`, `Multi-select (max ${max})`)}
        </span>
      </div>
      <p className="mt-0.5 text-[11px] leading-5 text-zinc-500">
        {L(
          '可选择多个，命中任意一个即触发；同一人对同一条消息先后点多个命中表情仅触发一次。',
          'Select one or more emojis — any match triggers a turn. Multiple matching reactions by the same user on the same message only fire once.'
        )}
      </p>
      <ReactionEmojiPicker multiple values={values} onChange={onChange} max={max} />
      {customCodes.length > 0 && (
        <p className="mt-2 rounded-lg bg-amber-50 px-2.5 py-1.5 text-[11px] leading-4 text-amber-700">
          {L(
            `自定义值 ${customCodes.join('、')} 不在常用集合里，保存会继续保留；也可以点击标签上的 × 移除。`,
            `Custom value(s) ${customCodes.join(', ')} are preserved on save; click × on any chip to remove.`
          )}
        </p>
      )}
      {error ? (
        <InlineFieldError message={error} testId="reaction-trigger-emoji-error"/>
      ) : enabled && values.length === 0 ? (
        <p className="mt-2 rounded-lg bg-amber-50 px-2.5 py-1.5 text-[11px] leading-4 text-amber-700">
          {L('还没有选触发 emoji，请至少选择 1 个触发表情。', 'No trigger emoji selected yet; choose at least 1 emoji to trigger.')}
        </p>
      ) : null}
    </div>
  );
}
