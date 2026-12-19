import { parseFileLink } from './file-preview-link';

export interface TimelinePathTarget {
  /** 传给后端 `/api/system/open-path` 的路径（已去掉行号锚点）。 */
  path: string;
  /** 可选 1-based 行号。 */
  line?: number;
  /** 可选 1-based 列号。 */
  column?: number;
  /** 可选结束行号。 */
  endLine?: number;
  /** 启发式判定是否为目录（用于菜单文案「在 Finder 中打开」vs「在 Finder 中显示」）。 */
  isDirectory: boolean;
  /** 命中来源。 */
  source: 'explicit' | 'inline-code' | 'text';
}

const KNOWN_WORKSPACE_ROOT_DIRS = new Set([
  'apps', 'packages', 'src', 'lib', 'docs', 'doc', 'tests', 'test', 'scripts', 'config', 'public',
  'assets', 'components', 'pages', 'server', 'client', 'web', 'dist', 'build', 'bin', 'cmd', 'pkg',
  'internal', 'crates', 'modules', 'plugins', 'skills', 'patches', 'tools', 'utils', 'hooks', 'store',
  'styles', 'types', 'views', 'routes', 'api', 'db', 'migrations', 'fixtures', 'mocks', 'e2e',
  'examples', 'demo', 'templates', 'resources', 'static', 'vendor', 'third_party',
  '.github', '.vscode', '.agentdock', '.agents', '.claude', '.codex', '.cursor', '.gemini', '.trae'
]);

const KNOWN_EXTENSIONLESS_FILES = new Set([
  'dockerfile', 'makefile', 'license', 'readme', 'changelog', 'procfile', 'gemfile', 'rakefile',
  'vagrantfile', 'codeowners', 'cmakelists', 'brewfile', 'justfile', 'podfile', 'fastfile'
]);

const KNOWN_HIDDEN_FILES = new Set([
  '.gitignore', '.dockerignore', '.editorconfig', '.npmrc', '.nvmrc', '.node-version', '.python-version',
  '.prettierrc', '.eslintrc', '.env', '.env.example', '.env.local', '.env.development', '.env.production',
  '.coderabbit.yaml', '.mailmap', '.gitattributes', '.gitmodules'
]);

const KNOWN_FILE_EXTENSIONS = new Set([
  '.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs', '.json', '.jsonl', '.md', '.markdown',
  '.css', '.scss', '.sass', '.less', '.html', '.htm', '.xml', '.svg', '.yaml', '.yml', '.toml', '.ini',
  '.conf', '.cfg', '.py', '.rb', '.go', '.rs', '.java', '.kt', '.kts', '.swift', '.c', '.h', '.cc', '.cpp',
  '.hpp', '.m', '.mm', '.cs', '.php', '.sh', '.bash', '.zsh', '.fish', '.ps1', '.bat', '.cmd', '.sql',
  '.graphql', '.gql', '.proto', '.thrift', '.vue', '.svelte', '.astro', '.txt', '.csv', '.tsv', '.pdf',
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.avif', '.ico', '.mp4', '.webm', '.mov', '.m4v',
  '.mp3', '.wav', '.m4a', '.ogg', '.flac', '.zip', '.tar', '.gz', '.tgz', '.lock', '.diff', '.patch',
  '.log', '.tex', '.bib', '.plist', '.xcconfig', '.gradle', '.cmake', '.dockerfile', '.env', '.example',
  '.db', '.sqlite', '.sqlite3', '.wasm', '.d.ts', '.map', '.mdx', '.rst'
]);

const KNOWN_MIME_PREFIXES = new Set([
  'application', 'text', 'image', 'audio', 'video', 'font', 'multipart', 'model', 'message'
]);

const JS_IDENTIFIER_PREFIXES = new Set([
  'console', 'process', 'window', 'document', 'navigator', 'location', 'history', 'localstorage',
  'sessionstorage', 'math', 'object', 'array', 'string', 'number', 'boolean', 'promise', 'json',
  'error', 'date', 'regexp', 'symbol', 'map', 'set', 'reflect', 'proxy', 'buffer', 'globalthis',
  'module', 'import', 'this', 'self', 'event', 'e', 'err', 'res', 'req', 'ctx', 'app', 'react'
]);

const DOMAIN_TLD_RE = /\.(?:com|org|net|io|cn|dev|ai|app|gov|edu|co|me|xyz|tv|gg|uk|sg|jp|de|fr|info|biz)$/i;
const WINDOWS_DRIVE_RE = /^[a-zA-Z]:[\\/]/;
const WINDOWS_UNC_RE = /^\\\\[^\\/\s]+\\[^\\/\s]+/;
const NON_FILE_SCHEME_RE = /^(?:(?!file:)[a-zA-Z][a-zA-Z\d+.-]*:\/\/|(?:mailto|javascript|data|blob|vbscript|tel|about):)/i;
const DATE_OR_FRACTION_RE = /^\d+(?:\/\d+)+$/;
const REGEX_META_RE = /[\^$*?|]/;
const SHELL_COMMAND_SYNTAX_RE = /(?:&&|\|\||[|;]|\s--?[a-zA-Z0-9])/;
const LEADING_WRAP_RE = /^[`'"(<[{「『（【《]+/;
const TRAILING_WRAP_RE = /[`'")\]>}」』）】》，。；：！？,;!?]+$/;

function trimCandidateToken(raw: string): string {
  let value = raw.trim();
  if (!value) return '';
  // 去掉成对包裹符与常见中英文标点，但保留开头的 `.` / `/` / `~` 与结尾的 `/`（目录）
  for (let i = 0; i < 3; i++) {
    const before = value;
    value = value.replace(LEADING_WRAP_RE, '').replace(TRAILING_WRAP_RE, '');
    // 去掉句尾孤立句点（如 `看 apps/web/src/App.tsx.`），但不破坏 `.` / `..` / `./`
    if (value.length > 2 && value.endsWith('.') && !value.endsWith('..') && !value.endsWith('/.')) {
      value = value.slice(0, -1);
    }
    // 去掉句尾孤立冒号（如 `目录 apps/web:`）
    if (value.length > 2 && value.endsWith(':') && !WINDOWS_DRIVE_RE.test(`${value}\\`)) {
      value = value.slice(0, -1);
    }
    if (value === before) break;
  }
  return value.trim();
}

function fileExtensionOf(segment: string): string | undefined {
  const lower = segment.toLowerCase();
  if (lower.endsWith('.d.ts')) return '.d.ts';
  const dot = lower.lastIndexOf('.');
  if (dot <= 0 || dot === lower.length - 1) return undefined;
  return lower.slice(dot);
}

/**
 * 启发式判断路径更像目录还是文件（后端 open-path 仍会以真实 fs.stat 为准）。
 */
export function inferIsLikelyDirectory(rawPath: string, explicitKind?: 'file' | 'directory'): boolean {
  if (explicitKind === 'directory') return true;
  if (explicitKind === 'file') return false;
  const trimmed = rawPath.trim();
  if (!trimmed) return false;
  if (trimmed === '~' || trimmed === '.' || trimmed === '..' || trimmed === '/' || /^[a-zA-Z]:[\\/]?$/.test(trimmed)) {
    return true;
  }
  if (trimmed.endsWith('/') || trimmed.endsWith('\\')) return true;
  const normalized = trimmed.replace(/\\/g, '/').replace(/\/+$/, '');
  const base = normalized.split('/').at(-1) ?? '';
  if (!base) return true;
  const lower = base.toLowerCase();
  if (KNOWN_EXTENSIONLESS_FILES.has(lower) || KNOWN_HIDDEN_FILES.has(lower)) return false;
  if (base.startsWith('.') && base.indexOf('.', 1) < 0) return true;
  const ext = fileExtensionOf(base);
  if (ext && (KNOWN_FILE_EXTENSIONS.has(ext) || /^\.[a-z0-9]{1,8}$/i.test(ext))) {
    // macOS `.app` bundle 在视觉和语义上按目录/应用包处理时无妨，但按文件 reveal 更符合预期
    return false;
  }
  return true;
}

function splitHashAndColonAnchors(input: string): {
  path: string;
  line?: number;
  column?: number;
  endLine?: number;
} {
  let path = input;
  let line: number | undefined;
  let column: number | undefined;
  let endLine: number | undefined;

  const hashIdx = path.indexOf('#');
  if (hashIdx >= 0) {
    const hash = path.slice(hashIdx);
    const hashMatch = /^#L?(\d+)(?:C(\d+))?(?:-L?(\d+))?$/i.exec(hash);
    if (hashMatch) {
      const parsedLine = Number(hashMatch[1]);
      const parsedCol = hashMatch[2] ? Number(hashMatch[2]) : undefined;
      const parsedEnd = hashMatch[3] ? Number(hashMatch[3]) : undefined;
      if (Number.isInteger(parsedLine) && parsedLine >= 1) {
        line = parsedLine;
        if (parsedCol && Number.isInteger(parsedCol) && parsedCol >= 1) column = parsedCol;
        if (parsedEnd && Number.isInteger(parsedEnd) && parsedEnd >= parsedLine) endLine = parsedEnd;
        path = path.slice(0, hashIdx);
      }
    }
  }

  const colMatch = /^(.*[^\\/]):(\d+):(\d+)$/.exec(path);
  const rangeMatch = !colMatch ? /^(.*[^\\/]):(\d+)-(\d+)$/.exec(path) : null;
  const lineMatch = !colMatch && !rangeMatch ? /^(.*[^\\/]):(\d+)$/.exec(path) : null;
  if (colMatch && !/^[a-zA-Z]$/.test(colMatch[1]!)) {
    const parsedLine = Number(colMatch[2]);
    const parsedCol = Number(colMatch[3]);
    if (Number.isInteger(parsedLine) && parsedLine >= 1 && Number.isInteger(parsedCol) && parsedCol >= 1) {
      line ??= parsedLine;
      column ??= parsedCol;
      path = colMatch[1]!;
    }
  } else if (rangeMatch && !/^[a-zA-Z]$/.test(rangeMatch[1]!)) {
    const parsedLine = Number(rangeMatch[2]);
    const parsedEnd = Number(rangeMatch[3]);
    if (Number.isInteger(parsedLine) && parsedLine >= 1) {
      line ??= parsedLine;
      if (Number.isInteger(parsedEnd) && parsedEnd >= parsedLine) endLine ??= parsedEnd;
      path = rangeMatch[1]!;
    }
  } else if (lineMatch && !/^[a-zA-Z]$/.test(lineMatch[1]!)) {
    const parsedLine = Number(lineMatch[2]);
    if (Number.isInteger(parsedLine) && parsedLine >= 1) {
      line ??= parsedLine;
      path = lineMatch[1]!;
    }
  }

  return {
    path,
    ...(line !== undefined ? { line } : {}),
    ...(column !== undefined ? { column } : {}),
    ...(endLine !== undefined ? { endLine } : {})
  };
}

/**
 * 解析并校验对话流中的候选文件/目录路径，严格过滤普通正文斜杠词组、URL、日期、MIME、npm 包名与 JS 表达式。
 */
export function parseTimelineCandidatePath(
  raw: string,
  options: {
    allowSingleSegment?: boolean;
    source?: TimelinePathTarget['source'];
    explicitKind?: 'file' | 'directory';
  } = {}
): TimelinePathTarget | undefined {
  const source = options.source ?? (options.allowSingleSegment ? 'inline-code' : 'text');
  const cleaned = trimCandidateToken(raw);
  if (!cleaned || cleaned.length > 512 || /[\x00-\x1f\x7f\r\n]/.test(cleaned)) return undefined;

  if (/^file:/i.test(cleaned)) {
    const parsed = parseFileLink(cleaned);
    if (!parsed) return undefined;
    const normalizedPath = /^\/[a-zA-Z]:[\\/]/.test(parsed.path) ? parsed.path.slice(1) : parsed.path;
    return {
      path: normalizedPath,
      ...(parsed.startLine !== undefined ? { line: parsed.startLine } : {}),
      ...(parsed.column !== undefined ? { column: parsed.column } : {}),
      ...(parsed.endLine !== undefined ? { endLine: parsed.endLine } : {}),
      isDirectory: inferIsLikelyDirectory(normalizedPath, options.explicitKind),
      source
    };
  }

  // 排除非 file: 协议（http/https/mailto/ssh/data 等）与 git@ 远端地址，保留 Windows 盘符 `C:\`
  if (!WINDOWS_DRIVE_RE.test(cleaned) && (NON_FILE_SCHEME_RE.test(cleaned) || /^git@/i.test(cleaned))) {
    return undefined;
  }

  const { path: rawPath, line, column, endLine } = splitHashAndColonAnchors(cleaned);
  const path = /^\/[a-zA-Z]:[\\/]/.test(rawPath) ? rawPath.slice(1) : rawPath;
  if (!path || path.includes('://')) return undefined;
  if (source !== 'explicit' && (REGEX_META_RE.test(path) || SHELL_COMMAND_SYNTAX_RE.test(path))) return undefined;
  if (path.startsWith('/api/') || path.startsWith('/sessions/')) return undefined;
  if (path.startsWith('//') && !WINDOWS_UNC_RE.test(path)) return undefined;

  // 1) Home 路径（`~/...` / `~\...`；单独 `~` 仅在显式标注或行内代码中接受）
  if (path === '~') {
    if (source === 'text') return undefined;
    return { path, isDirectory: true, source };
  }
  if (path.startsWith('~/') || path.startsWith('~\\')) {
    return {
      path,
      ...(line !== undefined ? { line } : {}),
      ...(column !== undefined ? { column } : {}),
      ...(endLine !== undefined ? { endLine } : {}),
      isDirectory: inferIsLikelyDirectory(path, options.explicitKind),
      source
    };
  }

  // 2) Windows 绝对路径 / UNC 路径
  if (WINDOWS_DRIVE_RE.test(path) || WINDOWS_UNC_RE.test(path)) {
    return {
      path,
      ...(line !== undefined ? { line } : {}),
      ...(column !== undefined ? { column } : {}),
      ...(endLine !== undefined ? { endLine } : {}),
      isDirectory: inferIsLikelyDirectory(path, options.explicitKind),
      source
    };
  }

  // 3) POSIX 绝对路径（排除单段 `/plan` 斜杠命令，除非以 `/` 结尾或带文件扩展名）
  if (path.startsWith('/')) {
    if (path === '/') return undefined;
    if (source !== 'explicit' && /\s(?:-|[/.~])/.test(path)) return undefined;
    const segments = path.split('/').filter(Boolean);
    if (!segments.length) return undefined;
    const last = segments.at(-1)!;
    const hasExt = Boolean(fileExtensionOf(last));
    if (segments.length === 1 && !path.endsWith('/') && !hasExt && source !== 'explicit') {
      return undefined;
    }
    return {
      path,
      ...(line !== undefined ? { line } : {}),
      ...(column !== undefined ? { column } : {}),
      ...(endLine !== undefined ? { endLine } : {}),
      isDirectory: inferIsLikelyDirectory(path, options.explicitKind),
      source
    };
  }

  // 4) 显式相对路径 `./...` 或 `../...`
  if (path.startsWith('./') || path.startsWith('../') || path.startsWith('.\\') || path.startsWith('..\\')) {
    if (source !== 'explicit' && (/\s(?:-|[/.~])/.test(path) || (/\s/.test(path) && source === 'text'))) return undefined;
    return {
      path,
      ...(line !== undefined ? { line } : {}),
      ...(column !== undefined ? { column } : {}),
      ...(endLine !== undefined ? { endLine } : {}),
      isDirectory: inferIsLikelyDirectory(path, options.explicitKind),
      source
    };
  }

  // 5) 多段相对路径（如 `apps/server/src/app.ts`、`packages/shared`、`docs/guide.md`）
  if (path.includes('/') || path.includes('\\')) {
    const normalized = path.replace(/\\/g, '/');
    if (normalized.startsWith('@') && source !== 'explicit') return undefined;
    if (DATE_OR_FRACTION_RE.test(normalized)) return undefined;
    if (/\s/.test(normalized) && source === 'text') return undefined;

    const segments = normalized.split('/').filter(Boolean);
    if (segments.length < 2) {
      if (normalized.endsWith('/') && segments.length === 1 && KNOWN_WORKSPACE_ROOT_DIRS.has(segments[0]!.toLowerCase())) {
        return {
          path,
          isDirectory: true,
          source
        };
      }
      return undefined;
    }

    const first = segments[0]!;
    const last = segments.at(-1)!;
    // 拦截形如 `cat apps/server/src/app.ts`、`git diff packages/shared`、`FOO=1/bar` 的命令片段
    if (source !== 'explicit' && (/\s/.test(first) || first.includes('='))) return undefined;
    if (DOMAIN_TLD_RE.test(first) || /^localhost(?::\d+)?$/i.test(first)) return undefined;
    if (segments.length === 2 && KNOWN_MIME_PREFIXES.has(first.toLowerCase()) && !fileExtensionOf(last) && !normalized.endsWith('/')) {
      return undefined;
    }

    const hasKnownExt = Boolean(fileExtensionOf(last) && KNOWN_FILE_EXTENSIONS.has(fileExtensionOf(last)!));
    const hasExtensionlessFile = KNOWN_EXTENSIONLESS_FILES.has(last.toLowerCase()) || KNOWN_HIDDEN_FILES.has(last.toLowerCase());
    const hasTrailingSlash = normalized.endsWith('/');

    if (segments.length === 2 && !hasKnownExt && !hasExtensionlessFile && !hasTrailingSlash && source !== 'explicit') {
      // 对两段无后缀路径（如 `packages/shared` vs `macOS/Windows`）做白名单收敛，避免误拦普通斜杠词组。
      const isKnownRoot = KNOWN_WORKSPACE_ROOT_DIRS.has(first.toLowerCase()) || first.startsWith('.');
      const looksLikePathPart = /^[A-Za-z0-9._-]+$/.test(last) && !(last === last.toUpperCase() && /[A-Z]{2,}/.test(last));
      if (!isKnownRoot || !looksLikePathPart) return undefined;
    }

    return {
      path,
      ...(line !== undefined ? { line } : {}),
      ...(column !== undefined ? { column } : {}),
      ...(endLine !== undefined ? { endLine } : {}),
      isDirectory: inferIsLikelyDirectory(path, options.explicitKind),
      source
    };
  }

  // 6) 单段文件名（仅限行内代码 `package.json`、`SessionPane.tsx`、`Dockerfile` 或显式标注）
  if (options.allowSingleSegment || source === 'explicit') {
    if (/\s/.test(path) && source !== 'explicit') return undefined;
    const lower = path.toLowerCase();
    if (KNOWN_EXTENSIONLESS_FILES.has(lower) || KNOWN_HIDDEN_FILES.has(lower)) {
      return {
        path,
        ...(line !== undefined ? { line } : {}),
        ...(column !== undefined ? { column } : {}),
        ...(endLine !== undefined ? { endLine } : {}),
        isDirectory: false,
        source
      };
    }
    const ext = fileExtensionOf(path);
    if (ext && KNOWN_FILE_EXTENSIONS.has(ext)) {
      const stem = lower.slice(0, lower.length - ext.length);
      if (JS_IDENTIFIER_PREFIXES.has(stem)) return undefined;
      return {
        path,
        ...(line !== undefined ? { line } : {}),
        ...(column !== undefined ? { column } : {}),
        ...(endLine !== undefined ? { endLine } : {}),
        isDirectory: false,
        source
      };
    }
  }

  return undefined;
}

const TOKEN_BOUNDARY_RE = /[\s"'`<>()[\]{}「」『』（）【】《》，。；：！？,;!?]/;

/**
 * 从普通文本与光标字符偏移处提取命中的文件/目录路径。
 */
export function extractPathAtOffset(text: string, offset: number): TimelinePathTarget | undefined {
  if (!text || offset < 0 || offset > text.length) return undefined;

  // 若光标正好落在引号内（支持含空格的绝对路径，如 `"/Users/codeax/My Docs/a.ts"`），优先尝试引号片段
  for (const quote of ['"', "'", '`'] as const) {
    const leftQuote = text.lastIndexOf(quote, Math.max(0, offset - 1));
    const rightQuote = text.indexOf(quote, offset);
    if (leftQuote >= 0 && rightQuote > leftQuote && rightQuote - leftQuote <= 512) {
      const inner = text.slice(leftQuote + 1, rightQuote);
      if (!inner.includes('\n')) {
        const parsed = parseTimelineCandidatePath(inner, { allowSingleSegment: quote === '`', source: 'text' });
        if (parsed) return parsed;
      }
    }
  }

  let anchor = offset;
  if (anchor === text.length && anchor > 0) anchor--;
  if (TOKEN_BOUNDARY_RE.test(text[anchor] ?? '') && anchor > 0 && !TOKEN_BOUNDARY_RE.test(text[anchor - 1] ?? '')) {
    anchor--;
  }
  if (TOKEN_BOUNDARY_RE.test(text[anchor] ?? '')) return undefined;

  let start = anchor;
  while (start > 0 && !TOKEN_BOUNDARY_RE.test(text[start - 1]!)) start--;
  let end = anchor + 1;
  while (end < text.length && !TOKEN_BOUNDARY_RE.test(text[end]!)) end++;

  const token = text.slice(start, end);
  return parseTimelineCandidatePath(token, { allowSingleSegment: false, source: 'text' });
}

/**
 * 若当前存在用户拖选的普通文本（且选区并非命中该路径本身），返回 true 以放行浏览器原生右键菜单。
 */
export function shouldPreserveNativeMenuForSelection(
  selectionText: string | undefined,
  targetPath: string
): boolean {
  const trimmed = selectionText?.trim() ?? '';
  if (!trimmed) return false;
  if (trimmed.includes('\n')) return true;
  const cleanedSelection = trimCandidateToken(trimmed);
  if (cleanedSelection === targetPath) return false;
  const parsedSelection = parseTimelineCandidatePath(cleanedSelection, { allowSingleSegment: true, source: 'inline-code' });
  if (parsedSelection && parsedSelection.path === targetPath) return false;
  return true;
}

/**
 * 复制路径时把相对工作区路径规范拼接为完整路径，方便用户直接粘贴到终端或 Finder。
 */
export function resolvePathForCopy(targetPath: string, cwd?: string): string {
  const trimmed = targetPath.trim();
  if (!trimmed) return '';
  if (
    trimmed.startsWith('/')
    || trimmed.startsWith('~')
    || WINDOWS_DRIVE_RE.test(trimmed)
    || WINDOWS_UNC_RE.test(trimmed)
  ) {
    return trimmed;
  }
  const base = cwd?.trim();
  if (!base) return trimmed;
  const isWinBase = WINDOWS_DRIVE_RE.test(base) || WINDOWS_UNC_RE.test(base);
  const sep = isWinBase ? '\\' : '/';
  const normalizedBase = base.replace(/[\\/]+$/, '');
  const relSegments = trimmed.replace(/\\/g, '/').split('/');
  const baseParts = normalizedBase.replace(/\\/g, '/').split('/');
  const prefix = isWinBase ? '' : (normalizedBase.startsWith('/') ? '/' : '');
  const stack = baseParts.filter(Boolean);
  for (const part of relSegments) {
    if (!part || part === '.') continue;
    if (part === '..') {
      if (stack.length > (isWinBase ? 1 : 0)) stack.pop();
    } else {
      stack.push(part);
    }
  }
  return `${prefix}${stack.join(sep)}`;
}

const TOOL_FILE_PATH_KEYS = [
  'path', 'Path', 'file_path', 'filePath', 'TargetFile', 'AbsolutePath',
  'filename', 'file', 'File', 'notebook_path'
] as const;

const TOOL_DIR_PATH_KEYS = [
  'DirectoryPath', 'directory_path', 'SearchDirectory', 'SearchPath', 'directory', 'dir'
] as const;

/**
 * 从工具调用事件里提取主文件/目录路径，供 ToolCard 与折叠步骤标注 `data-file-path`。
 */
export function extractPrimaryToolPath(data: { name?: unknown; input?: unknown }): {
  path: string;
  kind?: 'file' | 'directory';
} | undefined {
  const input = data.input && typeof data.input === 'object' && !Array.isArray(data.input)
    ? data.input as Record<string, unknown>
    : undefined;
  if (input) {
    for (const key of TOOL_FILE_PATH_KEYS) {
      const value = input[key];
      if (typeof value === 'string' && value.trim()) {
        const parsed = parseTimelineCandidatePath(value, { allowSingleSegment: true, source: 'explicit' });
        if (parsed) return { path: parsed.path, kind: parsed.isDirectory ? 'directory' : 'file' };
      }
    }
    for (const key of TOOL_DIR_PATH_KEYS) {
      const value = input[key];
      if (typeof value === 'string' && value.trim()) {
        const parsed = parseTimelineCandidatePath(value, { allowSingleSegment: true, source: 'explicit', explicitKind: 'directory' });
        if (parsed) return { path: parsed.path, kind: 'directory' };
      }
    }
    for (const listKey of ['paths', 'files'] as const) {
      const list = input[listKey];
      if (Array.isArray(list) && typeof list[0] === 'string' && list[0].trim()) {
        const parsed = parseTimelineCandidatePath(list[0], { allowSingleSegment: true, source: 'explicit' });
        if (parsed) return { path: parsed.path, kind: parsed.isDirectory ? 'directory' : 'file' };
      }
    }
  }
  return undefined;
}

function caretTextPointFromCoordinates(clientX: number, clientY: number): { node: Text; offset: number } | undefined {
  if (typeof document === 'undefined') return undefined;
  const doc = document as Document & {
    caretPositionFromPoint?: (x: number, y: number) => { offsetNode: Node | null; offset: number } | null;
    caretRangeFromPoint?: (x: number, y: number) => Range | null;
  };
  if (typeof doc.caretPositionFromPoint === 'function') {
    const pos = doc.caretPositionFromPoint(clientX, clientY);
    if (pos?.offsetNode && pos.offsetNode.nodeType === Node.TEXT_NODE) {
      return { node: pos.offsetNode as Text, offset: pos.offset };
    }
  }
  if (typeof doc.caretRangeFromPoint === 'function') {
    const range = doc.caretRangeFromPoint(clientX, clientY);
    if (range?.startContainer && range.startContainer.nodeType === Node.TEXT_NODE) {
      return { node: range.startContainer as Text, offset: range.startOffset };
    }
  }
  return undefined;
}

/**
 * 根据右键事件命中的 DOM 节点与坐标解析对话流里的文件/目录目标；
 * 未命中有效路径或处于普通正文拖选态时返回 undefined，交回浏览器原生菜单。
 */
export function resolveTimelineContextMenuTarget(params: {
  target: EventTarget | null;
  clientX: number;
  clientY: number;
  selectionText?: string;
}): TimelinePathTarget | undefined {
  const rawNode = params.target;
  const element = rawNode instanceof Element
    ? rawNode
    : rawNode instanceof Node
      ? rawNode.parentElement
      : null;
  if (!element) return undefined;

  // 输入控件内绝不劫持右键
  if (element.closest('input, textarea, [contenteditable="true"]')) return undefined;

  // 1) 显式标注元素（Markdown file:// 链接、工具路径芯片、图片缩略图、PDF 附件等）
  const explicitEl = element.closest<HTMLElement>('[data-file-path]');
  if (explicitEl) {
    const attrPath = explicitEl.dataset.filePath?.trim();
    if (attrPath) {
      const explicitKind = explicitEl.dataset.fileKind === 'directory'
        ? 'directory'
        : explicitEl.dataset.fileKind === 'file'
          ? 'file'
          : undefined;
      const parsed = parseTimelineCandidatePath(attrPath, {
        allowSingleSegment: true,
        source: 'explicit',
        explicitKind
      });
      if (parsed) {
        const attrLine = explicitEl.dataset.fileLine ? Number(explicitEl.dataset.fileLine) : undefined;
        const attrCol = explicitEl.dataset.fileCol ? Number(explicitEl.dataset.fileCol) : undefined;
        const target: TimelinePathTarget = {
          ...parsed,
          ...(attrLine && Number.isInteger(attrLine) && attrLine >= 1 ? { line: attrLine } : {}),
          ...(attrCol && Number.isInteger(attrCol) && attrCol >= 1 ? { column: attrCol } : {})
        };
        if (shouldPreserveNativeMenuForSelection(params.selectionText, target.path)) return undefined;
        return target;
      }
    }
  }

  // 2) 行内代码 `<code>`（跳过斜杠命令芯片和代码块按钮）
  const inlineCode = element.closest<HTMLElement>('code.ui-inline-code');
  if (inlineCode) {
    const codeText = inlineCode.textContent?.trim() ?? '';
    const parsed = parseTimelineCandidatePath(codeText, { allowSingleSegment: true, source: 'inline-code' });
    if (parsed) {
      if (shouldPreserveNativeMenuForSelection(params.selectionText, parsed.path)) return undefined;
      return parsed;
    }
    return undefined;
  }

  // 跳过普通交互按钮（如复制代码、折叠展开等非文件路径按钮）
  if (element.closest('button, a')) return undefined;

  // 3) 正文 / 代码块内命中光标下的文本路径
  const caret = caretTextPointFromCoordinates(params.clientX, params.clientY);
  if (caret) {
    const text = caret.node.textContent ?? '';
    const parsed = extractPathAtOffset(text, caret.offset);
    if (parsed) {
      if (shouldPreserveNativeMenuForSelection(params.selectionText, parsed.path)) return undefined;
      return parsed;
    }
  }

  return undefined;
}
