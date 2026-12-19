import { spawn } from 'node:child_process';
import { constants as fsConstants, accessSync, existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { posix, win32 } from 'node:path';
import {
  RuntimeError,
  type OpenPathRequest,
  type OpenPathResponse,
  type SystemOpenMode,
  type SystemOpenerApp,
  type SystemOpenerPlatform,
  type SystemOpenersResponse
} from '@agent-dock/agent-dock-shared';

const DEFAULT_CACHE_TTL_MS = 60_000;
const SPAWN_CONFIRM_TIMEOUT_MS = 1_500;

export interface LaunchCommand {
  command: string;
  args: string[];
}

export interface DetectedOpenerRecord extends SystemOpenerApp {
  /** macOS `.app` bundle 路径（存在时优先用于 `open -a`）。 */
  appBundlePath?: string;
  /** 可直接安全拉起的 CLI / `.exe` 可执行文件路径（绝不走 shell）。 */
  executablePath?: string;
  /** 行号跳转参数协议。 */
  lineArgStyle?: 'vscode' | 'zed' | 'jetbrains';
}

export interface ParsedOpenPath {
  path: string;
  line?: number;
  column?: number;
  endLine?: number;
}

export interface SystemOpenerDeps {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  now?: () => number;
  cacheTtlMs?: number;
  existsSync?: (target: string) => boolean;
  isExecutableSync?: (target: string) => boolean;
  readdirSync?: (target: string) => string[];
  readFileSync?: (target: string) => string;
  statPath?: (target: string) => Promise<{ isDirectory(): boolean }>;
  launch?: (spec: LaunchCommand) => Promise<void>;
}

export interface SystemOpenerService {
  getOpeners(options?: { refresh?: boolean }): SystemOpenersResponse;
  openPath(request: OpenPathRequest): Promise<OpenPathResponse>;
}

interface EditorDescriptor {
  id: string;
  name: string;
  lineArgStyle: 'vscode' | 'zed' | 'jetbrains';
  macAppNames: string[];
  macBundledCliRelPaths?: string[];
  macCliNames: string[];
  winExeRelPaths: Array<{ envKey: 'LOCALAPPDATA' | 'ProgramFiles' | 'ProgramFiles(x86)'; relPath: string }>;
  winJetBrainsDirPrefix?: string;
  winJetBrainsExeName?: string;
  winExeNames: string[];
  winCmdToParentExe?: string[];
  linuxCliNames: string[];
  linuxDesktopFiles: string[];
}

/**
 * 客户端探测优先级（自上而下）：
 * Cursor → Trae → VS Code / Insiders → Antigravity → Windsurf → Zed → WebStorm → IntelliJ IDEA。
 * 未命中任何编辑器时自动兜底到各平台文件管理器（Finder / 文件资源管理器 / 文件管理器）。
 */
const EDITOR_DESCRIPTORS: readonly EditorDescriptor[] = [
  {
    id: 'cursor',
    name: 'Cursor',
    lineArgStyle: 'vscode',
    macAppNames: ['Cursor.app'],
    macBundledCliRelPaths: ['Contents/Resources/app/bin/cursor'],
    macCliNames: ['cursor'],
    winExeRelPaths: [
      { envKey: 'LOCALAPPDATA', relPath: 'Programs\\cursor\\Cursor.exe' },
      { envKey: 'LOCALAPPDATA', relPath: 'Programs\\Cursor\\Cursor.exe' },
      { envKey: 'ProgramFiles', relPath: 'Cursor\\Cursor.exe' }
    ],
    winExeNames: ['Cursor.exe', 'cursor.exe'],
    winCmdToParentExe: ['Cursor.exe'],
    linuxCliNames: ['cursor'],
    linuxDesktopFiles: ['cursor.desktop', 'cursor-url-handler.desktop']
  },
  {
    id: 'trae',
    name: 'Trae',
    lineArgStyle: 'vscode',
    macAppNames: ['Trae.app'],
    macBundledCliRelPaths: ['Contents/Resources/app/bin/trae'],
    macCliNames: ['trae'],
    winExeRelPaths: [
      { envKey: 'LOCALAPPDATA', relPath: 'Programs\\Trae\\Trae.exe' },
      { envKey: 'ProgramFiles', relPath: 'Trae\\Trae.exe' }
    ],
    winExeNames: ['Trae.exe', 'trae.exe'],
    winCmdToParentExe: ['Trae.exe'],
    linuxCliNames: ['trae'],
    linuxDesktopFiles: ['trae.desktop']
  },
  {
    id: 'vscode',
    name: 'VS Code',
    lineArgStyle: 'vscode',
    macAppNames: ['Visual Studio Code.app'],
    macBundledCliRelPaths: ['Contents/Resources/app/bin/code'],
    macCliNames: ['code'],
    winExeRelPaths: [
      { envKey: 'LOCALAPPDATA', relPath: 'Programs\\Microsoft VS Code\\Code.exe' },
      { envKey: 'ProgramFiles', relPath: 'Microsoft VS Code\\Code.exe' },
      { envKey: 'ProgramFiles(x86)', relPath: 'Microsoft VS Code\\Code.exe' }
    ],
    winExeNames: ['Code.exe'],
    winCmdToParentExe: ['Code.exe'],
    linuxCliNames: ['code'],
    linuxDesktopFiles: ['code.desktop', 'visual-studio-code.desktop']
  },
  {
    id: 'vscode-insiders',
    name: 'VS Code Insiders',
    lineArgStyle: 'vscode',
    macAppNames: ['Visual Studio Code - Insiders.app'],
    macBundledCliRelPaths: ['Contents/Resources/app/bin/code-insiders'],
    macCliNames: ['code-insiders'],
    winExeRelPaths: [
      { envKey: 'LOCALAPPDATA', relPath: 'Programs\\Microsoft VS Code Insiders\\Code - Insiders.exe' },
      { envKey: 'ProgramFiles', relPath: 'Microsoft VS Code Insiders\\Code - Insiders.exe' }
    ],
    winExeNames: ['Code - Insiders.exe'],
    winCmdToParentExe: ['Code - Insiders.exe'],
    linuxCliNames: ['code-insiders'],
    linuxDesktopFiles: ['code-insiders.desktop']
  },
  {
    id: 'antigravity',
    name: 'Antigravity',
    lineArgStyle: 'vscode',
    macAppNames: ['Antigravity.app'],
    macBundledCliRelPaths: ['Contents/Resources/app/bin/antigravity'],
    macCliNames: ['antigravity'],
    winExeRelPaths: [
      { envKey: 'LOCALAPPDATA', relPath: 'Programs\\Antigravity\\Antigravity.exe' },
      { envKey: 'ProgramFiles', relPath: 'Antigravity\\Antigravity.exe' }
    ],
    winExeNames: ['Antigravity.exe'],
    winCmdToParentExe: ['Antigravity.exe'],
    linuxCliNames: ['antigravity'],
    linuxDesktopFiles: ['antigravity.desktop']
  },
  {
    id: 'windsurf',
    name: 'Windsurf',
    lineArgStyle: 'vscode',
    macAppNames: ['Windsurf.app'],
    macBundledCliRelPaths: ['Contents/Resources/app/bin/windsurf'],
    macCliNames: ['windsurf'],
    winExeRelPaths: [
      { envKey: 'LOCALAPPDATA', relPath: 'Programs\\Windsurf\\Windsurf.exe' },
      { envKey: 'ProgramFiles', relPath: 'Windsurf\\Windsurf.exe' }
    ],
    winExeNames: ['Windsurf.exe'],
    winCmdToParentExe: ['Windsurf.exe'],
    linuxCliNames: ['windsurf'],
    linuxDesktopFiles: ['windsurf.desktop']
  },
  {
    id: 'zed',
    name: 'Zed',
    lineArgStyle: 'zed',
    macAppNames: ['Zed.app'],
    macBundledCliRelPaths: ['Contents/MacOS/cli'],
    macCliNames: ['zed'],
    winExeRelPaths: [
      { envKey: 'LOCALAPPDATA', relPath: 'Programs\\Zed\\Zed.exe' },
      { envKey: 'ProgramFiles', relPath: 'Zed\\Zed.exe' }
    ],
    winExeNames: ['Zed.exe', 'zed.exe'],
    linuxCliNames: ['zed', 'zeditor'],
    linuxDesktopFiles: ['dev.zed.Zed.desktop', 'zed.desktop']
  },
  {
    id: 'webstorm',
    name: 'WebStorm',
    lineArgStyle: 'jetbrains',
    macAppNames: ['WebStorm.app'],
    macCliNames: ['webstorm'],
    winExeRelPaths: [
      { envKey: 'LOCALAPPDATA', relPath: 'Programs\\WebStorm\\bin\\webstorm64.exe' },
      { envKey: 'ProgramFiles', relPath: 'JetBrains\\WebStorm\\bin\\webstorm64.exe' }
    ],
    winJetBrainsDirPrefix: 'WebStorm',
    winJetBrainsExeName: 'webstorm64.exe',
    winExeNames: ['webstorm64.exe'],
    linuxCliNames: ['webstorm'],
    linuxDesktopFiles: ['webstorm.desktop', 'jetbrains-webstorm.desktop']
  },
  {
    id: 'idea',
    name: 'IntelliJ IDEA',
    lineArgStyle: 'jetbrains',
    macAppNames: ['IntelliJ IDEA.app', 'IntelliJ IDEA Ultimate.app', 'IntelliJ IDEA CE.app'],
    macCliNames: ['idea'],
    winExeRelPaths: [
      { envKey: 'LOCALAPPDATA', relPath: 'Programs\\IntelliJ IDEA Ultimate\\bin\\idea64.exe' },
      { envKey: 'LOCALAPPDATA', relPath: 'Programs\\IntelliJ IDEA Community Edition\\bin\\idea64.exe' },
      { envKey: 'LOCALAPPDATA', relPath: 'Programs\\IntelliJ IDEA\\bin\\idea64.exe' }
    ],
    winJetBrainsDirPrefix: 'IntelliJ IDEA',
    winJetBrainsExeName: 'idea64.exe',
    winExeNames: ['idea64.exe'],
    linuxCliNames: ['idea'],
    linuxDesktopFiles: ['idea.desktop', 'jetbrains-idea.desktop', 'jetbrains-idea-ce.desktop']
  }
];

export function normalizeOpenerPlatform(platform: NodeJS.Platform): SystemOpenerPlatform {
  if (platform === 'darwin') return 'darwin';
  if (platform === 'win32') return 'win32';
  return 'linux';
}

function defaultIsExecutableSync(target: string): boolean {
  try {
    const info = statSync(target);
    if (!info.isFile()) return false;
    if (process.platform === 'win32') return true;
    accessSync(target, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function readEnvCaseInsensitive(env: NodeJS.ProcessEnv, key: string): string | undefined {
  if (env[key]) return env[key];
  const lower = key.toLowerCase();
  for (const [k, v] of Object.entries(env)) {
    if (k.toLowerCase() === lower && v) return v;
  }
  return undefined;
}

function pathEntriesForPlatform(env: NodeJS.ProcessEnv, platform: SystemOpenerPlatform): string[] {
  const raw = readEnvCaseInsensitive(env, 'PATH') ?? '';
  const delimiter = platform === 'win32' ? ';' : ':';
  return raw
    .split(delimiter)
    .map(item => item.trim().replace(/^"+|"+$/g, ''))
    .filter(Boolean);
}

function findInPath(
  names: readonly string[],
  pathEntries: readonly string[],
  platform: SystemOpenerPlatform,
  isExecutable: (target: string) => boolean
): string | undefined {
  const join = platform === 'win32' ? win32.join : posix.join;
  for (const dir of pathEntries) {
    for (const name of names) {
      const candidate = join(dir, name);
      if (isExecutable(candidate)) return candidate;
    }
  }
  return undefined;
}

function findWinExeViaCmdShim(
  cliBasenames: readonly string[],
  parentExeNames: readonly string[],
  pathEntries: readonly string[],
  exists: (target: string) => boolean,
  isExecutable: (target: string) => boolean
): string | undefined {
  for (const dir of pathEntries) {
    for (const base of cliBasenames) {
      const cmdPath = win32.join(dir, `${base}.cmd`);
      if (!exists(cmdPath)) continue;
      // VS Code / Cursor / Trae 的 CLI 通常位于 `<InstallRoot>\bin\<code>.cmd`，其同级上层即主程序 `.exe`。
      const parentDir = win32.dirname(dir);
      for (const exeName of parentExeNames) {
        const sibling = win32.join(parentDir, exeName);
        if (isExecutable(sibling)) return sibling;
      }
    }
  }
  return undefined;
}

/**
 * 解析 Linux `.desktop` 文件里的 `Exec=` 可执行文件路径，绝不拼接 shell。
 * 忽略 `env` 包装与桌面占位符（`%U`/`%F`/`%f`/`%u`）。
 */
export function parseDesktopExecBinary(desktopContent: string): string | undefined {
  for (const rawLine of desktopContent.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#') || !line.startsWith('Exec=')) continue;
    let rest = line.slice('Exec='.length).trim();
    if (!rest) continue;
    // 跳过 `env KEY=VAL ...` 前缀
    while (rest.startsWith('env ')) {
      rest = rest.slice(4).trim();
    }
    while (/^[A-Za-z_][A-Za-z0-9_]*=/.test(rest)) {
      const spaceIdx = rest.search(/\s/);
      if (spaceIdx < 0) {
        rest = '';
        break;
      }
      rest = rest.slice(spaceIdx + 1).trim();
    }
    if (!rest) continue;
    let binary: string;
    if (rest.startsWith('"')) {
      const close = rest.indexOf('"', 1);
      if (close < 1) continue;
      binary = rest.slice(1, close);
    } else if (rest.startsWith("'")) {
      const close = rest.indexOf("'", 1);
      if (close < 1) continue;
      binary = rest.slice(1, close);
    } else {
      binary = rest.split(/\s+/)[0] ?? '';
    }
    binary = binary.trim();
    if (!binary || binary.startsWith('%')) continue;
    return binary;
  }
  return undefined;
}

function detectMacEditor(
  desc: EditorDescriptor,
  homeDir: string,
  pathEntries: readonly string[],
  exists: (target: string) => boolean,
  isExecutable: (target: string) => boolean
): DetectedOpenerRecord | undefined {
  const appDirs = [
    '/Applications',
    posix.join(homeDir, 'Applications'),
    posix.join(homeDir, 'Applications', 'JetBrains Toolbox')
  ];
  let appBundlePath: string | undefined;
  for (const dir of appDirs) {
    for (const appName of desc.macAppNames) {
      const candidate = posix.join(dir, appName);
      if (exists(candidate)) {
        appBundlePath = candidate;
        break;
      }
    }
    if (appBundlePath) break;
  }

  let executablePath: string | undefined;
  if (appBundlePath && desc.macBundledCliRelPaths?.length) {
    for (const rel of desc.macBundledCliRelPaths) {
      const candidate = posix.join(appBundlePath, rel);
      if (isExecutable(candidate)) {
        executablePath = candidate;
        break;
      }
    }
  }
  executablePath ??= findInPath(desc.macCliNames, pathEntries, 'darwin', isExecutable);

  if (!appBundlePath && !executablePath) return undefined;
  return {
    id: desc.id,
    name: desc.name,
    kind: 'editor',
    available: true,
    lineArgStyle: desc.lineArgStyle,
    ...(appBundlePath ? { appBundlePath } : {}),
    ...(executablePath ? { executablePath } : {})
  };
}

function detectWindowsEditor(
  desc: EditorDescriptor,
  env: NodeJS.ProcessEnv,
  pathEntries: readonly string[],
  exists: (target: string) => boolean,
  isExecutable: (target: string) => boolean,
  listDir: (target: string) => string[]
): DetectedOpenerRecord | undefined {
  let executablePath: string | undefined;
  for (const item of desc.winExeRelPaths) {
    const base = readEnvCaseInsensitive(env, item.envKey);
    if (!base) continue;
    const candidate = win32.join(base, item.relPath);
    if (isExecutable(candidate)) {
      executablePath = candidate;
      break;
    }
  }

  if (!executablePath && desc.winJetBrainsDirPrefix && desc.winJetBrainsExeName) {
    for (const envKey of ['ProgramFiles', 'LOCALAPPDATA'] as const) {
      const base = readEnvCaseInsensitive(env, envKey);
      if (!base) continue;
      const jbRoot = envKey === 'ProgramFiles' ? win32.join(base, 'JetBrains') : win32.join(base, 'Programs');
      if (!exists(jbRoot)) continue;
      const dirs = listDir(jbRoot)
        .filter(name => name.toLowerCase().startsWith(desc.winJetBrainsDirPrefix!.toLowerCase()))
        .sort()
        .reverse();
      for (const dirName of dirs) {
        const candidate = win32.join(jbRoot, dirName, 'bin', desc.winJetBrainsExeName);
        if (isExecutable(candidate)) {
          executablePath = candidate;
          break;
        }
      }
      if (executablePath) break;
    }
  }

  executablePath ??= findInPath(desc.winExeNames, pathEntries, 'win32', isExecutable);

  if (!executablePath && desc.winCmdToParentExe?.length) {
    executablePath = findWinExeViaCmdShim(desc.macCliNames, desc.winCmdToParentExe, pathEntries, exists, isExecutable);
  }

  if (!executablePath) return undefined;
  return {
    id: desc.id,
    name: desc.name,
    kind: 'editor',
    available: true,
    lineArgStyle: desc.lineArgStyle,
    executablePath
  };
}

function detectLinuxEditor(
  desc: EditorDescriptor,
  homeDir: string,
  pathEntries: readonly string[],
  exists: (target: string) => boolean,
  isExecutable: (target: string) => boolean,
  readFileText: (target: string) => string
): DetectedOpenerRecord | undefined {
  let executablePath = findInPath(desc.linuxCliNames, pathEntries, 'linux', isExecutable);

  if (!executablePath) {
    const desktopDirs = [
      posix.join(homeDir, '.local', 'share', 'applications'),
      '/usr/local/share/applications',
      '/usr/share/applications',
      '/var/lib/snapd/desktop/applications',
      '/var/lib/flatpak/exports/share/applications'
    ];
    for (const dir of desktopDirs) {
      for (const fileName of desc.linuxDesktopFiles) {
        const filePath = posix.join(dir, fileName);
        if (!exists(filePath)) continue;
        try {
          const content = readFileText(filePath);
          const bin = parseDesktopExecBinary(content);
          if (!bin) continue;
          if (bin.startsWith('/')) {
            if (isExecutable(bin)) {
              executablePath = bin;
              break;
            }
          } else {
            const resolved = findInPath([bin], pathEntries, 'linux', isExecutable);
            if (resolved) {
              executablePath = resolved;
              break;
            }
          }
        } catch {
          // 忽略不可读的 .desktop 文件。
        }
      }
      if (executablePath) break;
    }
  }

  if (!executablePath) return undefined;
  return {
    id: desc.id,
    name: desc.name,
    kind: 'editor',
    available: true,
    lineArgStyle: desc.lineArgStyle,
    executablePath
  };
}

function buildFileManagerRecord(
  platform: SystemOpenerPlatform,
  pathEntries: readonly string[],
  isExecutable: (target: string) => boolean
): DetectedOpenerRecord {
  if (platform === 'darwin') {
    return {
      id: 'finder',
      name: 'Finder',
      kind: 'file_manager',
      available: true,
      executablePath: '/usr/bin/open'
    };
  }
  if (platform === 'win32') {
    return {
      id: 'explorer',
      name: 'File Explorer',
      kind: 'file_manager',
      available: true,
      executablePath: 'explorer.exe'
    };
  }
  const xdgOpen = findInPath(['xdg-open'], pathEntries, 'linux', isExecutable) ?? 'xdg-open';
  return {
    id: 'file_manager',
    name: 'File Manager',
    kind: 'file_manager',
    available: true,
    executablePath: xdgOpen
  };
}

export function detectSystemOpenerRecords(deps: SystemOpenerDeps = {}): {
  platform: SystemOpenerPlatform;
  records: DetectedOpenerRecord[];
  defaultAppId: string;
} {
  const platform = normalizeOpenerPlatform(deps.platform ?? process.platform);
  const env = deps.env ?? process.env;
  const homeDir = deps.homeDir ?? homedir();
  const exists = deps.existsSync ?? existsSync;
  const isExecutable = deps.isExecutableSync ?? defaultIsExecutableSync;
  const listDir = deps.readdirSync ?? ((dir: string) => {
    try { return readdirSync(dir); }
    catch { return []; }
  });
  const readFileText = deps.readFileSync ?? ((target: string) => readFileSync(target, 'utf8'));
  const pathEntries = pathEntriesForPlatform(env, platform);

  const records: DetectedOpenerRecord[] = [];
  for (const desc of EDITOR_DESCRIPTORS) {
    const found = platform === 'darwin'
      ? detectMacEditor(desc, homeDir, pathEntries, exists, isExecutable)
      : platform === 'win32'
        ? detectWindowsEditor(desc, env, pathEntries, exists, isExecutable, listDir)
        : detectLinuxEditor(desc, homeDir, pathEntries, exists, isExecutable, readFileText);
    if (found) records.push(found);
  }

  const fileManager = buildFileManagerRecord(platform, pathEntries, isExecutable);
  records.push(fileManager);

  return {
    platform,
    records,
    defaultAppId: records[0]!.id
  };
}

function parseHashAnchor(hash: string): { line?: number; endLine?: number; column?: number } {
  const trimmed = hash.trim();
  if (!trimmed) return {};
  const match = /^#L?(\d+)(?:C(\d+))?(?:-L?(\d+))?$/i.exec(trimmed);
  if (!match) return {};
  const line = Number(match[1]);
  const column = match[2] ? Number(match[2]) : undefined;
  const endLine = match[3] ? Number(match[3]) : undefined;
  if (!Number.isInteger(line) || line < 1) return {};
  return {
    line,
    ...(column !== undefined && Number.isInteger(column) && column >= 1 ? { column } : {}),
    ...(endLine !== undefined && Number.isInteger(endLine) && endLine >= line ? { endLine } : {})
  };
}

function isWindowsDrivePath(value: string): boolean {
  return /^[a-zA-Z]:[\\/]/.test(value);
}

function isUncPath(value: string): boolean {
  return /^\\\\[^\\]+\\[^\\]+/.test(value);
}

const UNSUPPORTED_URL_SCHEME_RE = /^(?:(?!file:)[a-zA-Z][a-zA-Z\d+.-]*:\/\/|(?:mailto|javascript|data|blob|vbscript|tel|about):)/i;

function matchColonLineSuffix(input: string): { prefix: string; line: number; column?: number; endLine?: number } | undefined {
  const colMatch = /^(.*[^\\/]):(\d+):(\d+)$/.exec(input);
  if (colMatch) {
    const prefix = colMatch[1]!;
    if (/^[a-zA-Z]$/.test(prefix)) return undefined;
    const line = Number(colMatch[2]);
    const column = Number(colMatch[3]);
    if (Number.isInteger(line) && line >= 1 && Number.isInteger(column) && column >= 1) {
      return { prefix, line, column };
    }
    return undefined;
  }
  const rangeMatch = /^(.*[^\\/]):(\d+)-(\d+)$/.exec(input);
  if (rangeMatch) {
    const prefix = rangeMatch[1]!;
    if (/^[a-zA-Z]$/.test(prefix)) return undefined;
    const line = Number(rangeMatch[2]);
    const endLine = Number(rangeMatch[3]);
    if (Number.isInteger(line) && line >= 1) {
      return { prefix, line, ...(Number.isInteger(endLine) && endLine >= line ? { endLine } : {}) };
    }
    return undefined;
  }
  const lineMatch = /^(.*[^\\/]):(\d+)$/.exec(input);
  if (lineMatch) {
    const prefix = lineMatch[1]!;
    if (/^[a-zA-Z]$/.test(prefix)) return undefined;
    const line = Number(lineMatch[2]);
    if (Number.isInteger(line) && line >= 1) {
      return { prefix, line };
    }
  }
  return undefined;
}

/**
 * 解析并规范化目标路径（含 file:// 百分号解码、行号锚点拆分、`~` 展开与相对路径拼接）。
 * 严禁包含 NUL/控制字符或非 file: 的 URL scheme。
 */
export function parseAndResolveOpenPath(
  rawInput: string,
  options: {
    cwd?: string;
    homeDir?: string;
    platform?: NodeJS.Platform;
    line?: number;
    column?: number;
    existsSync?: (target: string) => boolean;
  } = {}
): ParsedOpenPath {
  if (typeof rawInput !== 'string') {
    throw new RuntimeError('INVALID_PATH', '路径参数不能为空', 400);
  }
  const trimmed = rawInput.trim();
  if (!trimmed || /[\x00-\x1f\x7f]/.test(trimmed)) {
    throw new RuntimeError('INVALID_PATH', '路径不合法或包含非法控制字符', 400);
  }

  const platform = normalizeOpenerPlatform(options.platform ?? process.platform);
  const pathApi = platform === 'win32' ? win32 : posix;
  const homeDir = options.homeDir ?? homedir();

  let working = trimmed;
  let hash = '';

  if (/^file:/i.test(working)) {
    let url: URL;
    try {
      url = new URL(working);
    } catch {
      throw new RuntimeError('INVALID_PATH', '无法解析 file:// 路径', 400);
    }
    if (url.protocol !== 'file:' || (url.hostname && url.hostname.toLowerCase() !== 'localhost')) {
      throw new RuntimeError('INVALID_PATH', '仅支持本机 file:// 路径', 400);
    }
    try {
      working = decodeURIComponent(url.pathname);
    } catch {
      throw new RuntimeError('INVALID_PATH', '路径百分号编码不合法', 400);
    }
    hash = url.hash;
    // Windows 下 `file:///C:/Users/...` 的 pathname 开头多一个 `/`
    if (platform === 'win32' && /^\/[a-zA-Z]:[\\/]/.test(working)) {
      working = working.slice(1);
    }
  } else {
    if (!isWindowsDrivePath(working) && UNSUPPORTED_URL_SCHEME_RE.test(working)) {
      throw new RuntimeError('INVALID_PATH', '仅支持本地文件或目录路径', 400);
    }
    const hashIdx = working.indexOf('#');
    if (hashIdx >= 0) {
      const candidateHash = working.slice(hashIdx);
      const parsedHash = parseHashAnchor(candidateHash);
      if (parsedHash.line !== undefined) {
        hash = candidateHash;
        working = working.slice(0, hashIdx);
      }
    }
  }

  let { line, column, endLine } = parseHashAnchor(hash);

  // 剥离尾部 `:12:3` / `:12-20` / `:12`（保留 Windows 盘符 `C:`，且若原路径确实存在则不误剥）。
  const resolveWithBase = (candidate: string): string => {
    let expanded = candidate;
    if (expanded === '~') {
      expanded = homeDir;
    } else if (expanded.startsWith('~/') || expanded.startsWith('~\\')) {
      expanded = pathApi.join(homeDir, expanded.slice(2));
    }
    const isAbs = platform === 'win32'
      ? (isWindowsDrivePath(expanded) || isUncPath(expanded))
      : expanded.startsWith('/');
    if (isAbs) {
      return pathApi.resolve(expanded);
    }
    const cwd = options.cwd?.trim();
    if (!cwd) {
      throw new RuntimeError('INVALID_PATH', '相对路径需要提供会话工作目录（cwd）', 400);
    }
    if (/[\x00-\x1f\x7f]/.test(cwd)) {
      throw new RuntimeError('INVALID_PATH', '工作目录路径不合法', 400);
    }
    const expandedCwd = cwd === '~'
      ? homeDir
      : (cwd.startsWith('~/') || cwd.startsWith('~\\'))
        ? pathApi.join(homeDir, cwd.slice(2))
        : cwd;
    return pathApi.resolve(expandedCwd, expanded);
  };

  const colonSuffix = matchColonLineSuffix(working);
  if (colonSuffix) {
    let rawExists = false;
    if (options.existsSync) {
      try {
        rawExists = options.existsSync(resolveWithBase(working));
      } catch {
        rawExists = false;
      }
    }
    if (!rawExists) {
      line ??= colonSuffix.line;
      if (colonSuffix.column !== undefined) column ??= colonSuffix.column;
      if (colonSuffix.endLine !== undefined) endLine ??= colonSuffix.endLine;
      working = colonSuffix.prefix;
    }
  }

  if (!working || /[\x00-\x1f\x7f]/.test(working)) {
    throw new RuntimeError('INVALID_PATH', '解析后的路径无效', 400);
  }

  const resolved = resolveWithBase(working);

  if (options.line !== undefined) {
    if (!Number.isInteger(options.line) || options.line < 1) {
      throw new RuntimeError('INVALID_PATH', '行号必须为正整数', 400);
    }
    line = options.line;
  }
  if (options.column !== undefined) {
    if (!Number.isInteger(options.column) || options.column < 1) {
      throw new RuntimeError('INVALID_PATH', '列号必须为正整数', 400);
    }
    column = options.column;
  }

  return {
    path: resolved,
    ...(line !== undefined ? { line } : {}),
    ...(column !== undefined ? { column } : {}),
    ...(endLine !== undefined ? { endLine } : {})
  };
}

/**
 * 构造跨平台安全拉起 argv（全数组传参，零 shell 拼接）。
 */
export function buildOpenLaunchCommand(params: {
  platform: SystemOpenerPlatform;
  opener: DetectedOpenerRecord;
  resolvedPath: string;
  targetKind: 'file' | 'directory';
  mode: SystemOpenMode;
  line?: number;
  column?: number;
}): LaunchCommand {
  const { platform, opener, resolvedPath, targetKind, mode, line, column } = params;

  if (opener.kind === 'file_manager') {
    if (platform === 'darwin') {
      return {
        command: opener.executablePath ?? '/usr/bin/open',
        args: mode === 'reveal' && targetKind === 'file' ? ['-R', resolvedPath] : [resolvedPath]
      };
    }
    if (platform === 'win32') {
      const winPath = win32.normalize(resolvedPath);
      return {
        command: opener.executablePath ?? 'explorer.exe',
        args: mode === 'reveal' && targetKind === 'file' ? [`/select,${winPath}`] : [winPath]
      };
    }
    // Linux: reveal 文件时打开所在目录；目录或普通打开直接交给 xdg-open
    const linuxTarget = mode === 'reveal' && targetKind === 'file' ? posix.dirname(resolvedPath) : resolvedPath;
    return {
      command: opener.executablePath ?? 'xdg-open',
      args: [linuxTarget]
    };
  }

  const wantsLineJump = targetKind === 'file' && line !== undefined;
  const targetForArgs = platform === 'win32' ? win32.normalize(resolvedPath) : resolvedPath;
  const lineTarget = wantsLineJump
    ? (column !== undefined ? `${targetForArgs}:${line}:${column}` : `${targetForArgs}:${line}`)
    : targetForArgs;

  const buildCliArgs = (): string[] => {
    if (!wantsLineJump) return [targetForArgs];
    if (opener.lineArgStyle === 'zed') return [lineTarget];
    if (opener.lineArgStyle === 'jetbrains') return ['--line', String(line), targetForArgs];
    return ['--goto', lineTarget];
  };

  if (platform === 'darwin') {
    // 带行号跳转且有 CLI 时走 CLI 以精准落行；否则优先走 `open -a <App.app> <path>`，原生拉起且不阻塞。
    if (wantsLineJump && opener.executablePath) {
      return { command: opener.executablePath, args: buildCliArgs() };
    }
    if (opener.appBundlePath) {
      return { command: '/usr/bin/open', args: ['-a', opener.appBundlePath, resolvedPath] };
    }
    if (opener.executablePath) {
      return { command: opener.executablePath, args: buildCliArgs() };
    }
    throw new RuntimeError('OPENER_UNAVAILABLE', `客户端 ${opener.name} 当前不可用`, 404);
  }

  if (!opener.executablePath) {
    throw new RuntimeError('OPENER_UNAVAILABLE', `客户端 ${opener.name} 当前不可用`, 404);
  }
  return { command: opener.executablePath, args: buildCliArgs() };
}

/**
 * 以 detached + unref 安全拉起桌面程序，禁用 shell 拼接，并捕获 spawn 启动错误避免未处理异常。
 */
export function launchDetachedCommand(spec: LaunchCommand): Promise<void> {
  return new Promise<void>((resolveLaunch, rejectLaunch) => {
    let settled = false;
    const finish = (err?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) rejectLaunch(err);
      else resolveLaunch();
    };

    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(spec.command, spec.args, {
        detached: true,
        stdio: 'ignore',
        shell: false,
        windowsHide: true
      });
    } catch (error) {
      finish(error instanceof Error ? error : new Error(String(error)));
      return;
    }

    const timer = setTimeout(() => {
      try { child.unref(); } catch { /* ignore */ }
      finish();
    }, SPAWN_CONFIRM_TIMEOUT_MS);

    child.once('error', error => {
      finish(error);
    });
    child.once('spawn', () => {
      try { child.unref(); } catch { /* ignore */ }
      finish();
    });
  });
}

export function createSystemOpenerService(deps: SystemOpenerDeps = {}): SystemOpenerService {
  const now = deps.now ?? Date.now;
  const cacheTtlMs = Math.max(0, deps.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS);
  const statPath = deps.statPath ?? (async (target: string) => stat(target));
  const launch = deps.launch ?? launchDetachedCommand;

  let cache: {
    at: number;
    platform: SystemOpenerPlatform;
    records: DetectedOpenerRecord[];
    defaultAppId: string;
  } | undefined;

  const getCached = (refresh = false) => {
    const timestamp = now();
    if (!refresh && cache && cacheTtlMs > 0 && timestamp - cache.at < cacheTtlMs) {
      return cache;
    }
    const detected = detectSystemOpenerRecords(deps);
    cache = { at: timestamp, ...detected };
    return cache;
  };

  return {
    getOpeners(options = {}): SystemOpenersResponse {
      const detected = getCached(Boolean(options.refresh));
      return {
        platform: detected.platform,
        apps: detected.records.map(({ id, name, kind, available }) => ({ id, name, kind, available })),
        defaultAppId: detected.defaultAppId
      };
    },

    async openPath(request: OpenPathRequest): Promise<OpenPathResponse> {
      const mode: SystemOpenMode = request.mode === 'reveal' ? 'reveal' : 'open';
      const parsed = parseAndResolveOpenPath(request.path, {
        cwd: request.cwd,
        homeDir: deps.homeDir,
        platform: deps.platform,
        line: request.line,
        column: request.column,
        existsSync: deps.existsSync ?? existsSync
      });

      let info: { isDirectory(): boolean };
      try {
        info = await statPath(parsed.path);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException)?.code;
        if (code === 'ENOENT' || code === 'ENOTDIR') {
          throw new RuntimeError('PATH_NOT_FOUND', `目标路径不存在：${parsed.path}`, 404);
        }
        if (code === 'EACCES' || code === 'EPERM') {
          throw new RuntimeError('PATH_ACCESS_DENIED', `无权访问目标路径：${parsed.path}`, 403);
        }
        throw new RuntimeError('PATH_CHECK_FAILED', error instanceof Error ? error.message : String(error), 500);
      }

      const targetKind: 'file' | 'directory' = info.isDirectory() ? 'directory' : 'file';
      let detected = getCached(false);

      let chosen: DetectedOpenerRecord | undefined;
      const requestedId = request.appId?.trim();
      if (requestedId) {
        chosen = detected.records.find(item => item.id === requestedId && item.available);
        if (!chosen) {
          // 缓存未命中时顺手刷一次，防止用户刚装完 IDE 命中旧缓存。
          detected = getCached(true);
          chosen = detected.records.find(item => item.id === requestedId && item.available);
        }
        if (!chosen) {
          throw new RuntimeError('OPENER_UNAVAILABLE', `未检测到可用客户端：${requestedId}`, 404);
        }
      } else if (mode === 'reveal') {
        chosen = detected.records.find(item => item.kind === 'file_manager') ?? detected.records.at(-1);
      } else {
        chosen = detected.records.find(item => item.id === detected.defaultAppId) ?? detected.records[0];
      }

      if (!chosen) {
        throw new RuntimeError('OPENER_UNAVAILABLE', '未找到可用的本地打开程序', 404);
      }

      const launchSpec = buildOpenLaunchCommand({
        platform: detected.platform,
        opener: chosen,
        resolvedPath: parsed.path,
        targetKind,
        mode,
        line: parsed.line,
        column: parsed.column
      });

      try {
        await launch(launchSpec);
      } catch (error) {
        if (error instanceof RuntimeError) throw error;
        throw new RuntimeError(
          'OPEN_PATH_FAILED',
          `无法使用 ${chosen.name} 打开路径：${error instanceof Error ? error.message : String(error)}`,
          500
        );
      }

      return {
        ok: true,
        appId: chosen.id,
        appName: chosen.name,
        resolvedPath: parsed.path,
        targetKind,
        mode
      };
    }
  };
}
