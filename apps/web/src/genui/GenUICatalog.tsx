import { lazy, memo, Suspense, useMemo, useState } from 'react';
import {
  ArrowDown,
  ArrowUp,
  ArrowUpDown,
  ChevronRight,
  Download,
  ExternalLink,
  RotateCcw,
  Search,
  Send
} from 'lucide-react';
import {
  GENUI_TABLE_PAGE_SIZE,
  isSafeGenUiHref,
  type GenUIActionDescriptor,
  type GenUIChartSeries,
  type GenUINode
} from '@agent-dock/agent-dock-shared/genui';
import type { CalloutKind } from '@agent-dock/agent-dock-shared';
import { HoverTooltip } from '../HoverTooltip';
import { useBi } from '../i18n';
import { useActiveShellMode } from '../mobile/shell-mode';
import { exportTableAsCsv } from '../context-menu/table-export';
import { RichCallout } from '../rich-markdown/RichBlocks';
import {
  getGenUiUiState,
  resetGenUiStateValues,
  setGenUiStateValue,
  setGenUiUiState
} from './state-store';

/** Secondary lazy boundary: ECharts is ONLY downloaded when a surface actually renders a chart node. */
const LazyGenUIChart = lazy(() => import('./charts/GenUIChart'));

export interface GenUIRenderContext {
  surfaceKey: string;
  themeMode?: 'light' | 'dark';
  staticExport?: boolean;
  followUpDisabled?: boolean;
  followUpDisabledReason?: string;
  onFollowUp?: (message: string) => void;
  /** Bumped whenever surface local state changes (keeps Tabs/Accordion/DataTable synced). */
  stateVersion: number;
}

const GAP_MAP: Record<string, string> = {
  xs: 'gap-1.5',
  sm: 'gap-2.5',
  s: 'gap-2.5',
  md: 'gap-3.5',
  m: 'gap-3.5',
  lg: 'gap-5',
  l: 'gap-5'
};

const GAP_REM: Record<string, string> = {
  xs: '0.375rem',
  sm: '0.625rem',
  s: '0.625rem',
  md: '0.875rem',
  m: '0.875rem',
  lg: '1.25rem',
  l: '1.25rem'
};

function badgeToneClass(tone: unknown): string {
  switch (String(tone ?? 'neutral').toLowerCase()) {
    case 'positive':
      return 'border-emerald-200 bg-emerald-50 text-emerald-700 dark:text-emerald-300';
    case 'negative':
      return 'border-red-200 bg-red-50 text-red-700 dark:text-red-300';
    case 'warning':
      return 'border-amber-200 bg-amber-50 text-amber-800 dark:text-amber-300';
    case 'info':
      return 'border-sky-200 bg-sky-50 text-sky-700 dark:text-sky-300';
    default:
      return 'border-zinc-200 bg-zinc-100 text-zinc-700';
  }
}

function mapCalloutKind(rawTone: unknown): CalloutKind {
  switch (String(rawTone ?? 'note').toLowerCase()) {
    case 'tip':
    case 'positive':
      return 'tip';
    case 'important':
      return 'important';
    case 'warning':
      return 'warning';
    case 'caution':
    case 'negative':
      return 'caution';
    default:
      return 'note';
  }
}

function formatCellValue(value: unknown, colType?: string): string {
  if (value == null) return '—';
  if (typeof value === 'number') {
    if (colType === 'currency') return `$${value.toLocaleString('en-US')}`;
    if (colType === 'percent') return `${value}%`;
    return value.toLocaleString('en-US');
  }
  return String(value);
}

/** Lightweight inline SVG Sparkline (0 KB ECharts loaded). */
const SparklineView = memo(function SparklineView({
  values,
  label,
  tone,
  unit
}: {
  values: number[];
  label?: string;
  tone?: string;
  unit?: string;
}) {
  if (!values.length) return null;
  const min = Math.min(...values);
  const max = Math.max(...values);
  const range = max - min || 1;
  const width = 120;
  const height = 30;
  const pad = 3;
  const points = values.map((val, idx) => {
    const x = values.length === 1
      ? width / 2
      : pad + (idx / (values.length - 1)) * (width - pad * 2);
    const y = height - pad - ((val - min) / range) * (height - pad * 2);
    return `${x.toFixed(1)},${y.toFixed(1)}`;
  });
  const lastPoint = points[points.length - 1]!.split(',');
  const lastVal = values[values.length - 1]!;
  const strokeClass =
    tone === 'positive'
      ? 'stroke-emerald-600 dark:stroke-emerald-400'
      : tone === 'negative'
        ? 'stroke-red-600 dark:stroke-red-400'
        : tone === 'warning'
          ? 'stroke-amber-600 dark:stroke-amber-400'
          : tone === 'info'
            ? 'stroke-sky-600 dark:stroke-sky-400'
            : 'stroke-zinc-800';

  return (
    <div className="flex items-center justify-between gap-3 py-1" data-testid="genui-sparkline">
      <div className="min-w-0">
        {label ? <div className="truncate text-[12px] text-zinc-500">{label}</div> : null}
        <div className="font-mono text-[14px] font-semibold tabular-nums text-zinc-900">
          {lastVal.toLocaleString('en-US')}{unit ? ` ${unit}` : ''}
        </div>
      </div>
      <svg
        width={width}
        height={height}
        viewBox={`0 0 ${width} ${height}`}
        className="shrink-0 overflow-visible"
        aria-hidden="true"
      >
        <polyline
          fill="none"
          strokeWidth={1.8}
          strokeLinecap="round"
          strokeLinejoin="round"
          className={strokeClass}
          points={points.join(' ')}
        />
        <circle
          cx={Number(lastPoint[0])}
          cy={Number(lastPoint[1])}
          r={2.8}
          className="fill-zinc-900"
        />
      </svg>
    </div>
  );
});

interface DataTableUiState {
  sortCol: number | null;
  sortDir: 'asc' | 'desc';
  query: string;
  page: number;
}

const GenUIDataTable = memo(function GenUIDataTable({
  node,
  ctx
}: {
  node: GenUINode;
  ctx: GenUIRenderContext;
}) {
  const L = useBi();
  const headers = useMemo(
    () => (Array.isArray(node.props.headers) ? node.props.headers.map(String) : []),
    [node.props.headers]
  );
  const colTypes = useMemo(
    () => (Array.isArray(node.props.columnTypes) ? (node.props.columnTypes as Array<string | undefined>) : []),
    [node.props.columnTypes]
  );
  const rows = useMemo(
    () => (Array.isArray(node.props.rows) ? (node.props.rows as unknown[][]) : []),
    [node.props.rows]
  );
  const title = node.props.title != null ? String(node.props.title) : '';
  const searchable = node.props.searchable === true || rows.length > 8;

  const uiKey = `table:${node.id}`;
  const tableState = getGenUiUiState<DataTableUiState>(ctx.surfaceKey, uiKey, {
    sortCol: null,
    sortDir: 'asc',
    query: '',
    page: 0
  });

  const filteredRows = useMemo(() => {
    const q = tableState.query.trim().toLowerCase();
    const base = q
      ? rows.filter(row => row.some(cell => String(cell ?? '').toLowerCase().includes(q)))
      : rows;

    if (tableState.sortCol === null) return base;
    const colIdx = tableState.sortCol;
    const dir = tableState.sortDir === 'desc' ? -1 : 1;
    return [...base].sort((a, b) => {
      const av = a[colIdx];
      const bv = b[colIdx];
      const aNum = typeof av === 'number' ? av : Number(String(av ?? '').replace(/[$,%\s,]/g, ''));
      const bNum = typeof bv === 'number' ? bv : Number(String(bv ?? '').replace(/[$,%\s,]/g, ''));
      if (Number.isFinite(aNum) && Number.isFinite(bNum) && String(av ?? '').trim() !== '' && String(bv ?? '').trim() !== '') {
        return (aNum - bNum) * dir;
      }
      return String(av ?? '').localeCompare(String(bv ?? '')) * dir;
    });
  }, [rows, tableState.query, tableState.sortCol, tableState.sortDir]);

  const totalPages = Math.max(1, Math.ceil(filteredRows.length / GENUI_TABLE_PAGE_SIZE));
  const currentPage = Math.min(tableState.page, totalPages - 1);
  const pageRows = ctx.staticExport
    ? filteredRows.slice(0, GENUI_TABLE_PAGE_SIZE)
    : filteredRows.slice(currentPage * GENUI_TABLE_PAGE_SIZE, (currentPage + 1) * GENUI_TABLE_PAGE_SIZE);

  const handleSort = (colIdx: number) => {
    const nextDir: 'asc' | 'desc' =
      tableState.sortCol === colIdx && tableState.sortDir === 'asc' ? 'desc' : 'asc';
    setGenUiUiState(ctx.surfaceKey, uiKey, { ...tableState, sortCol: colIdx, sortDir: nextDir, page: 0 });
  };

  const handleExportCsv = () => {
    exportTableAsCsv({
      headers,
      rows: filteredRows.map(r => headers.map((_, idx) => formatCellValue(r[idx], colTypes[idx])))
    });
  };

  return (
    <div className="min-w-0 max-w-full space-y-2" data-testid="genui-datatable">
      {(title || (!ctx.staticExport && (searchable || rows.length > 0))) && (
        <div className="flex flex-wrap items-center justify-between gap-2">
          {title ? (
            <div className="text-[12.5px] font-semibold text-zinc-800">{title}</div>
          ) : (
            <span className="text-[11.5px] tabular-nums text-zinc-400">
              {L(`${filteredRows.length} 行`, `${filteredRows.length} rows`)}
            </span>
          )}
          {!ctx.staticExport && (
            <div className="flex items-center gap-1.5">
              {searchable && (
                <div className="ui-field-within flex items-center gap-1.5 rounded-lg border border-zinc-200 bg-[rgb(var(--bg))] px-2 py-1">
                  <Search size={12} className="shrink-0 text-zinc-400" />
                  <input
                    type="text"
                    value={tableState.query}
                    onChange={e =>
                      setGenUiUiState(ctx.surfaceKey, uiKey, {
                        ...tableState,
                        query: e.target.value,
                        page: 0
                      })
                    }
                    placeholder={L('筛选…', 'Filter…')}
                    aria-label={L('筛选表格', 'Filter table')}
                    className="w-28 bg-transparent text-[12px] text-zinc-900 placeholder:text-zinc-400 sm:w-36"
                  />
                </div>
              )}
              <button
                type="button"
                onClick={handleExportCsv}
                className="ui-press inline-flex h-7 items-center gap-1 rounded-md border border-zinc-200 bg-[rgb(var(--bg))] px-2 text-[11.5px] font-medium text-zinc-600 hover:border-zinc-300 hover:text-zinc-900"
              >
                <Download size={11} />
                <span>CSV</span>
              </button>
            </div>
          )}
        </div>
      )}
      <div className="markdown-table-scroll !my-0">
        <table>
          {headers.length > 0 && (
            <thead>
              <tr>
                {headers.map((header, idx) => {
                  const sorted = tableState.sortCol === idx;
                  return (
                    <th key={`${header}-${idx}`}>
                      {ctx.staticExport ? (
                        header
                      ) : (
                        <button
                          type="button"
                          onClick={() => handleSort(idx)}
                          className="inline-flex items-center gap-1 text-left font-semibold text-zinc-700 hover:text-zinc-950"
                        >
                          <span>{header}</span>
                          {sorted ? (
                            tableState.sortDir === 'asc' ? (
                              <ArrowUp size={11} className="text-zinc-900" />
                            ) : (
                              <ArrowDown size={11} className="text-zinc-900" />
                            )
                          ) : (
                            <ArrowUpDown size={11} className="text-zinc-400 opacity-60" />
                          )}
                        </button>
                      )}
                    </th>
                  );
                })}
              </tr>
            </thead>
          )}
          <tbody>
            {pageRows.length === 0 ? (
              <tr>
                <td colSpan={Math.max(headers.length, 1)} className="text-center text-zinc-400">
                  {L('无匹配数据', 'No matching rows')}
                </td>
              </tr>
            ) : (
              pageRows.map((row, rIdx) => (
                <tr key={rIdx}>
                  {headers.map((_, cIdx) => (
                    <td key={cIdx} className="tabular-nums">
                      {formatCellValue(row[cIdx], colTypes[cIdx])}
                    </td>
                  ))}
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>
      {!ctx.staticExport && totalPages > 1 && (
        <div className="flex items-center justify-between text-[11.5px] tabular-nums text-zinc-500">
          <span>
            {L(
              `第 ${currentPage + 1} / ${totalPages} 页（共 ${filteredRows.length} 行）`,
              `Page ${currentPage + 1} of ${totalPages} (${filteredRows.length} rows)`
            )}
          </span>
          <div className="flex items-center gap-1">
            <button
              type="button"
              disabled={currentPage <= 0}
              onClick={() =>
                setGenUiUiState(ctx.surfaceKey, uiKey, { ...tableState, page: Math.max(0, currentPage - 1) })
              }
              className="rounded-md border border-zinc-200 px-2 py-0.5 text-zinc-700 hover:bg-zinc-100 disabled:opacity-40"
            >
              {L('上一页', 'Prev')}
            </button>
            <button
              type="button"
              disabled={currentPage >= totalPages - 1}
              onClick={() =>
                setGenUiUiState(ctx.surfaceKey, uiKey, {
                  ...tableState,
                  page: Math.min(totalPages - 1, currentPage + 1)
                })
              }
              className="rounded-md border border-zinc-200 px-2 py-0.5 text-zinc-700 hover:bg-zinc-100 disabled:opacity-40"
            >
              {L('下一页', 'Next')}
            </button>
          </div>
        </div>
      )}
    </div>
  );
});

const GenUITabs = memo(function GenUITabs({
  node,
  ctx
}: {
  node: GenUINode;
  ctx: GenUIRenderContext;
}) {
  const tabs = node.children ?? [];
  const defaultIndex = typeof node.props.defaultIndex === 'number' ? node.props.defaultIndex : 0;
  const uiKey = `tabs:${node.id}`;
  const storedIndex = getGenUiUiState<number>(ctx.surfaceKey, uiKey, defaultIndex);
  const activeIndex = tabs.length > 0 ? Math.min(Math.max(0, storedIndex), tabs.length - 1) : 0;
  const activeTab = tabs[activeIndex];

  if (tabs.length === 0) return null;

  return (
    <div className="min-w-0 max-w-full" data-testid="genui-tabs">
      <div className="ui-genui-tablist" role="tablist">
        {tabs.map((tab, idx) => {
          const label = String(tab.props.label ?? `Tab ${idx + 1}`);
          const badge = tab.props.badge != null ? String(tab.props.badge) : undefined;
          const selected = idx === activeIndex;
          return (
            <button
              key={tab.id}
              type="button"
              role="tab"
              aria-selected={selected}
              data-testid={`genui-tab-${idx}`}
              onClick={() => setGenUiUiState(ctx.surfaceKey, uiKey, idx)}
              className="ui-genui-tab"
            >
              <span>{label}</span>
              {badge ? (
                <span className="rounded-full bg-zinc-100 px-1.5 py-px text-[10.5px] tabular-nums text-zinc-600">
                  {badge}
                </span>
              ) : null}
            </button>
          );
        })}
      </div>
      {activeTab && (
        <div role="tabpanel" className="min-w-0 max-w-full">
          {(activeTab.children ?? []).map(child => (
            <GenUINodeView key={child.id} node={child} ctx={ctx} />
          ))}
        </div>
      )}
    </div>
  );
});

const GenUIAccordion = memo(function GenUIAccordion({
  node,
  ctx
}: {
  node: GenUINode;
  ctx: GenUIRenderContext;
}) {
  const items = node.children ?? [];
  const allowMultiple = node.props.allowMultiple === true;
  const uiKey = `accordion:${node.id}`;
  const defaultOpenIds = useMemo(
    () => items.filter(item => item.props.defaultOpen === true).map(item => item.id),
    [items]
  );
  const openIds = getGenUiUiState<string[]>(ctx.surfaceKey, uiKey, defaultOpenIds);

  const toggleItem = (id: string) => {
    const isOpen = openIds.includes(id);
    if (allowMultiple) {
      setGenUiUiState(ctx.surfaceKey, uiKey, isOpen ? openIds.filter(x => x !== id) : [...openIds, id]);
    } else {
      setGenUiUiState(ctx.surfaceKey, uiKey, isOpen ? [] : [id]);
    }
  };

  if (items.length === 0) return null;

  return (
    <div className="divide-y divide-zinc-200/80 rounded-lg border border-zinc-200/80" data-testid="genui-accordion">
      {items.map(item => {
        const isOpen = ctx.staticExport || openIds.includes(item.id);
        const title = String(item.props.title ?? '');
        const summary = item.props.summary != null ? String(item.props.summary) : undefined;
        return (
          <div key={item.id}>
            <button
              type="button"
              aria-expanded={isOpen}
              onClick={() => toggleItem(item.id)}
              className="flex min-h-[42px] w-full items-center justify-between gap-2 px-3 py-2 text-left text-[13px] font-medium text-zinc-800 hover:bg-zinc-50"
            >
              <span className="min-w-0 flex-1 truncate">{title}</span>
              {summary ? (
                <span className="shrink-0 text-[11.5px] font-normal text-zinc-400">{summary}</span>
              ) : null}
              <ChevronRight
                size={14}
                className={`shrink-0 text-zinc-400 transition-transform duration-150 ${isOpen ? 'rotate-90' : ''}`}
              />
            </button>
            {isOpen && (
              <div className="border-t border-zinc-100 px-3 py-2.5">
                {(item.children ?? []).map(child => (
                  <GenUINodeView key={child.id} node={child} ctx={ctx} />
                ))}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
});

const GenUIActionButtonView = memo(function GenUIActionButtonView({
  node,
  ctx
}: {
  node: GenUINode;
  ctx: GenUIRenderContext;
}) {
  const L = useBi();
  const [recentlySent, setRecentlySent] = useState(false);
  const label = String(node.props.label ?? L('操作', 'Action'));
  const variant = String(node.props.variant ?? 'default');
  const hint = node.props.hint != null ? String(node.props.hint) : undefined;
  const actions = Array.isArray(node.props.actions) ? (node.props.actions as GenUIActionDescriptor[]) : [];

  const openUrlAction = actions.find((a): a is Extract<GenUIActionDescriptor, { kind: 'open_url' }> => a.kind === 'open_url');
  const followUpAction = actions.find((a): a is Extract<GenUIActionDescriptor, { kind: 'follow_up' }> => a.kind === 'follow_up');
  const hasLocalOnly = actions.length > 0 && !followUpAction && !openUrlAction;

  const variantClasses =
    variant === 'primary'
      ? 'border-transparent bg-accent text-accent-fg hover:opacity-90'
      : variant === 'subtle'
        ? 'border-transparent bg-zinc-100 text-zinc-700 hover:bg-zinc-200/70'
        : 'border-zinc-200 bg-[rgb(var(--bg))] text-zinc-800 hover:border-zinc-300 hover:bg-zinc-50';

  if (openUrlAction && isSafeGenUiHref(openUrlAction.url) && !followUpAction) {
    return (
      <a
        href={openUrlAction.url}
        target="_blank"
        rel="noopener noreferrer"
        data-testid="genui-action-link"
        className={`ui-press inline-flex min-h-[34px] items-center gap-1.5 rounded-lg border px-3 py-1.5 text-[12.5px] font-medium no-underline transition-colors ${variantClasses}`}
      >
        <span>{label}</span>
        <ExternalLink size={12} className="shrink-0 opacity-70" />
      </a>
    );
  }

  const disabled = Boolean(
    ctx.staticExport
    || recentlySent
    || (followUpAction && (ctx.followUpDisabled || !ctx.onFollowUp))
  );

  const handleClick = () => {
    if (disabled) return;
    for (const act of actions) {
      if (act.kind === 'set_state') {
        setGenUiStateValue(ctx.surfaceKey, act.target, act.value);
      } else if (act.kind === 'reset_state') {
        resetGenUiStateValues(ctx.surfaceKey, act.targets);
      }
    }
    if (followUpAction && ctx.onFollowUp) {
      setRecentlySent(true);
      ctx.onFollowUp(followUpAction.message);
      window.setTimeout(() => setRecentlySent(false), 1_000);
    }
  };

  const tooltipText = followUpAction
    ? ctx.followUpDisabled && ctx.followUpDisabledReason
      ? ctx.followUpDisabledReason
      : L(`点击后将以明文发送：「${followUpAction.message}」`, `Sends plain text message: "${followUpAction.message}"`)
    : hint || (hasLocalOnly ? L('本地更新视图状态（不触发新一轮对话）', 'Updates local view state (0 LLM turns)') : undefined);

  const btn = (
    <button
      type="button"
      disabled={disabled}
      onClick={handleClick}
      data-testid={followUpAction ? 'genui-followup-btn' : 'genui-local-action-btn'}
      data-followup-message={followUpAction?.message}
      className={`ui-press inline-flex min-h-[36px] items-center gap-1.5 rounded-lg border px-3 py-1.5 text-[12.5px] font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-45 sm:min-h-[32px] ${variantClasses}`}
    >
      {followUpAction ? (
        <Send size={12} className="shrink-0 opacity-80" />
      ) : actions.some(a => a.kind === 'reset_state') ? (
        <RotateCcw size={12} className="shrink-0 opacity-80" />
      ) : null}
      <span>{recentlySent ? L('已发送', 'Sent') : label}</span>
    </button>
  );

  return (
    <div className="inline-flex max-w-full flex-col items-start gap-1">
      {tooltipText ? <HoverTooltip content={tooltipText}>{btn}</HoverTooltip> : btn}
      {followUpAction ? (
        <span className="max-w-full truncate text-[11px] text-zinc-400">
          {L(`将发送：${followUpAction.message}`, `Will send: ${followUpAction.message}`)}
        </span>
      ) : null}
    </div>
  );
});

export const GenUINodeView = memo(function GenUINodeView({
  node,
  ctx
}: {
  node: GenUINode;
  ctx: GenUIRenderContext;
}) {
  const L = useBi();
  const isPhone = useActiveShellMode() === 'phone';

  if (node.placeholder) {
    return (
      <div className="ui-genui-placeholder" data-testid="genui-streaming-placeholder" role="status">
        <span>{L('正在生成模块…', 'Streaming section…')}</span>
      </div>
    );
  }

  const p = node.props;

  switch (node.type) {
    case 'Stack': {
      const rawDir = String(p.direction ?? 'column').toLowerCase();
      const isRow = rawDir === 'row' || rawDir === 'horizontal';
      const gapClass = GAP_MAP[String(p.gap ?? 'md')] ?? 'gap-3.5';
      const alignClass =
        p.align === 'center'
          ? 'items-center'
          : p.align === 'end'
            ? 'items-end'
            : p.align === 'start'
              ? 'items-start'
              : '';
      return (
        <div
          className={`flex min-w-0 max-w-full ${isRow ? 'flex-wrap items-center' : 'flex-col'} ${gapClass} ${alignClass}`}
        >
          {(node.children ?? []).map(child => (
            <GenUINodeView key={child.id} node={child} ctx={ctx} />
          ))}
        </div>
      );
    }

    case 'Grid': {
      const cols = Math.min(Math.max(Number(p.columns ?? 2) || 2, 1), 4);
      const gap = GAP_REM[String(p.gap ?? 'md')] ?? '0.875rem';
      return (
        <div
          className="ui-genui-grid"
          style={{ '--genui-cols': String(cols), '--genui-gap': gap } as React.CSSProperties}
        >
          {(node.children ?? []).map(child => (
            <GenUINodeView key={child.id} node={child} ctx={ctx} />
          ))}
        </div>
      );
    }

    case 'Card': {
      const title = p.title != null ? String(p.title) : '';
      const subtitle = p.subtitle != null ? String(p.subtitle) : '';
      const isFlat = p.variant === 'flat';
      return (
        <section className={isFlat ? 'ui-genui-section--flat' : 'ui-genui-section'}>
          {(title || subtitle) && (
            <div className="mb-2.5">
              {title ? <div className="text-[13.5px] font-semibold text-zinc-900">{title}</div> : null}
              {subtitle ? <div className="mt-0.5 text-[12px] text-zinc-500">{subtitle}</div> : null}
            </div>
          )}
          <div className="flex min-w-0 flex-col gap-3">
            {(node.children ?? []).map(child => (
              <GenUINodeView key={child.id} node={child} ctx={ctx} />
            ))}
          </div>
        </section>
      );
    }

    case 'Tabs':
      return <GenUITabs node={node} ctx={ctx} />;

    case 'Accordion':
      return <GenUIAccordion node={node} ctx={ctx} />;

    case 'Divider': {
      const label = p.label != null ? String(p.label).trim() : '';
      return label ? (
        <div className="flex items-center gap-2 py-0.5 text-[11px] font-medium text-zinc-400">
          <span className="h-px flex-1 bg-zinc-200" />
          <span>{label}</span>
          <span className="h-px flex-1 bg-zinc-200" />
        </div>
      ) : (
        <hr className="my-1 border-0 border-t border-zinc-200/80" />
      );
    }

    case 'Header': {
      const title = String(p.title ?? '');
      const subtitle = p.subtitle != null ? String(p.subtitle) : '';
      const badge = p.badge != null ? String(p.badge) : '';
      return (
        <div className="min-w-0" data-testid="genui-header">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="m-0 text-[15px] font-semibold tracking-tight text-zinc-900 [overflow-wrap:anywhere]">
              {title}
            </h3>
            {badge ? (
              <span className="rounded-full border border-amber-200 bg-amber-50 px-2 py-px text-[11px] font-medium text-amber-800 dark:text-amber-300">
                {badge}
              </span>
            ) : null}
          </div>
          {subtitle ? (
            <p className="mb-0 mt-0.5 text-[12.5px] leading-5 text-zinc-500 [overflow-wrap:anywhere]">
              {subtitle}
            </p>
          ) : null}
        </div>
      );
    }

    case 'Text': {
      const content = String(p.content ?? '');
      const variant = String(p.variant ?? 'body').toLowerCase();
      if (variant === 'code') {
        return (
          <code className="block overflow-x-auto rounded-md bg-[rgb(var(--code-bg))] px-2.5 py-1.5 font-mono text-[12px] text-zinc-800">
            {content}
          </code>
        );
      }
      const cls =
        variant === 'large-heavy' || variant === 'lead'
          ? 'text-[15px] font-semibold leading-6 text-zinc-900'
          : variant === 'caption' || variant === 'small'
            ? 'text-[12px] leading-5 text-zinc-500'
            : variant === 'muted'
              ? 'text-[13px] leading-6 text-zinc-500'
              : 'text-[13.5px] leading-6 text-zinc-800';
      return <p className={`m-0 [overflow-wrap:anywhere] ${cls}`}>{content}</p>;
    }

    case 'Badge': {
      const label = String(p.label ?? '');
      return (
        <span
          className={`inline-flex items-center rounded-full border px-2 py-0.5 text-[11.5px] font-medium ${badgeToneClass(p.tone)}`}
        >
          {label}
        </span>
      );
    }

    case 'MetricGrid': {
      const items = node.children ?? [];
      const cols = Math.min(Math.max(Number(p.columns ?? items.length) || 1, 1), 4);
      return (
        <div
          className="ui-rich-metrics !my-0"
          data-testid="genui-metric-grid"
          data-cols={cols}
          style={{ '--ui-metrics-cols': String(cols) } as React.CSSProperties}
        >
          {items.map(item => {
            const label = String(item.props.label ?? '');
            const value = String(item.props.value ?? '');
            const sub = item.props.sub != null ? String(item.props.sub) : undefined;
            const tone = String(item.props.tone ?? 'neutral').toLowerCase();
            return (
              <div key={item.id} className="ui-rich-metric-item" data-testid="genui-metric-item">
                <div className="ui-rich-metric-label">{label}</div>
                <div className="ui-rich-metric-value">{value}</div>
                {sub ? (
                  <div className="ui-rich-metric-sub" data-tone={tone}>
                    {sub}
                  </div>
                ) : null}
              </div>
            );
          })}
        </div>
      );
    }

    case 'Metric': {
      const label = String(p.label ?? '');
      const value = String(p.value ?? '');
      const sub = p.sub != null ? String(p.sub) : undefined;
      const tone = String(p.tone ?? 'neutral').toLowerCase();
      return (
        <div className="ui-rich-metric-item !border-0 !pl-0" data-testid="genui-metric-item">
          <div className="ui-rich-metric-label">{label}</div>
          <div className="ui-rich-metric-value">{value}</div>
          {sub ? (
            <div className="ui-rich-metric-sub" data-tone={tone}>
              {sub}
            </div>
          ) : null}
        </div>
      );
    }

    case 'KeyValueList': {
      const title = p.title != null ? String(p.title) : '';
      const items = node.children ?? [];
      return (
        <div className="min-w-0 space-y-1.5" data-testid="genui-kv-list">
          {title ? <div className="text-[12px] font-semibold text-zinc-700">{title}</div> : null}
          <dl className="m-0 divide-y divide-zinc-200/70 rounded-lg border border-zinc-200/80 bg-[rgb(var(--bg))]/60">
            {items.map(item => (
              <div
                key={item.id}
                className="flex flex-wrap items-baseline justify-between gap-2 px-3 py-2 text-[12.5px]"
              >
                <dt className="font-medium text-zinc-500">{String(item.props.key ?? '')}</dt>
                <dd className="m-0 text-right font-medium tabular-nums text-zinc-900">
                  {String(item.props.value ?? '')}
                  {item.props.hint ? (
                    <span className="ml-1.5 text-[11px] font-normal text-zinc-400">
                      {String(item.props.hint)}
                    </span>
                  ) : null}
                </dd>
              </div>
            ))}
          </dl>
        </div>
      );
    }

    case 'KeyValue':
      return (
        <div className="flex items-baseline justify-between gap-2 text-[12.5px]">
          <span className="text-zinc-500">{String(p.key ?? '')}</span>
          <span className="font-medium tabular-nums text-zinc-900">{String(p.value ?? '')}</span>
        </div>
      );

    case 'Callout': {
      const title = String(p.title ?? '');
      const body = p.body != null ? String(p.body) : '';
      return (
        <RichCallout kind={mapCalloutKind(p.tone)} title={title}>
          {body ? <p className="m-0">{body}</p> : null}
        </RichCallout>
      );
    }

    case 'DataTable':
      return <GenUIDataTable node={node} ctx={ctx} />;

    case 'BarChart':
    case 'LineChart':
    case 'PieChart':
    case 'ComboChart': {
      const kind =
        node.type === 'BarChart'
          ? 'bar'
          : node.type === 'LineChart'
            ? 'line'
            : node.type === 'PieChart'
              ? 'pie'
              : 'combo';
      return (
        <Suspense
          fallback={
            <div className="ui-genui-chart-skeleton" data-testid="genui-chart-loading">
              {L('正在按需加载图表引擎…', 'Loading chart engine…')}
            </div>
          }
        >
          <LazyGenUIChart
            kind={kind}
            title={p.title != null ? String(p.title) : undefined}
            categories={Array.isArray(p.categories) ? p.categories.map(String) : undefined}
            series={Array.isArray(p.series) ? (p.series as GenUIChartSeries[]) : undefined}
            labels={Array.isArray(p.labels) ? p.labels.map(String) : undefined}
            values={Array.isArray(p.values) ? (p.values as number[]) : undefined}
            stacked={Boolean(p.stacked)}
            horizontal={Boolean(p.horizontal)}
            area={Boolean(p.area)}
            smooth={p.smooth !== false}
            donut={Boolean(p.donut)}
            unit={typeof p.unit === 'string' ? p.unit : undefined}
            themeMode={ctx.themeMode}
            staticExport={ctx.staticExport}
          />
        </Suspense>
      );
    }

    case 'Sparkline':
      return (
        <SparklineView
          values={Array.isArray(p.values) ? (p.values as number[]) : []}
          label={p.label != null ? String(p.label) : undefined}
          tone={typeof p.tone === 'string' ? p.tone : undefined}
          unit={typeof p.unit === 'string' ? p.unit : undefined}
        />
      );

    case 'Slider': {
      const label = String(p.label ?? '');
      const stateKey = typeof p.stateKey === 'string' ? p.stateKey : `$slider_${node.id}`;
      const min = typeof p.min === 'number' && Number.isFinite(p.min) ? p.min : 0;
      const max = typeof p.max === 'number' && Number.isFinite(p.max) ? p.max : 100;
      const step = typeof p.step === 'number' && p.step > 0 ? p.step : 1;
      const unit = typeof p.unit === 'string' ? p.unit : '';
      const rawValue = typeof p.value === 'number' ? p.value : Number(p.value);
      const currentVal = Number.isFinite(rawValue) ? rawValue : min;

      return (
        <div
          className="flex min-w-0 flex-col gap-1.5 rounded-lg border border-zinc-200/80 bg-[rgb(var(--bg))]/65 px-3 py-2.5"
          data-testid="genui-slider"
          data-state-key={stateKey}
        >
          <div className="flex items-center justify-between gap-2 text-[12.5px]">
            <label htmlFor={`genui-slider-${node.id}`} className="font-medium text-zinc-700">
              {label}
            </label>
            <span
              data-testid="genui-slider-value"
              className="rounded-md bg-zinc-100 px-2 py-0.5 font-mono text-[12px] font-semibold tabular-nums text-zinc-900"
            >
              {currentVal.toLocaleString('en-US')}{unit ? ` ${unit}` : ''}
            </span>
          </div>
          <input
            id={`genui-slider-${node.id}`}
            type="range"
            min={min}
            max={max}
            step={step}
            value={currentVal}
            disabled={ctx.staticExport}
            onChange={e => setGenUiStateValue(ctx.surfaceKey, stateKey, Number(e.target.value))}
            className="ui-genui-range"
            aria-label={label}
          />
          <div className="flex items-center justify-between font-mono text-[10.5px] tabular-nums text-zinc-400">
            <span>{min.toLocaleString('en-US')}{unit ? ` ${unit}` : ''}</span>
            <span>{max.toLocaleString('en-US')}{unit ? ` ${unit}` : ''}</span>
          </div>
        </div>
      );
    }

    case 'Toggle': {
      const label = String(p.label ?? '');
      const description = p.description != null ? String(p.description) : undefined;
      const stateKey = typeof p.stateKey === 'string' ? p.stateKey : `$toggle_${node.id}`;
      const checked = Boolean(p.value);

      return (
        <div
          className={`flex items-center justify-between gap-3 rounded-lg border border-zinc-200/80 bg-[rgb(var(--bg))]/65 px-3 py-2 ${isPhone ? 'min-h-[44px]' : ''}`}
          data-testid="genui-toggle"
          data-state-key={stateKey}
        >
          <div className="min-w-0">
            <div className="text-[12.5px] font-medium text-zinc-800">{label}</div>
            {description ? <div className="text-[11.5px] text-zinc-500">{description}</div> : null}
          </div>
          <button
            type="button"
            role="switch"
            aria-checked={checked}
            aria-label={label}
            disabled={ctx.staticExport}
            onClick={() => setGenUiStateValue(ctx.surfaceKey, stateKey, !checked)}
            className={`relative inline-flex h-6 w-11 shrink-0 items-center rounded-full transition-colors ${checked ? 'bg-accent' : 'bg-zinc-200'}`}
          >
            <span
              className={`inline-block h-4 w-4 rounded-full bg-[rgb(var(--surface))] shadow-sm transition-transform ${checked ? 'translate-x-6' : 'translate-x-1'}`}
            />
          </button>
        </div>
      );
    }

    case 'SegmentedControl': {
      const label = String(p.label ?? '');
      const stateKey = typeof p.stateKey === 'string' ? p.stateKey : `$seg_${node.id}`;
      const options = Array.isArray(p.options) ? p.options.map(String) : [];
      const current = p.value != null ? String(p.value) : (options[0] ?? '');

      return (
        <div
          className="flex flex-wrap items-center justify-between gap-2"
          data-testid="genui-segmented"
          data-state-key={stateKey}
        >
          {label ? <span className="text-[12.5px] font-medium text-zinc-700">{label}</span> : null}
          <div className="ui-genui-segmented" role="radiogroup" aria-label={label || 'Options'}>
            {options.map(option => {
              const selected = option === current;
              return (
                <button
                  key={option}
                  type="button"
                  role="radio"
                  aria-checked={selected}
                  disabled={ctx.staticExport}
                  onClick={() => setGenUiStateValue(ctx.surfaceKey, stateKey, option)}
                  className="ui-genui-segment-btn"
                >
                  {option}
                </button>
              );
            })}
          </div>
        </div>
      );
    }

    case 'ActionButton':
      return <GenUIActionButtonView node={node} ctx={ctx} />;

    default:
      return null;
  }
});
