import {
  createParser,
  createStreamingParser,
  isElementNode,
  isReactiveAssign,
  type ASTNode,
  type ElementNode,
  type ParseResult
} from '@openuidev/lang-core';
import { canonicalizeComponentType, getGenUiJsonSchema } from './catalog.js';
import {
  ALLOWED_PURE_FUNCTIONS,
  assertSafeAst,
  createEvalBudget,
  FORBIDDEN_COMPONENT_NAMES,
  GenUISecurityError,
  isAstLikeNode,
  isForbiddenKey,
  isSafeGenUiHref,
  normalizeStateKey,
  safeEvaluateAst,
  type EvalBudget,
  type SafeEvalContext
} from './security.js';
import {
  GENUI_MAX_DEPTH,
  GENUI_MAX_NODES,
  GENUI_MAX_SOURCE_BYTES,
  GENUI_MAX_TABLE_ROWS,
  type GenUIActionDescriptor,
  type GenUIChartSeries,
  type GenUINode,
  type GenUIParseOptions,
  type GenUIProtocol,
  type GenUISurfaceIR
} from './types.js';

const LOWERCASE_FUNCTION_MAP: Readonly<Record<string, string>> = {
  count: 'Count',
  length: 'Count',
  first: 'First',
  last: 'Last',
  sum: 'Sum',
  avg: 'Avg',
  min: 'Min',
  max: 'Max',
  sort: 'Sort',
  filter: 'Filter',
  round: 'Round',
  abs: 'Abs',
  floor: 'Floor',
  ceil: 'Ceil',
  clamp: 'Clamp',
  formatNumber: 'FormatNumber',
  formatnumber: 'FormatNumber',
  percent: 'Percent',
  each: 'Each'
};

/**
 * Normalizes ergonomic OpenUI Lang extensions into strict `@openuidev/lang-core` syntax:
 * 1) `foo = $state(2000)` -> `$foo = 2000` (and rewrites bare `foo` reads outside strings to `$foo`);
 * 2) Lowercase pure math helpers like `round(x)` -> `@Round(x)` outside strings.
 */
export function preprocessOpenUISource(rawSource: string): string {
  const lines = rawSource.replace(/\r\n?/g, '\n').split('\n');
  const stateVars = new Set<string>();
  const rewrittenLines: string[] = [];

  for (const line of lines) {
    const stateDecl = /^(\s*)([A-Za-z_][A-Za-z0-9_]*)\s*=\s*\$state\s*\(([\s\S]*)\)\s*$/.exec(line);
    if (stateDecl) {
      const [, indent, name, expr] = stateDecl;
      if (name && !isForbiddenKey(name)) {
        stateVars.add(name);
        rewrittenLines.push(`${indent}$${name} = ${expr!.trim()}`);
        continue;
      }
    }
    rewrittenLines.push(line);
  }

  const joined = rewrittenLines.join('\n');
  if (stateVars.size === 0 && !/\b(?:round|abs|floor|ceil|min|max|sum|avg|count|clamp|formatNumber|percent|first|last|sort|filter)\s*\(/i.test(joined)) {
    return joined;
  }

  // Token-aware rewrite outside string literals
  let out = '';
  let i = 0;
  let quote: '"' | "'" | null = null;
  let escaped = false;

  while (i < joined.length) {
    const ch = joined[i]!;
    if (escaped) {
      out += ch;
      escaped = false;
      i += 1;
      continue;
    }
    if (quote) {
      out += ch;
      if (ch === '\\') escaped = true;
      else if (ch === quote) quote = null;
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      out += ch;
      i += 1;
      continue;
    }

    if (/[A-Za-z_]/.test(ch)) {
      let j = i + 1;
      while (j < joined.length && /[A-Za-z0-9_]/.test(joined[j]!)) j += 1;
      const ident = joined.slice(i, j);
      const prevChar = i > 0 ? joined[i - 1]! : '';
      let k = j;
      while (k < joined.length && (joined[k] === ' ' || joined[k] === '\t')) k += 1;
      const nextNonWs = joined[k] ?? '';

      // Skip already-prefixed `$var`, `@Fn`, or member access `.field` or object literal key `key:`
      if (prevChar !== '$' && prevChar !== '@' && prevChar !== '.') {
        if (nextNonWs === '(') {
          const mappedFn = LOWERCASE_FUNCTION_MAP[ident] ?? LOWERCASE_FUNCTION_MAP[ident.toLowerCase()];
          if (mappedFn && ALLOWED_PURE_FUNCTIONS.has(mappedFn.toLowerCase())) {
            out += `@${mappedFn}`;
            i = j;
            continue;
          }
        } else if (stateVars.has(ident) && nextNonWs !== ':') {
          // Do not rewrite LHS of `ident = ...` unless it's inside an expression
          const isLineStartAssign =
            (i === 0 || joined[i - 1] === '\n') && nextNonWs === '=' && joined[k + 1] !== '=';
          if (!isLineStartAssign) {
            out += `$${ident}`;
            i = j;
            continue;
          }
        }
      }

      out += ident;
      i = j;
      continue;
    }

    out += ch;
    i += 1;
  }

  return out;
}

function sanitizeStateMap(raw: Record<string, unknown> | undefined): Record<string, unknown> {
  const clean: Record<string, unknown> = {};
  if (!raw) return clean;
  for (const [k, v] of Object.entries(raw)) {
    if (isForbiddenKey(k)) continue;
    clean[normalizeStateKey(k)] = v;
  }
  return clean;
}

function normalizeNumberArray(raw: unknown): number[] {
  if (!Array.isArray(raw)) return [];
  return raw.map(item => {
    const n = typeof item === 'number' ? item : Number(item);
    return Number.isFinite(n) ? n : 0;
  });
}

function normalizeSeriesList(raw: unknown): GenUIChartSeries[] {
  if (!Array.isArray(raw)) return [];
  const list: GenUIChartSeries[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const entry = raw[i];
    if (!entry || typeof entry !== 'object') continue;
    if (isElementNode(entry) || ('type' in entry && (entry as { type?: unknown }).type === 'Series')) {
      const props = ('props' in entry && entry.props && typeof entry.props === 'object')
        ? (entry.props as Record<string, unknown>)
        : (entry as Record<string, unknown>);
      const name = String(props.name ?? `Series ${i + 1}`);
      const values = normalizeNumberArray(props.values ?? props.data);
      const seriesType = props.type === 'bar' || props.type === 'line' ? props.type : undefined;
      list.push({ name, values, ...(seriesType ? { type: seriesType } : {}) });
    } else {
      const rec = entry as Record<string, unknown>;
      const name = String(rec.name ?? rec.label ?? `Series ${i + 1}`);
      const values = normalizeNumberArray(rec.values ?? rec.data);
      const seriesType = rec.type === 'bar' || rec.type === 'line' ? rec.type : undefined;
      list.push({ name, values, ...(seriesType ? { type: seriesType } : {}) });
    }
  }
  return list;
}

function normalizeActionsProp(raw: unknown): GenUIActionDescriptor[] {
  if (raw == null) return [];
  if (typeof raw === 'string') {
    const msg = raw.trim();
    return msg ? [{ kind: 'follow_up', message: msg }] : [];
  }
  if (typeof raw === 'object' && '__genuiActions' in raw && Array.isArray((raw as { __genuiActions?: unknown }).__genuiActions)) {
    return (raw as { __genuiActions: GenUIActionDescriptor[] }).__genuiActions;
  }
  if (typeof raw === 'object' && 'steps' in raw && Array.isArray((raw as { steps?: unknown }).steps)) {
    const out: GenUIActionDescriptor[] = [];
    for (const step of (raw as { steps: unknown[] }).steps) {
      out.push(...normalizeActionsProp(step));
    }
    return out;
  }
  if (Array.isArray(raw)) {
    const out: GenUIActionDescriptor[] = [];
    for (const item of raw) out.push(...normalizeActionsProp(item));
    return out;
  }
  if (typeof raw === 'object') {
    const rec = raw as Record<string, unknown>;
    const type = typeof rec.type === 'string' ? rec.type.toLowerCase() : '';
    if (type === 'continue_conversation' || type === 'follow_up' || type === 'to_assistant') {
      const msg = String(rec.message ?? rec.context ?? rec.prompt ?? '').trim();
      if (msg) return [{ kind: 'follow_up', message: msg }];
    }
    if (type === 'open_url' && isSafeGenUiHref(rec.url)) {
      return [{ kind: 'open_url', url: rec.url.trim() }];
    }
    if (type === 'set' || type === 'set_state') {
      const target = typeof rec.target === 'string' ? normalizeStateKey(rec.target) : '';
      if (target && !isForbiddenKey(target)) {
        return [{ kind: 'set_state', target, value: rec.value }];
      }
    }
    if (type === 'reset' || type === 'reset_state') {
      const targets = Array.isArray(rec.targets)
        ? rec.targets.map(t => normalizeStateKey(String(t))).filter(t => !isForbiddenKey(t))
        : [];
      return [{ kind: 'reset_state', targets }];
    }
  }
  return [];
}

interface MaterializeState {
  nodeCount: number;
  truncated: boolean;
  truncatedReason?: string;
  errors: string[];
  budget: EvalBudget;
  evalContext: SafeEvalContext;
}

function evaluateValueSafe(value: unknown, mat: MaterializeState, keepStateBinding = false): unknown {
  if (value == null) return value;
  if (typeof value !== 'object') return value;

  if (isReactiveAssign(value)) {
    const target = normalizeStateKey(value.target);
    if (isForbiddenKey(target)) {
      throw new GenUISecurityError('FORBIDDEN_PROPERTY', `Blocked unsafe state binding "${target}"`);
    }
    if (keepStateBinding) {
      return { __stateKey: target, value: mat.evalContext.getState(target) };
    }
    return mat.evalContext.getState(target) ?? null;
  }

  if (isAstLikeNode(value)) {
    assertSafeAst(value);
    if (keepStateBinding && value.k === 'StateRef') {
      const target = normalizeStateKey(value.n);
      return { __stateKey: target, value: mat.evalContext.getState(target) };
    }
    return safeEvaluateAst(value, mat.evalContext, mat.budget);
  }

  if (Array.isArray(value)) {
    return value.map(item => {
      if (isElementNode(item)) return item;
      return evaluateValueSafe(item, mat, false);
    });
  }

  if (isElementNode(value)) {
    return value;
  }

  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (isForbiddenKey(k)) {
      throw new GenUISecurityError('FORBIDDEN_PROPERTY', `Blocked unsafe prop key "${k}"`);
    }
    out[k] = evaluateValueSafe(v, mat, false);
  }
  return out;
}

function materializeElementNode(
  el: ElementNode,
  depth: number,
  pathId: string,
  mat: MaterializeState
): GenUINode | null {
  if (depth > GENUI_MAX_DEPTH) {
    mat.truncated = true;
    mat.truncatedReason ??= `Exceeded max nesting depth (${GENUI_MAX_DEPTH})`;
    return null;
  }
  if (mat.nodeCount >= GENUI_MAX_NODES) {
    mat.truncated = true;
    mat.truncatedReason ??= `Exceeded max node count (${GENUI_MAX_NODES})`;
    return null;
  }

  const rawTypeName = el.typeName;
  if (FORBIDDEN_COMPONENT_NAMES.has(rawTypeName)) {
    mat.errors.push(`Blocked disallowed component "${rawTypeName}"`);
    return null;
  }
  const canonicalType = canonicalizeComponentType(rawTypeName);
  if (!canonicalType) {
    mat.errors.push(`Unknown component "${rawTypeName}" skipped`);
    return null;
  }

  mat.nodeCount += 1;
  const stableId = el.statementId || el.componentId || `${canonicalType}:${pathId}`;
  const isControl = canonicalType === 'Slider' || canonicalType === 'Toggle' || canonicalType === 'SegmentedControl';

  const evaluatedProps: Record<string, unknown> = {};
  const childNodes: GenUINode[] = [];

  for (const [propKey, propVal] of Object.entries(el.props ?? {})) {
    if (isForbiddenKey(propKey)) {
      mat.errors.push(`Blocked unsafe prop "${propKey}" on ${canonicalType}`);
      continue;
    }

    // Handle direct child arrays / slots
    if (
      propKey === 'children'
      || (canonicalType === 'Tabs' && propKey === 'tabs')
      || (canonicalType === 'Accordion' && propKey === 'items')
      || (canonicalType === 'MetricGrid' && propKey === 'items')
      || (canonicalType === 'KeyValueList' && propKey === 'items')
    ) {
      let resolvedList: unknown = propVal;
      if (isAstLikeNode(propVal)) {
        try {
          assertSafeAst(propVal);
          resolvedList = safeEvaluateAst(propVal, mat.evalContext, mat.budget);
        } catch (err) {
          mat.errors.push(err instanceof Error ? err.message : String(err));
          resolvedList = [];
        }
      }
      if (Array.isArray(resolvedList)) {
        for (let idx = 0; idx < resolvedList.length; idx += 1) {
          const item = resolvedList[idx];
          if (item == null) continue;
          if (isElementNode(item)) {
            const child = materializeElementNode(item, depth + 1, `${pathId}.${idx}`, mat);
            if (child) childNodes.push(child);
          } else if (isAstLikeNode(item)) {
            try {
              assertSafeAst(item);
              const evalItem = safeEvaluateAst(item, mat.evalContext, mat.budget);
              if (isElementNode(evalItem)) {
                const child = materializeElementNode(evalItem, depth + 1, `${pathId}.${idx}`, mat);
                if (child) childNodes.push(child);
              }
            } catch (err) {
              mat.errors.push(err instanceof Error ? err.message : String(err));
            }
          }
        }
      }
      continue;
    }

    // Single nested element slot (`Tab.content`, `AccordionItem.content`)
    if ((canonicalType === 'Tab' || canonicalType === 'AccordionItem') && propKey === 'content') {
      if (isElementNode(propVal)) {
        const child = materializeElementNode(propVal, depth + 1, `${pathId}.content`, mat);
        if (child) childNodes.push(child);
        continue;
      }
      if (isAstLikeNode(propVal)) {
        try {
          assertSafeAst(propVal);
          const evalContent = safeEvaluateAst(propVal, mat.evalContext, mat.budget);
          if (isElementNode(evalContent)) {
            const child = materializeElementNode(evalContent, depth + 1, `${pathId}.content`, mat);
            if (child) childNodes.push(child);
            continue;
          }
          evaluatedProps[propKey] = evalContent;
          continue;
        } catch (err) {
          mat.errors.push(err instanceof Error ? err.message : String(err));
          continue;
        }
      }
    }

    try {
      const keepBinding = isControl && propKey === 'value';
      const val = evaluateValueSafe(propVal, mat, keepBinding);
      if (keepBinding && val && typeof val === 'object' && '__stateKey' in val) {
        const bound = val as { __stateKey: string; value: unknown };
        evaluatedProps.stateKey = bound.__stateKey;
        evaluatedProps.value = bound.value;
      } else {
        evaluatedProps[propKey] = val;
      }
    } catch (err) {
      mat.errors.push(err instanceof Error ? err.message : String(err));
    }
  }

  // Apply alias defaults & canonical prop normalization
  if (rawTypeName === 'Column' || rawTypeName === 'VStack') {
    evaluatedProps.direction ??= 'column';
  } else if (rawTypeName === 'Row' || rawTypeName === 'HStack') {
    evaluatedProps.direction ??= 'row';
  } else if (rawTypeName === 'AreaChart') {
    evaluatedProps.area = true;
  } else if (rawTypeName === 'DonutChart') {
    evaluatedProps.donut = true;
  }

  // Normalize DataTable columnar `Col(...)` vs row-matrix `(headers, rows)`
  if (canonicalType === 'DataTable') {
    const rawCols = evaluatedProps.columns;
    const rawRows = evaluatedProps.rows;
    if (Array.isArray(rawCols) && rawCols.some(col => isElementNode(col))) {
      // OpenUI columnar style: Table([Col("Region", [...]), Col("Rev", [...], "number")])
      const headers: string[] = [];
      const colTypes: Array<string | undefined> = [];
      const colValues: unknown[][] = [];
      let maxLen = 0;
      for (const col of rawCols) {
        if (!isElementNode(col)) continue;
        const cProps = evaluateValueSafe(col.props, mat, false) as Record<string, unknown>;
        headers.push(String(cProps.label ?? ''));
        colTypes.push(typeof cProps.type === 'string' ? cProps.type : undefined);
        const vals = Array.isArray(cProps.values) ? cProps.values : [];
        colValues.push(vals);
        if (vals.length > maxLen) maxLen = vals.length;
      }
      const totalRows = maxLen;
      const cappedRows = Math.min(totalRows, GENUI_MAX_TABLE_ROWS);
      if (totalRows > GENUI_MAX_TABLE_ROWS) {
        mat.truncated = true;
        mat.truncatedReason ??= `Table rows capped at ${GENUI_MAX_TABLE_ROWS}`;
      }
      const rows: unknown[][] = [];
      for (let r = 0; r < cappedRows; r += 1) {
        rows.push(colValues.map(col => col[r] ?? ''));
      }
      evaluatedProps.headers = headers;
      evaluatedProps.columnTypes = colTypes;
      evaluatedProps.rows = rows;
      evaluatedProps.totalRowCount = totalRows;
      delete evaluatedProps.columns;
    } else {
      const headers = Array.isArray(rawCols) ? rawCols.map(h => String(h ?? '')) : [];
      const allRows = Array.isArray(rawRows) ? rawRows : [];
      if (allRows.length > GENUI_MAX_TABLE_ROWS) {
        mat.truncated = true;
        mat.truncatedReason ??= `Table rows capped at ${GENUI_MAX_TABLE_ROWS}`;
      }
      const rows = allRows.slice(0, GENUI_MAX_TABLE_ROWS).map(row =>
        Array.isArray(row) ? row : [row]
      );
      evaluatedProps.headers = headers;
      evaluatedProps.rows = rows;
      evaluatedProps.totalRowCount = allRows.length;
      delete evaluatedProps.columns;
    }
  }

  // Normalize Chart series (`Series(...)` ElementNodes -> plain GenUIChartSeries[])
  if (
    canonicalType === 'BarChart'
    || canonicalType === 'LineChart'
    || canonicalType === 'ComboChart'
  ) {
    const rawSeries = Array.isArray(evaluatedProps.series)
      ? evaluatedProps.series.map(item =>
          isElementNode(item)
            ? {
                type: 'Series',
                props: evaluateValueSafe(item.props, mat, false)
              }
            : item
        )
      : [];
    evaluatedProps.categories = Array.isArray(evaluatedProps.categories)
      ? evaluatedProps.categories.map(c => String(c ?? ''))
      : [];
    evaluatedProps.series = normalizeSeriesList(rawSeries);
  } else if (canonicalType === 'PieChart') {
    evaluatedProps.labels = Array.isArray(evaluatedProps.labels)
      ? evaluatedProps.labels.map(c => String(c ?? ''))
      : [];
    evaluatedProps.values = normalizeNumberArray(evaluatedProps.values);
  } else if (canonicalType === 'Sparkline') {
    evaluatedProps.values = normalizeNumberArray(evaluatedProps.values);
  } else if (canonicalType === 'ActionButton') {
    evaluatedProps.actions = normalizeActionsProp(evaluatedProps.action);
    delete evaluatedProps.action;
  }

  return {
    id: stableId,
    type: canonicalType,
    props: evaluatedProps,
    ...(childNodes.length > 0 ? { children: childNodes } : {}),
    ...(el.partial ? { partial: true } : {})
  };
}

let cachedOneShotParser: ReturnType<typeof createParser> | null = null;

function getOneShotParser() {
  if (!cachedOneShotParser) {
    cachedOneShotParser = createParser(getGenUiJsonSchema(), 'Stack');
  }
  return cachedOneShotParser;
}

export function materializeOpenUIParseResult(
  parseResult: ParseResult,
  options: GenUIParseOptions & { protocol?: GenUIProtocol; extraStateDefaults?: Record<string, unknown> } = {}
): GenUISurfaceIR {
  const protocol = options.protocol ?? 'openui';
  const extraDefaults = sanitizeStateMap(options.extraStateDefaults);
  const parsedDefaults = sanitizeStateMap(parseResult.stateDeclarations);
  const stateDefaults: Record<string, unknown> = { ...extraDefaults };
  for (const [k, v] of Object.entries(parsedDefaults)) {
    // `@openuidev/lang-core` emits `null` for undeclared `$var` references (e.g. A2UI dataModel bindings);
    // do not clobber non-null defaults provided by A2UI `dataModel`.
    if (v === null && Object.prototype.hasOwnProperty.call(stateDefaults, k) && stateDefaults[k] !== null) {
      continue;
    }
    stateDefaults[k] = v;
  }
  const userOverrides = sanitizeStateMap(options.state);
  const stateValues: Record<string, unknown> = {
    ...stateDefaults,
    ...userOverrides
  };

  const mat: MaterializeState = {
    nodeCount: 0,
    truncated: false,
    errors: parseResult.meta.errors
      .filter(err => err.severity !== 'warning')
      .map(err => (err.statementId ? `${err.statementId}: ${err.message}` : err.message)),
    budget: createEvalBudget(),
    evalContext: {
      getState: name => {
        const key = normalizeStateKey(name);
        return stateValues[key];
      },
      resolveRef: name => {
        const key = normalizeStateKey(name);
        return stateValues[key] ?? null;
      }
    }
  };

  let root: GenUINode | null = null;
  if (parseResult.root) {
    root = materializeElementNode(parseResult.root, 0, 'root', mat);
  } else if (parseResult.rootExpression) {
    try {
      assertSafeAst(parseResult.rootExpression);
      const evalRoot = safeEvaluateAst(parseResult.rootExpression, mat.evalContext, mat.budget);
      if (isElementNode(evalRoot)) {
        root = materializeElementNode(evalRoot, 0, 'root', mat);
      }
    } catch (err) {
      mat.errors.push(err instanceof Error ? err.message : String(err));
    }
  }

  const unresolved = parseResult.meta.unresolved ?? [];
  const isPartial = Boolean(options.isStreaming || parseResult.meta.incomplete || unresolved.length > 0);

  // During streaming, attach subtle placeholder slots for unresolved forward references so the UI grows smoothly.
  if (root && options.isStreaming && unresolved.length > 0 && (root.type === 'Stack' || root.type === 'Grid' || root.type === 'Card')) {
    const placeholders: GenUINode[] = unresolved.slice(0, 3).map(refName => ({
      id: `placeholder:${refName}`,
      type: 'Text',
      props: { content: '' },
      partial: true,
      placeholder: true,
      placeholderRef: refName
    }));
    root = {
      ...root,
      children: [...(root.children ?? []), ...placeholders]
    };
  }

  return {
    surfaceId: options.surfaceId ?? 'main',
    protocol,
    root,
    stateDefaults,
    stateValues,
    partial: isPartial,
    unresolved,
    truncated: mat.truncated,
    ...(mat.truncatedReason ? { truncatedReason: mat.truncatedReason } : {}),
    errors: mat.errors,
    nodeCount: mat.nodeCount
  };
}

/**
 * Parses OpenUI Lang text via `@openuidev/lang-core` into AgentDock's canonical sandboxed `GenUISurfaceIR`.
 * Supports incremental streaming (incomplete lines + unresolved forward refs) and live `$state` evaluation.
 */
export function parseOpenUILang(
  rawSource: string,
  options: GenUIParseOptions = {}
): GenUISurfaceIR {
  const surfaceId = options.surfaceId ?? 'main';
  let source = rawSource ?? '';
  let truncatedBySize = false;
  if (source.length > GENUI_MAX_SOURCE_BYTES) {
    source = source.slice(0, GENUI_MAX_SOURCE_BYTES);
    truncatedBySize = true;
  }

  const preprocessed = preprocessOpenUISource(source);
  if (!preprocessed.trim()) {
    return {
      surfaceId,
      protocol: 'openui',
      root: null,
      stateDefaults: {},
      stateValues: sanitizeStateMap(options.state),
      partial: Boolean(options.isStreaming),
      unresolved: [],
      truncated: truncatedBySize,
      ...(truncatedBySize ? { truncatedReason: `Source exceeded ${GENUI_MAX_SOURCE_BYTES} bytes` } : {}),
      errors: [],
      nodeCount: 0
    };
  }

  let parseResult: ParseResult;
  try {
    if (options.isStreaming) {
      const sp = createStreamingParser(getGenUiJsonSchema(), 'Stack');
      parseResult = sp.set(preprocessed, false);
    } else {
      parseResult = getOneShotParser().parse(preprocessed);
    }
  } catch (err) {
    return {
      surfaceId,
      protocol: 'openui',
      root: null,
      stateDefaults: {},
      stateValues: sanitizeStateMap(options.state),
      partial: Boolean(options.isStreaming),
      unresolved: [],
      truncated: truncatedBySize,
      errors: [err instanceof Error ? err.message : String(err)],
      nodeCount: 0
    };
  }

  const ir = materializeOpenUIParseResult(parseResult, {
    ...options,
    surfaceId,
    protocol: 'openui'
  });

  if (truncatedBySize) {
    ir.truncated = true;
    ir.truncatedReason ??= `Source exceeded ${GENUI_MAX_SOURCE_BYTES} bytes`;
  }
  return ir;
}
