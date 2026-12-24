import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { open, readdir, readFile, stat } from 'node:fs/promises';
import { homedir, userInfo } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { sanitizeAgentTitle, type EventType } from '@agent-dock/agent-dock-shared';

export interface TranscriptNormalizedEvent {
  type: EventType | 'session_title' | 'turn_usage';
  data: Record<string, unknown>;
  raw?: string;
}

export interface TranscriptUserTurnEvent {
  type: 'user_turn';
  data: { text: string };
}

export type TranscriptPollEntry = TranscriptNormalizedEvent | TranscriptUserTurnEvent;

export interface TranscriptReadContext {
  agentId: string;
  agentKind: string;
  cwd: string;
  nativeSessionId?: string;
  transcriptPath?: string;
  startedAtMs: number;
  homeDir?: string;
  /** Pre-existing transcript file paths captured before a fresh CLI launch, excluded from fallback discovery. */
  excludeFiles?: ReadonlySet<string>;
}

export interface TranscriptParseState {
  /** Maps tool call IDs to tool names so paired tool results retain context. */
  toolNames: Map<string, string>;
  /** Tracks already-emitted request/step IDs to prevent duplicate usage or event emission. */
  seenKeys: Set<string>;
  /** Adapter-private scratchpad state. */
  extra: Record<string, unknown>;
}

export function createTranscriptParseState(): TranscriptParseState {
  return {
    toolNames: new Map(),
    seenKeys: new Set(),
    extra: {}
  };
}

/**
 * Pluggable structured transcript sidecar adapter interface.
 * Any CLI with a local JSONL/JSON session log can implement this interface and register
 * in `TranscriptReaderRegistry` to upgrade a Herdr PTY session with full structured
 * thinking streams, tool cards, and accurate token usage.
 */
export interface TranscriptSidecarAdapter {
  readonly id: string;
  readonly displayName: string;
  readonly agentIds: readonly string[];
  snapshotExistingFiles?(ctx: Omit<TranscriptReadContext, 'excludeFiles'>): Promise<string[]>;
  discoverFile(ctx: TranscriptReadContext): Promise<string | undefined>;
  parseLine(line: string, state: TranscriptParseState): TranscriptNormalizedEvent[];
  /**
   * Optional user-prompt boundary extractor for turn-anchored cursor isolation.
   * Returns the user prompt text when a JSONL line opens a new user turn (excluding tool_result / synthetic rows).
   */
  extractUserPromptLine?(line: string): string | undefined;
}

function safeJsonParse(line: string): Record<string, unknown> | undefined {
  const trimmed = line.trim();
  if (!trimmed || (!trimmed.startsWith('{') && !trimmed.startsWith('['))) return undefined;
  try {
    const parsed = JSON.parse(trimmed);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : undefined;
  } catch {
    return undefined;
  }
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function nonNegativeInt(value: unknown): number {
  const n = typeof value === 'number' ? value : typeof value === 'string' && value.trim() ? Number(value) : NaN;
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : 0;
}

function parseJsonArgs(raw: unknown): unknown {
  if (typeof raw !== 'string') return raw;
  const trimmed = raw.trim();
  if (!trimmed) return {};
  try {
    return JSON.parse(trimmed);
  } catch {
    return raw;
  }
}

function encodeSanitizedProjectDir(cwd: string): string {
  return cwd.replace(/[^A-Za-z0-9]/g, '-');
}

function encodeCursorProjectDir(cwd: string): string {
  return cwd.replace(/^[/\\]+/, '').replace(/[^A-Za-z0-9]/g, '-');
}

function normalizePathForCompare(value: string): string {
  return value.replace(/[\\/]+$/, '');
}

/**
 * Expands a workspace path to include its canonical realpath and macOS `/tmp` <-> `/private/tmp`
 * (and `/var` <-> `/private/var`) aliases so symlinked directories match local CLI JSONL paths.
 */
export function expandCandidateCwds(cwd: string): string[] {
  const trimmed = cwd.trim();
  if (!trimmed) return [];
  const base = normalizePathForCompare(trimmed);
  const candidates = new Set<string>([base]);
  try {
    const resolved = normalizePathForCompare(realpathSync(trimmed));
    if (resolved) candidates.add(resolved);
  } catch {
    // Directory may not exist locally (e.g. unit tests or remote/cleaned paths)
  }
  for (const current of [...candidates]) {
    if (current === '/tmp' || current.startsWith('/tmp/')) {
      candidates.add(`/private${current}`);
    } else if (current === '/private/tmp' || current.startsWith('/private/tmp/')) {
      candidates.add(current.slice('/private'.length));
    } else if (current === '/var' || current.startsWith('/var/')) {
      candidates.add(`/private${current}`);
    } else if (current === '/private/var' || current.startsWith('/private/var/')) {
      candidates.add(current.slice('/private'.length));
    }
  }
  return [...candidates];
}

function pathsMatch(a: unknown, b: string): boolean {
  if (typeof a !== 'string' || !a.trim()) return false;
  const setA = new Set(expandCandidateCwds(a));
  for (const candB of expandCandidateCwds(b)) {
    if (setA.has(candB)) return true;
  }
  return false;
}

const UUID_EXACT_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const UUID_SUFFIX_RE = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;

/**
 * Derives a CLI's native resume session ID directly from its discovered JSONL transcript file path
 * when Herdr's optional CLI hook did not report `agent_session.value` (BUG-24).
 */
export function extractNativeSessionIdFromTranscriptPath(adapterId: string, filePath: string): string | undefined {
  const file = basename(filePath);
  const stem = file.replace(/\.(?:jsonl|json)$/i, '');
  if (UUID_EXACT_RE.test(stem)) return stem;
  if (adapterId === 'codex-jsonl' || adapterId === 'traecli-jsonl' || adapterId === 'omp-jsonl' || adapterId === 'pi-jsonl') {
    const match = UUID_SUFFIX_RE.exec(stem);
    if (match?.[1]) return match[1];
  }
  if (adapterId === 'copilot-jsonl' || adapterId === 'grok-jsonl' || adapterId === 'kimi-jsonl' || adapterId === 'cursor-jsonl') {
    const parent = basename(dirname(filePath));
    if (UUID_EXACT_RE.test(parent)) return parent;
  }
  return undefined;
}

/**
 * Resolves candidate home directories for local CLI transcript discovery.
 * When `explicitHome` is passed (tests), only that directory is searched;
 * otherwise checks `homedir()` (process.env.HOME) plus OS `userInfo().homedir`
 * so sandboxed processes with an overridden HOME can still read transcripts
 * written by host-user Herdr CLIs.
 */
function resolveCandidateHomes(explicitHome?: string): string[] {
  if (explicitHome) return [explicitHome];
  const homes = [homedir()];
  try {
    const osHome = userInfo().homedir;
    if (osHome && !homes.includes(osHome)) homes.push(osHome);
  } catch {
    // ignore
  }
  return homes;
}

function resolveEnvDirIfNotHermetic(explicitHome: string | undefined, envKey: string): string | undefined {
  if (explicitHome) return undefined;
  const val = process.env[envKey]?.trim();
  return val || undefined;
}

function dedupeStrings(values: Array<string | undefined>): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const val of values) {
    if (!val || seen.has(val)) continue;
    seen.add(val);
    out.push(val);
  }
  return out;
}

async function listMatchingFiles(
  dir: string,
  predicate: (name: string) => boolean
): Promise<string[]> {
  let entries: string[];
  try {
    entries = await readdir(dir);
  } catch {
    return [];
  }
  return entries.filter(predicate).map(name => join(dir, name));
}

async function walkMatchingFiles(
  rootDir: string,
  predicate: (name: string, fullPath: string) => boolean,
  maxDepth = 4
): Promise<string[]> {
  const results: string[] = [];
  const walk = async (dir: string, depth: number) => {
    if (depth > maxDepth) return;
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(full, depth + 1);
      } else if (entry.isFile() && predicate(entry.name, full)) {
        results.push(full);
      }
    }
  };
  await walk(rootDir, 0);
  return results;
}

async function readHeadJsonLines(filePath: string, maxLines = 4): Promise<Record<string, unknown>[]> {
  let handle;
  try {
    handle = await open(filePath, 'r');
    const buf = Buffer.allocUnsafe(8192);
    const { bytesRead } = await handle.read(buf, 0, buf.length, 0);
    if (bytesRead <= 0) return [];
    const lines = buf.subarray(0, bytesRead).toString('utf8').split('\n').slice(0, maxLines);
    const out: Record<string, unknown>[] = [];
    for (const line of lines) {
      const parsed = safeJsonParse(line);
      if (parsed) out.push(parsed);
    }
    return out;
  } catch {
    return [];
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

async function newestMatchingFile(
  dir: string,
  predicate: (name: string) => boolean,
  minMtimeMs: number,
  excludeFiles?: ReadonlySet<string>
): Promise<string | undefined> {
  let entries: string[];
  try {
    entries = await readdir(dir);
  } catch {
    return undefined;
  }
  let bestPath: string | undefined;
  let bestMtime = minMtimeMs - 5_000;
  for (const name of entries) {
    if (!predicate(name)) continue;
    const full = join(dir, name);
    if (excludeFiles?.has(full)) continue;
    try {
      const info = await stat(full);
      if (info.isFile() && info.mtimeMs >= bestMtime) {
        bestMtime = info.mtimeMs;
        bestPath = full;
      }
    } catch {
      // ignore unreadable entry
    }
  }
  return bestPath;
}

function extractTextFromContent(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const block of content) {
    if (typeof block === 'string') {
      parts.push(block);
    } else if (block && typeof block === 'object') {
      const rec = block as Record<string, unknown>;
      if (typeof rec.text === 'string') parts.push(rec.text);
      else if (typeof rec.output_text === 'string') parts.push(rec.output_text);
    }
  }
  return parts.join('');
}

function emitTurnUsage(
  events: TranscriptNormalizedEvent[],
  state: TranscriptParseState,
  dedupeKey: string,
  usage: {
    requestId?: string;
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens?: number;
    cacheWriteTokens?: number;
    thoughtTokens?: number;
    totalTokens?: number;
    source: string;
  }
): void {
  const inputTokens = nonNegativeInt(usage.inputTokens);
  const outputTokens = nonNegativeInt(usage.outputTokens);
  const cacheReadTokens = nonNegativeInt(usage.cacheReadTokens ?? 0);
  const cacheWriteTokens = nonNegativeInt(usage.cacheWriteTokens ?? 0);
  const thoughtTokens = nonNegativeInt(usage.thoughtTokens ?? 0);
  const totalTokens = nonNegativeInt(usage.totalTokens) || (inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens);
  if (totalTokens <= 0 && inputTokens <= 0 && outputTokens <= 0) return;
  if (state.seenKeys.has(dedupeKey)) return;
  state.seenKeys.add(dedupeKey);
  events.push({
    type: 'turn_usage',
    data: {
      ...(usage.requestId ? { requestId: usage.requestId } : {}),
      inputTokens,
      outputTokens,
      cacheReadTokens,
      cacheWriteTokens,
      thoughtTokens,
      totalTokens,
      source: usage.source
    }
  });
}

// =============================================================================
// Shared Format-Family Parsers (zero duplication across sibling CLIs)
// =============================================================================

function extractClaudeStyleUserPrompt(line: string): string | undefined {
  const obj = safeJsonParse(line);
  if (!obj || obj.type !== 'user' || obj.isMeta === true) return undefined;
  const msg = asRecord(obj.message);
  if (!msg) return undefined;
  if (typeof msg.content === 'string') {
    const trimmed = msg.content.trim();
    return trimmed || undefined;
  }
  if (!Array.isArray(msg.content)) return undefined;
  const textParts: string[] = [];
  for (const item of msg.content) {
    if (typeof item === 'string') {
      if (item.trim()) textParts.push(item);
      continue;
    }
    const block = asRecord(item);
    if (!block) continue;
    if (block.type === 'tool_result') return undefined;
    if (block.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
      textParts.push(block.text);
    }
  }
  const combined = textParts.join('\n').trim();
  return combined || undefined;
}

function extractCodexRolloutUserPrompt(line: string): string | undefined {
  const obj = safeJsonParse(line);
  if (!obj) return undefined;
  const payload = asRecord(obj.payload);
  if (!payload) return undefined;
  if (obj.type === 'event_msg' && payload.type === 'user_message' && typeof payload.message === 'string') {
    const trimmed = payload.message.trim();
    return trimmed || undefined;
  }
  if (obj.type === 'response_item' && payload.type === 'message' && payload.role === 'user') {
    const text = extractTextFromContent(payload.content).trim();
    if (!text) return undefined;
    // Skip Codex/Trae synthetic environment/instruction injection blocks
    if (/^<(?:environment_context|INSTRUCTIONS|system-reminder|permissions\b)/i.test(text) && /<\/(?:environment_context|INSTRUCTIONS|system-reminder|permissions)>$/i.test(text)) {
      return undefined;
    }
    return text;
  }
  return undefined;
}

function extractPiStyleUserPrompt(line: string): string | undefined {
  const obj = safeJsonParse(line);
  if (!obj || obj.type !== 'message') return undefined;
  const msg = asRecord(obj.message);
  if (!msg || msg.role !== 'user') return undefined;
  const text = extractTextFromContent(msg.content).trim();
  return text || undefined;
}

/**
 * Shared parser for Claude-style JSONL transcripts (Claude Code, Qoder CLI):
 * - `type: "ai-title"` -> `session_title`
 * - `type: "assistant"` with `message.content[]` (`thinking`, `text`, `tool_use`) + `message.usage`
 * - `type: "user"` with `message.content[]` (`tool_result`)
 */
function parseClaudeStyleLine(
  line: string,
  state: TranscriptParseState,
  adapterId: string
): TranscriptNormalizedEvent[] {
  const obj = safeJsonParse(line);
  if (!obj) return [];
  const events: TranscriptNormalizedEvent[] = [];

  if (obj.type === 'ai-title' && typeof obj.aiTitle === 'string') {
    const cleaned = sanitizeAgentTitle(obj.aiTitle);
    if (cleaned) events.push({ type: 'session_title', data: { title: cleaned } });
    return events;
  }

  if (obj.type === 'assistant' && obj.message && typeof obj.message === 'object') {
    const msg = obj.message as Record<string, unknown>;
    const content = Array.isArray(msg.content) ? msg.content : [];
    for (const item of content) {
      const block = asRecord(item);
      if (!block) continue;
      if (block.type === 'thinking' && typeof block.thinking === 'string' && block.thinking) {
        events.push({ type: 'thinking', data: { text: block.thinking } });
      } else if (block.type === 'text' && typeof block.text === 'string' && block.text) {
        events.push({ type: 'text', data: { text: block.text } });
      } else if (block.type === 'tool_use' && typeof block.id === 'string') {
        const name = typeof block.name === 'string' ? block.name : 'tool';
        state.toolNames.set(block.id, name);
        events.push({
          type: 'tool_call',
          data: {
            id: block.id,
            name,
            input: block.input,
            status: 'running'
          }
        });
      }
    }
    const usage = asRecord(msg.usage);
    if (usage) {
      const reqKey = `${adapterId}_usage:${String(msg.id ?? obj.uuid ?? '')}`;
      emitTurnUsage(events, state, reqKey, {
        requestId: typeof msg.id === 'string' ? msg.id : undefined,
        inputTokens: nonNegativeInt(usage.input_tokens),
        outputTokens: nonNegativeInt(usage.output_tokens),
        cacheReadTokens: nonNegativeInt(usage.cache_read_input_tokens),
        cacheWriteTokens: nonNegativeInt(usage.cache_creation_input_tokens),
        thoughtTokens: 0,
        source: `herder-sidecar:${adapterId}`
      });
    }
    return events;
  }

  if (obj.type === 'user' && obj.message && typeof obj.message === 'object') {
    const msg = obj.message as Record<string, unknown>;
    const content = Array.isArray(msg.content) ? msg.content : [];
    for (const item of content) {
      const block = asRecord(item);
      if (!block) continue;
      if (block.type === 'tool_result' && typeof block.tool_use_id === 'string') {
        const id = block.tool_use_id;
        const isError = block.is_error === true;
        events.push({
          type: 'tool_result',
          data: {
            id,
            name: state.toolNames.get(id) ?? 'tool',
            output: typeof block.content === 'string' ? block.content : extractTextFromContent(block.content),
            status: isError ? 'failed' : 'completed'
          }
        });
      }
    }
  }

  return events;
}

/**
 * Shared discovery helper for Codex-rollout-family JSONL transcripts
 * (Codex `~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl` & Trae CLI `~/.trae/cli/sessions/YYYY/MM/DD/rollout-*.jsonl`).
 */
async function discoverCodexRolloutFile(
  sessionRoots: string[],
  ctx: TranscriptReadContext
): Promise<string | undefined> {
  if (ctx.transcriptPath) return ctx.transcriptPath;
  const candidates: Array<{ path: string; mtimeMs: number; cwdMatch: boolean }> = [];

  for (const root of sessionRoots) {
    const files = await walkMatchingFiles(root, name => name.endsWith('.jsonl'), 4);
    for (const full of files) {
      if (ctx.nativeSessionId && full.includes(ctx.nativeSessionId)) {
        return full;
      }
      if (ctx.excludeFiles?.has(full)) continue;
      try {
        const info = await stat(full);
        if (info.mtimeMs >= ctx.startedAtMs - 5_000) {
          const head = await readHeadJsonLines(full, 2);
          const metaPayload = head.find(item => item.type === 'session_meta')?.payload;
          const cwdMatch = pathsMatch(asRecord(metaPayload)?.cwd, ctx.cwd);
          candidates.push({ path: full, mtimeMs: info.mtimeMs, cwdMatch });
        }
      } catch {
        // ignore
      }
    }
  }
  candidates.sort((a, b) => Number(b.cwdMatch) - Number(a.cwdMatch) || b.mtimeMs - a.mtimeMs);
  return candidates[0]?.path;
}

/**
 * Shared parser for Codex-rollout-family JSONL lines (Codex CLI & Trae CLI `codex_rollout`):
 * - `response_item` (`message`, `reasoning`, `function_call`, `custom_tool_call`, `function_call_output`, `custom_tool_call_output`)
 * - `event_msg` (`agent_message`, `agent_reasoning`, `token_count`)
 * - `token_usage_record` (`turn_token_usage` / `usage`)
 */
function parseCodexRolloutLine(
  line: string,
  state: TranscriptParseState,
  adapterId: string
): TranscriptNormalizedEvent[] {
  const obj = safeJsonParse(line);
  if (!obj) return [];
  const events: TranscriptNormalizedEvent[] = [];
  const payload = asRecord(obj.payload);
  const lastTextKey = `${adapterId}:lastAssistantText`;
  const recordUsageKey = `${adapterId}:usageFromRecord`;

  if (obj.type === 'response_item' && payload) {
    const kind = payload.type;
    if (kind === 'message' && payload.role === 'assistant') {
      const text = extractTextFromContent(payload.content);
      if (text) {
        const msgId = typeof payload.id === 'string' ? payload.id : undefined;
        const dedupeKey = msgId ? `${adapterId}_msg_id:${msgId}` : `${adapterId}_msg_text:${text}`;
        if (!state.seenKeys.has(dedupeKey) && state.extra[lastTextKey] !== text) {
          state.seenKeys.add(dedupeKey);
          state.extra[lastTextKey] = text;
          events.push({ type: 'text', data: { text } });
        }
      }
    } else if (kind === 'reasoning') {
      const summary = Array.isArray(payload.summary)
        ? payload.summary
            .map(item => {
              const rec = asRecord(item);
              return typeof rec?.text === 'string' ? rec.text : '';
            })
            .filter(Boolean)
            .join('\n')
        : typeof payload.text === 'string'
          ? payload.text
          : '';
      if (summary) events.push({ type: 'thinking', data: { text: summary } });
    } else if (kind === 'function_call' || kind === 'custom_tool_call') {
      const id = String(payload.call_id ?? payload.id ?? '');
      const name = String(payload.name ?? 'tool');
      if (id) state.toolNames.set(id, name);
      events.push({
        type: 'tool_call',
        data: {
          id: id || `${adapterId}_call_${state.toolNames.size + 1}`,
          name,
          input: parseJsonArgs(payload.arguments ?? payload.input),
          status: 'running'
        }
      });
    } else if (kind === 'function_call_output' || kind === 'custom_tool_call_output') {
      const id = String(payload.call_id ?? payload.id ?? '');
      events.push({
        type: 'tool_result',
        data: {
          id: id || `${adapterId}_call`,
          name: state.toolNames.get(id) ?? 'tool',
          output: typeof payload.output === 'string' ? payload.output : JSON.stringify(payload.output ?? ''),
          status: payload.is_error === true ? 'failed' : 'completed'
        }
      });
    }
    return events;
  }

  if (obj.type === 'event_msg' && payload) {
    if (payload.type === 'agent_message' && typeof payload.message === 'string' && payload.message) {
      if (state.extra[lastTextKey] !== payload.message) {
        state.extra[lastTextKey] = payload.message;
        events.push({ type: 'text', data: { text: payload.message } });
      }
    } else if (payload.type === 'agent_reasoning' && typeof payload.text === 'string' && payload.text) {
      events.push({ type: 'thinking', data: { text: payload.text } });
    } else if (payload.type === 'token_count' && payload.info && typeof payload.info === 'object') {
      const info = payload.info as Record<string, unknown>;
      const usage = asRecord(info.last_token_usage ?? info.total_token_usage);
      if (usage && state.extra[recordUsageKey] !== true) {
        const inputTokens = nonNegativeInt(usage.input_tokens);
        const outputTokens = nonNegativeInt(usage.output_tokens);
        const cacheReadTokens = nonNegativeInt(usage.cached_input_tokens ?? usage.cache_read_tokens);
        const thoughtTokens = nonNegativeInt(usage.reasoning_output_tokens);
        const totalTokens = nonNegativeInt(usage.total_tokens) || (inputTokens + outputTokens);
        const reqKey = `${adapterId}_token_count:${inputTokens}:${outputTokens}:${totalTokens}`;
        emitTurnUsage(events, state, reqKey, {
          inputTokens,
          outputTokens,
          cacheReadTokens,
          cacheWriteTokens: 0,
          thoughtTokens,
          totalTokens,
          source: `herder-sidecar:${adapterId}`
        });
      }
    }
    return events;
  }

  if (obj.type === 'token_usage_record' && payload) {
    const usage = asRecord(payload.turn_token_usage ?? payload.usage);
    if (usage) {
      const reqKey = `${adapterId}_usage:${String(payload.response_id ?? payload.turn_id ?? obj.ordinal ?? '')}`;
      state.extra[recordUsageKey] = true;
      const inputTokens = nonNegativeInt(usage.input_tokens);
      const outputTokens = nonNegativeInt(usage.output_tokens);
      const cacheReadTokens = nonNegativeInt(usage.cached_input_tokens ?? usage.cache_read_tokens);
      const thoughtTokens = nonNegativeInt(usage.reasoning_output_tokens);
      const totalTokens = nonNegativeInt(usage.total_tokens) || (inputTokens + outputTokens);
      emitTurnUsage(events, state, reqKey, {
        requestId: typeof payload.response_id === 'string' ? payload.response_id : undefined,
        inputTokens,
        outputTokens,
        cacheReadTokens,
        cacheWriteTokens: 0,
        thoughtTokens,
        totalTokens,
        source: `herder-sidecar:${adapterId}`
      });
    }
  }

  return events;
}

/**
 * Shared discovery helper for Pi-family session v3 JSONL logs (OMP & Pi):
 * `<root>/<encoded-project-dir>/<timestamp>_<uuid>.jsonl` where a leading line has
 * `{"type":"session","version":3,"id":"...","cwd":"..."}`.
 */
async function discoverPiStyleSessionFile(
  sessionRoots: string[],
  ctx: TranscriptReadContext
): Promise<string | undefined> {
  if (ctx.transcriptPath) return ctx.transcriptPath;
  const candidates: Array<{ path: string; mtimeMs: number; cwdMatch: boolean }> = [];

  for (const root of sessionRoots) {
    const files = await walkMatchingFiles(
      root,
      name => name.endsWith('.jsonl') && !name.startsWith('.'),
      3
    );
    for (const full of files) {
      if (ctx.nativeSessionId && full.includes(ctx.nativeSessionId)) {
        return full;
      }
      if (ctx.excludeFiles?.has(full)) continue;
      try {
        const info = await stat(full);
        if (info.mtimeMs >= ctx.startedAtMs - 5_000) {
          const head = await readHeadJsonLines(full, 4);
          const sessionHeader = head.find(item => item.type === 'session');
          const cwdMatch = pathsMatch(sessionHeader?.cwd, ctx.cwd);
          candidates.push({ path: full, mtimeMs: info.mtimeMs, cwdMatch });
        }
      } catch {
        // ignore
      }
    }
  }
  candidates.sort((a, b) => Number(b.cwdMatch) - Number(a.cwdMatch) || b.mtimeMs - a.mtimeMs);
  return candidates[0]?.path;
}

/**
 * Shared parser for Pi-family session v3 JSONL records (verified against real local OMP & Pi logs):
 * - `type: "title" | "title_change"` -> `session_title`
 * - `type: "message"` with `message.role === "assistant"` -> `thinking`, `text`, `toolCall`, `usage`
 * - `type: "message"` with `message.role === "toolResult"` -> `tool_result`
 */
function parsePiStyleSessionLine(
  line: string,
  state: TranscriptParseState,
  adapterId: string
): TranscriptNormalizedEvent[] {
  const obj = safeJsonParse(line);
  if (!obj) return [];
  const events: TranscriptNormalizedEvent[] = [];

  if ((obj.type === 'title' || obj.type === 'title_change') && typeof obj.title === 'string') {
    const cleaned = sanitizeAgentTitle(obj.title);
    if (cleaned) events.push({ type: 'session_title', data: { title: cleaned } });
    return events;
  }

  if (obj.type !== 'message') return events;
  const msg = asRecord(obj.message);
  if (!msg) return events;

  if (msg.role === 'assistant') {
    const content = Array.isArray(msg.content) ? msg.content : [];
    for (const rawBlock of content) {
      const block = asRecord(rawBlock);
      if (!block) continue;
      if (block.type === 'thinking' && typeof block.thinking === 'string' && block.thinking) {
        events.push({ type: 'thinking', data: { text: block.thinking } });
      } else if (block.type === 'text' && typeof block.text === 'string' && block.text) {
        events.push({ type: 'text', data: { text: block.text } });
      } else if (block.type === 'toolCall' || block.type === 'tool_use') {
        const id = typeof block.id === 'string' && block.id
          ? block.id
          : `${adapterId}_tool_${state.toolNames.size + 1}`;
        const name = typeof block.name === 'string' ? block.name : 'tool';
        state.toolNames.set(id, name);
        events.push({
          type: 'tool_call',
          data: {
            id,
            name,
            input: parseJsonArgs(block.arguments ?? block.input),
            status: 'running'
          }
        });
      }
    }
    const usage = asRecord(msg.usage);
    if (usage) {
      const reqId = typeof msg.responseId === 'string' ? msg.responseId : typeof obj.id === 'string' ? obj.id : '';
      const dedupeKey = `${adapterId}_usage:${reqId || `${usage.input}:${usage.output}:${usage.totalTokens}`}`;
      emitTurnUsage(events, state, dedupeKey, {
        requestId: reqId || undefined,
        inputTokens: nonNegativeInt(usage.input ?? usage.inputTokens),
        outputTokens: nonNegativeInt(usage.output ?? usage.outputTokens),
        cacheReadTokens: nonNegativeInt(usage.cacheRead ?? usage.cacheReadTokens),
        cacheWriteTokens: nonNegativeInt(usage.cacheWrite ?? usage.cacheWriteTokens),
        thoughtTokens: nonNegativeInt(usage.reasoningTokens ?? usage.thoughtTokens),
        totalTokens: nonNegativeInt(usage.totalTokens),
        source: `herder-sidecar:${adapterId}`
      });
    }
    return events;
  }

  if (msg.role === 'toolResult') {
    const id = typeof msg.toolCallId === 'string' && msg.toolCallId
      ? msg.toolCallId
      : typeof obj.id === 'string'
        ? obj.id
        : `${adapterId}_tool_result`;
    const name = typeof msg.toolName === 'string' && msg.toolName
      ? msg.toolName
      : (state.toolNames.get(id) ?? 'tool');
    events.push({
      type: 'tool_result',
      data: {
        id,
        name,
        output: extractTextFromContent(msg.content),
        status: msg.isError === true ? 'failed' : 'completed'
      }
    });
  }

  return events;
}

// =============================================================================
// Registered Pluggable Structured Transcript Sidecar Adapters (15 Verified CLIs)
// =============================================================================

/**
 * 1. Claude Code JSONL adapter (`~/.claude/projects/<encoded-cwd>/<sessionId>.jsonl`)
 */
export const claudeCodeTranscriptAdapter: TranscriptSidecarAdapter = {
  id: 'claude-jsonl',
  displayName: 'Claude Code JSONL',
  agentIds: ['claude', 'claude-code'],
  async snapshotExistingFiles(ctx) {
    const out = new Set<string>();
    const encodedCwds = dedupeStrings(expandCandidateCwds(ctx.cwd).map(encodeSanitizedProjectDir));
    for (const home of resolveCandidateHomes(ctx.homeDir)) {
      for (const encoded of encodedCwds) {
        const projectDir = join(home, '.claude', 'projects', encoded);
        for (const file of await listMatchingFiles(projectDir, name => name.endsWith('.jsonl'))) {
          out.add(file);
        }
      }
    }
    return [...out];
  },
  async discoverFile(ctx) {
    if (ctx.transcriptPath) return ctx.transcriptPath;
    const encodedCwds = dedupeStrings(expandCandidateCwds(ctx.cwd).map(encodeSanitizedProjectDir));
    for (const home of resolveCandidateHomes(ctx.homeDir)) {
      const projectDirsForCwd = encodedCwds.map(encoded => join(home, '.claude', 'projects', encoded));
      if (ctx.nativeSessionId) {
        for (const projectDir of projectDirsForCwd) {
          const direct = join(projectDir, `${ctx.nativeSessionId}.jsonl`);
          try {
            if ((await stat(direct)).isFile()) return direct;
          } catch {
            // try next candidate or fall back to scan across ~/.claude/projects
          }
        }
        try {
          const projectDirs = await readdir(join(home, '.claude', 'projects'));
          for (const sub of projectDirs) {
            const candidate = join(home, '.claude', 'projects', sub, `${ctx.nativeSessionId}.jsonl`);
            try {
              if ((await stat(candidate)).isFile()) return candidate;
            } catch {
              // continue
            }
          }
        } catch {
          // ignore
        }
      }
      for (const projectDir of projectDirsForCwd) {
        const found = await newestMatchingFile(projectDir, name => name.endsWith('.jsonl'), ctx.startedAtMs, ctx.excludeFiles);
        if (found) return found;
      }
    }
    return undefined;
  },
  parseLine(line, state) {
    return parseClaudeStyleLine(line, state, 'claude-jsonl');
  },
  extractUserPromptLine(line) {
    return extractClaudeStyleUserPrompt(line);
  }
};

/**
 * 2. Codex JSONL adapter (`~/.codex/sessions/YYYY/MM/DD/rollout-...-<sessionId>.jsonl`)
 */
export const codexTranscriptAdapter: TranscriptSidecarAdapter = {
  id: 'codex-jsonl',
  displayName: 'Codex JSONL',
  agentIds: ['codex'],
  async snapshotExistingFiles(ctx) {
    const roots = dedupeStrings([
      resolveEnvDirIfNotHermetic(ctx.homeDir, 'CODEX_HOME')
        ? join(resolveEnvDirIfNotHermetic(ctx.homeDir, 'CODEX_HOME')!, 'sessions')
        : undefined,
      ...resolveCandidateHomes(ctx.homeDir).map(home => join(home, '.codex', 'sessions'))
    ]);
    const existing: string[] = [];
    for (const root of roots) {
      existing.push(...await walkMatchingFiles(root, name => name.endsWith('.jsonl'), 4));
    }
    return existing;
  },
  async discoverFile(ctx) {
    const roots = dedupeStrings([
      resolveEnvDirIfNotHermetic(ctx.homeDir, 'CODEX_HOME')
        ? join(resolveEnvDirIfNotHermetic(ctx.homeDir, 'CODEX_HOME')!, 'sessions')
        : undefined,
      ...resolveCandidateHomes(ctx.homeDir).map(home => join(home, '.codex', 'sessions'))
    ]);
    return discoverCodexRolloutFile(roots, ctx);
  },
  parseLine(line, state) {
    return parseCodexRolloutLine(line, state, 'codex-jsonl');
  },
  extractUserPromptLine(line) {
    return extractCodexRolloutUserPrompt(line);
  }
};

/**
 * 3. Antigravity (`agy`) JSONL adapter
 *    (`~/.gemini/antigravity-cli/brain/<conversationId>/.system_generated/logs/transcript_full.jsonl`
 *     or `transcript.jsonl`)
 */
export const antigravityTranscriptAdapter: TranscriptSidecarAdapter = {
  id: 'antigravity-jsonl',
  displayName: 'Antigravity (agy) JSONL',
  agentIds: ['antigravity', 'agy'],
  async snapshotExistingFiles(ctx) {
    const existing: string[] = [];
    for (const home of resolveCandidateHomes(ctx.homeDir)) {
      const brainRoot = join(home, '.gemini', 'antigravity-cli', 'brain');
      let dirs;
      try {
        dirs = await readdir(brainRoot, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of dirs) {
        if (!entry.isDirectory()) continue;
        existing.push(
          join(brainRoot, entry.name, '.system_generated', 'logs', 'transcript_full.jsonl'),
          join(brainRoot, entry.name, '.system_generated', 'logs', 'transcript.jsonl')
        );
      }
    }
    return existing;
  },
  async discoverFile(ctx) {
    if (ctx.transcriptPath) return ctx.transcriptPath;
    let bestPath: string | undefined;
    let bestMtime = ctx.startedAtMs - 5_000;
    for (const home of resolveCandidateHomes(ctx.homeDir)) {
      const brainRoot = join(home, '.gemini', 'antigravity-cli', 'brain');
      if (ctx.nativeSessionId) {
        for (const fileName of ['transcript_full.jsonl', 'transcript.jsonl']) {
          const candidate = join(brainRoot, ctx.nativeSessionId, '.system_generated', 'logs', fileName);
          try {
            if ((await stat(candidate)).isFile()) return candidate;
          } catch {
            // try fallback
          }
        }
      }
      let dirs;
      try {
        dirs = await readdir(brainRoot, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of dirs) {
        if (!entry.isDirectory()) continue;
        for (const fileName of ['transcript_full.jsonl', 'transcript.jsonl']) {
          const candidate = join(brainRoot, entry.name, '.system_generated', 'logs', fileName);
          if (ctx.excludeFiles?.has(candidate)) continue;
          try {
            const info = await stat(candidate);
            if (info.isFile() && info.mtimeMs >= bestMtime) {
              bestMtime = info.mtimeMs;
              bestPath = candidate;
              break;
            }
          } catch {
            // continue
          }
        }
      }
    }
    return bestPath;
  },
  parseLine(line, state) {
    const obj = safeJsonParse(line);
    if (!obj) return [];
    const events: TranscriptNormalizedEvent[] = [];
    const stepIndex = typeof obj.step_index === 'number' ? obj.step_index : undefined;

    if (obj.type === 'PLANNER_RESPONSE') {
      if (typeof obj.thinking === 'string' && obj.thinking.trim()) {
        events.push({ type: 'thinking', data: { text: obj.thinking } });
      }
      if (Array.isArray(obj.tool_calls)) {
        const pendingIds: string[] = [];
        obj.tool_calls.forEach((rawCall, idx) => {
          const call = asRecord(rawCall);
          if (!call) return;
          const id = typeof call.id === 'string' ? call.id : `agy_step_${stepIndex ?? 0}_tool_${idx}`;
          const name = typeof call.name === 'string' ? call.name : 'tool';
          state.toolNames.set(id, name);
          pendingIds.push(id);
          events.push({
            type: 'tool_call',
            data: {
              id,
              name,
              input: call.args ?? call.input,
              status: 'running'
            }
          });
        });
        state.extra.pendingAgyTools = pendingIds;
      }
      if (typeof obj.content === 'string' && obj.content.trim()) {
        events.push({ type: 'text', data: { text: obj.content } });
      }
      const usageKey = `agy_usage:${stepIndex ?? ''}`;
      emitTurnUsage(events, state, usageKey, {
        requestId: stepIndex !== undefined ? `agy_step_${stepIndex}` : undefined,
        inputTokens: nonNegativeInt(obj.input_tokens),
        outputTokens: nonNegativeInt(obj.output_tokens),
        cacheReadTokens: nonNegativeInt(obj.cache_read_tokens),
        cacheWriteTokens: 0,
        thoughtTokens: 0,
        source: 'herder-sidecar:antigravity-jsonl'
      });
      return events;
    }

    if (obj.type === 'GENERIC') {
      const pending = Array.isArray(state.extra.pendingAgyTools) ? state.extra.pendingAgyTools as string[] : [];
      const nextId = pending.shift();
      if (nextId) {
        events.push({
          type: 'tool_result',
          data: {
            id: nextId,
            name: state.toolNames.get(nextId) ?? 'tool',
            output: typeof obj.content === 'string' ? obj.content : '',
            status: obj.status === 'ERROR' ? 'failed' : 'completed'
          }
        });
      }
    }

    return events;
  },
  extractUserPromptLine(line) {
    const obj = safeJsonParse(line);
    if (!obj || obj.type !== 'USER_INPUT') return undefined;
    const text = typeof obj.content === 'string' ? obj.content.trim() : extractTextFromContent(obj.content).trim();
    return text || undefined;
  }
};

/**
 * 4. Cursor Agent JSONL adapter
 *    (`~/.cursor/projects/<encoded-cwd>/agent-transcripts/<sessionId>/<sessionId>.jsonl`)
 */
export const cursorTranscriptAdapter: TranscriptSidecarAdapter = {
  id: 'cursor-jsonl',
  displayName: 'Cursor Agent JSONL',
  agentIds: ['cursor', 'cursor-agent'],
  async snapshotExistingFiles(ctx) {
    const existing = new Set<string>();
    const encodedCwds = dedupeStrings(expandCandidateCwds(ctx.cwd).map(encodeCursorProjectDir));
    for (const home of resolveCandidateHomes(ctx.homeDir)) {
      for (const encoded of encodedCwds) {
        const root = join(home, '.cursor', 'projects', encoded, 'agent-transcripts');
        let entries;
        try {
          entries = await readdir(root, { withFileTypes: true });
        } catch {
          continue;
        }
        for (const entry of entries) {
          const full = join(root, entry.name);
          if (entry.isDirectory()) {
            for (const file of await listMatchingFiles(full, name => name.endsWith('.jsonl'))) existing.add(file);
          } else if (entry.isFile() && entry.name.endsWith('.jsonl')) {
            existing.add(full);
          }
        }
      }
    }
    return [...existing];
  },
  async discoverFile(ctx) {
    if (ctx.transcriptPath) return ctx.transcriptPath;
    let bestPath: string | undefined;
    let bestMtime = ctx.startedAtMs - 5_000;
    const encodedCwds = dedupeStrings(expandCandidateCwds(ctx.cwd).map(encodeCursorProjectDir));
    for (const home of resolveCandidateHomes(ctx.homeDir)) {
      for (const encoded of encodedCwds) {
        const root = join(home, '.cursor', 'projects', encoded, 'agent-transcripts');
        if (ctx.nativeSessionId) {
          const direct = join(root, ctx.nativeSessionId, `${ctx.nativeSessionId}.jsonl`);
          try {
            if ((await stat(direct)).isFile()) return direct;
          } catch {
            // continue
          }
        }
        let entries;
        try {
          entries = await readdir(root, { withFileTypes: true });
        } catch {
          continue;
        }
        for (const entry of entries) {
          if (entry.isDirectory()) {
            const nested = await newestMatchingFile(
              join(root, entry.name),
              name => name.endsWith('.jsonl'),
              bestMtime + 5_000,
              ctx.excludeFiles
            );
            if (nested) {
              try {
                const info = await stat(nested);
                if (info.mtimeMs >= bestMtime) {
                  bestMtime = info.mtimeMs;
                  bestPath = nested;
                }
              } catch {
                // ignore
              }
            }
          } else if (entry.isFile() && entry.name.endsWith('.jsonl')) {
            const full = join(root, entry.name);
            if (ctx.excludeFiles?.has(full)) continue;
            try {
              const info = await stat(full);
              if (info.mtimeMs >= bestMtime) {
                bestMtime = info.mtimeMs;
                bestPath = full;
              }
            } catch {
              // ignore
            }
          }
        }
      }
    }
    return bestPath;
  },
  parseLine(line, state) {
    const obj = safeJsonParse(line);
    if (!obj) return [];
    const events: TranscriptNormalizedEvent[] = [];
    const flushOpenTools = (status: 'completed' | 'failed' = 'completed') => {
      const open = Array.isArray(state.extra.openCursorTools) ? state.extra.openCursorTools as string[] : [];
      while (open.length) {
        const id = open.shift()!;
        events.push({
          type: 'tool_result',
          data: {
            id,
            name: state.toolNames.get(id) ?? 'tool',
            output: '',
            status
          }
        });
      }
    };

    if (obj.type === 'turn_ended') {
      flushOpenTools(obj.status === 'error' ? 'failed' : 'completed');
      return events;
    }

    if (obj.role === 'assistant' && obj.message && typeof obj.message === 'object') {
      const msg = obj.message as Record<string, unknown>;
      const content = Array.isArray(msg.content) ? msg.content : [];
      for (const item of content) {
        const block = asRecord(item);
        if (!block) continue;
        if (block.type === 'thinking' && typeof block.thinking === 'string' && block.thinking) {
          events.push({ type: 'thinking', data: { text: block.thinking } });
        } else if (block.type === 'tool_use') {
          const id = typeof block.id === 'string' && block.id
            ? block.id
            : `cursor_tool_${state.toolNames.size + 1}`;
          const name = typeof block.name === 'string' ? block.name : 'tool';
          state.toolNames.set(id, name);
          const open = Array.isArray(state.extra.openCursorTools)
            ? state.extra.openCursorTools as string[]
            : (state.extra.openCursorTools = []);
          open.push(id);
          events.push({
            type: 'tool_call',
            data: {
              id,
              name,
              input: block.input,
              status: 'running'
            }
          });
        } else if (block.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
          // Cursor Agent JSONL omits separate tool_result rows; close prior tool calls cleanly before final text.
          flushOpenTools('completed');
          events.push({ type: 'text', data: { text: block.text } });
        }
      }
    }

    return events;
  },
  extractUserPromptLine(line) {
    const obj = safeJsonParse(line);
    if (!obj || obj.role !== 'user') return undefined;
    const msg = asRecord(obj.message);
    const text = extractTextFromContent(msg?.content ?? obj.content).trim();
    return text || undefined;
  }
};

/**
 * 5. Trae CLI (`traecli`) JSONL adapter
 *    Verified directly against TRAE CLI 0.217.0 (`codex_rollout` recorder):
 *    `$TRAECLI_HOME/sessions/YYYY/MM/DD/rollout-*.jsonl` (default `~/.trae/cli/sessions/...`)
 *    and `$TRAE_HOME/sessions/...` (`~/.trae/sessions/...`).
 */
function resolveTraeSessionRoots(explicitHome?: string): string[] {
  const traeCliHome = resolveEnvDirIfNotHermetic(explicitHome, 'TRAECLI_HOME');
  const traeHome = resolveEnvDirIfNotHermetic(explicitHome, 'TRAE_HOME');
  return dedupeStrings([
    traeCliHome ? join(traeCliHome, 'sessions') : undefined,
    traeHome ? join(traeHome, 'cli', 'sessions') : undefined,
    traeHome ? join(traeHome, 'sessions') : undefined,
    ...resolveCandidateHomes(explicitHome).flatMap(home => [
      join(home, '.trae', 'cli', 'sessions'),
      join(home, '.trae', 'sessions')
    ])
  ]);
}

export const traeCliTranscriptAdapter: TranscriptSidecarAdapter = {
  id: 'traecli-jsonl',
  displayName: 'Trae CLI JSONL',
  agentIds: ['trae', 'traecli'],
  async snapshotExistingFiles(ctx) {
    const existing: string[] = [];
    for (const root of resolveTraeSessionRoots(ctx.homeDir)) {
      existing.push(...await walkMatchingFiles(root, name => name.endsWith('.jsonl'), 4));
    }
    return existing;
  },
  async discoverFile(ctx) {
    return discoverCodexRolloutFile(resolveTraeSessionRoots(ctx.homeDir), ctx);
  },
  parseLine(line, state) {
    return parseCodexRolloutLine(line, state, 'traecli-jsonl');
  },
  extractUserPromptLine(line) {
    return extractCodexRolloutUserPrompt(line);
  }
};

/**
 * 6. OMP (`omp` / oh-my-pi) JSONL adapter
 *    Verified directly against local `~/.omp/agent/sessions/<encoded-cwd>/<timestamp>_<uuid>.jsonl`.
 */
function resolveOmpSessionRoots(explicitHome?: string): string[] {
  const xdgData = resolveEnvDirIfNotHermetic(explicitHome, 'XDG_DATA_HOME');
  return dedupeStrings([
    ...resolveCandidateHomes(explicitHome).map(home => join(home, '.omp', 'agent', 'sessions')),
    xdgData ? join(xdgData, 'omp', 'sessions') : undefined
  ]);
}

export const ompTranscriptAdapter: TranscriptSidecarAdapter = {
  id: 'omp-jsonl',
  displayName: 'OMP JSONL',
  agentIds: ['omp', 'oh-my-pi'],
  async snapshotExistingFiles(ctx) {
    const existing: string[] = [];
    for (const root of resolveOmpSessionRoots(ctx.homeDir)) {
      existing.push(...await walkMatchingFiles(root, name => name.endsWith('.jsonl') && !name.startsWith('.'), 3));
    }
    return existing;
  },
  async discoverFile(ctx) {
    return discoverPiStyleSessionFile(resolveOmpSessionRoots(ctx.homeDir), ctx);
  },
  parseLine(line, state) {
    return parsePiStyleSessionLine(line, state, 'omp-jsonl');
  },
  extractUserPromptLine(line) {
    return extractPiStyleUserPrompt(line);
  }
};

/**
 * 7. Pi (`@mariozechner/pi-coding-agent`) JSONL adapter
 *    Verified directly against local Pi session backups (`~/.pi/agent/sessions/<encoded-cwd>/<timestamp>_<uuid>.jsonl`).
 */
function resolvePiSessionRoots(explicitHome?: string): string[] {
  const piDir = resolveEnvDirIfNotHermetic(explicitHome, 'PI_CODING_AGENT_DIR');
  return dedupeStrings([
    piDir ? join(piDir, 'sessions') : undefined,
    ...resolveCandidateHomes(explicitHome).map(home => join(home, '.pi', 'agent', 'sessions'))
  ]);
}

export const piTranscriptAdapter: TranscriptSidecarAdapter = {
  id: 'pi-jsonl',
  displayName: 'Pi JSONL',
  agentIds: ['pi'],
  async snapshotExistingFiles(ctx) {
    const existing: string[] = [];
    for (const root of resolvePiSessionRoots(ctx.homeDir)) {
      existing.push(...await walkMatchingFiles(root, name => name.endsWith('.jsonl') && !name.startsWith('.'), 3));
    }
    return existing;
  },
  async discoverFile(ctx) {
    return discoverPiStyleSessionFile(resolvePiSessionRoots(ctx.homeDir), ctx);
  },
  parseLine(line, state) {
    return parsePiStyleSessionLine(line, state, 'pi-jsonl');
  },
  extractUserPromptLine(line) {
    return extractPiStyleUserPrompt(line);
  }
};

/**
 * 8. Grok Build (`grok`) JSONL adapter
 *    Verified directly against local `~/.grok/sessions/<encodeURIComponent(cwd)>/<uuid>/updates.jsonl`.
 */
function resolveGrokSessionRoots(explicitHome?: string): string[] {
  const grokHome = resolveEnvDirIfNotHermetic(explicitHome, 'GROK_HOME');
  return dedupeStrings([
    grokHome ? join(grokHome, 'sessions') : undefined,
    ...resolveCandidateHomes(explicitHome).map(home => join(home, '.grok', 'sessions'))
  ]);
}

export const grokTranscriptAdapter: TranscriptSidecarAdapter = {
  id: 'grok-jsonl',
  displayName: 'Grok Build JSONL',
  agentIds: ['grok-build', 'grok'],
  async snapshotExistingFiles(ctx) {
    const existing: string[] = [];
    for (const root of resolveGrokSessionRoots(ctx.homeDir)) {
      existing.push(...await walkMatchingFiles(root, name => name === 'updates.jsonl', 3));
    }
    return existing;
  },
  async discoverFile(ctx) {
    if (ctx.transcriptPath) return ctx.transcriptPath;
    const encodedCwds = new Set(expandCandidateCwds(ctx.cwd).map(c => encodeURIComponent(c)));
    const candidates: Array<{ path: string; mtimeMs: number; cwdMatch: boolean }> = [];

    for (const root of resolveGrokSessionRoots(ctx.homeDir)) {
      if (ctx.nativeSessionId) {
        for (const encodedCwd of encodedCwds) {
          const direct = join(root, encodedCwd, ctx.nativeSessionId, 'updates.jsonl');
          try {
            if ((await stat(direct)).isFile()) return direct;
          } catch {
            // continue
          }
        }
      }
      let cwdDirs;
      try {
        cwdDirs = await readdir(root, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const cwdDir of cwdDirs) {
        if (!cwdDir.isDirectory()) continue;
        let decodedCwd = cwdDir.name;
        try { decodedCwd = decodeURIComponent(cwdDir.name); } catch { /* keep raw */ }
        const cwdMatch = encodedCwds.has(cwdDir.name) || pathsMatch(decodedCwd, ctx.cwd);
        const dirPath = join(root, cwdDir.name);
        let sessionDirs;
        try {
          sessionDirs = await readdir(dirPath, { withFileTypes: true });
        } catch {
          continue;
        }
        for (const sess of sessionDirs) {
          if (!sess.isDirectory()) continue;
          const updatesPath = join(dirPath, sess.name, 'updates.jsonl');
          if (ctx.nativeSessionId && sess.name === ctx.nativeSessionId) {
            try {
              if ((await stat(updatesPath)).isFile()) return updatesPath;
            } catch {
              // continue
            }
          }
          if (ctx.excludeFiles?.has(updatesPath)) continue;
          try {
            const info = await stat(updatesPath);
            if (info.isFile() && info.mtimeMs >= ctx.startedAtMs - 5_000) {
              candidates.push({ path: updatesPath, mtimeMs: info.mtimeMs, cwdMatch });
            }
          } catch {
            // ignore
          }
        }
      }
    }
    candidates.sort((a, b) => Number(b.cwdMatch) - Number(a.cwdMatch) || b.mtimeMs - a.mtimeMs);
    return candidates[0]?.path;
  },
  parseLine(line, state) {
    const obj = safeJsonParse(line);
    if (!obj) return [];
    const events: TranscriptNormalizedEvent[] = [];
    const params = asRecord(obj.params);
    const update = asRecord(params?.update);
    if (!update) return events;

    const kind = update.sessionUpdate;
    if (kind === 'agent_thought_chunk') {
      const content = asRecord(update.content);
      const text = typeof content?.text === 'string' ? content.text : extractTextFromContent(update.content);
      if (text) events.push({ type: 'thinking', data: { text } });
      return events;
    }

    if (kind === 'agent_message_chunk') {
      const content = asRecord(update.content);
      const text = typeof content?.text === 'string' ? content.text : extractTextFromContent(update.content);
      if (text) events.push({ type: 'text', data: { text } });
      return events;
    }

    if (kind === 'tool_call') {
      const id = String(update.toolCallId ?? update.id ?? `grok_tool_${state.toolNames.size + 1}`);
      const name = String(update.title ?? update.name ?? 'tool');
      state.toolNames.set(id, name);
      events.push({
        type: 'tool_call',
        data: {
          id,
          name,
          input: update.rawInput ?? update.input,
          status: 'running'
        }
      });
      return events;
    }

    if (kind === 'tool_call_update') {
      const id = String(update.toolCallId ?? update.id ?? '');
      const statusRaw = typeof update.status === 'string' ? update.status.toLowerCase() : '';
      const hasOutput = update.rawOutput !== undefined || update.content !== undefined;
      if (id && (statusRaw === 'completed' || statusRaw === 'failed' || statusRaw === 'error' || hasOutput)) {
        const output = typeof update.rawOutput === 'string'
          ? update.rawOutput
          : update.rawOutput !== undefined
            ? JSON.stringify(update.rawOutput)
            : extractTextFromContent(update.content);
        events.push({
          type: 'tool_result',
          data: {
            id,
            name: String(update.title ?? state.toolNames.get(id) ?? 'tool'),
            output,
            status: statusRaw === 'failed' || statusRaw === 'error' ? 'failed' : 'completed'
          }
        });
      }
      return events;
    }

    if (kind === 'turn_completed') {
      const usage = asRecord(update.usage);
      if (usage) {
        const promptId = typeof update.prompt_id === 'string' && update.prompt_id ? update.prompt_id : String(obj.timestamp ?? '');
        emitTurnUsage(events, state, `grok_usage:${promptId}`, {
          requestId: typeof update.prompt_id === 'string' ? update.prompt_id : undefined,
          inputTokens: nonNegativeInt(usage.inputTokens),
          outputTokens: nonNegativeInt(usage.outputTokens),
          cacheReadTokens: nonNegativeInt(usage.cachedReadTokens ?? usage.cacheReadTokens),
          cacheWriteTokens: nonNegativeInt(usage.cacheCreationTokens ?? usage.cacheWriteTokens),
          thoughtTokens: nonNegativeInt(usage.reasoningTokens),
          totalTokens: nonNegativeInt(usage.totalTokens),
          source: 'herder-sidecar:grok-jsonl'
        });
      }
    }

    return events;
  }
};

/**
 * 9. Kimi Code (`kimi`) JSONL adapter
 *    Verified directly against `MoonshotAI/kimi-code` (`~/.kimi-code/sessions/<workDirKey>/<sessionId>/agents/main/wire.jsonl`)
 *    and legacy `MoonshotAI/kimi-cli` (`~/.kimi/sessions/<md5(cwd)>/<sessionId>/wire.jsonl`).
 */
function resolveKimiRoots(explicitHome?: string): { v2Roots: string[]; legacyRoots: string[] } {
  const kimiCodeHome = resolveEnvDirIfNotHermetic(explicitHome, 'KIMI_CODE_HOME');
  const kimiShareDir = resolveEnvDirIfNotHermetic(explicitHome, 'KIMI_SHARE_DIR');
  const homes = resolveCandidateHomes(explicitHome);
  return {
    v2Roots: dedupeStrings([
      kimiCodeHome ? join(kimiCodeHome, 'sessions') : undefined,
      ...homes.map(home => join(home, '.kimi-code', 'sessions'))
    ]),
    legacyRoots: dedupeStrings([
      kimiShareDir ? join(kimiShareDir, 'sessions') : undefined,
      ...homes.map(home => join(home, '.kimi', 'sessions'))
    ])
  };
}

async function readKimiStateWorkDir(sessionDir: string): Promise<string | undefined> {
  try {
    const raw = await readFile(join(sessionDir, 'state.json'), 'utf8');
    const parsed = safeJsonParse(raw);
    const val = parsed?.workDir ?? parsed?.cwd;
    return typeof val === 'string' ? val : undefined;
  } catch {
    return undefined;
  }
}

export const kimiTranscriptAdapter: TranscriptSidecarAdapter = {
  id: 'kimi-jsonl',
  displayName: 'Kimi Code JSONL',
  agentIds: ['kimi', 'kimi-code', 'kimi-cli'],
  async snapshotExistingFiles(ctx) {
    const { v2Roots, legacyRoots } = resolveKimiRoots(ctx.homeDir);
    const existing: string[] = [];
    for (const root of v2Roots) {
      existing.push(...await walkMatchingFiles(root, (name, full) => name === 'wire.jsonl' && full.includes(`${join('agents', 'main')}`), 5));
    }
    for (const root of legacyRoots) {
      existing.push(...await walkMatchingFiles(root, name => name === 'wire.jsonl' || name === 'context.jsonl', 4));
    }
    return existing;
  },
  async discoverFile(ctx) {
    if (ctx.transcriptPath) return ctx.transcriptPath;
    const { v2Roots, legacyRoots } = resolveKimiRoots(ctx.homeDir);
    const candidates: Array<{ path: string; mtimeMs: number; cwdMatch: boolean }> = [];

    for (const root of v2Roots) {
      const files = await walkMatchingFiles(
        root,
        (name, full) => name === 'wire.jsonl' && full.includes(`${join('agents', 'main')}`),
        5
      );
      for (const full of files) {
        const sessionDir = dirname(dirname(dirname(full)));
        if (ctx.nativeSessionId && sessionDir.includes(ctx.nativeSessionId)) return full;
        if (ctx.excludeFiles?.has(full)) continue;
        try {
          const info = await stat(full);
          if (info.mtimeMs >= ctx.startedAtMs - 5_000) {
            const workDir = await readKimiStateWorkDir(sessionDir);
            candidates.push({ path: full, mtimeMs: info.mtimeMs, cwdMatch: pathsMatch(workDir, ctx.cwd) });
          }
        } catch {
          // ignore
        }
      }
    }

    const cwdMd5s = expandCandidateCwds(ctx.cwd).map(c => createHash('md5').update(c, 'utf8').digest('hex'));
    for (const root of legacyRoots) {
      const files = await walkMatchingFiles(root, name => name === 'wire.jsonl', 4);
      for (const full of files) {
        if (ctx.nativeSessionId && full.includes(ctx.nativeSessionId)) return full;
        if (ctx.excludeFiles?.has(full)) continue;
        try {
          const info = await stat(full);
          if (info.mtimeMs >= ctx.startedAtMs - 5_000) {
            candidates.push({ path: full, mtimeMs: info.mtimeMs, cwdMatch: cwdMd5s.some(h => full.includes(h)) });
          }
        } catch {
          // ignore
        }
      }
    }

    candidates.sort((a, b) => Number(b.cwdMatch) - Number(a.cwdMatch) || b.mtimeMs - a.mtimeMs);
    return candidates[0]?.path;
  },
  parseLine(line, state) {
    const obj = safeJsonParse(line);
    if (!obj) return [];
    const events: TranscriptNormalizedEvent[] = [];

    // 1. Kimi Code v2 wire.jsonl: context.append_message
    if (obj.type === 'context.append_message') {
      const msg = asRecord(obj.message);
      if (!msg) return events;
      if (msg.role === 'assistant') {
        const content = Array.isArray(msg.content) ? msg.content : [];
        for (const rawPart of content) {
          const part = asRecord(rawPart);
          if (!part) continue;
          if (part.type === 'think' && typeof part.think === 'string' && part.think) {
            events.push({ type: 'thinking', data: { text: part.think } });
          } else if (part.type === 'text' && typeof part.text === 'string' && part.text) {
            events.push({ type: 'text', data: { text: part.text } });
          }
        }
        const toolCalls = Array.isArray(msg.toolCalls) ? msg.toolCalls : Array.isArray(msg.tool_calls) ? msg.tool_calls : [];
        for (const rawTc of toolCalls) {
          const tc = asRecord(rawTc);
          if (!tc) continue;
          const fn = asRecord(tc.function);
          const id = String(tc.id ?? `kimi_tool_${state.toolNames.size + 1}`);
          const name = String(tc.name ?? fn?.name ?? 'tool');
          state.toolNames.set(id, name);
          events.push({
            type: 'tool_call',
            data: {
              id,
              name,
              input: parseJsonArgs(tc.arguments ?? fn?.arguments),
              status: 'running'
            }
          });
        }
        const attrs = asRecord(msg.attributes);
        const usage = asRecord(attrs?.usage);
        if (usage) {
          const msgId = typeof attrs?.messageId === 'string' ? attrs.messageId : String(obj.time ?? '');
          emitTurnUsage(events, state, `kimi_msg_usage:${msgId}`, {
            requestId: typeof attrs?.messageId === 'string' ? attrs.messageId : undefined,
            inputTokens: nonNegativeInt(usage.inputOther ?? usage.input_other ?? usage.input_tokens),
            outputTokens: nonNegativeInt(usage.output ?? usage.output_tokens),
            cacheReadTokens: nonNegativeInt(usage.inputCacheRead ?? usage.input_cache_read),
            cacheWriteTokens: nonNegativeInt(usage.inputCacheCreation ?? usage.input_cache_creation),
            source: 'herder-sidecar:kimi-jsonl'
          });
        }
      } else if (msg.role === 'tool') {
        const id = String(msg.toolCallId ?? msg.tool_call_id ?? 'kimi_tool');
        const attrs = asRecord(msg.attributes);
        events.push({
          type: 'tool_result',
          data: {
            id,
            name: state.toolNames.get(id) ?? 'tool',
            output: extractTextFromContent(msg.content),
            status: attrs?.isError === true ? 'failed' : 'completed'
          }
        });
      }
      return events;
    }

    // 2. Kimi Code v2 wire.jsonl: usage.record
    if (obj.type === 'usage.record') {
      const usage = asRecord(obj.usage);
      if (usage) {
        const key = `kimi_usage:${String(obj.time ?? '')}:${usage.inputOther ?? 0}:${usage.output ?? 0}`;
        emitTurnUsage(events, state, key, {
          inputTokens: nonNegativeInt(usage.inputOther ?? usage.input_other),
          outputTokens: nonNegativeInt(usage.output),
          cacheReadTokens: nonNegativeInt(usage.inputCacheRead ?? usage.input_cache_read),
          cacheWriteTokens: nonNegativeInt(usage.inputCacheCreation ?? usage.input_cache_creation),
          source: 'herder-sidecar:kimi-jsonl'
        });
      }
      return events;
    }

    // 3. Legacy kimi-cli wire.jsonl envelope: { message: { type, payload } } or { type, payload }
    const nestedMsg = asRecord(obj.message);
    const env = nestedMsg && typeof nestedMsg.type === 'string' ? nestedMsg : obj;
    const envType = env.type;
    const payload = asRecord(env.payload) ?? env;

    if (envType === 'ContentPart') {
      if (payload.type === 'think' && typeof payload.think === 'string' && payload.think) {
        events.push({ type: 'thinking', data: { text: payload.think } });
      } else if (typeof payload.text === 'string' && payload.text) {
        events.push({ type: 'text', data: { text: payload.text } });
      }
      return events;
    }

    if (envType === 'ToolCall') {
      const fn = asRecord(payload.function);
      const id = String(payload.id ?? `kimi_tool_${state.toolNames.size + 1}`);
      const name = String(fn?.name ?? payload.name ?? 'tool');
      state.toolNames.set(id, name);
      events.push({
        type: 'tool_call',
        data: {
          id,
          name,
          input: parseJsonArgs(fn?.arguments ?? payload.arguments),
          status: 'running'
        }
      });
      return events;
    }

    if (envType === 'ToolResult') {
      const id = String(payload.tool_call_id ?? payload.id ?? 'kimi_tool');
      const ret = asRecord(payload.return_value);
      const output = typeof ret?.output === 'string'
        ? ret.output
        : typeof ret?.message === 'string'
          ? ret.message
          : typeof payload.output === 'string'
            ? payload.output
            : '';
      const isError = payload.is_error === true || ret?.is_error === true;
      events.push({
        type: 'tool_result',
        data: {
          id,
          name: state.toolNames.get(id) ?? 'tool',
          output,
          status: isError ? 'failed' : 'completed'
        }
      });
      return events;
    }

    if (envType === 'StatusUpdate') {
      const usage = asRecord(payload.token_usage ?? payload.usage);
      if (usage) {
        const key = `kimi_status_usage:${String(obj.timestamp ?? '')}:${usage.input_other ?? usage.input_tokens ?? 0}:${usage.output ?? usage.output_tokens ?? 0}`;
        emitTurnUsage(events, state, key, {
          inputTokens: nonNegativeInt(usage.input_other ?? usage.input_tokens),
          outputTokens: nonNegativeInt(usage.output ?? usage.output_tokens),
          cacheReadTokens: nonNegativeInt(usage.input_cache_read ?? usage.cache_read_input_tokens),
          cacheWriteTokens: nonNegativeInt(usage.input_cache_creation ?? usage.cache_creation_input_tokens),
          source: 'herder-sidecar:kimi-jsonl'
        });
      }
    }

    return events;
  },
  extractUserPromptLine(line) {
    const obj = safeJsonParse(line);
    if (!obj) return undefined;
    if (obj.type === 'context.append_message') {
      const msg = asRecord(obj.message);
      if (msg?.role === 'user') {
        const text = extractTextFromContent(msg.content).trim();
        return text || undefined;
      }
    }
    return undefined;
  }
};

/**
 * 10. Qwen Code (`qwen`) JSONL adapter
 *     Verified directly against `QwenLM/qwen-code` (`ChatRecordingService` & `Storage.getProjectDir`):
 *     `~/.qwen/projects/<sanitizeCwd(cwd)>/chats/<sessionId>.jsonl`
 */
function resolveQwenChatsDirs(cwd: string, explicitHome?: string): string[] {
  const sanitizedList = dedupeStrings(expandCandidateCwds(cwd).map(encodeSanitizedProjectDir));
  const qwenDataDir = resolveEnvDirIfNotHermetic(explicitHome, 'QWEN_DATA_DIR');
  const qwenHome = resolveEnvDirIfNotHermetic(explicitHome, 'QWEN_HOME');
  const homes = resolveCandidateHomes(explicitHome);
  return dedupeStrings(
    sanitizedList.flatMap(sanitized => [
      qwenDataDir ? join(qwenDataDir, sanitized, 'chats') : undefined,
      qwenHome ? join(qwenHome, 'projects', sanitized, 'chats') : undefined,
      ...homes.map(home => join(home, '.qwen', 'projects', sanitized, 'chats'))
    ])
  );
}

export const qwenTranscriptAdapter: TranscriptSidecarAdapter = {
  id: 'qwen-jsonl',
  displayName: 'Qwen Code JSONL',
  agentIds: ['qwen', 'qwen-code'],
  async snapshotExistingFiles(ctx) {
    const existing: string[] = [];
    for (const dir of resolveQwenChatsDirs(ctx.cwd, ctx.homeDir)) {
      existing.push(...await listMatchingFiles(dir, name => name.endsWith('.jsonl')));
    }
    return existing;
  },
  async discoverFile(ctx) {
    if (ctx.transcriptPath) return ctx.transcriptPath;
    for (const dir of resolveQwenChatsDirs(ctx.cwd, ctx.homeDir)) {
      if (ctx.nativeSessionId) {
        const direct = join(dir, `${ctx.nativeSessionId}.jsonl`);
        try {
          if ((await stat(direct)).isFile()) return direct;
        } catch {
          // continue
        }
      }
      const found = await newestMatchingFile(dir, name => name.endsWith('.jsonl'), ctx.startedAtMs, ctx.excludeFiles);
      if (found) return found;
    }
    return undefined;
  },
  parseLine(line, state) {
    const obj = safeJsonParse(line);
    if (!obj) return [];
    const events: TranscriptNormalizedEvent[] = [];

    if (obj.type === 'system' && obj.subtype === 'custom_title') {
      const sysPayload = asRecord(obj.systemPayload);
      const title = typeof sysPayload?.title === 'string'
        ? sysPayload.title
        : typeof obj.title === 'string'
          ? obj.title
          : '';
      const cleaned = sanitizeAgentTitle(title);
      if (cleaned) {
        events.push({ type: 'session_title', data: { title: cleaned } });
      }
      return events;
    }

    if (obj.type === 'assistant') {
      const msg = asRecord(obj.message);
      const parts = Array.isArray(msg?.parts) ? msg.parts : [];
      for (const rawPart of parts) {
        const part = asRecord(rawPart);
        if (!part) continue;
        if (part.thought === true && typeof part.text === 'string' && part.text) {
          events.push({ type: 'thinking', data: { text: part.text } });
        } else if (!part.thought && typeof part.text === 'string' && part.text) {
          events.push({ type: 'text', data: { text: part.text } });
        } else if (part.functionCall && typeof part.functionCall === 'object') {
          const fc = part.functionCall as Record<string, unknown>;
          const id = String(fc.id ?? `qwen_call_${state.toolNames.size + 1}`);
          const name = String(fc.name ?? 'tool');
          state.toolNames.set(id, name);
          events.push({
            type: 'tool_call',
            data: {
              id,
              name,
              input: fc.args,
              status: 'running'
            }
          });
        }
      }
      const usage = asRecord(obj.usageMetadata);
      if (usage) {
        const key = `qwen_usage:${String(obj.uuid ?? obj.timestamp ?? '')}`;
        emitTurnUsage(events, state, key, {
          requestId: typeof obj.uuid === 'string' ? obj.uuid : undefined,
          inputTokens: nonNegativeInt(usage.promptTokenCount),
          outputTokens: nonNegativeInt(usage.candidatesTokenCount),
          cacheReadTokens: nonNegativeInt(usage.cachedContentTokenCount),
          cacheWriteTokens: 0,
          thoughtTokens: nonNegativeInt(usage.thoughtsTokenCount),
          totalTokens: nonNegativeInt(usage.totalTokenCount),
          source: 'herder-sidecar:qwen-jsonl'
        });
      }
      return events;
    }

    if (obj.type === 'tool_result') {
      const msg = asRecord(obj.message);
      const parts = Array.isArray(msg?.parts) ? msg.parts : [];
      const meta = asRecord(obj.toolCallResult);
      let emitted = false;
      for (const rawPart of parts) {
        const part = asRecord(rawPart);
        const fr = asRecord(part?.functionResponse);
        if (!fr) continue;
        const id = String(fr.id ?? meta?.callId ?? 'qwen_call');
        const name = String(fr.name ?? state.toolNames.get(id) ?? 'tool');
        const resp = asRecord(fr.response);
        const output = typeof resp?.output === 'string'
          ? resp.output
          : typeof resp?.error === 'string'
            ? resp.error
            : typeof fr.response === 'string'
              ? fr.response
              : JSON.stringify(fr.response ?? '');
        const isError = meta?.status === 'error' || Boolean(resp?.error);
        events.push({
          type: 'tool_result',
          data: {
            id,
            name,
            output,
            status: isError ? 'failed' : 'completed'
          }
        });
        emitted = true;
      }
      if (!emitted && meta) {
        const id = String(meta.callId ?? 'qwen_call');
        events.push({
          type: 'tool_result',
          data: {
            id,
            name: state.toolNames.get(id) ?? 'tool',
            output: typeof meta.resultDisplay === 'string' ? meta.resultDisplay : JSON.stringify(meta.resultDisplay ?? ''),
            status: meta.status === 'error' ? 'failed' : 'completed'
          }
        });
      }
    }

    return events;
  },
  extractUserPromptLine(line) {
    const obj = safeJsonParse(line);
    if (!obj || obj.type !== 'user') return undefined;
    const msg = asRecord(obj.message);
    const text = extractTextFromContent(msg?.parts ?? msg?.content ?? obj.content).trim();
    return text || undefined;
  }
};

/**
 * 11. GitHub Copilot CLI (`copilot`) JSONL adapter
 *     Verified against Copilot CLI `~/.copilot/session-state/<sessionId>/events.jsonl`
 *     (`assistant.reasoning`, `assistant.message`, `tool.execution_start`, `tool.execution_complete`, `assistant.usage`).
 */
function resolveCopilotStateRoots(explicitHome?: string): string[] {
  const copilotHome = resolveEnvDirIfNotHermetic(explicitHome, 'COPILOT_HOME');
  return dedupeStrings([
    copilotHome ? join(copilotHome, 'session-state') : undefined,
    ...resolveCandidateHomes(explicitHome).map(home => join(home, '.copilot', 'session-state'))
  ]);
}

async function readCopilotWorkspaceCwd(sessionDir: string): Promise<string | undefined> {
  try {
    const raw = await readFile(join(sessionDir, 'workspace.yaml'), 'utf8');
    const match = /^cwd:\s*(.+)$/m.exec(raw);
    return match?.[1]?.trim().replace(/^['"]|['"]$/g, '');
  } catch {
    return undefined;
  }
}

export const copilotTranscriptAdapter: TranscriptSidecarAdapter = {
  id: 'copilot-jsonl',
  displayName: 'GitHub Copilot JSONL',
  agentIds: ['copilot', 'github-copilot'],
  async snapshotExistingFiles(ctx) {
    const existing: string[] = [];
    for (const root of resolveCopilotStateRoots(ctx.homeDir)) {
      existing.push(...await walkMatchingFiles(root, name => name === 'events.jsonl', 2));
    }
    return existing;
  },
  async discoverFile(ctx) {
    if (ctx.transcriptPath) return ctx.transcriptPath;
    const candidates: Array<{ path: string; mtimeMs: number; cwdMatch: boolean }> = [];

    for (const root of resolveCopilotStateRoots(ctx.homeDir)) {
      if (ctx.nativeSessionId) {
        const direct = join(root, ctx.nativeSessionId, 'events.jsonl');
        try {
          if ((await stat(direct)).isFile()) return direct;
        } catch {
          // continue
        }
      }
      let dirs;
      try {
        dirs = await readdir(root, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of dirs) {
        if (!entry.isDirectory()) continue;
        const sessionDir = join(root, entry.name);
        const eventsPath = join(sessionDir, 'events.jsonl');
        if (ctx.excludeFiles?.has(eventsPath)) continue;
        try {
          const info = await stat(eventsPath);
          if (info.isFile() && info.mtimeMs >= ctx.startedAtMs - 5_000) {
            const head = await readHeadJsonLines(eventsPath, 2);
            const startData = asRecord(head.find(h => h.type === 'session.start')?.data);
            const startCwd = asRecord(startData?.context)?.cwd;
            const cwdVal = typeof startCwd === 'string' ? startCwd : await readCopilotWorkspaceCwd(sessionDir);
            candidates.push({ path: eventsPath, mtimeMs: info.mtimeMs, cwdMatch: pathsMatch(cwdVal, ctx.cwd) });
          }
        } catch {
          // ignore
        }
      }
    }

    candidates.sort((a, b) => Number(b.cwdMatch) - Number(a.cwdMatch) || b.mtimeMs - a.mtimeMs);
    return candidates[0]?.path;
  },
  parseLine(line, state) {
    const obj = safeJsonParse(line);
    if (!obj) return [];
    const events: TranscriptNormalizedEvent[] = [];
    const data = asRecord(obj.data) ?? {};

    if (obj.type === 'assistant.reasoning') {
      const text = typeof data.content === 'string'
        ? data.content
        : typeof data.text === 'string'
          ? data.text
          : '';
      if (text) events.push({ type: 'thinking', data: { text } });
      return events;
    }

    if (obj.type === 'assistant.message') {
      if (typeof data.content === 'string' && data.content) {
        events.push({ type: 'text', data: { text: data.content } });
      }
      if (Array.isArray(data.toolRequests)) {
        for (const rawReq of data.toolRequests) {
          const req = asRecord(rawReq);
          if (!req) continue;
          const id = String(req.toolCallId ?? req.id ?? '');
          const name = String(req.name ?? req.toolName ?? 'tool');
          if (!id || state.seenKeys.has(`copilot_tool_start:${id}`)) continue;
          state.seenKeys.add(`copilot_tool_start:${id}`);
          state.toolNames.set(id, name);
          events.push({
            type: 'tool_call',
            data: {
              id,
              name,
              input: parseJsonArgs(req.arguments),
              status: 'running'
            }
          });
        }
      }
      return events;
    }

    if (obj.type === 'tool.execution_start') {
      const id = String(data.toolCallId ?? obj.id ?? `copilot_tool_${state.toolNames.size + 1}`);
      const name = String(data.toolName ?? data.name ?? 'tool');
      state.toolNames.set(id, name);
      if (!state.seenKeys.has(`copilot_tool_start:${id}`)) {
        state.seenKeys.add(`copilot_tool_start:${id}`);
        events.push({
          type: 'tool_call',
          data: {
            id,
            name,
            input: parseJsonArgs(data.arguments),
            status: 'running'
          }
        });
      }
      return events;
    }

    if (obj.type === 'tool.execution_complete') {
      const id = String(data.toolCallId ?? obj.id ?? 'copilot_tool');
      const result = asRecord(data.result);
      const output = typeof result?.detailedContent === 'string'
        ? result.detailedContent
        : typeof result?.content === 'string'
          ? result.content
          : typeof data.result === 'string'
            ? data.result
            : '';
      events.push({
        type: 'tool_result',
        data: {
          id,
          name: String(data.toolName ?? state.toolNames.get(id) ?? 'tool'),
          output,
          status: data.success === false ? 'failed' : 'completed'
        }
      });
      return events;
    }

    if (obj.type === 'assistant.usage') {
      const usage = asRecord(data.usage) ?? data;
      const key = `copilot_usage:${String(obj.id ?? data.messageId ?? obj.timestamp ?? '')}`;
      emitTurnUsage(events, state, key, {
        requestId: typeof obj.id === 'string' ? obj.id : undefined,
        inputTokens: nonNegativeInt(usage.inputTokens ?? usage.input_tokens),
        outputTokens: nonNegativeInt(usage.outputTokens ?? usage.output_tokens),
        cacheReadTokens: nonNegativeInt(usage.cacheReadTokens ?? usage.cache_read_tokens),
        cacheWriteTokens: nonNegativeInt(usage.cacheWriteTokens ?? usage.cache_creation_tokens),
        source: 'herder-sidecar:copilot-jsonl'
      });
    }

    return events;
  },
  extractUserPromptLine(line) {
    const obj = safeJsonParse(line);
    if (!obj || obj.type !== 'user.message') return undefined;
    const data = asRecord(obj.data);
    const text = typeof data?.content === 'string'
      ? data.content.trim()
      : typeof data?.text === 'string'
        ? data.text.trim()
        : '';
    return text || undefined;
  }
};

/**
 * 12. Factory Droid (`droid`) JSONL adapter
 *     Verified against `~/.factory/sessions/<encoded-cwd>/<sessionId>.jsonl`.
 */
function resolveDroidSessionRoots(explicitHome?: string): string[] {
  const factoryDir = resolveEnvDirIfNotHermetic(explicitHome, 'FACTORY_DIR');
  return dedupeStrings([
    factoryDir ? join(factoryDir, 'sessions') : undefined,
    ...resolveCandidateHomes(explicitHome).map(home => join(home, '.factory', 'sessions'))
  ]);
}

export const droidTranscriptAdapter: TranscriptSidecarAdapter = {
  id: 'droid-jsonl',
  displayName: 'Factory Droid JSONL',
  agentIds: ['droid', 'factory-droid'],
  async snapshotExistingFiles(ctx) {
    const existing: string[] = [];
    for (const root of resolveDroidSessionRoots(ctx.homeDir)) {
      existing.push(...await walkMatchingFiles(root, name => name.endsWith('.jsonl'), 3));
    }
    return existing;
  },
  async discoverFile(ctx) {
    if (ctx.transcriptPath) return ctx.transcriptPath;
    const encodedCwds = dedupeStrings(expandCandidateCwds(ctx.cwd).map(encodeSanitizedProjectDir));
    const candidates: Array<{ path: string; mtimeMs: number; cwdMatch: boolean }> = [];

    for (const root of resolveDroidSessionRoots(ctx.homeDir)) {
      if (ctx.nativeSessionId) {
        for (const encodedCwd of encodedCwds) {
          const direct = join(root, encodedCwd, `${ctx.nativeSessionId}.jsonl`);
          try {
            if ((await stat(direct)).isFile()) return direct;
          } catch {
            // fall through
          }
        }
      }
      const files = await walkMatchingFiles(root, name => name.endsWith('.jsonl'), 3);
      for (const full of files) {
        if (ctx.nativeSessionId && full.includes(ctx.nativeSessionId)) return full;
        if (ctx.excludeFiles?.has(full)) continue;
        try {
          const info = await stat(full);
          if (info.mtimeMs >= ctx.startedAtMs - 5_000) {
            const head = await readHeadJsonLines(full, 2);
            const firstCwd = head.find(h => typeof h.cwd === 'string')?.cwd;
            const cwdMatch = encodedCwds.some(encodedCwd => full.includes(encodedCwd)) || pathsMatch(firstCwd, ctx.cwd);
            candidates.push({ path: full, mtimeMs: info.mtimeMs, cwdMatch });
          }
        } catch {
          // ignore
        }
      }
    }

    candidates.sort((a, b) => Number(b.cwdMatch) - Number(a.cwdMatch) || b.mtimeMs - a.mtimeMs);
    return candidates[0]?.path;
  },
  parseLine(line, state) {
    const obj = safeJsonParse(line);
    if (!obj) return [];
    const events: TranscriptNormalizedEvent[] = [];

    if (obj.type === 'session_start' && typeof obj.title === 'string') {
      const cleaned = sanitizeAgentTitle(obj.title);
      if (cleaned) events.push({ type: 'session_title', data: { title: cleaned } });
      return events;
    }

    const isMessageEnvelope = obj.type === 'message' || obj.type === 'assistant' || obj.type === 'user';
    if (!isMessageEnvelope) return events;
    const msg = asRecord(obj.message);
    if (!msg) return events;

    // Skip Droid synthetic visibility rows (`user_only` UI state / `llm_only` injected system reminders)
    if (msg.visibility === 'user_only' || msg.visibility === 'llm_only') return events;

    const role = msg.role ?? (obj.type === 'assistant' || obj.type === 'user' ? obj.type : undefined);
    const content = Array.isArray(msg.content) ? msg.content : [];

    if (role === 'assistant') {
      for (const rawBlock of content) {
        const block = asRecord(rawBlock);
        if (!block) continue;
        if (block.type === 'thinking' && typeof block.thinking === 'string' && block.thinking) {
          events.push({ type: 'thinking', data: { text: block.thinking } });
        } else if (block.type === 'text' && typeof block.text === 'string' && block.text) {
          events.push({ type: 'text', data: { text: block.text } });
        } else if (block.type === 'tool_use') {
          const id = typeof block.id === 'string' && block.id
            ? block.id
            : `droid_tool_${state.toolNames.size + 1}`;
          const name = typeof block.name === 'string' ? block.name : 'tool';
          state.toolNames.set(id, name);
          events.push({
            type: 'tool_call',
            data: {
              id,
              name,
              input: block.input,
              status: 'running'
            }
          });
        }
      }
      const usage = asRecord(obj.tokenUsage ?? msg.usage);
      if (usage) {
        const reqKey = `droid_usage:${String(obj.id ?? obj.uuid ?? obj.timestamp ?? '')}`;
        emitTurnUsage(events, state, reqKey, {
          requestId: typeof obj.id === 'string' ? obj.id : typeof obj.uuid === 'string' ? obj.uuid : undefined,
          inputTokens: nonNegativeInt(usage.inputTokens ?? usage.input_tokens),
          outputTokens: nonNegativeInt(usage.outputTokens ?? usage.output_tokens),
          cacheReadTokens: nonNegativeInt(usage.cacheReadTokens ?? usage.cache_read_input_tokens),
          cacheWriteTokens: nonNegativeInt(usage.cacheCreationTokens ?? usage.cache_creation_input_tokens),
          thoughtTokens: nonNegativeInt(usage.thinkingTokens ?? usage.reasoningTokens),
          source: 'herder-sidecar:droid-jsonl'
        });
      }
      return events;
    }

    if (role === 'user') {
      for (const rawBlock of content) {
        const block = asRecord(rawBlock);
        if (!block) continue;
        if (block.type === 'tool_result' && typeof block.tool_use_id === 'string') {
          const id = block.tool_use_id;
          events.push({
            type: 'tool_result',
            data: {
              id,
              name: state.toolNames.get(id) ?? 'tool',
              output: typeof block.content === 'string' ? block.content : extractTextFromContent(block.content),
              status: block.is_error === true ? 'failed' : 'completed'
            }
          });
        }
      }
    }

    return events;
  },
  extractUserPromptLine(line) {
    const obj = safeJsonParse(line);
    if (!obj) return undefined;
    if (obj.type !== 'message' && obj.type !== 'user') return undefined;
    const msg = asRecord(obj.message);
    if (!msg) return undefined;
    if (msg.visibility === 'user_only' || msg.visibility === 'llm_only') return undefined;
    const role = msg.role ?? (obj.type === 'user' ? 'user' : undefined);
    if (role !== 'user') return undefined;
    if (typeof msg.content === 'string') return msg.content.trim() || undefined;
    if (!Array.isArray(msg.content)) return undefined;
    const parts: string[] = [];
    for (const rawBlock of msg.content) {
      const block = asRecord(rawBlock);
      if (!block) continue;
      if (block.type === 'tool_result') return undefined;
      if (block.type === 'text' && typeof block.text === 'string' && block.text.trim()) parts.push(block.text);
    }
    const combined = parts.join('\n').trim();
    return combined || undefined;
  }
};

/**
 * 13. Qoder CLI (`qodercli`) JSONL adapter
 *     (`~/.qoder/projects/<encoded-cwd>/<sessionId>.jsonl` and `~/.qoder-cn/projects/...`)
 */
function resolveQoderProjectDirs(cwd: string, explicitHome?: string): string[] {
  const encodedList = dedupeStrings(expandCandidateCwds(cwd).map(encodeSanitizedProjectDir));
  const homes = resolveCandidateHomes(explicitHome);
  return dedupeStrings(
    encodedList.flatMap(encoded =>
      homes.flatMap(home => [
        join(home, '.qoder', 'projects', encoded),
        join(home, '.qoder-cn', 'projects', encoded)
      ])
    )
  );
}

export const qoderTranscriptAdapter: TranscriptSidecarAdapter = {
  id: 'qoder-jsonl',
  displayName: 'Qoder CLI JSONL',
  agentIds: ['qoder', 'qodercli'],
  async snapshotExistingFiles(ctx) {
    const out: string[] = [];
    for (const dir of resolveQoderProjectDirs(ctx.cwd, ctx.homeDir)) {
      out.push(...await listMatchingFiles(dir, name => name.endsWith('.jsonl')));
    }
    return out;
  },
  async discoverFile(ctx) {
    if (ctx.transcriptPath) return ctx.transcriptPath;
    for (const dir of resolveQoderProjectDirs(ctx.cwd, ctx.homeDir)) {
      if (ctx.nativeSessionId) {
        const direct = join(dir, `${ctx.nativeSessionId}.jsonl`);
        try {
          if ((await stat(direct)).isFile()) return direct;
        } catch {
          // continue
        }
      }
      const found = await newestMatchingFile(dir, name => name.endsWith('.jsonl'), ctx.startedAtMs, ctx.excludeFiles);
      if (found) return found;
    }
    return undefined;
  },
  parseLine(line, state) {
    return parseClaudeStyleLine(line, state, 'qoder-jsonl');
  },
  extractUserPromptLine(line) {
    return extractClaudeStyleUserPrompt(line);
  }
};

/**
 * 14. Gemini CLI JSONL adapter (`~/.gemini/sessions/*.jsonl`)
 */
export const geminiCliTranscriptAdapter: TranscriptSidecarAdapter = {
  id: 'gemini-jsonl',
  displayName: 'Gemini CLI JSONL',
  agentIds: ['gemini', 'gemini-cli'],
  async snapshotExistingFiles(ctx) {
    const existing: string[] = [];
    for (const home of resolveCandidateHomes(ctx.homeDir)) {
      existing.push(...await listMatchingFiles(join(home, '.gemini', 'sessions'), name => name.endsWith('.jsonl')));
    }
    return existing;
  },
  async discoverFile(ctx) {
    if (ctx.transcriptPath) return ctx.transcriptPath;
    for (const home of resolveCandidateHomes(ctx.homeDir)) {
      const sessionsDir = join(home, '.gemini', 'sessions');
      if (ctx.nativeSessionId) {
        const direct = join(sessionsDir, `${ctx.nativeSessionId}.jsonl`);
        try {
          if ((await stat(direct)).isFile()) return direct;
        } catch {
          // fallback
        }
      }
      const found = await newestMatchingFile(sessionsDir, name => name.endsWith('.jsonl'), ctx.startedAtMs, ctx.excludeFiles);
      if (found) return found;
    }
    return undefined;
  },
  parseLine(line, state) {
    const obj = safeJsonParse(line);
    if (!obj) return [];
    const events: TranscriptNormalizedEvent[] = [];
    const role = obj.role ?? obj.type;
    if (role === 'model' || role === 'assistant' || obj.type === 'gemini') {
      if (typeof obj.thought === 'string' && obj.thought) {
        events.push({ type: 'thinking', data: { text: obj.thought } });
      }
      const text = typeof obj.content === 'string' ? obj.content : extractTextFromContent(obj.parts ?? obj.content);
      if (text) events.push({ type: 'text', data: { text } });
      if (Array.isArray(obj.toolCalls)) {
        for (const raw of obj.toolCalls) {
          const call = asRecord(raw);
          if (!call) continue;
          const id = String(call.id ?? `gemini_tool_${state.toolNames.size}`);
          const name = String(call.name ?? 'tool');
          state.toolNames.set(id, name);
          events.push({
            type: call.result !== undefined ? 'tool_result' : 'tool_call',
            data: {
              id,
              name,
              input: call.args,
              ...(call.result !== undefined ? { output: call.result } : {}),
              status: call.status === 'error' ? 'failed' : call.result !== undefined ? 'completed' : 'running'
            }
          });
        }
      }
    }
    return events;
  },
  extractUserPromptLine(line) {
    const obj = safeJsonParse(line);
    if (!obj) return undefined;
    const role = obj.role ?? obj.type;
    if (role !== 'user') return undefined;
    const text = typeof obj.content === 'string'
      ? obj.content.trim()
      : extractTextFromContent(obj.parts ?? obj.content).trim();
    return text || undefined;
  }
};

/**
 * 15. OpenCode JSONL adapter (`~/.local/share/opencode/sessions/*.jsonl`)
 */
export const openCodeTranscriptAdapter: TranscriptSidecarAdapter = {
  id: 'opencode-jsonl',
  displayName: 'OpenCode JSONL',
  agentIds: ['opencode'],
  async snapshotExistingFiles(ctx) {
    const results: string[] = [];
    for (const home of resolveCandidateHomes(ctx.homeDir)) {
      const dirs = [
        join(home, '.local', 'share', 'opencode', 'sessions'),
        join(home, '.opencode', 'sessions')
      ];
      for (const dir of dirs) {
        results.push(...await listMatchingFiles(dir, name => name.endsWith('.jsonl')));
      }
    }
    return results;
  },
  async discoverFile(ctx) {
    if (ctx.transcriptPath) return ctx.transcriptPath;
    for (const home of resolveCandidateHomes(ctx.homeDir)) {
      const dirs = [
        join(home, '.local', 'share', 'opencode', 'sessions'),
        join(home, '.opencode', 'sessions')
      ];
      for (const dir of dirs) {
        if (ctx.nativeSessionId) {
          const direct = join(dir, `${ctx.nativeSessionId}.jsonl`);
          try {
            if ((await stat(direct)).isFile()) return direct;
          } catch {
            // continue
          }
        }
        const found = await newestMatchingFile(dir, name => name.endsWith('.jsonl'), ctx.startedAtMs, ctx.excludeFiles);
        if (found) return found;
      }
    }
    return undefined;
  },
  parseLine(line, state) {
    const obj = safeJsonParse(line);
    if (!obj) return [];
    const events: TranscriptNormalizedEvent[] = [];
    if (obj.type === 'reasoning' && typeof obj.text === 'string' && obj.text) {
      events.push({ type: 'thinking', data: { text: obj.text } });
    } else if ((obj.type === 'text' || obj.role === 'assistant') && typeof (obj.text ?? obj.content) === 'string') {
      const text = String(obj.text ?? obj.content);
      if (text) events.push({ type: 'text', data: { text } });
    } else if (obj.type === 'tool' && typeof obj.tool === 'string') {
      const id = String(obj.callID ?? obj.id ?? `opencode_tool_${state.toolNames.size}`);
      state.toolNames.set(id, obj.tool);
      const toolState = asRecord(obj.state) ?? {};
      const status = toolState.status === 'error' ? 'failed' : toolState.status === 'completed' ? 'completed' : 'running';
      events.push({
        type: status === 'running' ? 'tool_call' : 'tool_result',
        data: {
          id,
          name: obj.tool,
          input: toolState.input,
          ...(toolState.output !== undefined ? { output: toolState.output } : {}),
          status
        }
      });
    }
    return events;
  },
  extractUserPromptLine(line) {
    const obj = safeJsonParse(line);
    if (!obj) return undefined;
    if (obj.role !== 'user' && obj.type !== 'user') return undefined;
    const raw = obj.text ?? obj.content;
    const text = typeof raw === 'string' ? raw.trim() : extractTextFromContent(raw).trim();
    return text || undefined;
  }
};

/**
 * Registry of pluggable structured transcript sidecar adapters.
 * CLIs without a registered adapter cleanly return `undefined` and fall back to generic Herdr PTY read plane.
 */
export class TranscriptReaderRegistry {
  private readonly adaptersById = new Map<string, TranscriptSidecarAdapter>();
  private readonly adaptersByAgent = new Map<string, TranscriptSidecarAdapter>();

  constructor(initial: readonly TranscriptSidecarAdapter[] = []) {
    for (const adapter of initial) {
      this.register(adapter);
    }
  }

  register(adapter: TranscriptSidecarAdapter): void {
    this.adaptersById.set(adapter.id, adapter);
    for (const agentId of adapter.agentIds) {
      this.adaptersByAgent.set(agentId.trim().toLowerCase(), adapter);
    }
  }

  getById(id: string): TranscriptSidecarAdapter | undefined {
    return this.adaptersById.get(id);
  }

  getForAgent(agentIdOrKind: string): TranscriptSidecarAdapter | undefined {
    return this.adaptersByAgent.get(agentIdOrKind.trim().toLowerCase());
  }

  hasAdapter(agentIdOrKind: string): boolean {
    return this.adaptersByAgent.has(agentIdOrKind.trim().toLowerCase());
  }

  listAdapters(): TranscriptSidecarAdapter[] {
    return [...this.adaptersById.values()];
  }
}

export const defaultTranscriptReaderRegistry = new TranscriptReaderRegistry([
  claudeCodeTranscriptAdapter,
  codexTranscriptAdapter,
  antigravityTranscriptAdapter,
  cursorTranscriptAdapter,
  traeCliTranscriptAdapter,
  ompTranscriptAdapter,
  piTranscriptAdapter,
  grokTranscriptAdapter,
  kimiTranscriptAdapter,
  qwenTranscriptAdapter,
  copilotTranscriptAdapter,
  droidTranscriptAdapter,
  qoderTranscriptAdapter,
  geminiCliTranscriptAdapter,
  openCodeTranscriptAdapter
]);

/**
 * Incremental byte-offset JSONL file tailer.
 * Safely handles partial trailing lines (buffers until `\n`), malformed JSON lines (skips without throwing),
 * and file truncation/rotation.
 */
export class TranscriptFileTailer {
  private byteOffset = 0;
  private remainder = '';
  private observedUserTurns = false;
  private readonly state = createTranscriptParseState();
  private pollChain: Promise<void> = Promise.resolve();

  constructor(
    public readonly filePath: string,
    private readonly adapter: TranscriptSidecarAdapter,
    options: { startAtEnd?: boolean; initialOffset?: number } = {}
  ) {
    if (options.initialOffset !== undefined) {
      this.byteOffset = Math.max(0, options.initialOffset);
    } else if (options.startAtEnd) {
      this.byteOffset = -1; // initialized lazily on first sync
    }
  }

  /** Whether this transcript file has already emitted at least one structured user-prompt row. */
  hasObservedUserTurns(): boolean {
    return this.observedUserTurns;
  }

  /** Fast-forwards offset to current EOF so only newly appended lines are parsed. */
  async seekToEnd(): Promise<void> {
    try {
      const info = await stat(this.filePath);
      this.byteOffset = info.size;
      this.remainder = '';
      // Peek at the trailing window (up to 32 KiB) so resumed/attached files immediately know
      // whether this CLI records user_turn rows for strict turn-boundary gating.
      if (info.size > 0 && this.adapter.extractUserPromptLine && !this.observedUserTurns) {
        const windowSize = Math.min(info.size, 32 * 1024);
        const startOffset = info.size - windowSize;
        const handle = await open(this.filePath, 'r');
        try {
          const buf = Buffer.allocUnsafe(windowSize);
          const { bytesRead } = await handle.read(buf, 0, windowSize, startOffset);
          if (bytesRead > 0) {
            const lines = buf.subarray(0, bytesRead).toString('utf8').split('\n');
            for (const line of lines) {
              if (!line.trim()) continue;
              try {
                if (this.adapter.extractUserPromptLine(line)) {
                  this.observedUserTurns = true;
                  break;
                }
              } catch {
                // ignore malformed tail lines
              }
            }
          }
        } finally {
          await handle.close();
        }
      }
    } catch {
      this.byteOffset = 0;
    }
  }

  async poll(): Promise<TranscriptNormalizedEvent[]> {
    const entries = await this.pollEntries();
    return entries.filter((entry): entry is TranscriptNormalizedEvent => entry.type !== 'user_turn');
  }

  async pollEntries(): Promise<TranscriptPollEntry[]> {
    let result: TranscriptPollEntry[] = [];
    const next = this.pollChain.then(async () => {
      result = await this.pollOnce();
    });
    this.pollChain = next.catch(() => undefined);
    await next;
    return result;
  }

  /** Advances the byte offset and parser state silently without returning or emitting stale lines. */
  async drainSilently(): Promise<void> {
    await this.pollEntries();
  }

  private async pollOnce(): Promise<TranscriptPollEntry[]> {
    let info;
    try {
      info = await stat(this.filePath);
    } catch {
      return [];
    }
    if (this.byteOffset < 0) {
      this.byteOffset = info.size;
      return [];
    }
    if (info.size < this.byteOffset) {
      // File truncated or rotated
      this.byteOffset = 0;
      this.remainder = '';
    }
    if (info.size === this.byteOffset) return [];

    const length = info.size - this.byteOffset;
    const handle = await open(this.filePath, 'r');
    try {
      const buffer = Buffer.allocUnsafe(length);
      const { bytesRead } = await handle.read(buffer, 0, length, this.byteOffset);
      this.byteOffset += bytesRead;
      if (bytesRead <= 0) return [];
      const text = this.remainder + buffer.subarray(0, bytesRead).toString('utf8');
      const lines = text.split('\n');
      this.remainder = lines.pop() ?? '';

      const out: TranscriptPollEntry[] = [];
      for (const line of lines) {
        if (!line.trim()) continue;
        if (this.adapter.extractUserPromptLine) {
          try {
            const userText = this.adapter.extractUserPromptLine(line);
            if (userText) {
              this.observedUserTurns = true;
              out.push({ type: 'user_turn', data: { text: userText } });
            }
          } catch {
            // ignore malformed user line
          }
        }
        try {
          const parsed = this.adapter.parseLine(line, this.state);
          if (parsed.length) out.push(...parsed);
        } catch {
          // Malformed-line resilience: never fail the turn on an unexpected log row
        }
      }
      return out;
    } finally {
      await handle.close();
    }
  }
}
