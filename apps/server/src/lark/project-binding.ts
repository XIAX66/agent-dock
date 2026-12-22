import { existsSync } from 'node:fs';
import { mkdir, realpath, rm, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path';
import {
  makeId,
  now,
  type ChannelMapping,
  type ChannelMappingRepository,
  type ProjectMetaPatch,
  type ProjectRecord
} from '@agent-dock/agent-dock-shared';
import { isSensitivePath } from '../fs-paths.js';
import type { StoredLarkConfig } from './config.js';
import { installLarkHook, larkHookStatus } from './security-hooks.js';
import { LarkServiceError } from './service.js';

export const LARK_CHAT_PROJECT_CHANNEL_PREFIX = 'lark-chat-project:';

export function larkChatProjectChannel(appId: string): string {
  return `${LARK_CHAT_PROJECT_CHANNEL_PREFIX}${appId}`;
}

export interface LarkChatProjectBinding {
  appId: string;
  chatId: string;
  chatType: 'group' | 'p2p';
  chatName?: string;
  projectId: string;
  projectName: string;
  cwd: string;
  defaultAgentId?: string;
  /** 可选：单独控制该飞书群/私聊是否同步 Web/桌面端发起的问答（undefined=继承机器人 turnSync.sources.web）。 */
  syncWebTurns?: boolean;
  autoCreated?: boolean;
  boundByOpenId?: string;
  boundAt: string;
  updatedAt: string;
}

export interface LarkProjectRuntimeAdapter {
  listProjects(): Promise<ProjectRecord[]>;
  registerProject(rawPath: unknown, meta?: ProjectMetaPatch): Promise<{ project: ProjectRecord; created: boolean }>;
  updateProjectMeta?(cwd: string, patch: ProjectMetaPatch): Promise<ProjectRecord>;
  removeProject?(cwd: string): Promise<unknown>;
}

const INVALID_FOLDER_NAME_RE = /[<>:"/\\|?*\x00-\x1f]/;

const FORBIDDEN_SYSTEM_DIRS = new Set([
  '/',
  '/etc',
  '/private/etc',
  '/system',
  '/usr',
  '/bin',
  '/sbin',
  '/proc',
  '/sys',
  '/dev',
  '/boot',
  '/root',
  '/var/root',
  '/library'
]);

/** 禁止将系统敏感目录或凭据目录作为项目工作区或自动建项目根目录。 */
export function isForbiddenProjectDirectory(targetPath: string): boolean {
  if (isSensitivePath(targetPath)) return true;
  const normalized = targetPath.replace(/\\/g, '/').replace(/\/+$/, '') || '/';
  const lower = normalized.toLowerCase();
  if (FORBIDDEN_SYSTEM_DIRS.has(lower)) return true;
  for (const dir of FORBIDDEN_SYSTEM_DIRS) {
    if (dir !== '/' && lower.startsWith(`${dir}/`)) return true;
  }
  if (/^[a-z]:\/windows(?:\/|$)/i.test(normalized)) return true;
  return false;
}

export function validateProjectFolderName(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new LarkServiceError('INVALID_PROJECT_NAME', '项目名称不能为空', 400);
  }
  if (trimmed.length > 80) {
    throw new LarkServiceError('INVALID_PROJECT_NAME', '项目名称不能超过 80 个字符', 400);
  }
  if (trimmed === '.' || trimmed === '..' || trimmed.startsWith('.') || trimmed.includes('..') || INVALID_FOLDER_NAME_RE.test(trimmed)) {
    throw new LarkServiceError('INVALID_PROJECT_NAME', `项目名称包含非法字符或路径片段：${trimmed}`, 400);
  }
  return trimmed;
}

export function expandTildePath(input: string, home = homedir()): string {
  const trimmed = input.trim();
  if (trimmed === '~') return home;
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) return join(home, trimmed.slice(2));
  return trimmed;
}

export function looksLikeFilesystemPath(input: string): boolean {
  const trimmed = input.trim();
  return trimmed === '~'
    || trimmed.startsWith('~/')
    || trimmed.startsWith('~\\')
    || trimmed.startsWith('/')
    || trimmed.includes('/')
    || trimmed.includes('\\')
    || /^[a-zA-Z]:/.test(trimmed);
}

export function resolveProjectRootDir(
  botConfig?: Pick<StoredLarkConfig, 'projectRootDir' | 'workspace'>,
  home = homedir()
): string {
  const raw = botConfig?.projectRootDir?.trim()
    || botConfig?.workspace?.trim()
    || join(home, 'workspace');
  return resolve(expandTildePath(raw, home));
}

export interface CreateSafeProjectDirectoryResult {
  path: string;
  realRoot: string;
  /** true 表示本次调用通过原子非递归 mkdir 独占创建了目标目录，并发竞态下绝不会出现两个请求同时为 true。 */
  created: boolean;
  /** exclusive=true 且目录在原子 mkdir 时已存在（含并发竞态落败）时置为 true。 */
  alreadyExists?: boolean;
}

export async function createSafeProjectDirectoryDetailed(
  rootDir: string,
  rawName: string,
  options: { exclusive?: boolean } = {}
): Promise<CreateSafeProjectDirectoryResult> {
  const folderName = validateProjectFolderName(rawName);
  const absRoot = resolve(expandTildePath(rootDir));
  if (isForbiddenProjectDirectory(absRoot)) {
    throw new LarkServiceError('SENSITIVE_PATH_BLOCKED', '项目根目录指向敏感目录，已拒绝创建', 403);
  }
  await mkdir(absRoot, { recursive: true });
  const realRoot = await realpath(absRoot);
  if (isForbiddenProjectDirectory(realRoot)) {
    throw new LarkServiceError('SENSITIVE_PATH_BLOCKED', '项目根目录指向敏感目录，已拒绝创建', 403);
  }
  const candidate = resolve(realRoot, folderName);
  const rel = relative(realRoot, candidate);
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) {
    throw new LarkServiceError('INVALID_PROJECT_NAME', '目标目录越出受控项目根目录', 403);
  }
  if (isForbiddenProjectDirectory(candidate)) {
    throw new LarkServiceError('SENSITIVE_PATH_BLOCKED', '目标路径属于敏感目录，已拒绝创建', 403);
  }
  let created = false;
  try {
    // 非递归 mkdir 由内核保证原子性：并发创建同名目录时只有一个调用方能成功，其余立即得到 EEXIST。
    await mkdir(candidate);
    created = true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== 'EEXIST') throw error;
    if (options.exclusive) {
      let existingReal = candidate;
      try { existingReal = await realpath(candidate); } catch { existingReal = candidate; }
      return { path: existingReal, realRoot, created: false, alreadyExists: true };
    }
    const existingStat = await stat(candidate);
    if (!existingStat.isDirectory()) {
      throw new LarkServiceError('INVALID_PROJECT_NAME', `目标路径已存在且不是目录：${candidate}`, 409);
    }
  }
  const realTarget = await realpath(candidate);
  if (realTarget !== realRoot && !realTarget.startsWith(`${realRoot}${sep}`)) {
    throw new LarkServiceError('INVALID_PROJECT_NAME', '目标目录解析后越出受控项目根目录', 403);
  }
  if (isForbiddenProjectDirectory(realTarget)) {
    throw new LarkServiceError('SENSITIVE_PATH_BLOCKED', '目标路径属于敏感目录，已拒绝创建', 403);
  }
  return { path: realTarget, realRoot, created };
}

export async function createSafeProjectDirectory(rootDir: string, rawName: string): Promise<string> {
  const result = await createSafeProjectDirectoryDetailed(rootDir, rawName, { exclusive: false });
  return result.path;
}

function parseBinding(mapping: ChannelMapping): LarkChatProjectBinding | undefined {
  if (!mapping.channel.startsWith(LARK_CHAT_PROJECT_CHANNEL_PREFIX)) return undefined;
  const appId = mapping.channel.slice(LARK_CHAT_PROJECT_CHANNEL_PREFIX.length);
  if (!appId || !mapping.externalId) return undefined;
  let extra: Record<string, unknown> = {};
  if (mapping.extra) {
    try { extra = JSON.parse(mapping.extra) as Record<string, unknown>; }
    catch { extra = {}; }
  }
  const cwd = typeof extra.cwd === 'string' && extra.cwd.trim() ? extra.cwd.trim() : undefined;
  if (!cwd) return undefined;
  const chatType = extra.chatType === 'p2p' ? 'p2p' : 'group';
  return {
    appId,
    chatId: mapping.externalId,
    chatType,
    ...(typeof extra.chatName === 'string' && extra.chatName.trim() ? { chatName: extra.chatName.trim() } : {}),
    projectId: mapping.sessionId || `local:${cwd}`,
    projectName: typeof extra.projectName === 'string' && extra.projectName.trim()
      ? extra.projectName.trim()
      : (basename(cwd) || cwd),
    cwd,
    ...(typeof extra.defaultAgentId === 'string' && extra.defaultAgentId.trim() ? { defaultAgentId: extra.defaultAgentId.trim() } : {}),
    ...(typeof extra.syncWebTurns === 'boolean' ? { syncWebTurns: extra.syncWebTurns } : {}),
    ...(extra.autoCreated === true ? { autoCreated: true } : {}),
    ...(typeof extra.boundByOpenId === 'string' && extra.boundByOpenId.trim() ? { boundByOpenId: extra.boundByOpenId.trim() } : {}),
    boundAt: typeof extra.boundAt === 'string' ? extra.boundAt : mapping.createdAt,
    updatedAt: typeof extra.updatedAt === 'string' ? extra.updatedAt : mapping.createdAt
  };
}

export interface BindProjectResult {
  binding: LarkChatProjectBinding;
  project: ProjectRecord;
  created: boolean;
  hookNote?: string;
}

export interface ProjectNameConflictDetails {
  requestedName: string;
  targetPath: string;
  dirExists: boolean;
  sameNameProjects: ProjectRecord[];
  boundChats: LarkChatProjectBinding[];
  suggestedName: string;
}

export class LarkProjectNameConflictError extends LarkServiceError {
  readonly conflict: ProjectNameConflictDetails;

  constructor(conflict: ProjectNameConflictDetails) {
    const reason = conflict.dirExists
      ? `项目目录 \`${conflict.targetPath}\` 已存在`
      : `已存在同名项目 \`${conflict.requestedName}\``;
    super(
      'PROJECT_NAME_CONFLICT',
      `${reason}。可直接绑定已有项目，或改用 \`${conflict.suggestedName}\` 新建。`,
      409
    );
    this.conflict = conflict;
  }
}

export class LarkProjectAmbiguousError extends LarkServiceError {
  readonly query: string;
  readonly matches: ProjectRecord[];

  constructor(query: string, matches: ProjectRecord[]) {
    const names = matches.slice(0, 5).map(p => `\`${p.name}\``).join('、');
    super(
      'PROJECT_MATCH_AMBIGUOUS',
      `匹配到多个项目（${names}），请在下方卡片精确选择或提供完整路径。`,
      409
    );
    this.query = query;
    this.matches = matches;
  }
}

/** 计算一个在受控根目录和已登记项目中均不重名的可用名称（如 `demo-2`、`demo-3`）。 */
export function suggestAvailableProjectName(
  rootDir: string,
  baseName: string,
  existingProjects: readonly ProjectRecord[]
): string {
  const existingNames = new Set(existingProjects.map(p => p.name.toLowerCase()));
  const rootResolved = resolve(expandTildePath(rootDir));
  for (let suffix = 2; suffix <= 99; suffix += 1) {
    const candidate = `${baseName}-${suffix}`;
    if (candidate.length > 80) continue;
    if (existingNames.has(candidate.toLowerCase())) continue;
    if (existsSync(resolve(rootResolved, candidate))) continue;
    return candidate;
  }
  return `${baseName.slice(0, 70)}-${Date.now().toString(36).slice(-4)}`;
}

/** 判断一个已存在目录是否严格位于受控项目根目录之下（含 realpath 防符号链接逃逸）。 */
export async function isInsideProjectRootDir(candidatePath: string, rootDir: string): Promise<boolean> {
  try {
    const absRoot = resolve(expandTildePath(rootDir));
    const absCandidate = resolve(expandTildePath(candidatePath));
    if (isForbiddenProjectDirectory(absRoot) || isForbiddenProjectDirectory(absCandidate)) return false;
    const realRoot = await realpath(absRoot);
    const realCandidate = await realpath(absCandidate);
    if (isForbiddenProjectDirectory(realRoot) || isForbiddenProjectDirectory(realCandidate)) return false;
    return realCandidate !== realRoot && realCandidate.startsWith(`${realRoot}${sep}`);
  } catch {
    return false;
  }
}

export class LarkProjectBindingService {
  constructor(
    private readonly mappings: ChannelMappingRepository,
    private readonly runtime: LarkProjectRuntimeAdapter,
    private readonly options: { homeDir?: string } = {}
  ) {}

  async getBinding(appId: string, chatId: string): Promise<LarkChatProjectBinding | undefined> {
    if (!appId?.trim() || !chatId?.trim()) return undefined;
    const mapping = await this.mappings.get(larkChatProjectChannel(appId.trim()), chatId.trim());
    return mapping ? parseBinding(mapping) : undefined;
  }

  async listBindings(appId?: string): Promise<LarkChatProjectBinding[]> {
    const rows = appId?.trim()
      ? await this.mappings.list(larkChatProjectChannel(appId.trim()))
      : await (this.mappings.listByChannelPrefix?.(LARK_CHAT_PROJECT_CHANNEL_PREFIX) ?? Promise.resolve([]));
    return rows
      .map(parseBinding)
      .filter((item): item is LarkChatProjectBinding => Boolean(item))
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  async listBindingsByCwd(cwd: string): Promise<LarkChatProjectBinding[]> {
    const normalized = cwd.trim();
    if (!normalized) return [];
    const all = await this.listBindings();
    return all.filter(item => item.cwd === normalized);
  }

  async unbind(appId: string, chatId: string): Promise<boolean> {
    const channel = larkChatProjectChannel(appId.trim());
    const existing = await this.mappings.get(channel, chatId.trim());
    if (!existing) return false;
    if (!this.mappings.delete) {
      throw new LarkServiceError('STORAGE_UNSUPPORTED', '当前存储不支持删除项目绑定', 500);
    }
    await this.mappings.delete(channel, chatId.trim());
    return true;
  }

  private async ensureSecurityHookReady(
    cwd: string,
    botConfig?: Pick<StoredLarkConfig, 'hardGateEnabled' | 'defaultAgentId'>,
    effectiveAgentId?: string
  ): Promise<string | undefined> {
    if (!botConfig?.hardGateEnabled) return undefined;
    const agentId = effectiveAgentId?.trim() || botConfig.defaultAgentId?.trim();
    if (!agentId) {
      throw new LarkServiceError('HARD_GATE_NOT_READY', '已启用硬门禁，但目标项目未确定可用的默认 Agent，无法验证安全 Hook', 409);
    }
    const status = await larkHookStatus(agentId, cwd);
    if (!status.supported) {
      throw new LarkServiceError(
        'HARD_GATE_NOT_READY',
        status.reason ?? `已启用硬门禁，但 Agent（${agentId}）不支持工作区 PreToolUse 安全 Hook，已拒绝绑定`,
        409
      );
    }
    if (status.installed) return `已确认新项目工作区安全 Hook 已就绪（${status.hooksPath}）`;
    if (!status.writable) {
      throw new LarkServiceError(
        'HARD_GATE_NOT_READY',
        status.reason ?? `已启用硬门禁，但项目工作区不可写，无法安装 PreToolUse 安全 Hook（${status.hooksPath ?? cwd}）`,
        409
      );
    }
    try {
      await installLarkHook(agentId, cwd);
    } catch (error) {
      if (error instanceof LarkServiceError) throw error;
      throw new LarkServiceError(
        'HARD_GATE_NOT_READY',
        `已启用硬门禁，在目标工作区安装 PreToolUse 安全 Hook 失败：${error instanceof Error ? error.message : String(error)}`,
        409
      );
    }
    return `已自动在新项目工作区安装 PreToolUse 安全 Hook（${status.hooksPath}）`;
  }

  private async persistExtraUpdate(
    channel: string,
    cleanChatId: string,
    existingMapping: ChannelMapping,
    updated: LarkChatProjectBinding
  ): Promise<boolean> {
    const serialized = JSON.stringify(updated);
    const expectedExtra = existingMapping.extra ?? null;
    if (typeof this.mappings.updateExtra === 'function') {
      return this.mappings.updateExtra(channel, cleanChatId, existingMapping.id, expectedExtra, serialized);
    }
    const latest = await this.mappings.get(channel, cleanChatId);
    if (!latest || latest.id !== existingMapping.id || (latest.extra ?? null) !== expectedExtra) return false;
    await this.mappings.save({
      id: existingMapping.id,
      channel,
      externalId: cleanChatId,
      sessionId: existingMapping.sessionId,
      extra: serialized,
      createdAt: existingMapping.createdAt
    });
    return true;
  }

  async updateSyncWebTurns(appId: string, chatId: string, syncWebTurns: boolean | null): Promise<LarkChatProjectBinding | undefined> {
    const channel = larkChatProjectChannel(appId.trim());
    const cleanChatId = chatId.trim();
    const existingMapping = await this.mappings.get(channel, cleanChatId);
    const current = existingMapping ? parseBinding(existingMapping) : undefined;
    if (!current || !existingMapping) return undefined;
    const timestamp = now();
    const updated: LarkChatProjectBinding = {
      ...current,
      updatedAt: timestamp
    };
    if (syncWebTurns === null) {
      delete updated.syncWebTurns;
    } else {
      updated.syncWebTurns = syncWebTurns;
    }
    const ok = await this.persistExtraUpdate(channel, cleanChatId, existingMapping, updated);
    return ok ? updated : undefined;
  }

  async updateChatName(appId: string, chatId: string, chatName: string): Promise<LarkChatProjectBinding | undefined> {
    const cleanName = chatName.trim();
    if (!cleanName) return undefined;
    const channel = larkChatProjectChannel(appId.trim());
    const cleanChatId = chatId.trim();
    const existingMapping = await this.mappings.get(channel, cleanChatId);
    const current = existingMapping ? parseBinding(existingMapping) : undefined;
    if (!current || !existingMapping) return undefined;
    if (current.chatName === cleanName) return current;
    const updated: LarkChatProjectBinding = {
      ...current,
      chatName: cleanName
    };
    const ok = await this.persistExtraUpdate(channel, cleanChatId, existingMapping, updated);
    return ok ? updated : undefined;
  }

  private async saveBinding(input: {
    appId: string;
    chatId: string;
    chatType: 'group' | 'p2p';
    chatName?: string;
    project: ProjectRecord;
    defaultAgentId?: string;
    syncWebTurns?: boolean;
    autoCreated?: boolean;
    boundByOpenId?: string;
  }): Promise<LarkChatProjectBinding> {
    const channel = larkChatProjectChannel(input.appId.trim());
    const chatId = input.chatId.trim();
    const existingMapping = await this.mappings.get(channel, chatId);
    const prev = existingMapping ? parseBinding(existingMapping) : undefined;
    const effectiveSyncWebTurns = input.syncWebTurns !== undefined ? input.syncWebTurns : prev?.syncWebTurns;
    const timestamp = now();
    const binding: LarkChatProjectBinding = {
      appId: input.appId.trim(),
      chatId,
      chatType: input.chatType,
      ...(input.chatName?.trim() ? { chatName: input.chatName.trim() } : prev?.chatName ? { chatName: prev.chatName } : {}),
      projectId: input.project.id || `local:${input.project.cwd}`,
      projectName: input.project.name,
      cwd: input.project.cwd,
      ...(input.defaultAgentId?.trim() ? { defaultAgentId: input.defaultAgentId.trim() } : {}),
      ...(typeof effectiveSyncWebTurns === 'boolean' ? { syncWebTurns: effectiveSyncWebTurns } : {}),
      ...(input.autoCreated ? { autoCreated: true } : {}),
      ...(input.boundByOpenId?.trim() ? { boundByOpenId: input.boundByOpenId.trim() } : {}),
      boundAt: prev?.boundAt ?? timestamp,
      updatedAt: timestamp
    };
    const record: ChannelMapping = {
      id: existingMapping?.id ?? makeId('lcp'),
      channel,
      externalId: chatId,
      sessionId: binding.projectId,
      extra: JSON.stringify(binding),
      createdAt: existingMapping?.createdAt ?? prev?.boundAt ?? timestamp
    };
    if (typeof this.mappings.upsertByExternal === 'function') {
      await this.mappings.upsertByExternal(record);
    } else {
      await this.mappings.save(record);
    }
    return binding;
  }

  async bindExistingPath(input: {
    appId: string;
    chatId: string;
    chatType: 'group' | 'p2p';
    chatName?: string;
    cwd: string;
    defaultAgentId?: string;
    syncWebTurns?: boolean;
    description?: string;
    boundByOpenId?: string;
    allowArbitraryPath?: boolean;
    botConfig?: Pick<StoredLarkConfig, 'hardGateEnabled' | 'defaultAgentId'>;
  }): Promise<BindProjectResult> {
    const expanded = expandTildePath(input.cwd, this.options.homeDir);
    if (isForbiddenProjectDirectory(expanded)) {
      throw new LarkServiceError('SENSITIVE_PATH_BLOCKED', '禁止绑定系统敏感目录', 403);
    }
    const projects = await this.runtime.listProjects();
    let realCandidate: string | undefined;
    try { realCandidate = await realpath(resolve(expanded)); }
    catch { realCandidate = undefined; }
    if (realCandidate && isForbiddenProjectDirectory(realCandidate)) {
      throw new LarkServiceError('SENSITIVE_PATH_BLOCKED', '禁止绑定系统敏感目录', 403);
    }
    const alreadyRegistered = projects.find(p => p.cwd === (realCandidate ?? resolve(expanded)) || p.cwd === input.cwd.trim());
    if (!alreadyRegistered && !input.allowArbitraryPath) {
      throw new LarkServiceError(
        'PROJECT_PATH_BIND_FORBIDDEN',
        '普通白名单成员仅支持绑定已在 Web 控制台导入的项目，或使用 `/project new <项目名>` 在受控根目录下新建项目。',
        403
      );
    }

    // 已登记项目：仅将 defaultAgentId 写入当前飞书会话绑定，绝不改写共享项目元数据；
    // 未登记路径：先完成硬门禁校验，再登记项目并提交绑定，避免门禁拒绝后留下脏元数据。
    if (alreadyRegistered) {
      const effectiveAgentId = input.defaultAgentId?.trim() || alreadyRegistered.defaultAgentId?.trim() || input.botConfig?.defaultAgentId?.trim();
      const hookNote = await this.ensureSecurityHookReady(alreadyRegistered.cwd, input.botConfig, effectiveAgentId);
      const binding = await this.saveBinding({
        appId: input.appId,
        chatId: input.chatId,
        chatType: input.chatType,
        chatName: input.chatName,
        project: alreadyRegistered,
        defaultAgentId: input.defaultAgentId,
        syncWebTurns: input.syncWebTurns,
        autoCreated: false,
        boundByOpenId: input.boundByOpenId
      });
      return { binding, project: alreadyRegistered, created: false, ...(hookNote ? { hookNote } : {}) };
    }

    const targetCwd = realCandidate ?? resolve(expanded);
    const effectiveAgentId = input.defaultAgentId?.trim() || input.botConfig?.defaultAgentId?.trim();
    const hookNote = await this.ensureSecurityHookReady(targetCwd, input.botConfig, effectiveAgentId);
    const metaPatch: ProjectMetaPatch | undefined =
      (input.description !== undefined || input.defaultAgentId !== undefined)
        ? {
            ...(input.description !== undefined ? { description: input.description } : {}),
            ...(input.defaultAgentId !== undefined ? { defaultAgentId: input.defaultAgentId } : {})
          }
        : undefined;
    const { project, created } = await this.runtime.registerProject(expanded, metaPatch);
    try {
      const binding = await this.saveBinding({
        appId: input.appId,
        chatId: input.chatId,
        chatType: input.chatType,
        chatName: input.chatName,
        project,
        defaultAgentId: input.defaultAgentId,
        syncWebTurns: input.syncWebTurns,
        autoCreated: false,
        boundByOpenId: input.boundByOpenId
      });
      return { binding, project, created, ...(hookNote ? { hookNote } : {}) };
    } catch (error) {
      if (created && this.runtime.removeProject) {
        await this.runtime.removeProject(project.cwd).catch(() => undefined);
      }
      throw error;
    }
  }

  async createAndBind(input: {
    appId: string;
    chatId: string;
    chatType: 'group' | 'p2p';
    chatName?: string;
    projectName: string;
    defaultAgentId?: string;
    syncWebTurns?: boolean;
    description?: string;
    boundByOpenId?: string;
    allowExisting?: boolean;
    botConfig?: Pick<StoredLarkConfig, 'projectRootDir' | 'workspace' | 'hardGateEnabled' | 'defaultAgentId'>;
  }): Promise<BindProjectResult> {
    const folderName = validateProjectFolderName(input.projectName);
    const rootDir = resolveProjectRootDir(input.botConfig, this.options.homeDir);
    const absRoot = resolve(expandTildePath(rootDir));
    if (isForbiddenProjectDirectory(absRoot)) {
      throw new LarkServiceError('SENSITIVE_PATH_BLOCKED', '项目根目录指向敏感目录，已拒绝创建', 403);
    }

    const buildConflictDetails = async (forceDirExists = false): Promise<ProjectNameConflictDetails | undefined> => {
      const existingProjects = await this.runtime.listProjects();
      let realRoot = absRoot;
      if (existsSync(absRoot)) {
        try { realRoot = await realpath(absRoot); } catch { realRoot = absRoot; }
      }
      const targetPath = resolve(realRoot, folderName);
      const dirExists = forceDirExists || existsSync(targetPath);
      let realTargetPath = targetPath;
      if (dirExists) {
        try { realTargetPath = await realpath(targetPath); } catch { realTargetPath = targetPath; }
      }
      const lower = folderName.toLowerCase();
      const samePathProject = existingProjects.find(p => p.cwd === targetPath || p.cwd === realTargetPath);
      const sameNameProjects = existingProjects.filter(
        p => p.name.toLowerCase() === lower || p.cwd === targetPath || p.cwd === realTargetPath
      );
      if (!dirExists && sameNameProjects.length === 0) return undefined;
      const checkCwds = new Set<string>([
        ...(dirExists ? [realTargetPath, targetPath] : []),
        ...(samePathProject ? [samePathProject.cwd] : []),
        ...sameNameProjects.map(p => p.cwd)
      ]);
      const boundLists = await Promise.all([...checkCwds].map(cwd => this.listBindingsByCwd(cwd)));
      const boundSeen = new Set<string>();
      const boundChats: LarkChatProjectBinding[] = [];
      for (const list of boundLists) {
        for (const item of list) {
          const key = `${item.appId}:${item.chatId}`;
          if (boundSeen.has(key)) continue;
          boundSeen.add(key);
          boundChats.push(item);
        }
      }
      const suggestedName = suggestAvailableProjectName(realRoot, folderName, existingProjects);
      return {
        requestedName: folderName,
        targetPath: realTargetPath,
        dirExists,
        sameNameProjects,
        boundChats,
        suggestedName
      };
    };

    if (!input.allowExisting) {
      const conflict = await buildConflictDetails(false);
      if (conflict) {
        throw new LarkProjectNameConflictError(conflict);
      }
    }

    if (input.botConfig?.hardGateEnabled) {
      const precheckAgentId = input.defaultAgentId?.trim() || input.botConfig.defaultAgentId?.trim();
      if (!precheckAgentId) {
        throw new LarkServiceError('HARD_GATE_NOT_READY', '已启用硬门禁，但目标项目未确定可用的默认 Agent，无法验证安全 Hook', 409);
      }
      const agentCheck = await larkHookStatus(precheckAgentId, absRoot);
      if (!agentCheck.supported) {
        throw new LarkServiceError(
          'HARD_GATE_NOT_READY',
          agentCheck.reason ?? `已启用硬门禁，但 Agent（${precheckAgentId}）不支持工作区 PreToolUse 安全 Hook，已拒绝创建并绑定`,
          409
        );
      }
    }

    const dirResult = await createSafeProjectDirectoryDetailed(rootDir, folderName, { exclusive: !input.allowExisting });
    if (!input.allowExisting && dirResult.alreadyExists) {
      const conflict = await buildConflictDetails(true);
      throw new LarkProjectNameConflictError(conflict ?? {
        requestedName: folderName,
        targetPath: dirResult.path,
        dirExists: true,
        sameNameProjects: [],
        boundChats: [],
        suggestedName: suggestAvailableProjectName(dirResult.realRoot, folderName, [])
      });
    }
    const createdDir = dirResult.path;
    const createdByUs = dirResult.created;
    const effectiveAgentId = input.defaultAgentId?.trim() || input.botConfig?.defaultAgentId?.trim();
    let registeredNewProjectCwd: string | undefined;
    try {
      const hookNote = await this.ensureSecurityHookReady(createdDir, input.botConfig, effectiveAgentId);
      const { project, created } = await this.runtime.registerProject(createdDir, {
        name: folderName,
        ...(input.description?.trim() ? { description: input.description.trim() } : {}),
        ...(input.defaultAgentId?.trim() ? { defaultAgentId: input.defaultAgentId.trim() } : {})
      });
      if (created) registeredNewProjectCwd = project.cwd;
      const binding = await this.saveBinding({
        appId: input.appId,
        chatId: input.chatId,
        chatType: input.chatType,
        chatName: input.chatName,
        project,
        defaultAgentId: input.defaultAgentId,
        syncWebTurns: input.syncWebTurns,
        autoCreated: created,
        boundByOpenId: input.boundByOpenId
      });
      return { binding, project, created, ...(hookNote ? { hookNote } : {}) };
    } catch (error) {
      if (registeredNewProjectCwd && this.runtime.removeProject) {
        await this.runtime.removeProject(registeredNewProjectCwd).catch(() => undefined);
      }
      // 仅当本次调用通过非递归 mkdir 独占创建了目标目录时才清理（含可能已安装的 Hook 文件），绝不误删并发获胜者或既有目录。
      if (createdByUs && createdDir.startsWith(`${dirResult.realRoot}${sep}`)) {
        await rm(createdDir, { recursive: true, force: true }).catch(() => undefined);
      }
      throw error;
    }
  }

  async bindByQuery(input: {
    appId: string;
    chatId: string;
    chatType: 'group' | 'p2p';
    chatName?: string;
    query: string;
    defaultAgentId?: string;
    description?: string;
    boundByOpenId?: string;
    allowArbitraryPath?: boolean;
    botConfig?: Pick<StoredLarkConfig, 'projectRootDir' | 'workspace' | 'hardGateEnabled' | 'defaultAgentId'>;
  }): Promise<BindProjectResult> {
    const query = input.query.trim();
    if (!query) {
      throw new LarkServiceError('PROJECT_QUERY_REQUIRED', '请提供项目名称或路径', 400);
    }

    const projects = await this.runtime.listProjects();
    const expandedQuery = looksLikeFilesystemPath(query)
      ? resolve(expandTildePath(query, this.options.homeDir))
      : undefined;
    const exactCwdMatch = projects.find(p => p.cwd === query || (expandedQuery && p.cwd === expandedQuery));
    if (exactCwdMatch) {
      return this.bindExistingPath({
        appId: input.appId,
        chatId: input.chatId,
        chatType: input.chatType,
        chatName: input.chatName,
        cwd: exactCwdMatch.cwd,
        defaultAgentId: input.defaultAgentId,
        description: input.description,
        boundByOpenId: input.boundByOpenId,
        allowArbitraryPath: true,
        botConfig: input.botConfig
      });
    }

    const lower = query.toLowerCase();
    const exactNameMatches = projects.filter(p => p.name.toLowerCase() === lower);
    if (exactNameMatches.length === 1) {
      return this.bindExistingPath({
        appId: input.appId,
        chatId: input.chatId,
        chatType: input.chatType,
        chatName: input.chatName,
        cwd: exactNameMatches[0]!.cwd,
        defaultAgentId: input.defaultAgentId,
        description: input.description,
        boundByOpenId: input.boundByOpenId,
        allowArbitraryPath: true,
        botConfig: input.botConfig
      });
    }
    if (exactNameMatches.length > 1) {
      throw new LarkProjectAmbiguousError(query, exactNameMatches);
    }

    if (looksLikeFilesystemPath(query)) {
      return this.bindExistingPath({
        appId: input.appId,
        chatId: input.chatId,
        chatType: input.chatType,
        chatName: input.chatName,
        cwd: query,
        defaultAgentId: input.defaultAgentId,
        description: input.description,
        boundByOpenId: input.boundByOpenId,
        allowArbitraryPath: input.allowArbitraryPath,
        botConfig: input.botConfig
      });
    }

    const partialMatches = projects.filter(p => p.name.toLowerCase().includes(lower));
    if (partialMatches.length === 1) {
      return this.bindExistingPath({
        appId: input.appId,
        chatId: input.chatId,
        chatType: input.chatType,
        chatName: input.chatName,
        cwd: partialMatches[0]!.cwd,
        defaultAgentId: input.defaultAgentId,
        description: input.description,
        boundByOpenId: input.boundByOpenId,
        allowArbitraryPath: true,
        botConfig: input.botConfig
      });
    }
    if (partialMatches.length > 1) {
      throw new LarkProjectAmbiguousError(query, partialMatches);
    }

    // 未找到匹配项目时，自动在受控项目根目录下新建项目并绑定（若目录已存在则抛出冲突供用户确认）
    return this.createAndBind({
      appId: input.appId,
      chatId: input.chatId,
      chatType: input.chatType,
      chatName: input.chatName,
      projectName: query,
      defaultAgentId: input.defaultAgentId,
      description: input.description,
      boundByOpenId: input.boundByOpenId,
      botConfig: input.botConfig
    });
  }
}
