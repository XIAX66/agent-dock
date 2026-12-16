import { createHash } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import type { AgentConfig } from '@agent-dock/agent-dock-shared';

export interface AgentConfigFingerprintOptions {
  home?: string;
  env?: NodeJS.ProcessEnv;
  cwd?: string;
}

const EPHEMERAL_ENV_KEYS = new Set(['agentdock_session_id', 'agentdock_codex_model']);

/** mtime+size 缓存：仅在 config.toml 变化时才重新提取其中的 model_catalog_json 路径。 */
const codexCatalogPathCache = new Map<string, { mtimeMs: number; size: number; catalogPath?: string }>();

function trimmedString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed || undefined;
}

function expandHomePath(raw: string, home: string): string {
  if (raw === '~') return home;
  if (raw.startsWith('~/') || raw.startsWith('~\\')) return join(home, raw.slice(2));
  return raw;
}

/**
 * 从 Codex `config.toml` 提取顶层 `model_catalog_json = "..."` 路径（纯路径提取，不读取任何凭据）。
 */
export function extractCodexModelCatalogPath(tomlText: string): string | undefined {
  let inSection = false;
  for (const rawLine of tomlText.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    if (/^\[/.test(trimmed)) {
      inSection = true;
      continue;
    }
    if (inSection) continue;
    const match = trimmed.match(/^model_catalog_json\s*=\s*(?:"([^"\\]*(?:\\.[^"\\]*)*)"|'([^']*)')/);
    if (!match) continue;
    const raw = match[1] !== undefined
      ? match[1].replace(/\\"/g, '"').replace(/\\\\/g, '\\')
      : match[2];
    const normalized = trimmedString(raw);
    if (normalized) return normalized;
  }
  return undefined;
}

async function statSignature(filePath: string): Promise<{ sig: string; mtimeMs?: number; size?: number }> {
  try {
    const info = await stat(filePath);
    return {
      sig: `${Math.round(info.mtimeMs)}:${info.size}:${info.ino}`,
      mtimeMs: info.mtimeMs,
      size: info.size
    };
  } catch {
    return { sig: 'missing' };
  }
}

async function resolveCodexCatalogPath(configTomlPath: string, mtimeMs: number, size: number, home: string): Promise<string | undefined> {
  const cached = codexCatalogPathCache.get(configTomlPath);
  if (cached && cached.mtimeMs === mtimeMs && cached.size === size) {
    return cached.catalogPath;
  }
  let catalogPath: string | undefined;
  try {
    const text = await readFile(configTomlPath, 'utf8');
    const extracted = extractCodexModelCatalogPath(text);
    if (extracted) {
      const expanded = expandHomePath(extracted, home);
      catalogPath = isAbsolute(expanded) ? expanded : resolve(configTomlPath, '..', expanded);
    }
  } catch {
    catalogPath = undefined;
  }
  codexCatalogPathCache.set(configTomlPath, { mtimeMs, size, catalogPath });
  return catalogPath;
}

function looksLikeCodex(agent: Pick<AgentConfig, 'id' | 'command' | 'args'>): boolean {
  if (agent.id.toLowerCase() === 'codex') return true;
  const text = `${agent.command} ${(agent.args ?? []).join(' ')}`.toLowerCase();
  return text.includes('codex');
}

function looksLikeClaude(agent: Pick<AgentConfig, 'id' | 'command' | 'args'>): boolean {
  if (agent.id.toLowerCase() === 'claude') return true;
  const text = `${agent.command} ${(agent.args ?? []).join(' ')}`.toLowerCase();
  return text.includes('claude');
}

function looksLikeOmp(agent: Pick<AgentConfig, 'id' | 'command' | 'args'>): boolean {
  const lowerId = agent.id.toLowerCase();
  if (lowerId === 'omp' || lowerId === 'oh-my-pi') return true;
  const cmdBase = agent.command
    .split(/[\\/]/)
    .pop()
    ?.replace(/\.(exe|cmd|bat|mjs|cjs|js)$/i, '')
    .toLowerCase();
  return cmdBase === 'omp';
}

/**
 * 计算 Agent 外部网关与 CLI 配置文件的轻量元数据指纹（仅 stat mtime/size/ino，毫秒级、不泄露任何密钥）。
 * 当用户通过 Magpie 切换网关/更新插件模型目录，或修改 ~/.codex/config.toml、~/.claude/settings.json 时，
 * 该指纹会立即变化，驱动模型缓存失效与陈旧 ACP 进程热回收。
 */
export async function computeAgentExternalConfigFingerprint(
  agent: Pick<AgentConfig, 'id' | 'command' | 'args' | 'env' | 'cwd'>,
  options: AgentConfigFingerprintOptions = {}
): Promise<string> {
  const procEnv = options.env ?? process.env;
  const agentEnv = agent.env ?? {};
  const home = trimmedString(options.home)
    ?? trimmedString(agentEnv.HOME)
    ?? trimmedString(procEnv.HOME)
    ?? homedir();
  const cwd = trimmedString(options.cwd) ?? trimmedString(agent.cwd);

  const xdgConfigHome = trimmedString(agentEnv.XDG_CONFIG_HOME) ?? trimmedString(procEnv.XDG_CONFIG_HOME);
  const magpieDirs = new Set<string>([join(home, '.config', 'magpie')]);
  if (xdgConfigHome) magpieDirs.add(join(xdgConfigHome, 'magpie'));

  const files = new Set<string>();
  for (const dir of magpieDirs) {
    files.add(join(dir, 'gateway.json'));
    files.add(join(dir, 'applied.json'));
    files.add(join(dir, 'providers.json'));
  }

  let codexConfigToml: string | undefined;
  if (looksLikeCodex(agent)) {
    const codexHome = trimmedString(agentEnv.CODEX_HOME)
      ?? trimmedString(procEnv.CODEX_HOME)
      ?? join(home, '.codex');
    codexConfigToml = join(expandHomePath(codexHome, home), 'config.toml');
    files.add(codexConfigToml);
    if (cwd) files.add(join(cwd, '.codex', 'config.toml'));
  }

  if (looksLikeClaude(agent)) {
    const claudeConfigDir = trimmedString(agentEnv.CLAUDE_CONFIG_DIR)
      ?? trimmedString(procEnv.CLAUDE_CONFIG_DIR)
      ?? join(home, '.claude');
    files.add(join(expandHomePath(claudeConfigDir, home), 'settings.json'));
    if (cwd) {
      files.add(join(cwd, '.claude', 'settings.json'));
      files.add(join(cwd, '.claude', 'settings.local.json'));
      files.add(join(cwd, '.env'));
      files.add(join(cwd, '.env.local'));
    }
  }

  const lowerId = agent.id.toLowerCase();
  if (lowerId === 'opencode') {
    files.add(join(home, '.config', 'opencode', 'opencode.json'));
    files.add(join(home, '.config', 'opencode', 'config.json'));
  }
  if (looksLikeOmp(agent)) {
    const ompAgentDir = expandHomePath(
      trimmedString(agentEnv.OMP_AGENT_DIR)
        ?? trimmedString(procEnv.OMP_AGENT_DIR)
        ?? trimmedString(agentEnv.PI_CODING_AGENT_DIR)
        ?? trimmedString(procEnv.PI_CODING_AGENT_DIR)
        ?? join(home, '.omp', 'agent'),
      home
    );
    // 监控 OMP 声明式配置文件（config/models）；不纳入 SQLite models.db，
    // 因只读执行 `omp models --json` 会触发 SQLite WAL checkpoint 改写 models.db mtime，
    // 若纳入指纹会导致每次探测立刻使刚写入的缓存与运行中会话指纹失效。
    files.add(join(ompAgentDir, 'config.yml'));
    files.add(join(ompAgentDir, 'config.yaml'));
    files.add(join(ompAgentDir, 'models.yml'));
    files.add(join(ompAgentDir, 'models.yaml'));
    files.add(join(ompAgentDir, 'models.json'));
  }

  const sortedFiles = [...files].sort((a, b) => a.localeCompare(b));
  const statResults = await Promise.all(sortedFiles.map(async file => ({ file, info: await statSignature(file) })));
  const entries: Array<[string, string]> = statResults.map(({ file, info }) => [file, info.sig]);

  // Codex config.toml 若引用了外部 model_catalog_json（如 Magpie 生成的模型目录文件），一并纳入指纹。
  if (codexConfigToml) {
    const configEntry = statResults.find(item => item.file === codexConfigToml);
    if (configEntry?.info.mtimeMs !== undefined && configEntry.info.size !== undefined) {
      const catalogPath = await resolveCodexCatalogPath(codexConfigToml, configEntry.info.mtimeMs, configEntry.info.size, home);
      if (catalogPath && !files.has(catalogPath)) {
        const catalogStat = await statSignature(catalogPath);
        entries.push([`catalog:${catalogPath}`, catalogStat.sig]);
      }
    }
  }

  return createHash('sha256').update(JSON.stringify(entries)).digest('hex');
}

/**
 * 计算 Agent 运行时完整配置指纹（Agent 命令/参数/env + 外部网关配置文件指纹）。
 * 用于判断已存活的 ACP/Herdr 驱动是否因网关切换或 Agent 设置变更而陈旧。
 */
export async function computeAgentRuntimeFingerprint(
  agent: Pick<AgentConfig, 'id' | 'command' | 'args' | 'env' | 'cwd'>,
  options: AgentConfigFingerprintOptions = {}
): Promise<string> {
  const external = await computeAgentExternalConfigFingerprint(agent, options);
  const stableEnv = Object.entries(agent.env ?? {})
    .filter(([key]) => !EPHEMERAL_ENV_KEYS.has(key))
    .sort(([a], [b]) => a.localeCompare(b));
  return createHash('sha256')
    .update(JSON.stringify({
      id: agent.id,
      command: agent.command,
      args: agent.args ?? [],
      env: stableEnv,
      external
    }))
    .digest('hex');
}

export function resetGatewayFingerprintCacheForTests(): void {
  codexCatalogPathCache.clear();
}
