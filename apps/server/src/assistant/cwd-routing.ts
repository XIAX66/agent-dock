import { accessSync, constants, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, resolve, sep } from 'node:path';
import {
  DEFAULT_CWD_POLICY,
  getEnabledWorkspaces,
  RuntimeError,
  type AssistantCwdPolicy,
  type CwdPolicyWarning,
  type TaskCwdMismatchWarning,
  type WorkspaceRouteHint
} from '@agent-dock/agent-dock-shared';
import { expandHomePath, validateCwd } from './cwd.js';

export const CWD_POLICY_KEY = 'assistant.cwd_policy';
export const CWD_POLICY_HASH_KEY = 'assistant.cwd_policy.hash';
export const CWD_POLICY_ACTIVE_HASH_PREFIX = 'active:';
export const CWD_POLICY_RESET_SENTINEL = 'needs_reset';

export type ResolvedTaskCwdSource = 'explicit' | 'inherit_main' | 'default_custom' | 'default_home';

export interface ResolvedSideTaskCwd {
  cwd: string;
  source: ResolvedTaskCwdSource;
}

export type DirectoryProbeResult =
  | { ok: true; resolved: string }
  | { ok: false; resolved: string; reason: 'invalid' | 'missing' | 'not_directory' | 'inaccessible' };

export function probeDirectoryStatus(rawPath: string): DirectoryProbeResult {
  const trimmed = rawPath.trim();
  if (!trimmed) return { ok: false, resolved: '', reason: 'invalid' };
  const expanded = expandHomePath(trimmed);
  if (!isAbsolute(expanded)) return { ok: false, resolved: trimmed, reason: 'invalid' };
  const resolved = resolve(expanded);
  let stats;
  try {
    stats = statSync(resolved);
  } catch {
    return { ok: false, resolved, reason: 'missing' };
  }
  if (!stats.isDirectory()) {
    return { ok: false, resolved, reason: 'not_directory' };
  }
  try {
    accessSync(resolved, constants.R_OK | constants.X_OK);
  } catch {
    return { ok: false, resolved, reason: 'inaccessible' };
  }
  return { ok: true, resolved };
}

function normalizeResolvedPath(rawPath: string): string {
  const expanded = expandHomePath(rawPath);
  return resolve(expanded);
}

function isSameOrInside(candidate: string, base: string): boolean {
  if (candidate === base) return true;
  const prefix = base.endsWith(sep) ? base : `${base}${sep}`;
  return candidate.startsWith(prefix);
}

/**
 * Inspect a saved directory routing policy against the local filesystem and current main session
 * and return actionable health warnings.
 */
export function inspectCwdPolicyWarnings(
  policy: AssistantCwdPolicy,
  options: { mainCwd?: string; homeDir?: string } = {}
): CwdPolicyWarning[] {
  const warnings: CwdPolicyWarning[] = [];
  const home = resolve(options.homeDir ?? homedir());

  if (policy.defaultCwdMode === 'custom') {
    if (!policy.defaultSideTaskCwd?.trim()) {
      warnings.push({
        code: 'DEFAULT_CWD_MISSING',
        message: '已选择「自定义默认目录」，但尚未填写有效的默认侧边任务目录；派活时将回退到中性主目录（~）。'
      });
    } else {
      const probe = probeDirectoryStatus(policy.defaultSideTaskCwd);
      if (!probe.ok) {
        if (probe.reason === 'not_directory') {
          warnings.push({
            code: 'DEFAULT_CWD_NOT_DIRECTORY',
            path: probe.resolved,
            message: `默认侧边任务目录不是文件夹：${probe.resolved}；派活时将回退到中性主目录（~）。`
          });
        } else if (probe.reason === 'inaccessible') {
          warnings.push({
            code: 'DEFAULT_CWD_INACCESSIBLE',
            path: probe.resolved,
            message: `默认侧边任务目录不可访问：${probe.resolved}；派活时将回退到中性主目录（~）。`
          });
        } else {
          warnings.push({
            code: 'DEFAULT_CWD_MISSING',
            path: probe.resolved,
            message: `默认侧边任务目录不存在：${probe.resolved}；派活时将回退到中性主目录（~）。`
          });
        }
      }
    }
  }

  for (const workspace of policy.workspaces) {
    const probe = probeDirectoryStatus(workspace.path);
    if (!probe.ok) {
      if (probe.reason === 'not_directory') {
        warnings.push({
          code: 'WORKSPACE_NOT_DIRECTORY',
          workspaceId: workspace.id,
          path: probe.resolved,
          message: `工作区 "${workspace.id}" 指向的路径不是文件夹：${probe.resolved}。`
        });
      } else if (probe.reason === 'inaccessible') {
        warnings.push({
          code: 'WORKSPACE_INACCESSIBLE',
          workspaceId: workspace.id,
          path: probe.resolved,
          message: `工作区 "${workspace.id}" 指向的目录不可访问：${probe.resolved}。`
        });
      } else {
        warnings.push({
          code: 'WORKSPACE_PATH_MISSING',
          workspaceId: workspace.id,
          path: probe.resolved,
          message: `工作区 "${workspace.id}" 指向的目录不存在：${probe.resolved}。`
        });
      }
    }
  }

  return warnings;
}

/**
 * Compute the effective default side-task cwd when neither `--cwd` nor `--inherit-cwd` is passed.
 */
export function resolveEffectiveDefaultSideTaskCwd(
  policy: AssistantCwdPolicy,
  options: { mainCwd?: string; homeDir?: string; isMainSession?: boolean } = {}
): string {
  const home = resolve(options.homeDir ?? homedir());
  if (options.isMainSession === false) {
    if (options.mainCwd?.trim()) return normalizeResolvedPath(options.mainCwd);
    return home;
  }
  if (policy.defaultCwdMode === 'custom' && policy.defaultSideTaskCwd?.trim()) {
    const probe = probeDirectoryStatus(policy.defaultSideTaskCwd);
    if (probe.ok) return probe.resolved;
    return home;
  }
  if (policy.defaultCwdMode === 'inherit_main' && options.mainCwd?.trim()) {
    return normalizeResolvedPath(options.mainCwd);
  }
  return home;
}

/**
 * Deterministic side-task cwd resolution (Issue #74 + Issue #119):
 * 1. Explicit `--cwd <dir>` always wins (validated on disk; rejects if paired with `--inherit-cwd`).
 * 2. Explicit `--inherit-cwd` opts into inheriting the orchestrator session's `cwd`.
 * 3. Non-main orchestrator sessions (`isMainSession === false`) default to inheriting their own `cwd`
 *    (falls back to `$HOME`), so enabling SuperAgent in a project session naturally works in that repo.
 * 4. Main session follows configured `AssistantCwdPolicy`:
 *    - `inherit_main` (default) -> main session's `cwd` (falls back to `$HOME` if main has no cwd);
 *    - `custom` -> configured `defaultSideTaskCwd` (gracefully degrades to `$HOME` if removed on disk);
 *    - `home` -> neutral user home directory (`$HOME`), decoupled from main session `cwd`.
 */
export function resolveSideTaskCwd(options: {
  policy?: AssistantCwdPolicy;
  mainCwd?: string;
  explicitCwd?: string;
  inheritCwd?: boolean;
  isMainSession?: boolean;
  homeDir?: string;
  onWarning?: (message: string) => void;
}): ResolvedSideTaskCwd {
  const policy = options.policy ?? DEFAULT_CWD_POLICY;
  const home = resolve(options.homeDir ?? homedir());
  const rawExplicit = options.explicitCwd?.trim();

  if (rawExplicit && options.inheritCwd === true) {
    throw new RuntimeError('INVALID_TASK_CWD', '不能同时指定 --cwd 和 --inherit-cwd，请二选一。', 400);
  }

  if (rawExplicit) {
    const validated = validateCwd(rawExplicit)!;
    return { cwd: validated, source: 'explicit' };
  }

  if (options.inheritCwd === true) {
    if (options.mainCwd?.trim()) {
      return { cwd: normalizeResolvedPath(options.mainCwd), source: 'inherit_main' };
    }
    return { cwd: home, source: 'default_home' };
  }

  if (options.isMainSession === false) {
    if (options.mainCwd?.trim()) {
      return { cwd: normalizeResolvedPath(options.mainCwd), source: 'inherit_main' };
    }
    return { cwd: home, source: 'default_home' };
  }

  if (policy.defaultCwdMode === 'custom') {
    if (policy.defaultSideTaskCwd?.trim()) {
      const probe = probeDirectoryStatus(policy.defaultSideTaskCwd);
      if (probe.ok) {
        return { cwd: probe.resolved, source: 'default_custom' };
      }
      options.onWarning?.(
        `默认侧边任务目录不可用（${probe.resolved || policy.defaultSideTaskCwd}），已自动回退到中性主目录：${home}。`
      );
    }
    return { cwd: home, source: 'default_home' };
  }

  if (policy.defaultCwdMode === 'inherit_main') {
    if (options.mainCwd?.trim()) {
      return { cwd: normalizeResolvedPath(options.mainCwd), source: 'inherit_main' };
    }
    return { cwd: home, source: 'default_home' };
  }

  return { cwd: home, source: 'default_home' };
}

interface CandidateWorkspace {
  id?: string;
  name: string;
  resolvedPath: string;
  aliases: string[];
  registered: boolean;
}

const IGNORED_PATH_PREFIXES = ['/api/', '/tmp/', '/private/tmp/', '/var/', '/etc/', '/dev/', '/proc/', '/sys/', '/usr/'];

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function containsKeywordToken(text: string, token: string): boolean {
  const trimmed = token.trim();
  if (!trimmed) return false;
  const hasCjk = /[\u4e00-\u9fff]/.test(trimmed);
  if (hasCjk) {
    if (trimmed.length < 2) return false;
    return text.toLowerCase().includes(trimmed.toLowerCase());
  }
  if (trimmed.length < 2) return false;
  const pattern = new RegExp(`(?<![a-zA-Z0-9_-])${escapeRegex(trimmed)}(?![a-zA-Z0-9_-])`, 'i');
  return pattern.test(text);
}

/** Extract explicit POSIX or home-relative path tokens from task text, ignoring URLs. */
function extractPathCandidates(text: string): string[] {
  // Strip http(s)://... URLs first so URL path segments are never mistaken for local directories.
  const withoutUrls = text.replace(/https?:\/\/[^\s"'`<>()[\]]+/gi, ' ');
  const found: string[] = [];
  const seen = new Set<string>();
  const regex = /(?:^|[\s"'`(\[：，,;])((?:~\/[^\s"'`<>()[\],;：，。）]+)|(?:\/[a-zA-Z0-9._-]+\/[^\s"'`<>()[\],;：，。）]+))/g;
  for (const match of withoutUrls.matchAll(regex)) {
    const raw = (match[1] ?? '').replace(/[.,;:!?)'"`\]）]+$/g, '');
    if (!raw || raw.length < 3) continue;
    if (seen.has(raw)) continue;
    seen.add(raw);
    found.push(raw);
  }
  return found;
}

function buildCandidateWorkspaces(
  policy: AssistantCwdPolicy,
  knownProjects: ReadonlyArray<{ name: string; cwd: string }> | undefined,
  home: string
): CandidateWorkspace[] {
  const byPath = new Map<string, CandidateWorkspace>();

  for (const ws of getEnabledWorkspaces(policy)) {
    if (!ws.path.trim()) continue;
    const resolvedPath = normalizeResolvedPath(ws.path);
    byPath.set(resolvedPath, {
      id: ws.id,
      name: ws.name,
      resolvedPath,
      aliases: ws.aliases ?? [],
      registered: true
    });
  }

  for (const project of knownProjects ?? []) {
    if (!project.cwd?.trim()) continue;
    const resolvedPath = normalizeResolvedPath(project.cwd);
    if (resolvedPath === home || byPath.has(resolvedPath)) continue;
    byPath.set(resolvedPath, {
      name: project.name,
      resolvedPath,
      aliases: [],
      registered: false
    });
  }

  // Most specific (longest) paths first so nested workspaces match before parent directories.
  return [...byPath.values()].sort((left, right) => right.resolvedPath.length - left.resolvedPath.length);
}

function workspaceMentionedByKeyword(text: string, workspace: WorkspaceRouteHint): string | undefined {
  const tokens: Array<{ value: string; minAsciiLen: number }> = [
    { value: workspace.id, minAsciiLen: 3 },
    { value: workspace.name, minAsciiLen: 3 },
    ...(workspace.aliases ?? []).map(alias => ({ value: alias, minAsciiLen: 2 }))
  ];
  for (const token of tokens) {
    const trimmed = token.value.trim();
    if (!trimmed) continue;
    const hasCjk = /[\u4e00-\u9fff]/.test(trimmed);
    if (!hasCjk && trimmed.length < token.minAsciiLen) continue;
    if (containsKeywordToken(text, trimmed)) return trimmed;
  }
  return undefined;
}

function isTargetWorkspaceExplicitlyReferenced(
  text: string,
  extractedPaths: readonly string[],
  target: string,
  home: string,
  policy: AssistantCwdPolicy
): boolean {
  // Neutral home dir does not suppress warnings when task text names a concrete project workspace.
  if (target === home) return false;

  for (const token of extractedPaths) {
    const resolved = normalizeResolvedPath(token);
    if (isSameOrInside(resolved, target)) return true;
  }

  for (const ws of getEnabledWorkspaces(policy)) {
    const resolved = normalizeResolvedPath(ws.path);
    if (resolved === home) continue;
    if (isSameOrInside(target, resolved) && workspaceMentionedByKeyword(text, ws)) {
      return true;
    }
  }

  const basename = target.split(sep).filter(Boolean).pop();
  if (basename && basename.length >= 3 && containsKeywordToken(text, basename)) {
    return true;
  }

  return false;
}

/**
 * Detect likely workspace/directory mismatches when a task's title or notes explicitly reference
 * another workspace or directory than the resolved `targetCwd`.
 * Non-blocking: returns a structured warning so callers/CLI can surface it to SuperAgent.
 */
export function detectTaskCwdMismatch(options: {
  title: string;
  notes?: string;
  targetCwd?: string;
  policy?: AssistantCwdPolicy;
  knownProjects?: ReadonlyArray<{ name: string; cwd: string }>;
  homeDir?: string;
}): TaskCwdMismatchWarning | undefined {
  const policy = options.policy ?? DEFAULT_CWD_POLICY;
  if (!policy.warnOnPathMismatch || !options.targetCwd?.trim()) return undefined;

  const home = resolve(options.homeDir ?? homedir());
  const target = normalizeResolvedPath(options.targetCwd);
  const text = [options.title, options.notes ?? ''].filter(Boolean).join('\n');
  if (!text.trim()) return undefined;

  const extractedPaths = extractPathCandidates(text);

  // If the task explicitly mentions the target workspace itself, treat cross-repo mentions as intentional references.
  if (isTargetWorkspaceExplicitlyReferenced(text, extractedPaths, target, home, policy)) {
    return undefined;
  }

  const candidates = buildCandidateWorkspaces(policy, options.knownProjects, home);

  // 1. Check explicit path references in title/notes against registered workspaces & known projects first.
  for (const token of extractedPaths) {
    const resolved = normalizeResolvedPath(token);
    if (resolved === home || resolved === sep) continue;

    const matchedWorkspace = candidates.find(ws => ws.resolvedPath !== home && isSameOrInside(resolved, ws.resolvedPath));
    if (matchedWorkspace) {
      if (!isSameOrInside(target, matchedWorkspace.resolvedPath)) {
        const label = matchedWorkspace.id
          ? `「${matchedWorkspace.name}」（${matchedWorkspace.resolvedPath}）`
          : matchedWorkspace.resolvedPath;
        return {
          code: 'TASK_CWD_MISMATCH',
          targetCwd: target,
          suggestedCwd: matchedWorkspace.resolvedPath,
          ...(matchedWorkspace.id ? { workspaceId: matchedWorkspace.id } : {}),
          workspaceName: matchedWorkspace.name,
          matchedText: token,
          message: `目录错配提示：任务文本提及了 ${label}，但当前侧边会话目录为 ${target}。如非刻意，可改用 --cwd ${matchedWorkspace.resolvedPath}。`
        };
      }
      continue;
    }

    // 2. Fallback: explicit non-temp filesystem path that exists on disk as a directory (or file inside one).
    if (IGNORED_PATH_PREFIXES.some(prefix => resolved === prefix.slice(0, -1) || resolved.startsWith(prefix))) {
      continue;
    }
    if (target !== home && isSameOrInside(resolved, target)) {
      continue;
    }
    let suggestedDir: string | undefined;
    try {
      const stats = statSync(resolved);
      if (stats.isDirectory()) {
        suggestedDir = resolved;
      } else {
        const parent = dirname(resolved);
        if (parent !== home && parent !== sep && !IGNORED_PATH_PREFIXES.some(prefix => parent.startsWith(prefix))) {
          suggestedDir = parent;
        }
      }
    } catch {
      // Path does not exist on disk -> ignore to avoid false positives on examples/placeholders.
    }
    if (suggestedDir && suggestedDir !== home && !isSameOrInside(target, suggestedDir)) {
      return {
        code: 'TASK_CWD_MISMATCH',
        targetCwd: target,
        suggestedCwd: suggestedDir,
        matchedText: token,
        message: `目录错配提示：任务文本提及了本地路径 ${token}，但当前侧边会话目录为 ${target}。如非刻意，可改用 --cwd ${suggestedDir}。`
      };
    }
  }

  // 3. Check registered workspace IDs / display names / aliases in title/notes.
  for (const ws of getEnabledWorkspaces(policy)) {
    const resolved = normalizeResolvedPath(ws.path);
    if (resolved === home || isSameOrInside(target, resolved)) continue;
    const matched = workspaceMentionedByKeyword(text, ws);
    if (matched) {
      return {
        code: 'TASK_CWD_MISMATCH',
        targetCwd: target,
        suggestedCwd: resolved,
        workspaceId: ws.id,
        workspaceName: ws.name,
        matchedText: matched,
        message: `目录错配提示：任务文本提及了工作区「${ws.name}」（${resolved}），但当前侧边会话目录为 ${target}。如非刻意，可改用 --cwd ${resolved}。`
      };
    }
  }

  return undefined;
}
