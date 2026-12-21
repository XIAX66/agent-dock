import { parseA2UI } from './a2ui-adapter.js';
import { parseOpenUILang } from './openui-adapter.js';
import type { GenUIInputFormat, GenUIParseOptions, GenUISurfaceIR } from './types.js';

export function resolveGenUIFenceFormat(rawLang: string | undefined): GenUIInputFormat | null {
  const normalized = (rawLang ?? '').trim().toLowerCase();
  if (normalized === 'openui' || normalized === 'openui-lang') return 'openui';
  if (normalized === 'a2ui' || normalized === 'a2ui-jsonl' || normalized === 'a2ui-express') return 'a2ui';
  return null;
}

/**
 * Unified GenUI entry point: dispatches to OpenUI Lang (`@openuidev/lang-core`) or
 * A2UI (`@openuidev/a2ui` + Google A2UI v1.0 / Express compatibility layer) and
 * returns AgentDock's canonical sandboxed `GenUISurfaceIR`.
 */
export function parseGenUI(
  source: string,
  format: GenUIInputFormat = 'openui',
  options: GenUIParseOptions = {}
): GenUISurfaceIR {
  if (format === 'a2ui') {
    return parseA2UI(source, options);
  }
  // Auto-detect if a model wrote A2UI JSONL / `<a2ui>` inside an ```openui fence
  const trimmed = (source ?? '').trim();
  if (/^<a2ui\b/i.test(trimmed) || (trimmed.startsWith('{') && /"(?:createSurface|updateComponents|updateDataModel)"/.test(trimmed))) {
    return parseA2UI(source, options);
  }
  return parseOpenUILang(source, options);
}
