import type { DockEvent } from './api';
import { toolPresentation } from './tool-presentation';

export interface TrackedToolCall {
  id: string;
  name?: string;
  kind?: string;
  input?: unknown;
}

export interface SessionFileMutationEvent {
  sessionId: string;
  /** 已知发生变更的文件或目录路径（可能是相对路径、绝对路径或 ~/ 路径）。 */
  paths: string[];
  /** 无法静态解析唯一路径（如写文件 shell 命令或生图工具），需对当前会话已打开预览触发刷新。 */
  wildcard: boolean;
  toolName?: string;
  timestamp: number;
}

export type FileRefreshDecision = 'apply' | 'defer_dirty' | 'defer_inactive';

const FILE_PATH_INPUT_KEYS = [
  'file_path',
  'filePath',
  'path',
  'Path',
  'TargetFile',
  'AbsolutePath',
  'File',
  'notebook_path',
  'notebookPath',
  'filename',
  'file',
  'source',
  'from',
  'old_path',
  'src',
  'destination',
  'to',
  'new_path',
  'dest',
  'output_path',
  'outputPath',
  'OutputPath'
] as const;

const PATCH_TEXT_INPUT_KEYS = ['patch', 'diff', 'unified_diff', 'unifiedDiff', 'input'] as const;
const IMAGE_READ_ONLY_TOOLS = new Set(['view_image', 'read_image']);
const TERMINAL_FAILED_STATUSES = new Set(['failed', 'error', 'cancelled', 'canceled', 'aborted']);

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function unquote(text: string): string {
  const trimmed = text.trim();
  if (trimmed.length >= 2 && (
    (trimmed.startsWith('"') && trimmed.endsWith('"'))
    || (trimmed.startsWith("'") && trimmed.endsWith("'"))
    || (trimmed.startsWith('`') && trimmed.endsWith('`'))
  )) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

function stripToolNameWrapper(rawName: string): string {
  const trimmed = rawName.trim();
  const runMatch = trimmed.match(/^Run\s+([A-Za-z0-9_.:-]+)$/);
  if (runMatch) return runMatch[1]!;
  const apiPrefix = trimmed.match(/^default_api:([A-Za-z0-9_.:-]+)$/);
  if (apiPrefix) return apiPrefix[1]!;
  return trimmed;
}

function rawCommandFromInput(input: unknown): string | undefined {
  if (typeof input === 'string' && input.trim()) return input.trim();
  const record = asRecord(input);
  if (!record) return undefined;
  for (const key of ['command', 'cmd', 'CommandLine']) {
    const value = record[key];
    if (typeof value === 'string' && value.trim()) return value.trim();
    if (Array.isArray(value) && value.every(part => ['string', 'number', 'boolean'].includes(typeof part))) {
      const joined = value.map(String).join(' ').trim();
      if (joined) return joined;
    }
  }
  return undefined;
}

function extractPatchPaths(patchText: string): string[] {
  const paths: string[] = [];
  for (const match of patchText.matchAll(/^\*\*\*\s+(?:Update|Add|Delete)\s+File:\s*(.+)$/gm)) {
    const candidate = match[1]?.trim();
    if (candidate) paths.push(candidate);
  }
  for (const match of patchText.matchAll(/^\*\*\*\s+Move\s+to:\s*(.+)$/gm)) {
    const candidate = match[1]?.trim();
    if (candidate) paths.push(candidate);
  }
  for (const match of patchText.matchAll(/^(?:\+\+\+|---)\s+(?:[ab]\/)?([^\t\r\n]+)/gm)) {
    const candidate = match[1]?.trim();
    if (candidate && candidate !== '/dev/null') paths.push(candidate);
  }
  return paths;
}

function extractPathsFromToolData(data: Record<string, unknown>): string[] {
  const found = new Set<string>();
  const add = (candidate: unknown) => {
    if (typeof candidate !== 'string') return;
    const cleaned = unquote(candidate);
    if (!cleaned || cleaned === '/dev/null') return;
    found.add(cleaned);
  };

  const rawName = typeof data.name === 'string' ? data.name.trim() : '';
  const namePatterns = [
    /^File\s+(.+)$/,
    /^(?:Write|Edit|Delete|Create|Update)\s+(.+)$/i
  ];
  for (const pattern of namePatterns) {
    const match = rawName.match(pattern);
    if (match?.[1]) add(match[1]);
  }

  const input = asRecord(data.input);
  if (input) {
    for (const key of FILE_PATH_INPUT_KEYS) {
      add(input[key]);
    }
    if (Array.isArray(input.files)) {
      for (const item of input.files) {
        if (typeof item === 'string') add(item);
        else {
          const itemRecord = asRecord(item);
          if (itemRecord) {
            for (const key of FILE_PATH_INPUT_KEYS) add(itemRecord[key]);
          }
        }
      }
    }
    if (Array.isArray(input.edits)) {
      for (const item of input.edits) {
        const itemRecord = asRecord(item);
        if (itemRecord) {
          for (const key of FILE_PATH_INPUT_KEYS) add(itemRecord[key]);
        }
      }
    }
    for (const key of PATCH_TEXT_INPUT_KEYS) {
      const value = input[key];
      if (typeof value === 'string' && value.trim()) {
        for (const patchPath of extractPatchPaths(value)) add(patchPath);
      }
    }
  } else if (typeof data.input === 'string' && data.input.trim()) {
    for (const patchPath of extractPatchPaths(data.input)) add(patchPath);
  }

  return [...found];
}

/**
 * 识别大概率会修改工作区/本地文件的 shell 命令，同时放过只读查询与无关命令，
 * 避免 `ls` / `cat` / `rg` / `git status` / `vitest` 等高频只读命令反复刷接口。
 */
export function isLikelyFileMutatingShellCommand(command: string | undefined): boolean {
  if (!command) return false;
  const trimmed = command.trim();
  if (!trimmed) return false;

  // 剥离 fd 复制（2>&1 / >&2）与写向 /dev/null 的无害重定向后再检测输出重定向（> / >>）。
  const withoutBenignRedirects = trimmed
    .replace(/\b\d*>&\d+\b/g, ' ')
    .replace(/(?:&|\d*)>>?\s*\/dev\/null\b/g, ' ');
  // 排除 heredoc（<<）与比较符，只匹配真实的文件写重定向 `>` / `>>`。
  if (/(^|[^<>])>>?(?!>|\s*&)\s*[^\s;&|)]+/.test(withoutBenignRedirects)) {
    return true;
  }

  // 直接写文件 / 变更目录结构的常见命令
  if (/(?:^|[;&|(\n])\s*(?:tee|cp|mv|rm|touch|mkdir|rmdir|ln|truncate|dd|patch|apply_patch|chmod|chown|ffmpeg|magick|convert)\b/.test(trimmed)) {
    return true;
  }
  if (/\b(?:sed|perl)\b[^\n;&|]*(?:\s-[a-zA-Z]*i|\s--in-place\b)/.test(trimmed)) {
    return true;
  }
  if (/\bcurl\b[^\n;&|]*(?:\s-[a-zA-Z]*o\b|\s--output\b|\s-O\b)/.test(trimmed)) {
    return true;
  }
  if (/\bwget\b[^\n;&|]*(?:\s-O\b|\s--output-document\b)/.test(trimmed)) {
    return true;
  }

  // 变更工作树文件的 git 子命令（放过 status / diff / log / show / branch / rev-parse / fetch）
  const gitMatch = trimmed.match(/(?:^|[;&|(\n])\s*git\s+(?:-[a-zA-Z]\s+\S+\s+)*([a-z][\w-]*)(?:\s+([a-z][\w-]*))?/);
  if (gitMatch) {
    const sub = gitMatch[1]?.toLowerCase();
    const sub2 = gitMatch[2]?.toLowerCase();
    if (sub && new Set(['checkout', 'restore', 'reset', 'revert', 'merge', 'rebase', 'pull', 'cherry-pick', 'apply', 'am', 'clean', 'mv', 'rm']).has(sub)) {
      return true;
    }
    if (sub === 'stash' && (!sub2 || ['push', 'pop', 'apply', 'drop'].includes(sub2))) {
      return true;
    }
  }

  // 内联脚本（node -e / python -c）显式包含文件写入原语
  if (/\b(?:node|tsx|python3?|ruby)\b[^\n;&|]*(?:-e|-c)\b/.test(trimmed) && /\b(?:writeFile|writeFileSync|appendFile|write_text|write_bytes|open\s*\(|unlink|rename|mkdir|copyFile|fs\.write)\b/.test(trimmed)) {
    return true;
  }

  return false;
}

/**
 * 为单条 SSE 会话流维护有界的 `tool_call` -> `tool_result` 关联表：
 * 许多引擎（ACPX / Claude / Codex）的 `tool_result` 只带 `id` / `status` / `output`，
 * 必须回溯配对的 `tool_call` 才能知道工具名和被修改的文件路径。
 */
export function createToolCallTracker(maxEntries = 200) {
  const calls = new Map<string, TrackedToolCall>();

  const recordCall = (event: DockEvent): void => {
    if (event.type !== 'tool_call') return;
    const data = asRecord(event.data);
    const id = typeof data?.id === 'string' && data.id ? data.id : undefined;
    if (!id) return;
    const prev = calls.get(id);
    const merged: TrackedToolCall = {
      id,
      name: typeof data?.name === 'string' && data.name.trim() ? data.name : prev?.name,
      kind: typeof data?.kind === 'string' && data.kind.trim() ? data.kind : prev?.kind,
      input: data?.input !== undefined ? data.input : prev?.input
    };
    if (calls.has(id)) {
      calls.delete(id);
    } else if (calls.size >= maxEntries) {
      const oldest = calls.keys().next().value;
      if (oldest !== undefined) calls.delete(oldest);
    }
    calls.set(id, merged);
  };

  const consumeForResult = (event: DockEvent): TrackedToolCall | undefined => {
    if (event.type !== 'tool_result') return undefined;
    const data = asRecord(event.data);
    const id = typeof data?.id === 'string' && data.id ? data.id : undefined;
    if (!id) return undefined;
    const tracked = calls.get(id);
    if (tracked) calls.delete(id);
    return tracked;
  };

  return {
    recordCall,
    consumeForResult,
    size: () => calls.size,
    clear: () => calls.clear()
  };
}

/**
 * 判定已完成的 `tool_result` 事件是否属于文件修改类工具，并提取受影响的路径列表。
 * 只读/搜索/对话/失败工具返回 `null`，避免高频无关工具反复刷文件预览接口。
 */
export function detectFileMutationFromToolEvent(
  event: DockEvent,
  priorCall?: TrackedToolCall
): Omit<SessionFileMutationEvent, 'sessionId' | 'timestamp'> | null {
  if (event.type !== 'tool_result') return null;
  const rawData = asRecord(event.data) ?? {};
  const status = typeof rawData.status === 'string' ? rawData.status.trim().toLowerCase() : 'completed';
  if (TERMINAL_FAILED_STATUSES.has(status)) return null;

  const mergedData: Record<string, unknown> = {
    ...(priorCall?.name ? { name: priorCall.name } : {}),
    ...(priorCall?.kind ? { kind: priorCall.kind } : {}),
    ...(priorCall?.input !== undefined ? { input: priorCall.input } : {}),
    ...rawData,
    ...(rawData.name ? {} : priorCall?.name ? { name: priorCall.name } : {}),
    ...(rawData.kind ? {} : priorCall?.kind ? { kind: priorCall.kind } : {}),
    ...(rawData.input !== undefined ? {} : priorCall?.input !== undefined ? { input: priorCall.input } : {})
  };

  const toolName = typeof mergedData.name === 'string' && mergedData.name.trim()
    ? mergedData.name.trim()
    : undefined;
  const strippedToolKey = toolName ? stripToolNameWrapper(toolName).toLowerCase() : '';
  const presentation = toolPresentation(mergedData);

  if (presentation.kind === 'edit') {
    const paths = extractPathsFromToolData(mergedData);
    return {
      paths,
      wildcard: paths.length === 0,
      ...(toolName ? { toolName } : {})
    };
  }

  if (presentation.kind === 'image' && !IMAGE_READ_ONLY_TOOLS.has(strippedToolKey) && !/^View\s+Image\b/i.test(toolName ?? '')) {
    const paths = extractPathsFromToolData(mergedData);
    return {
      paths,
      wildcard: paths.length === 0,
      ...(toolName ? { toolName } : {})
    };
  }

  if (presentation.kind === 'terminal' || presentation.kind === 'git') {
    const rawCommand = rawCommandFromInput(mergedData.input)
      ?? (typeof mergedData.kind === 'string' && mergedData.kind.toLowerCase() === 'execute' ? toolName : undefined);
    if (isLikelyFileMutatingShellCommand(rawCommand)) {
      return {
        paths: [],
        wildcard: true,
        ...(toolName ? { toolName } : {})
      };
    }
  }

  return null;
}

function collapseDotSegments(segments: string[], absolute: boolean): string {
  const stack: string[] = [];
  for (const segment of segments) {
    if (!segment || segment === '.') continue;
    if (segment === '..') {
      if (stack.length > 0 && stack[stack.length - 1] !== '..') {
        stack.pop();
      } else if (!absolute) {
        stack.push('..');
      }
      continue;
    }
    stack.push(segment);
  }
  const joined = stack.join('/');
  return absolute ? `/${joined}` : joined;
}

/** 将相对路径 / 绝对路径 / `~/` / `file://` / Windows 分隔符路径归一为便于比较的规范路径。 */
export function normalizePathForMatch(rawPath: string | undefined, cwd: string): string | undefined {
  if (!rawPath) return undefined;
  let cleaned = rawPath.trim();
  if (!cleaned) return undefined;
  if (/^file:\/\//i.test(cleaned)) {
    try {
      cleaned = decodeURIComponent(new URL(cleaned).pathname);
    } catch {
      return undefined;
    }
  }
  cleaned = cleaned.replace(/\\/g, '/').replace(/\/+$/, '') || (cleaned.startsWith('/') ? '/' : '');
  if (!cleaned) return undefined;
  if (cleaned === '~' || cleaned.startsWith('~/')) {
    const rest = cleaned === '~' ? '' : collapseDotSegments(cleaned.slice(2).split('/'), false);
    return rest ? `~/${rest}` : '~';
  }
  // Windows 盘符绝对路径（如 C:/repo/a.ts）
  if (/^[A-Za-z]:\//.test(cleaned)) {
    const drive = cleaned.slice(0, 2);
    const rest = collapseDotSegments(cleaned.slice(2).split('/'), true);
    return `${drive}${rest}`;
  }
  if (cleaned.startsWith('/')) {
    return collapseDotSegments(cleaned.split('/'), true);
  }
  const normalizedCwd = cwd.trim().replace(/\\/g, '/').replace(/\/+$/, '');
  if (!normalizedCwd) {
    return collapseDotSegments(cleaned.split('/'), false);
  }
  if (/^[A-Za-z]:\//.test(normalizedCwd)) {
    const drive = normalizedCwd.slice(0, 2);
    const rest = collapseDotSegments(`${normalizedCwd.slice(2)}/${cleaned}`.split('/'), true);
    return `${drive}${rest}`;
  }
  return collapseDotSegments(`${normalizedCwd}/${cleaned}`.split('/'), normalizedCwd.startsWith('/'));
}

function tildeTail(normalized: string): string | undefined {
  if (normalized === '~') return '';
  if (normalized.startsWith('~/')) return normalized.slice(2);
  return undefined;
}

function homeRelativeTail(normalized: string): string | undefined {
  const match = normalized.match(/^\/(?:Users|home)\/[^/]+(?:\/(.*))?$/);
  return match ? (match[1] ?? '') : undefined;
}

function pathsMatchExact(left: string, right: string): boolean {
  if (left === right) return true;
  const leftTilde = tildeTail(left);
  const rightTilde = tildeTail(right);
  if (leftTilde !== undefined) {
    const rightHome = homeRelativeTail(right);
    if (rightHome !== undefined && leftTilde === rightHome) return true;
  }
  if (rightTilde !== undefined) {
    const leftHome = homeRelativeTail(left);
    if (leftHome !== undefined && rightTilde === leftHome) return true;
  }
  return false;
}

function isPathInsideDir(candidate: string, dir: string): boolean {
  if (pathsMatchExact(candidate, dir)) return true;
  if (dir === '/') return candidate.startsWith('/');
  if (candidate.startsWith(`${dir}/`)) return true;
  const dirTilde = tildeTail(dir);
  const candHome = homeRelativeTail(candidate);
  if (dirTilde !== undefined && candHome !== undefined) {
    return dirTilde === '' ? true : candHome === dirTilde || candHome.startsWith(`${dirTilde}/`);
  }
  const candTilde = tildeTail(candidate);
  const dirHome = homeRelativeTail(dir);
  if (candTilde !== undefined && dirHome !== undefined) {
    return dirHome === '' ? true : candTilde === dirHome || candTilde.startsWith(`${dirHome}/`);
  }
  return false;
}

/**
 * 判断某次文件变更事件是否影响当前副屏正在预览的文件/目录或展开的文件树目录。
 */
export function doesMutationAffectTarget(
  mutation: SessionFileMutationEvent,
  target: {
    sessionId: string;
    cwd: string;
    selectedPath?: string;
    selectedIsDirectory?: boolean;
    listingDir?: string;
    treeOpen?: boolean;
  }
): { refreshSelected: boolean; refreshListing: boolean } {
  const sameSession = mutation.sessionId === target.sessionId;
  if (mutation.wildcard) {
    if (!sameSession) return { refreshSelected: false, refreshListing: false };
    return {
      refreshSelected: Boolean(target.selectedPath),
      refreshListing: Boolean(target.treeOpen)
    };
  }
  if (!mutation.paths.length) {
    return { refreshSelected: false, refreshListing: false };
  }

  const normalizedMutations = mutation.paths
    .map(p => normalizePathForMatch(p, target.cwd))
    .filter((p): p is string => Boolean(p));
  if (!normalizedMutations.length) {
    return { refreshSelected: false, refreshListing: false };
  }

  const normalizedSelected = normalizePathForMatch(target.selectedPath, target.cwd);
  let refreshSelected = false;
  if (normalizedSelected) {
    refreshSelected = normalizedMutations.some(mutated => {
      if (pathsMatchExact(mutated, normalizedSelected)) return true;
      if (target.selectedIsDirectory && isPathInsideDir(mutated, normalizedSelected)) return true;
      return false;
    });
  }

  let refreshListing = false;
  if (sameSession && target.treeOpen) {
    const normalizedListing = target.listingDir
      ? normalizePathForMatch(target.listingDir, target.cwd)
      : normalizePathForMatch('.', target.cwd);
    if (normalizedListing) {
      refreshListing = normalizedMutations.some(mutated => isPathInsideDir(mutated, normalizedListing));
    }
  }

  return { refreshSelected, refreshListing };
}

/**
 * 自动刷新决策守卫：
 * - 若预览处于编辑态且有未保存改动（dirty），严禁静默覆盖草稿；
 * - 若副屏未激活或标签页隐藏，暂存待刷新标记，恢复可见后再同步；
 * - 其余情况立即平滑刷新。
 */
export function shouldAutoApplyFileRefresh(state: {
  isDirty: boolean;
  active: boolean;
  hidden: boolean;
}): FileRefreshDecision {
  if (state.isDirty) return 'defer_dirty';
  if (!state.active || state.hidden) return 'defer_inactive';
  return 'apply';
}

type SessionFileMutationListener = (event: SessionFileMutationEvent) => void;
const mutationListeners = new Set<SessionFileMutationListener>();

export function notifySessionFileMutation(event: SessionFileMutationEvent): void {
  if (!mutationListeners.size) return;
  for (const listener of mutationListeners) {
    try {
      listener(event);
    } catch {
      /* ignore listener errors */
    }
  }
}

export function subscribeSessionFileMutation(listener: SessionFileMutationListener): () => void {
  mutationListeners.add(listener);
  return () => {
    mutationListeners.delete(listener);
  };
}

export function clearSessionFileMutationListenersForTest(): void {
  mutationListeners.clear();
}
