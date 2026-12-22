import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, userInfo } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { promisify } from 'node:util';
import { resolveDaemonDir } from './daemon.js';

const execFileAsync = promisify(execFile);

/** LaunchAgent 标识；plist 文件名与 launchctl 的服务名都用它。 */
export const AUTOSTART_LABEL = 'com.agent-dock.daemon';
/** Linux systemd --user 单元文件名。 */
export const AUTOSTART_SYSTEMD_UNIT = 'agent-dock.service';

export interface AutostartStatus {
  supported: boolean;
  enabled: boolean;
  backend?: 'launchd' | 'systemd';
  /** 不支持时的原因，给界面和命令行直接展示。 */
  reason?: string;
  plistPath?: string;
  unitPath?: string;
  /** 开机时会运行的 CLI 入口（当前进程所用的那一份）。 */
  entrypoint?: string;
}

export interface LaunchAgentInput {
  label: string;
  programArguments: string[];
  workingDirectory: string;
  logFile: string;
  env: Record<string, string>;
}

const xmlEscape = (value: string) => value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const systemdEscapeValue = (value: string) => value.replace(/[\r\n]+/g, ' ').replace(/%/g, '%%');
const systemdQuote = (value: string) => `"${value.replace(/[\r\n]+/g, ' ').replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/%/g, '%%')}"`;

function hasExecutableInPath(binary: string, pathEnv: string | undefined): boolean {
  const dirs = (pathEnv ?? '').split(':').filter(Boolean);
  for (const dir of dirs) {
    if (existsSync(join(dir, binary))) return true;
  }
  return existsSync(`/usr/bin/${binary}`) || existsSync(`/bin/${binary}`);
}

/**
 * Linux `systemd --user` 单元：登录后执行一次 `agent-dock start`（Type=oneshot），
 * 必须配合 `RemainAfterExit=yes` 与 `KillMode=process`，避免启动器退出后 systemd 清理 cgroup 时把已脱离的 daemon 杀掉；
 * 同时也避免由 systemd 接管重启策略，与 `stop / restart / update` 冲突。
 */
export function renderSystemdUserService(input: Omit<LaunchAgentInput, 'label'>): string {
  const envLines = Object.entries(input.env).map(([key, value]) => `Environment=${systemdQuote(`${key}=${value}`)}`);
  const execStart = input.programArguments.map(systemdQuote).join(' ');
  return `[Unit]
Description=AgentDock Local Session Daemon
After=network-online.target

[Service]
Type=oneshot
RemainAfterExit=yes
KillMode=process
WorkingDirectory=${systemdEscapeValue(input.workingDirectory)}
${envLines.join('\n')}
ExecStart=${execStart}
StandardOutput=append:${systemdEscapeValue(input.logFile)}
StandardError=append:${systemdEscapeValue(input.logFile)}

[Install]
WantedBy=default.target
`;
}

/**
 * 登录时执行一次 `agent-dock start`，不开 KeepAlive：`start` 把服务派生成脱离的后台进程后自己就退出了，
 * KeepAlive 会把这次正常退出当成崩溃反复拉起；而且 launchd 一旦接管进程，`agent-dock stop` / `restart` /
 * `update` 就管不住它。这样开机自启和现有的守护进程命令互不冲突。
 */
export function renderLaunchAgentPlist(input: LaunchAgentInput): string {
  const item = (value: string) => `    <string>${xmlEscape(value)}</string>`;
  const envEntries = Object.entries(input.env).map(([key, value]) => `    <key>${xmlEscape(key)}</key>\n    <string>${xmlEscape(value)}</string>`).join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${xmlEscape(input.label)}</string>
  <key>ProgramArguments</key>
  <array>
${input.programArguments.map(item).join('\n')}
  </array>
  <key>WorkingDirectory</key>
  <string>${xmlEscape(input.workingDirectory)}</string>
  <key>EnvironmentVariables</key>
  <dict>
${envEntries}
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>ProcessType</key>
  <string>Background</string>
  <key>StandardOutPath</key>
  <string>${xmlEscape(input.logFile)}</string>
  <key>StandardErrorPath</key>
  <string>${xmlEscape(input.logFile)}</string>
</dict>
</plist>
`;
}

export interface AutostartOptions {
  /** 开机时要运行的 CLI 入口（`dist/cli.js` 的绝对路径）。 */
  entrypoint: string;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  /** 系统账户的真实 home；与 env.HOME 不同说明在沙箱里（`agent-dock dev`），不能碰真实的 launchd / systemd。 */
  realHome?: string;
  nodePath?: string;
  uid?: number;
  /** 默认：当前 daemon 根目录（`~/.agentdock/last-daemon-dir` 记录的那个），保证开机后复用同一个数据库。 */
  workingDirectory?: () => string;
  launchctl?: (args: string[]) => Promise<void>;
  systemctl?: (args: string[]) => Promise<void>;
}

const defaultLaunchctl = async (args: string[]) => { await execFileAsync('/bin/launchctl', args, { timeout: 15_000 }); };
const defaultSystemctl = async (args: string[]) => { await execFileAsync('systemctl', args, { timeout: 15_000 }); };

/** macOS（launchd）与 Linux（systemd --user）开机自启服务。 */
export class AutostartService {
  private readonly platform: NodeJS.Platform;
  private readonly env: NodeJS.ProcessEnv;
  private readonly home: string;
  private readonly realHome: string;

  constructor(private readonly options: AutostartOptions) {
    this.platform = options.platform ?? process.platform;
    this.env = options.env ?? process.env;
    this.home = this.env.HOME ?? homedir();
    this.realHome = options.realHome ?? userInfo().homedir;
  }

  private unsupportedReason(): string | undefined {
    if (this.platform !== 'darwin' && this.platform !== 'linux') return '目前只支持 macOS（launchd）与 Linux（systemd --user）';
    if (this.home !== this.realHome) return '当前是隔离沙箱，不能修改系统的开机启动项';
    if (this.platform === 'linux' && !this.options.systemctl && !hasExecutableInPath('systemctl', this.env.PATH)) {
      return '当前 Linux 环境未检测到 systemctl（如容器或无 systemd 环境），暂不支持自动配置开机自启';
    }
    return undefined;
  }

  get plistPath() { return join(this.home, 'Library', 'LaunchAgents', `${AUTOSTART_LABEL}.plist`); }

  get unitPath() {
    const xdgConfig = this.env.XDG_CONFIG_HOME?.trim();
    // 按 XDG Base Directory 规范，非绝对路径的 XDG_CONFIG_HOME 必须忽略并回退 ~/.config。
    const configRoot = xdgConfig && isAbsolute(xdgConfig) ? xdgConfig : join(this.home, '.config');
    return join(configRoot, 'systemd', 'user', AUTOSTART_SYSTEMD_UNIT);
  }

  status(): AutostartStatus {
    const reason = this.unsupportedReason();
    if (reason) return { supported: false, enabled: false, reason };
    if (this.platform === 'linux') {
      return {
        supported: true,
        enabled: existsSync(this.unitPath),
        backend: 'systemd',
        plistPath: this.unitPath,
        unitPath: this.unitPath,
        entrypoint: this.options.entrypoint
      };
    }
    return {
      supported: true,
      enabled: existsSync(this.plistPath),
      backend: 'launchd',
      plistPath: this.plistPath,
      entrypoint: this.options.entrypoint
    };
  }

  async enable(): Promise<AutostartStatus> {
    const reason = this.unsupportedReason();
    if (reason) throw new Error(reason);
    if (!existsSync(this.options.entrypoint)) throw new Error(`找不到 CLI 入口：${this.options.entrypoint}`);
    const root = this.options.workingDirectory?.() ?? dirname(dirname(resolveDaemonDir(undefined, this.home)));
    const logFile = join(root, '.agentdock', 'daemon', 'autostart.log');
    mkdirSync(dirname(logFile), { recursive: true });
    // launchd / systemd 给登录项的 PATH 很短，找不到 nvm / homebrew 里的 node、codex、claude 等；沿用启用时这个进程的 PATH。
    const env: Record<string, string> = { HOME: this.home, ...(this.env.PATH ? { PATH: this.env.PATH } : {}) };
    const programArguments = [this.options.nodePath ?? process.execPath, this.options.entrypoint, 'start'];

    if (this.platform === 'linux') {
      mkdirSync(dirname(this.unitPath), { recursive: true });
      const hadExistingUnit = existsSync(this.unitPath);
      const previousUnitContent = hadExistingUnit ? readFileSync(this.unitPath, 'utf8') : undefined;
      writeFileSync(this.unitPath, renderSystemdUserService({
        programArguments,
        workingDirectory: root,
        logFile,
        env
      }), { mode: 0o644 });
      const systemctl = this.options.systemctl ?? defaultSystemctl;
      try {
        await systemctl(['--user', 'daemon-reload']);
        await systemctl(['--user', 'enable', AUTOSTART_SYSTEMD_UNIT]);
      } catch (error) {
        try {
          if (hadExistingUnit && previousUnitContent !== undefined) {
            writeFileSync(this.unitPath, previousUnitContent, { mode: 0o644 });
          } else {
            rmSync(this.unitPath, { force: true });
          }
        } catch {
          // 尽力回滚，不掩盖原始 systemctl 错误
        }
        throw new Error(
          `systemctl --user 启用失败，已回滚单元文件 ${this.unitPath}（请确认 systemd --user 会话可用，无图形登录会话时建议同时执行 loginctl enable-linger $USER）：${error instanceof Error ? error.message : String(error)}`
        );
      }
      return this.status();
    }

    mkdirSync(dirname(this.plistPath), { recursive: true });
    writeFileSync(this.plistPath, renderLaunchAgentPlist({
      label: AUTOSTART_LABEL,
      programArguments,
      workingDirectory: root,
      logFile,
      env
    }), { mode: 0o644 });
    const launchctl = this.options.launchctl ?? defaultLaunchctl;
    const domain = `gui/${this.options.uid ?? process.getuid?.() ?? userInfo().uid}`;
    await launchctl(['bootout', `${domain}/${AUTOSTART_LABEL}`]).catch(() => undefined);
    try {
      await launchctl(['bootstrap', domain, this.plistPath]);
    } catch (error) {
      // plist 已写好，下次登录照样生效；只是这一刻没能立即加载。
      throw new Error(`已写入 ${this.plistPath}，但 launchctl 加载失败（下次登录时仍会生效）：${error instanceof Error ? error.message : String(error)}`);
    }
    return this.status();
  }

  async disable(): Promise<AutostartStatus> {
    const reason = this.unsupportedReason();
    if (reason) throw new Error(reason);
    if (this.platform === 'linux') {
      const systemctl = this.options.systemctl ?? defaultSystemctl;
      await systemctl(['--user', 'disable', AUTOSTART_SYSTEMD_UNIT]).catch(() => undefined);
      rmSync(this.unitPath, { force: true });
      await systemctl(['--user', 'daemon-reload']).catch(() => undefined);
      return this.status();
    }
    const launchctl = this.options.launchctl ?? defaultLaunchctl;
    const domain = `gui/${this.options.uid ?? process.getuid?.() ?? userInfo().uid}`;
    await launchctl(['bootout', `${domain}/${AUTOSTART_LABEL}`]).catch(() => undefined);
    rmSync(this.plistPath, { force: true });
    return this.status();
  }
}
