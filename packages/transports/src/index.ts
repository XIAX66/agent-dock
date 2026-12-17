import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { accessSync, constants, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, join } from 'node:path';
import readline from 'node:readline';
import * as pty from 'node-pty';
import type { AgentConfig, AgentCapabilities } from '@agent-dock/agent-dock-shared';
import { normalizeAcpxEvent, type NormalizedDriverEvent } from '@agent-dock/agent-dock-acp-client';

export interface ProbeMatrix { acp: boolean; jsonl: boolean; pipe: boolean; pty: boolean }

/**
 * 在非 Windows 环境下将 `~/.local/bin` 追加到 `PATH` 末尾（去重且保留已有 `PATH` 前置优先级）。
 */
export function withLocalBinInPath(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  homeDir?: string
): NodeJS.ProcessEnv {
  if (platform === 'win32') return env;
  const resolvedHome = (homeDir ?? env.HOME ?? homedir()).trim();
  if (!resolvedHome) return env;
  const localBin = join(resolvedHome, '.local', 'bin');
  const currentPath = env.PATH ?? '';
  const entries = currentPath.split(delimiter).filter(Boolean);
  if (entries.includes(localBin)) return env;
  return {
    ...env,
    PATH: entries.length > 0 ? `${currentPath}${delimiter}${localBin}` : localBin
  };
}

export function commandExists(command: string) {
  if (command.includes('/') || command.includes('\\')) {
    try {
      accessSync(command, constants.X_OK);
      return statSync(command).isFile();
    } catch {
      return false;
    }
  }
  return spawnSync(process.platform === 'win32' ? 'where' : 'which', [command], {
    stdio: 'ignore',
    env: withLocalBinInPath(process.env)
  }).status === 0;
}

export function probeAgent(agent: AgentConfig, acpxCommand = 'acpx'): AgentCapabilities {
  const executable = commandExists(agent.command);
  // The default runtime is the pinned `acpx` package imported by acp-client.
  // A non-default command is treated as an operator-supplied dependency probe.
  const acpx = acpxCommand === 'acpx' || commandExists(acpxCommand);
  const requested = agent.protocol === 'auto' ? (acpx && executable ? 'acp' : executable ? 'jsonl' : 'pty') : agent.protocol;
  const available = requested === 'acp' ? acpx && executable : executable;
  return { protocol: requested, available, detail: available ? undefined : requested === 'acp' && !acpx ? `acpx is unavailable; install acpx@0.20.0` : `Command not found: ${agent.command}`, pause: agent.capabilities.pause, resume: agent.capabilities.resume };
}

export interface ProcessTransportOptions { onEvent(event: NormalizedDriverEvent): void; onExit?(code: number | null): void }

export class JsonlTransport {
  private child?: ChildProcessWithoutNullStreams;
  constructor(private readonly agent: AgentConfig, private readonly options: ProcessTransportOptions) {}
  async start() {
    if (this.child) return;
    this.child = spawn(this.agent.command, this.agent.args, { cwd: this.agent.cwd, env: withLocalBinInPath({ ...process.env, ...this.agent.env }), detached: process.platform !== 'win32' });
    readline.createInterface({ input: this.child.stdout }).on('line', line => { const event = normalizeAcpxEvent(line); if (event) this.options.onEvent(event); });
    readline.createInterface({ input: this.child.stderr }).on('line', line => this.options.onEvent({ type: 'raw_terminal', data: { text: line }, raw: line }));
    this.child.once('exit', code => { this.child = undefined; this.options.onExit?.(code); });
  }
  async send(prompt: string) { await this.start(); this.child!.stdin.write(`${JSON.stringify({ type: 'prompt', prompt })}\n`); }
  async interrupt() { this.child?.kill('SIGINT'); }
  async resume() { await this.start(); }
  async stop() { if (this.child?.pid) { try { process.kill(process.platform === 'win32' ? this.child.pid : -this.child.pid, 'SIGTERM'); } catch { this.child.kill(); } } this.child = undefined; }
}

/** Newline-delimited stdin/stdout compatibility transport without ACP ownership. */
export class PipeTransport extends JsonlTransport {}

export class PtyTransport {
  private child?: pty.IPty;
  constructor(private readonly agent: AgentConfig, private readonly options: ProcessTransportOptions) {}
  async start() {
    if (this.child) return;
    const rawEnv = Object.fromEntries(Object.entries({ ...process.env, ...this.agent.env }).filter((entry): entry is [string, string] => typeof entry[1] === 'string'));
    const env = Object.fromEntries(Object.entries(withLocalBinInPath(rawEnv)).filter((entry): entry is [string, string] => typeof entry[1] === 'string'));
    this.child = pty.spawn(this.agent.command, this.agent.args, { name: 'xterm-256color', cwd: this.agent.cwd ?? process.cwd(), env });
    this.child.onData(raw => this.options.onEvent({ type: 'raw_terminal', data: { text: raw }, raw }));
    this.child.onExit(({ exitCode }) => { this.child = undefined; this.options.onExit?.(exitCode); });
  }
  async send(prompt: string) { await this.start(); this.child!.write(`${prompt}\r`); }
  async interrupt() { this.child?.write('\x03'); }
  async resume() { await this.start(); }
  async stop() { this.child?.kill(); this.child = undefined; }
}
