export type SystemOpenerPlatform = 'darwin' | 'win32' | 'linux';
export type SystemOpenerKind = 'editor' | 'file_manager';
export type SystemOpenMode = 'open' | 'reveal';

export interface SystemOpenerApp {
  id: string;
  name: string;
  kind: SystemOpenerKind;
  available: boolean;
}

export interface SystemOpenersResponse {
  platform: SystemOpenerPlatform;
  apps: SystemOpenerApp[];
  defaultAppId: string;
}

export interface OpenPathRequest {
  /** 目标路径：支持 file:// URL、绝对路径、~/ 路径、或基于 cwd 的相对路径，可带 #L12-L20 / :12:3 行列号。 */
  path: string;
  /** 会话工作目录，用于解析相对路径。 */
  cwd?: string;
  /** 目标客户端 ID（如 cursor / trae / vscode / antigravity / finder / explorer / file_manager）。 */
  appId?: string;
  /** open：用应用直接打开；reveal：在文件管理器中定位选中文件（目录则直接打开目录）。 */
  mode?: SystemOpenMode;
  /** 可选 1-based 行号（优先于路径内锚点）。 */
  line?: number;
  /** 可选 1-based 列号。 */
  column?: number;
}

export interface OpenPathResponse {
  ok: true;
  appId: string;
  appName: string;
  resolvedPath: string;
  targetKind: 'file' | 'directory';
  mode: SystemOpenMode;
}
