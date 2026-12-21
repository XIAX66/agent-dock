import type { Locale } from '../i18n/types.js';
import { parseGenUI, resolveGenUIFenceFormat } from './parse.js';
import type {
  GenUIActionDescriptor,
  GenUIChartSeries,
  GenUIInputFormat,
  GenUINode,
  GenUISurfaceIR
} from './types.js';

const LARK_MAX_TABLE_ROWS = 8;
const LARK_MAX_CHART_POINTS = 6;

const CALLOUT_ICONS: Record<string, string> = {
  note: 'ℹ️',
  info: 'ℹ️',
  tip: '💡',
  positive: '✅',
  important: '📌',
  warning: '⚠️',
  caution: '🚨',
  negative: '🚨',
  neutral: '💬'
};

function escapeCell(value: unknown): string {
  return String(value ?? '')
    .replace(/\r?\n/g, ' ')
    .replace(/\|/g, '\\|')
    .trim();
}

function summarizeSeries(categories: string[], series: GenUIChartSeries[], unit: string | undefined, isEn: boolean): string[] {
  const lines: string[] = [];
  const u = unit ? ` ${unit}` : '';
  for (const s of series) {
    const vals = s.values;
    if (!vals.length) continue;
    const minVal = Math.min(...vals);
    const maxVal = Math.max(...vals);
    const first = vals[0]!;
    const last = vals[vals.length - 1]!;
    const trend = last > first ? '↗' : last < first ? '↘' : '→';
    const preview = vals
      .slice(0, LARK_MAX_CHART_POINTS)
      .map((v, idx) => (categories[idx] ? `${categories[idx]}: ${v}${u}` : `${v}${u}`))
      .join(' · ');
    const more = vals.length > LARK_MAX_CHART_POINTS ? (isEn ? ` (+${vals.length - LARK_MAX_CHART_POINTS} more)` : `（另 ${vals.length - LARK_MAX_CHART_POINTS} 项）`) : '';
    const rangeStr = isEn
      ? `min ${minVal}${u} / max ${maxVal}${u}`
      : `最小 ${minVal}${u} / 最大 ${maxVal}${u}`;
    lines.push(`- **${s.name}** (${trend} ${rangeStr}): ${preview}${more}`);
  }
  return lines;
}

interface DegradeCollector {
  lines: string[];
  hasInteractiveOrVisual: boolean;
  isEn: boolean;
}

function renderNodeToLark(node: GenUINode, ctx: DegradeCollector): void {
  if (node.placeholder) return;
  const p = node.props;

  switch (node.type) {
    case 'Header': {
      const title = String(p.title ?? '').trim();
      const subtitle = p.subtitle != null ? String(p.subtitle).trim() : '';
      const badge = p.badge != null ? String(p.badge).trim() : '';
      if (title) {
        ctx.lines.push(`**${title}**${badge ? ` \`${badge}\`` : ''}`);
      }
      if (subtitle) {
        ctx.lines.push(subtitle);
      }
      return;
    }
    case 'Text': {
      const content = String(p.content ?? '').trim();
      if (content) ctx.lines.push(content);
      return;
    }
    case 'Badge': {
      const label = String(p.label ?? '').trim();
      if (label) ctx.lines.push(`\`${label}\``);
      return;
    }
    case 'Divider': {
      const label = p.label != null ? String(p.label).trim() : '';
      ctx.lines.push(label ? `--- ${label} ---` : '---');
      return;
    }
    case 'Metric': {
      const label = String(p.label ?? '').trim();
      const value = String(p.value ?? '').trim();
      const sub = p.sub != null ? String(p.sub).trim() : '';
      if (!label && !value) return;
      if (sub) {
        ctx.lines.push(
          ctx.isEn
            ? `- **${label}**: **${value}** (${sub})`
            : `- **${label}**：**${value}**（${sub}）`
        );
      } else {
        ctx.lines.push(
          ctx.isEn ? `- **${label}**: **${value}**` : `- **${label}**：**${value}**`
        );
      }
      return;
    }
    case 'MetricGrid': {
      for (const child of node.children ?? []) {
        renderNodeToLark(child, ctx);
      }
      return;
    }
    case 'KeyValue': {
      const key = String(p.key ?? '').trim();
      const value = String(p.value ?? '').trim();
      if (!key) return;
      ctx.lines.push(ctx.isEn ? `- **${key}**: ${value}` : `- **${key}**：${value}`);
      return;
    }
    case 'KeyValueList': {
      const title = p.title != null ? String(p.title).trim() : '';
      if (title) ctx.lines.push(`**${title}**`);
      for (const child of node.children ?? []) {
        renderNodeToLark(child, ctx);
      }
      return;
    }
    case 'Callout': {
      const title = String(p.title ?? '').trim();
      const body = p.body != null ? String(p.body).trim() : '';
      const tone = typeof p.tone === 'string' ? p.tone.toLowerCase() : 'note';
      const icon = CALLOUT_ICONS[tone] ?? 'ℹ️';
      if (title) ctx.lines.push(`> ${icon} **${title}**`);
      if (body) ctx.lines.push(`> ${body}`);
      return;
    }
    case 'DataTable': {
      const title = p.title != null ? String(p.title).trim() : '';
      if (title) ctx.lines.push(`**${title}**`);
      const headers = Array.isArray(p.headers) ? p.headers.map(escapeCell) : [];
      const rows = Array.isArray(p.rows) ? (p.rows as unknown[][]) : [];
      if (headers.length > 0) {
        const shown = rows.slice(0, LARK_MAX_TABLE_ROWS);
        ctx.lines.push(`| ${headers.join(' | ')} |`);
        ctx.lines.push(`| ${headers.map(() => '---').join(' | ')} |`);
        for (const row of shown) {
          const cells = headers.map((_, idx) => escapeCell(row[idx]));
          ctx.lines.push(`| ${cells.join(' | ')} |`);
        }
        const total = typeof p.totalRowCount === 'number' ? p.totalRowCount : rows.length;
        if (total > shown.length) {
          ctx.hasInteractiveOrVisual = true;
          ctx.lines.push(
            ctx.isEn
              ? `*(Showing first ${shown.length} of ${total} rows)*`
              : `（仅展示前 ${shown.length} / ${total} 行，完整表格请在 AgentDock 网页端查看）`
          );
        }
      }
      return;
    }
    case 'BarChart':
    case 'LineChart':
    case 'ComboChart': {
      ctx.hasInteractiveOrVisual = true;
      const title = p.title != null ? String(p.title).trim() : (ctx.isEn ? 'Chart Summary' : '图表摘要');
      const categories = Array.isArray(p.categories) ? p.categories.map(String) : [];
      const series = Array.isArray(p.series) ? (p.series as GenUIChartSeries[]) : [];
      const unit = typeof p.unit === 'string' ? p.unit : undefined;
      ctx.lines.push(`📊 **${title}**`);
      const summaryLines = summarizeSeries(categories, series, unit, ctx.isEn);
      if (summaryLines.length) {
        ctx.lines.push(...summaryLines);
      }
      return;
    }
    case 'PieChart': {
      ctx.hasInteractiveOrVisual = true;
      const title = p.title != null ? String(p.title).trim() : (ctx.isEn ? 'Distribution Summary' : '分布占比摘要');
      const labels = Array.isArray(p.labels) ? p.labels.map(String) : [];
      const values = Array.isArray(p.values) ? (p.values as number[]) : [];
      const total = values.reduce((a, b) => a + (Number.isFinite(b) ? b : 0), 0);
      const unit = typeof p.unit === 'string' ? ` ${p.unit}` : '';
      ctx.lines.push(`📊 **${title}**`);
      const count = Math.min(labels.length, values.length, LARK_MAX_CHART_POINTS);
      for (let i = 0; i < count; i += 1) {
        const val = values[i] ?? 0;
        const pct = total > 0 ? ` (${Math.round((val / total) * 1000) / 10}%)` : '';
        ctx.lines.push(`- **${labels[i]}**: ${val}${unit}${pct}`);
      }
      return;
    }
    case 'Sparkline': {
      ctx.hasInteractiveOrVisual = true;
      const label = p.label != null ? String(p.label).trim() : (ctx.isEn ? 'Trend' : '趋势');
      const values = Array.isArray(p.values) ? (p.values as number[]) : [];
      const unit = typeof p.unit === 'string' ? ` ${p.unit}` : '';
      if (values.length) {
        const first = values[0]!;
        const last = values[values.length - 1]!;
        const trend = last > first ? '↗' : last < first ? '↘' : '→';
        ctx.lines.push(`- **${label}**: ${first}${unit} ${trend} ${last}${unit}`);
      }
      return;
    }
    case 'Slider': {
      ctx.hasInteractiveOrVisual = true;
      const label = String(p.label ?? '').trim();
      const val = p.value ?? p.min ?? 0;
      const unit = typeof p.unit === 'string' ? ` ${p.unit}` : '';
      if (label) {
        ctx.lines.push(ctx.isEn ? `- 🎛️ **${label}**: ${String(val)}${unit}` : `- 🎛️ **${label}**：${String(val)}${unit}`);
      }
      return;
    }
    case 'Toggle': {
      ctx.hasInteractiveOrVisual = true;
      const label = String(p.label ?? '').trim();
      const checked = Boolean(p.value);
      if (label) {
        ctx.lines.push(
          ctx.isEn
            ? `- 🎛️ **${label}**: ${checked ? 'On' : 'Off'}`
            : `- 🎛️ **${label}**：${checked ? '开启' : '关闭'}`
        );
      }
      return;
    }
    case 'SegmentedControl': {
      ctx.hasInteractiveOrVisual = true;
      const label = String(p.label ?? '').trim();
      const val = String(p.value ?? '');
      if (label) {
        ctx.lines.push(ctx.isEn ? `- 🎛️ **${label}**: ${val}` : `- 🎛️ **${label}**：${val}`);
      }
      return;
    }
    case 'ActionButton': {
      ctx.hasInteractiveOrVisual = true;
      const label = String(p.label ?? '').trim();
      const actions = Array.isArray(p.actions) ? (p.actions as GenUIActionDescriptor[]) : [];
      const followUp = actions.find(a => a.kind === 'follow_up');
      if (label && followUp && followUp.kind === 'follow_up') {
        ctx.lines.push(
          ctx.isEn
            ? `- 👉 **${label}** — *Follow-up in Web*: "${followUp.message}"`
            : `- 👉 **${label}**（网页端快捷跟进：「${followUp.message}」）`
        );
      } else if (label) {
        ctx.lines.push(`- 👉 **${label}**`);
      }
      return;
    }
    case 'Tabs': {
      ctx.hasInteractiveOrVisual = true;
      for (const tab of node.children ?? []) {
        const label = String(tab.props.label ?? '').trim();
        if (label) ctx.lines.push(`**▸ ${label}**`);
        for (const inner of tab.children ?? []) {
          renderNodeToLark(inner, ctx);
        }
      }
      return;
    }
    case 'Accordion': {
      for (const item of node.children ?? []) {
        const title = String(item.props.title ?? '').trim();
        if (title) ctx.lines.push(`**▸ ${title}**`);
        for (const inner of item.children ?? []) {
          renderNodeToLark(inner, ctx);
        }
      }
      return;
    }
    case 'Card': {
      const title = p.title != null ? String(p.title).trim() : '';
      const subtitle = p.subtitle != null ? String(p.subtitle).trim() : '';
      if (title) ctx.lines.push(`**${title}**`);
      if (subtitle) ctx.lines.push(subtitle);
      for (const child of node.children ?? []) {
        renderNodeToLark(child, ctx);
      }
      return;
    }
    case 'Stack':
    case 'Grid':
    case 'Tab':
    case 'AccordionItem':
    default: {
      for (const child of node.children ?? []) {
        renderNodeToLark(child, ctx);
      }
    }
  }
}

const LARK_GENUI_UNSUPPORTED_NOTICE_ZH =
  '> ℹ️ 飞书通道暂不支持 GenUI 交互渲染，已降级为文本摘要，可在 Web / 桌面端查看完整交互。';
const LARK_GENUI_UNSUPPORTED_NOTICE_EN =
  '> ℹ️ GenUI interactive views are not supported in Feishu/Lark; degraded to a plain-text summary. Open in Web / Desktop for full interactivity.';

/**
 * Compiles a parsed `GenUISurfaceIR` into clean, readable Lark Markdown.
 * Always includes a restrained, explicit one-line notice stating that Feishu/Lark
 * does not support GenUI interactive rendering and has degraded it to a text summary.
 * Never outputs raw OpenUI / A2UI DSL syntax.
 */
export function degradeGenUiSurfaceToLark(
  ir: GenUISurfaceIR,
  locale: Locale = 'zh-CN'
): string {
  const isEn = locale === 'en-US';
  const noticeLine = isEn ? LARK_GENUI_UNSUPPORTED_NOTICE_EN : LARK_GENUI_UNSUPPORTED_NOTICE_ZH;
  if (!ir.root) {
    return isEn
      ? `✨ **[Generative UI Summary]**\n${noticeLine}`
      : `✨ **[生成式视图摘要]**\n${noticeLine}`;
  }

  const ctx: DegradeCollector = {
    lines: [],
    hasInteractiveOrVisual: false,
    isEn
  };
  renderNodeToLark(ir.root, ctx);

  if (ctx.lines.length === 0) {
    return isEn
      ? `✨ **[Generative UI Summary]**\n${noticeLine}`
      : `✨ **[生成式视图摘要]**\n${noticeLine}`;
  }

  ctx.lines.push(noticeLine);

  return ctx.lines.join('\n');
}

/**
 * Parses a single GenUI source string (`openui` or `a2ui`) and degrades it for Lark.
 */
export function degradeGenUiSourceToLark(
  source: string,
  format: GenUIInputFormat = 'openui',
  locale: Locale = 'zh-CN'
): string {
  const ir = parseGenUI(source, format, { isStreaming: false });
  return degradeGenUiSurfaceToLark(ir, locale);
}

/**
 * Replaces all fenced ```openui / ```a2ui blocks and standalone `<a2ui>...</a2ui>` blocks
 * inside Markdown with readable Lark Markdown summaries.
 * - Normal code fences (`ts`, `json`, `bash`, etc.) are untouched;
 * - Strictly idempotent: `f(f(x)) === f(x)`;
 * - Never dumps raw OpenUI/A2UI DSL into Lark chats.
 */
export function degradeGenUiBlocksInMarkdown(
  markdown: string,
  locale: Locale = 'zh-CN'
): string {
  if (!markdown) return markdown;
  const hasGenUiToken =
    /(?:```|~~~)\s*(?:openui(?:-lang)?|a2ui(?:-(?:jsonl|express))?)\b/i.test(markdown)
    || /<a2ui\b/i.test(markdown);
  if (!hasGenUiToken) return markdown;

  const lines = markdown.split('\n');
  const out: string[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i]!;

    // 1) Fenced code blocks
    const fenceOpen = /^([ \t]{0,3})(`{3,}|~{3,})([^\n]*)$/.exec(line);
    if (fenceOpen) {
      const fenceChars = fenceOpen[2]!;
      const fenceChar = fenceChars[0]!;
      const fenceLen = fenceChars.length;
      const lang = fenceOpen[3]!.trim().split(/\s+/)[0]?.toLowerCase() ?? '';
      const closePattern = new RegExp(`^[ \\t]{0,3}${fenceChar}{${fenceLen},}[ \\t]*$`);

      const bodyLines: string[] = [];
      let j = i + 1;
      let closed = false;
      while (j < lines.length) {
        if (closePattern.test(lines[j]!)) {
          closed = true;
          break;
        }
        bodyLines.push(lines[j]!);
        j += 1;
      }

      const genUiFormat = resolveGenUIFenceFormat(lang);
      if (genUiFormat) {
        const degraded = degradeGenUiSourceToLark(bodyLines.join('\n'), genUiFormat, locale);
        out.push(degraded);
        i = closed ? j + 1 : lines.length;
        continue;
      }

      // Preserve non-GenUI code fences verbatim
      const endIdx = closed ? j : lines.length - 1;
      for (let k = i; k <= endIdx; k += 1) {
        out.push(lines[k]!);
      }
      i = endIdx + 1;
      continue;
    }

    // 2) Standalone `<a2ui>...</a2ui>` Express block outside fences
    if (/^[ \t]*<a2ui(?:\s+[^>]*)?>/i.test(line)) {
      const blockLines: string[] = [line];
      let j = i;
      let closed = /<\/a2ui>/i.test(line);
      while (!closed && j + 1 < lines.length) {
        j += 1;
        blockLines.push(lines[j]!);
        if (/<\/a2ui>/i.test(lines[j]!)) {
          closed = true;
          break;
        }
      }
      out.push(degradeGenUiSourceToLark(blockLines.join('\n'), 'a2ui', locale));
      i = j + 1;
      continue;
    }

    out.push(line);
    i += 1;
  }

  return out.join('\n');
}
