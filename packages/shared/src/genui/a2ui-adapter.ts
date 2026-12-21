import {
  applyDataModelUpdate,
  createA2UIClient,
  dataModelToOpenUIState,
  validateAgentToRendererMessage,
  type A2UIClient,
  type A2UIClientOptions,
  type JsonObject,
  type JsonValue
} from '@openuidev/a2ui';
import { createParser, createStreamingParser } from '@openuidev/lang-core';
import { canonicalizeComponentType, getGenUiJsonSchema } from './catalog.js';
import { materializeOpenUIParseResult, preprocessOpenUISource } from './openui-adapter.js';
import {
  FORBIDDEN_COMPONENT_NAMES,
  isForbiddenKey,
  isSafeGenUiHref,
  normalizeStateKey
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
  type GenUISurfaceIR
} from './types.js';

/**
 * Creates a real `@openuidev/a2ui` stateful protocol client configured with AgentDock's GenUI JSON Schema.
 * Useful for bidirectional A2UI v1.0 OpenUI-Lang-profile sessions and protocol conformance testing.
 */
export function createAgentDockA2UIClient(
  overrides: Partial<Omit<A2UIClientOptions, 'schema' | 'rootName'>> = {}
): A2UIClient {
  return createA2UIClient({
    schema: getGenUiJsonSchema(),
    rootName: 'Stack',
    rendererCapabilities: overrides.rendererCapabilities ?? {
      'v1.0': {
        supportedCatalogIds: [
          'agentdock:genui-v2',
          'https://a2ui.org/specification/v1_0/catalogs/basic/catalog.json'
        ]
      }
    },
    ...overrides
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readJsonPointer(dataModel: JsonObject, pointer: string): unknown {
  if (!pointer || pointer === '/') return dataModel;
  const normalized = pointer.startsWith('/') ? pointer.slice(1) : pointer;
  const tokens = normalized
    .split('/')
    .map(tok => tok.replace(/~1/g, '/').replace(/~0/g, '~'));
  let cur: unknown = dataModel;
  for (const tok of tokens) {
    if (isForbiddenKey(tok)) return null;
    if (cur == null) return null;
    if (Array.isArray(cur)) {
      const idx = Number(tok);
      if (!Number.isInteger(idx) || idx < 0 || idx >= cur.length) return null;
      cur = cur[idx];
    } else if (typeof cur === 'object') {
      if (!Object.prototype.hasOwnProperty.call(cur, tok)) return null;
      cur = (cur as Record<string, unknown>)[tok];
    } else {
      return null;
    }
  }
  return cur;
}

function resolvePointerWithState(
  pointer: string,
  dataModel: JsonObject,
  stateOverrides: Record<string, unknown>
): { value: unknown; stateKey?: string } {
  const cleaned = pointer.startsWith('/') ? pointer.slice(1) : pointer;
  const stateKey = cleaned && !cleaned.includes('/') ? normalizeStateKey(cleaned) : undefined;
  const pathStateKey = cleaned ? normalizeStateKey(cleaned.replace(/\//g, '.')) : undefined;
  if (pathStateKey && Object.prototype.hasOwnProperty.call(stateOverrides, pathStateKey)) {
    return { value: stateOverrides[pathStateKey], stateKey: pathStateKey };
  }
  if (stateKey && Object.prototype.hasOwnProperty.call(stateOverrides, stateKey)) {
    return { value: stateOverrides[stateKey], stateKey };
  }
  // Also check dotted root override (e.g. `$env` object containing `selected`)
  const segments = cleaned.split('/').filter(Boolean);
  if (segments.length > 1) {
    const rootKey = normalizeStateKey(segments[0]!);
    if (Object.prototype.hasOwnProperty.call(stateOverrides, rootKey)) {
      let cur: unknown = stateOverrides[rootKey];
      for (const seg of segments.slice(1)) {
        if (isForbiddenKey(seg) || !isRecord(cur) || !Object.prototype.hasOwnProperty.call(cur, seg)) {
          cur = undefined;
          break;
        }
        cur = cur[seg];
      }
      if (cur !== undefined) {
        return { value: cur, stateKey: pathStateKey };
      }
    }
  }
  return {
    value: readJsonPointer(dataModel, pointer),
    ...(pathStateKey ? { stateKey: pathStateKey } : stateKey ? { stateKey } : {})
  };
}

function resolveA2UIValue(
  raw: unknown,
  dataModel: JsonObject,
  stateOverrides: Record<string, unknown>
): { value: unknown; stateKey?: string } {
  if (isRecord(raw)) {
    if (typeof raw['@path'] === 'string') {
      return resolvePointerWithState(raw['@path'], dataModel, stateOverrides);
    }
    if (typeof raw.path === 'string' && Object.keys(raw).length === 1) {
      return resolvePointerWithState(raw.path, dataModel, stateOverrides);
    }
    if ('literalString' in raw) return { value: raw.literalString };
    if ('literalNumber' in raw) return { value: raw.literalNumber };
    if ('literalBoolean' in raw) return { value: raw.literalBoolean };
  }
  return { value: raw };
}

/** Merge OpenUI Lang statement lines by statement ID (`id = null` deletes), matching `@openuidev/a2ui`. */
function mergeOpenUIComponentStatements(existing: string[], incoming: string[]): string[] {
  const byId = new Map<string, string>();
  const order: string[] = [];
  const stmtRe = /^(\$?[A-Za-z_][A-Za-z0-9_]*)\s*=\s*([\s\S]*)$/;

  const applyLines = (list: string[], allowDelete: boolean) => {
    for (const chunk of list) {
      const lines = chunk.replace(/\r\n?/g, '\n').split('\n');
      for (const rawLine of lines) {
        const trimmed = rawLine.trim();
        if (!trimmed) continue;
        const m = stmtRe.exec(trimmed);
        if (!m) continue;
        const id = m[1]!;
        const expr = m[2]!.trim();
        if (allowDelete && expr === 'null') {
          byId.delete(id);
          const idx = order.indexOf(id);
          if (idx !== -1) order.splice(idx, 1);
          continue;
        }
        if (!byId.has(id)) order.push(id);
        byId.set(id, trimmed);
      }
    }
  };

  applyLines(existing, false);
  applyLines(incoming, true);
  return order.map(id => byId.get(id)!).filter(Boolean);
}

/** Parse a JSON array, single JSON object, or JSONL stream of A2UI envelopes. */
function parseA2UIEnvelopes(
  source: string,
  isStreaming: boolean
): { envelopes: Record<string, unknown>[]; errors: string[]; partial: boolean } {
  const trimmed = source.trim();
  if (!trimmed) return { envelopes: [], errors: [], partial: isStreaming };

  // Whole document JSON object or array
  if ((trimmed.startsWith('[') && trimmed.endsWith(']')) || (trimmed.startsWith('{') && !trimmed.includes('\n{'))) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (Array.isArray(parsed)) {
        return {
          envelopes: parsed.filter(isRecord),
          errors: [],
          partial: isStreaming
        };
      }
      if (isRecord(parsed)) {
        return { envelopes: [parsed], errors: [], partial: isStreaming };
      }
    } catch {
      // Fall through to JSONL line parsing
    }
  }

  const lines = trimmed.replace(/\r\n?/g, '\n').split('\n');
  const envelopes: Record<string, unknown>[] = [];
  const errors: string[] = [];
  let partial = isStreaming;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!.trim();
    if (!line || line.startsWith('//')) continue;
    try {
      const parsed = JSON.parse(line) as unknown;
      if (isRecord(parsed)) {
        envelopes.push(parsed);
      } else {
        errors.push(`Line ${i + 1}: expected JSON object`);
      }
    } catch (err) {
      if (isStreaming && i === lines.length - 1) {
        partial = true;
      } else {
        errors.push(`Line ${i + 1}: ${err instanceof Error ? err.message : 'Invalid JSON'}`);
      }
    }
  }

  return { envelopes, errors, partial };
}

function buildA2UIV1Action(
  rawAction: unknown,
  dataModel: JsonObject,
  stateOverrides: Record<string, unknown>,
  fallbackLabel: string
): GenUIActionDescriptor[] {
  if (!isRecord(rawAction)) return [];
  const name = typeof rawAction.name === 'string' ? rawAction.name.trim() : '';
  const explicitMsg = typeof rawAction.userMessage === 'string' ? rawAction.userMessage.trim() : '';
  const url = typeof rawAction.url === 'string' ? rawAction.url.trim() : '';
  if ((name === 'open_url' || name === 'openUrl') && isSafeGenUiHref(url)) {
    return [{ kind: 'open_url', url }];
  }

  const contextPairs: string[] = [];
  if (Array.isArray(rawAction.context)) {
    for (const item of rawAction.context) {
      if (!isRecord(item) || typeof item.key !== 'string') continue;
      const resolved = resolveA2UIValue(item.value, dataModel, stateOverrides).value;
      if (resolved !== undefined && resolved !== null) {
        contextPairs.push(`${item.key}=${typeof resolved === 'string' ? resolved : JSON.stringify(resolved)}`);
      }
    }
  } else if (isRecord(rawAction.context)) {
    for (const [k, v] of Object.entries(rawAction.context)) {
      if (isForbiddenKey(k)) continue;
      const resolved = resolveA2UIValue(v, dataModel, stateOverrides).value;
      if (resolved !== undefined && resolved !== null) {
        contextPairs.push(`${k}=${typeof resolved === 'string' ? resolved : JSON.stringify(resolved)}`);
      }
    }
  }

  if (explicitMsg) {
    return [{ kind: 'follow_up', message: explicitMsg, label: fallbackLabel }];
  }
  if (name) {
    const suffix = contextPairs.length ? ` (${contextPairs.join(', ')})` : '';
    return [{ kind: 'follow_up', message: `${fallbackLabel || name}${suffix}`, label: fallbackLabel }];
  }
  return [];
}

/**
 * Converts standard Google A2UI v1.0 JSONL adjacency-list components (`{ id, component, ... }`)
 * into AgentDock's canonical `GenUISurfaceIR`.
 */
function materializeA2UIV1Adjacency(
  surfaceId: string,
  componentMap: Map<string, Record<string, unknown>>,
  dataModel: JsonObject,
  options: GenUIParseOptions,
  errors: string[],
  partial: boolean
): GenUISurfaceIR {
  const stateDefaults = dataModelToOpenUIState(dataModel);
  const stateOverrides: Record<string, unknown> = {};
  if (options.state) {
    for (const [k, v] of Object.entries(options.state)) {
      if (!isForbiddenKey(k)) stateOverrides[normalizeStateKey(k)] = v;
    }
  }
  const stateValues = { ...stateDefaults, ...stateOverrides };

  let nodeCount = 0;
  let truncated = false;
  let truncatedReason: string | undefined;
  const unresolved: string[] = [];
  const visiting = new Set<string>();

  const buildNode = (id: string, depth: number): GenUINode | null => {
    if (depth > GENUI_MAX_DEPTH) {
      truncated = true;
      truncatedReason ??= `Exceeded max nesting depth (${GENUI_MAX_DEPTH})`;
      return null;
    }
    if (nodeCount >= GENUI_MAX_NODES) {
      truncated = true;
      truncatedReason ??= `Exceeded max node count (${GENUI_MAX_NODES})`;
      return null;
    }
    if (visiting.has(id)) {
      errors.push(`Cyclic A2UI component reference "${id}"`);
      return null;
    }
    const raw = componentMap.get(id);
    if (!raw) {
      if (!unresolved.includes(id)) unresolved.push(id);
      if (options.isStreaming) {
        return {
          id: `placeholder:${id}`,
          type: 'Text',
          props: { content: '' },
          partial: true,
          placeholder: true,
          placeholderRef: id
        };
      }
      return null;
    }

    const rawType = typeof raw.component === 'string'
      ? raw.component
      : isRecord(raw.component)
        ? Object.keys(raw.component)[0] ?? ''
        : '';
    const nestedProps = isRecord(raw.component) && rawType && isRecord(raw.component[rawType])
      ? (raw.component[rawType] as Record<string, unknown>)
      : raw;

    if (!rawType || FORBIDDEN_COMPONENT_NAMES.has(rawType)) {
      errors.push(`Blocked or missing A2UI component "${rawType || id}"`);
      return null;
    }
    const canonicalType = canonicalizeComponentType(rawType);
    if (!canonicalType) {
      errors.push(`Unknown A2UI component "${rawType}" skipped`);
      return null;
    }

    visiting.add(id);
    nodeCount += 1;

    const props: Record<string, unknown> = {};
    const children: GenUINode[] = [];

    const resolveChildIds = (rawChildren: unknown): string[] => {
      if (Array.isArray(rawChildren)) {
        return rawChildren.filter((c): c is string => typeof c === 'string');
      }
      if (isRecord(rawChildren) && Array.isArray(rawChildren.explicitList)) {
        return rawChildren.explicitList.filter((c): c is string => typeof c === 'string');
      }
      return [];
    };

    const childIds = resolveChildIds(nestedProps.children);
    for (const cid of childIds) {
      const childNode = buildNode(cid, depth + 1);
      if (childNode) children.push(childNode);
    }

    if (typeof nestedProps.child === 'string') {
      const childNode = buildNode(nestedProps.child, depth + 1);
      if (childNode) children.push(childNode);
    }

    if (rawType === 'Column' || rawType === 'VStack') props.direction = 'column';
    if (rawType === 'Row' || rawType === 'HStack') props.direction = 'row';
    if (rawType === 'AreaChart') props.area = true;
    if (rawType === 'DonutChart') props.donut = true;

    for (const [key, rawVal] of Object.entries(nestedProps)) {
      if (key === 'id' || key === 'component' || key === 'children' || key === 'child') continue;
      if (isForbiddenKey(key)) continue;

      if (canonicalType === 'ActionButton' && key === 'action') {
        const labelVal = resolveA2UIValue(nestedProps.label ?? nestedProps.text, dataModel, stateOverrides).value;
        props.actions = buildA2UIV1Action(rawVal, dataModel, stateOverrides, String(labelVal ?? ''));
        continue;
      }

      if (canonicalType === 'Tabs' && key === 'tabs' && Array.isArray(rawVal)) {
        for (let tIdx = 0; tIdx < rawVal.length; tIdx += 1) {
          const tab = rawVal[tIdx];
          if (typeof tab === 'string') {
            const tabNode = buildNode(tab, depth + 1);
            if (tabNode) children.push(tabNode);
          } else if (isRecord(tab)) {
            const label = String(resolveA2UIValue(tab.label ?? tab.title, dataModel, stateOverrides).value ?? `Tab ${tIdx + 1}`);
            const tabChild = typeof tab.child === 'string'
              ? buildNode(tab.child, depth + 1)
              : typeof tab.content === 'string' && componentMap.has(tab.content)
                ? buildNode(tab.content, depth + 1)
                : null;
            children.push({
              id: `${id}.tab.${tIdx}`,
              type: 'Tab',
              props: { label },
              ...(tabChild ? { children: [tabChild] } : {})
            });
          }
        }
        continue;
      }

      const resolved = resolveA2UIValue(rawVal, dataModel, stateOverrides);
      if (
        (canonicalType === 'Slider' || canonicalType === 'Toggle' || canonicalType === 'SegmentedControl')
        && (key === 'value' || key === 'checked')
      ) {
        props.value = resolved.value;
        if (resolved.stateKey) props.stateKey = resolved.stateKey;
      } else if (canonicalType === 'Text' && key === 'text') {
        props.content = resolved.value;
      } else if (canonicalType === 'ActionButton' && key === 'text') {
        props.label = resolved.value;
      } else if (canonicalType === 'Header' && key === 'text') {
        props.title = resolved.value;
      } else {
        props[key] = resolved.value;
      }
    }

    if (canonicalType === 'DataTable') {
      const headers = Array.isArray(props.headers)
        ? props.headers.map(String)
        : Array.isArray(props.columns)
          ? props.columns.map(c => (isRecord(c) ? String(c.label ?? c.key ?? '') : String(c ?? '')))
          : [];
      const allRows = Array.isArray(props.rows) ? props.rows : [];
      if (allRows.length > GENUI_MAX_TABLE_ROWS) {
        truncated = true;
        truncatedReason ??= `Table rows capped at ${GENUI_MAX_TABLE_ROWS}`;
      }
      props.headers = headers;
      props.rows = allRows.slice(0, GENUI_MAX_TABLE_ROWS).map(r => (Array.isArray(r) ? r : [r]));
      props.totalRowCount = allRows.length;
      delete props.columns;
    }

    if (canonicalType === 'BarChart' || canonicalType === 'LineChart' || canonicalType === 'ComboChart') {
      props.categories = Array.isArray(props.categories) ? props.categories.map(String) : [];
      props.series = Array.isArray(props.series)
        ? props.series.filter(isRecord).map((s, idx): GenUIChartSeries => ({
            name: String(s.name ?? `Series ${idx + 1}`),
            values: Array.isArray(s.values ?? s.data)
              ? ((s.values ?? s.data) as unknown[]).map(v => (Number.isFinite(Number(v)) ? Number(v) : 0))
              : [],
            ...(s.type === 'bar' || s.type === 'line' ? { type: s.type } : {})
          }))
        : [];
    }

    visiting.delete(id);
    return {
      id,
      type: canonicalType,
      props,
      ...(children.length > 0 ? { children } : {})
    };
  };

  const rootId = componentMap.has('root')
    ? 'root'
    : componentMap.keys().next().value;
  const root = rootId ? buildNode(rootId, 0) : null;

  return {
    surfaceId,
    protocol: 'a2ui-v1',
    root,
    stateDefaults,
    stateValues,
    partial: partial || unresolved.length > 0,
    unresolved,
    truncated,
    ...(truncatedReason ? { truncatedReason } : {}),
    errors,
    nodeCount
  };
}

/**
 * Parses Google A2UI Express `<a2ui>...</a2ui>` compact DSL into `GenUISurfaceIR`
 * by compiling `surface(...)`, `$/path = val` (via `@openuidev/a2ui` `applyDataModelUpdate`),
 * and `id = Comp(...)` statements through our sandboxed OpenUI Lang pipeline.
 */
export function parseA2UIExpress(
  rawSource: string,
  options: GenUIParseOptions = {}
): GenUISurfaceIR {
  const stripped = rawSource
    .trim()
    .replace(/^<a2ui(?:\s+[^>]*)?>\s*/i, '')
    .replace(/\s*<\/a2ui>\s*$/i, '');

  let surfaceId = options.surfaceId ?? 'main';
  let dataModel: JsonObject = {};
  const langLines: string[] = [];
  const errors: string[] = [];

  for (const rawLine of stripped.replace(/\r\n?/g, '\n').split('\n')) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#') || line.startsWith('//')) continue;

    const surfaceMatch = /^surface\(\s*["']([^"']+)["'](?:\s*,[^)]*)?\)\s*$/.exec(line);
    if (surfaceMatch) {
      surfaceId = surfaceMatch[1]!;
      continue;
    }

    const pointerAssign = /^\$(\/[A-Za-z0-9_/-]+)\s*=\s*([\s\S]+)$/.exec(line);
    if (pointerAssign) {
      const pointerPath = pointerAssign[1]!;
      const rawVal = pointerAssign[2]!.trim();
      try {
        const parsedVal = JSON.parse(rawVal) as JsonValue;
        dataModel = applyDataModelUpdate(dataModel, pointerPath, parsedVal);
      } catch {
        // Fallback: treat unquoted string literal gracefully
        dataModel = applyDataModelUpdate(dataModel, pointerPath, rawVal.replace(/^['"]|['"]$/g, ''));
      }
      continue;
    }

    // Rewrite `$/env/selected` references to `$env.selected` and `action("name", ...)` to `@ToAssistant(...)`
    const normalized = line
      .replace(/\$\/([A-Za-z_][A-Za-z0-9_/-]*)/g, (_m, pathPart: string) => {
        const segments = pathPart.split('/').filter(Boolean);
        return segments.length ? `$${segments.join('.')}` : '$';
      })
      .replace(/\baction\(\s*["']([^"']+)["']([^)]*)\)/g, (_m, actionName: string) => {
        return `@ToAssistant("${actionName.replace(/"/g, '\\"')}")`;
      });
    langLines.push(normalized);
  }

  const extraStateDefaults = dataModelToOpenUIState(dataModel);
  const preprocessed = preprocessOpenUISource(langLines.join('\n'));
  const parseResult = options.isStreaming
    ? createStreamingParser(getGenUiJsonSchema(), 'Stack').set(preprocessed, false)
    : createParser(getGenUiJsonSchema(), 'Stack').parse(preprocessed);

  const ir = materializeOpenUIParseResult(parseResult, {
    ...options,
    surfaceId,
    protocol: 'a2ui-express',
    extraStateDefaults
  });
  ir.errors.push(...errors);
  return ir;
}

/**
 * Unified A2UI parser supporting:
 * 1) `@openuidev/a2ui` v1.0 OpenUI-Lang profile (`components: string[]`, validated via `validateAgentToRendererMessage`);
 * 2) Standard Google A2UI v1.0 JSONL adjacency-list envelopes (`components: [{ id, component, ... }]`);
 * 3) Google A2UI Express `<a2ui>...</a2ui>` compact DSL.
 */
export function parseA2UI(
  rawSource: string,
  options: GenUIParseOptions = {}
): GenUISurfaceIR {
  let source = rawSource ?? '';
  let truncatedBySize = false;
  if (source.length > GENUI_MAX_SOURCE_BYTES) {
    source = source.slice(0, GENUI_MAX_SOURCE_BYTES);
    truncatedBySize = true;
  }

  const trimmed = source.trim();
  if (!trimmed) {
    return {
      surfaceId: options.surfaceId ?? 'main',
      protocol: 'a2ui-v1',
      root: null,
      stateDefaults: {},
      stateValues: options.state ? { ...options.state } : {},
      partial: Boolean(options.isStreaming),
      unresolved: [],
      truncated: truncatedBySize,
      errors: [],
      nodeCount: 0
    };
  }

  // Detect A2UI Express (<a2ui> tag, surface("..."), or $/path = ... without leading JSON brace)
  if (
    /^<a2ui\b/i.test(trimmed)
    || (!trimmed.startsWith('{') && !trimmed.startsWith('[') && (/(?:^|\n)\s*surface\(/.test(trimmed) || /(?:^|\n)\s*\$\//.test(trimmed) || /(?:^|\n)\s*root\s*=/.test(trimmed)))
  ) {
    const ir = parseA2UIExpress(trimmed, options);
    if (truncatedBySize) {
      ir.truncated = true;
      ir.truncatedReason ??= `Source exceeded ${GENUI_MAX_SOURCE_BYTES} bytes`;
    }
    return ir;
  }

  const { envelopes, errors, partial } = parseA2UIEnvelopes(trimmed, Boolean(options.isStreaming));
  let surfaceId = options.surfaceId ?? 'main';
  let dataModel: JsonObject = {};
  let langStatements: string[] = [];
  const adjacencyComponents = new Map<string, Record<string, unknown>>();
  let detectedOpenUiProfile = false;
  let detectedStandardAdjacency = false;
  let deleted = false;

  for (const rawEnvelope of envelopes) {
    // Check official `@openuidev/a2ui` schema first (version: "v1.0" + string[] OpenUI Lang components)
    const validated = validateAgentToRendererMessage(rawEnvelope);
    if (validated.success) {
      const msg = validated.message;
      if ('createSurface' in msg) {
        deleted = false;
        surfaceId = msg.createSurface.surfaceId;
        if (msg.createSurface.dataModel) {
          dataModel = structuredClone(msg.createSurface.dataModel);
        }
        if (msg.createSurface.components?.length) {
          detectedOpenUiProfile = true;
          langStatements = mergeOpenUIComponentStatements(langStatements, msg.createSurface.components);
        }
      } else if ('updateComponents' in msg) {
        deleted = false;
        surfaceId = msg.updateComponents.surfaceId;
        detectedOpenUiProfile = true;
        langStatements = mergeOpenUIComponentStatements(langStatements, msg.updateComponents.components);
      } else if ('updateDataModel' in msg) {
        surfaceId = msg.updateDataModel.surfaceId;
        try {
          dataModel = applyDataModelUpdate(dataModel, msg.updateDataModel.path, msg.updateDataModel.value);
        } catch (err) {
          errors.push(err instanceof Error ? err.message : String(err));
        }
      } else if ('deleteSurface' in msg) {
        if (msg.deleteSurface.surfaceId === surfaceId) {
          deleted = true;
          langStatements = [];
          adjacencyComponents.clear();
          dataModel = {};
        }
      }
      continue;
    }

    // Standard Google A2UI v1.0 JSONL envelope (version: "1.0" or "v1.0", components: ComponentObject[] or string[])
    const createSurface = isRecord(rawEnvelope.createSurface) ? rawEnvelope.createSurface : undefined;
    const updateComponents = isRecord(rawEnvelope.updateComponents) ? rawEnvelope.updateComponents : undefined;
    const updateDataModel = isRecord(rawEnvelope.updateDataModel) ? rawEnvelope.updateDataModel : undefined;
    const deleteSurface = isRecord(rawEnvelope.deleteSurface) ? rawEnvelope.deleteSurface : undefined;

    if (createSurface) {
      deleted = false;
      if (typeof createSurface.surfaceId === 'string') surfaceId = createSurface.surfaceId;
      if (isRecord(createSurface.dataModel)) {
        dataModel = structuredClone(createSurface.dataModel as JsonObject);
      }
      if (Array.isArray(createSurface.components)) {
        if (createSurface.components.every(c => typeof c === 'string')) {
          detectedOpenUiProfile = true;
          langStatements = mergeOpenUIComponentStatements(langStatements, createSurface.components as string[]);
        } else {
          detectedStandardAdjacency = true;
          for (const comp of createSurface.components) {
            if (isRecord(comp) && typeof comp.id === 'string') {
              adjacencyComponents.set(comp.id, comp);
            }
          }
        }
      }
      continue;
    }

    if (updateComponents) {
      deleted = false;
      if (typeof updateComponents.surfaceId === 'string') surfaceId = updateComponents.surfaceId;
      if (Array.isArray(updateComponents.components)) {
        if (updateComponents.components.every(c => typeof c === 'string')) {
          detectedOpenUiProfile = true;
          langStatements = mergeOpenUIComponentStatements(langStatements, updateComponents.components as string[]);
        } else {
          detectedStandardAdjacency = true;
          for (const comp of updateComponents.components) {
            if (isRecord(comp) && typeof comp.id === 'string') {
              adjacencyComponents.set(comp.id, comp);
            }
          }
        }
      }
      continue;
    }

    if (updateDataModel) {
      if (typeof updateDataModel.surfaceId === 'string') surfaceId = updateDataModel.surfaceId;
      try {
        const rawPath = typeof updateDataModel.path === 'string' ? updateDataModel.path : undefined;
        const rawValue = ('value' in updateDataModel ? updateDataModel.value : updateDataModel.dataModel) as JsonValue;
        if (rawValue !== undefined) {
          dataModel = applyDataModelUpdate(dataModel, rawPath, rawValue);
        }
      } catch (err) {
        errors.push(err instanceof Error ? err.message : String(err));
      }
      continue;
    }

    if (deleteSurface) {
      if (typeof deleteSurface.surfaceId === 'string' && deleteSurface.surfaceId === surfaceId) {
        deleted = true;
        langStatements = [];
        adjacencyComponents.clear();
        dataModel = {};
      }
      continue;
    }

    errors.push('Unrecognized A2UI envelope');
  }

  if (deleted) {
    return {
      surfaceId,
      protocol: detectedOpenUiProfile ? 'a2ui-openui' : 'a2ui-v1',
      root: null,
      stateDefaults: {},
      stateValues: {},
      partial,
      unresolved: [],
      truncated: truncatedBySize,
      errors,
      nodeCount: 0
    };
  }

  if (detectedOpenUiProfile && !detectedStandardAdjacency) {
    const mergedSource = preprocessOpenUISource(langStatements.join('\n'));
    const extraStateDefaults = dataModelToOpenUIState(dataModel);
    const parseResult = options.isStreaming
      ? createStreamingParser(getGenUiJsonSchema(), 'Stack').set(mergedSource, false)
      : createParser(getGenUiJsonSchema(), 'Stack').parse(mergedSource);
    const ir = materializeOpenUIParseResult(parseResult, {
      ...options,
      surfaceId,
      protocol: 'a2ui-openui',
      extraStateDefaults
    });
    ir.errors.push(...errors);
    if (truncatedBySize) {
      ir.truncated = true;
      ir.truncatedReason ??= `Source exceeded ${GENUI_MAX_SOURCE_BYTES} bytes`;
    }
    return ir;
  }

  const ir = materializeA2UIV1Adjacency(surfaceId, adjacencyComponents, dataModel, options, errors, partial);
  if (truncatedBySize) {
    ir.truncated = true;
    ir.truncatedReason ??= `Source exceeded ${GENUI_MAX_SOURCE_BYTES} bytes`;
  }
  return ir;
}
