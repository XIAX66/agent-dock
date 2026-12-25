import { existsSync } from 'node:fs';
import {
  DEFAULT_EXECUTION_ENGINE_SETTINGS,
  resolveEngineCapabilities,
  type AgentCapabilities,
  type AgentConfig,
  type EngineCapabilities,
  type ExecutionEngineId,
  type ExecutionEngineSettings,
  type Session,
  type SessionEngineMeta
} from '@agent-dock/agent-dock-shared';
import { AcpxAdapter, SshDetachedAcpDriver, type NormalizedDriverEvent, type SshDetachedTransportOptions } from '@agent-dock/agent-dock-acp-client';
import {
  defaultCommandExists,
  HerdrAgentDriver,
  lookupHerdrCliDefinition,
  resolveHerdrBinary,
  resolveHerdrSocketPath,
  type HerdrDriverEvent
} from '@agent-dock/agent-dock-herder-client';
import { JsonlTransport, PipeTransport, probeAgent, PtyTransport } from '@agent-dock/agent-dock-transports';
import type { AgentDriver } from './index.js';

export type RuntimeDriverEvent = NormalizedDriverEvent | HerdrDriverEvent;

export interface ExecutionEngineProbeContext {
  acpxCommand?: string;
  settings: ExecutionEngineSettings;
  sshHost?: string;
  customProbe?: typeof probeAgent;
  commandExists?: (command: string) => boolean;
}

export interface ExecutionEngineCreateDriverContext {
  agent: AgentConfig;
  session: Session;
  protocol: 'acp' | 'jsonl' | 'pipe' | 'pty';
  settings: ExecutionEngineSettings;
  onEvent(event: RuntimeDriverEvent): void;
  onExit(code: number | null): void;
  resumeSessionId?: string;
  replaceSessionEnv?: boolean;
  sshDetachedTransport?: SshDetachedTransportOptions;
}

export interface ExecutionEngine {
  readonly id: ExecutionEngineId;
  readonly name: string;
  resolveCapabilities(meta?: SessionEngineMeta | null, agentId?: string, sshHost?: string): EngineCapabilities;
  probe(agent: AgentConfig, ctx: ExecutionEngineProbeContext): AgentCapabilities;
  createDriver(ctx: ExecutionEngineCreateDriverContext): AgentDriver;
}

/**
 * Default ACPX execution engine: preserves 100% of existing ACP / JSONL / Pipe / PTY behavior
 * with zero regressions, and uses detached remote hosting for SSH sessions so local restarts
 * detach instead of cancelling remote turns.
 */
export class AcpxExecutionEngine implements ExecutionEngine {
  readonly id: ExecutionEngineId = 'acpx';
  readonly name = 'ACPX (ACP Protocol)';

  resolveCapabilities(meta?: SessionEngineMeta | null, agentId?: string, sshHost?: string): EngineCapabilities {
    return resolveEngineCapabilities('acpx', meta, { agentId, ...(sshHost ? { sshHost } : {}) });
  }

  probe(agent: AgentConfig, ctx: ExecutionEngineProbeContext): AgentCapabilities {
    if (ctx.sshHost) {
      return { protocol: 'acp', available: true, pause: false, resume: true };
    }
    return (ctx.customProbe ?? probeAgent)(agent, ctx.acpxCommand);
  }

  createDriver(ctx: ExecutionEngineCreateDriverContext): AgentDriver {
    const { agent, session, protocol, onEvent, onExit, resumeSessionId, replaceSessionEnv, sshDetachedTransport } = ctx;
    if (protocol === 'acp') {
      if (session.sshHost) {
        return new SshDetachedAcpDriver(agent, {
          sessionId: session.id,
          sshHost: session.sshHost,
          remoteCwd: session.cwd,
          localCwd: process.cwd(),
          initialMeta: session.engineMeta,
          ...(resumeSessionId ? { resumeSessionId } : {}),
          ...(sshDetachedTransport ? { transport: sshDetachedTransport } : {}),
          onEvent,
          onExit: code => onExit(code)
        });
      }
      return new AcpxAdapter(
        { ...agent, env: { ...agent.env, agentdock_session_id: session.id } },
        {
          sessionKey: session.id,
          onEvent,
          recoverMissingSessionOnSend: false,
          ...(resumeSessionId ? { resumeSessionId } : {}),
          ...(replaceSessionEnv ? { replaceSessionEnv: true } : {})
        }
      );
    }
    if (protocol === 'pty') return new PtyTransport(agent, { onEvent, onExit });
    if (protocol === 'pipe') return new PipeTransport(agent, { onEvent, onExit });
    return new JsonlTransport(agent, { onEvent, onExit });
  }
}

/**
 * Herdr direct-CLI execution engine (`herdrdev/herdr` v0.9.5):
 * Drives 23+ native CLIs inside persistent Herdr PTY panes via Unix Socket NDJSON API,
 * enhanced by pluggable local JSONL transcript sidecars (Claude Code, Codex, Antigravity,
 * Gemini CLI, OpenCode) with automatic graceful fallback to generic PTY for all other CLIs.
 */
export class HerdrExecutionEngine implements ExecutionEngine {
  readonly id: ExecutionEngineId = 'herder';
  readonly name = 'Herdr (Direct CLI)';

  resolveCapabilities(meta?: SessionEngineMeta | null, agentId?: string): EngineCapabilities {
    return resolveEngineCapabilities('herder', meta, { agentId });
  }

  probe(agent: AgentConfig, ctx: ExecutionEngineProbeContext): AgentCapabilities {
    const exists = ctx.commandExists ?? defaultCommandExists;
    const herderSettings = ctx.settings?.herder ?? DEFAULT_EXECUTION_ENGINE_SETTINGS.herder;
    const binaryPath = herderSettings.binaryPath?.trim() || 'herdr';
    const socketPath = resolveHerdrSocketPath({
      socketPath: herderSettings.socketPath,
      sessionName: herderSettings.sessionName
    });
    const resolvedBinary = resolveHerdrBinary({
      binaryPath,
      commandExists: ctx.commandExists
    });
    const herdrAvailable = resolvedBinary.found || existsSync(socketPath);
    if (!herdrAvailable) {
      return {
        protocol: 'pty',
        available: false,
        detail: `Herdr is unavailable (binary "${binaryPath}" not found in PATH or managed path "${resolvedBinary.managedBinaryPath}", and socket "${socketPath}" does not exist). Use Auto-Install in Settings or run "agent-dock herder install".`,
        pause: false,
        resume: true
      };
    }

    // Check native CLI presence (skipping *-acp.mjs wrappers used by ACPX!)
    const def = lookupHerdrCliDefinition(agent.id);
    const cliInstalled = def
      ? def.cliCommands.some(exists)
      : exists(agent.command);

    // If a custom socket is already live (e.g. remote/mocked Herdr server), allow proceeding
    // even when checking synthetic test agents; otherwise enforce native CLI presence when binary-only.
    if (!cliInstalled && !existsSync(socketPath)) {
      const expected = def ? def.cliCommands.join(' / ') : agent.command;
      return {
        protocol: 'pty',
        available: false,
        detail: `Native CLI not found for ${agent.name} (expected: ${expected})`,
        pause: false,
        resume: true
      };
    }

    return {
      protocol: 'pty',
      available: true,
      pause: false,
      resume: true
    };
  }

  createDriver(ctx: ExecutionEngineCreateDriverContext): AgentDriver {
    const { agent, session, settings, onEvent, onExit, resumeSessionId } = ctx;
    return new HerdrAgentDriver(agent, {
      sessionId: session.id,
      settings: settings.herder ?? DEFAULT_EXECUTION_ENGINE_SETTINGS.herder,
      initialMeta: session.engineMeta ?? undefined,
      resumeSessionId,
      onEvent: event => onEvent(event),
      onExit
    });
  }
}

export class ExecutionEngineRegistry {
  private readonly engines = new Map<ExecutionEngineId, ExecutionEngine>();

  constructor(initial: readonly ExecutionEngine[] = [new AcpxExecutionEngine(), new HerdrExecutionEngine()]) {
    for (const engine of initial) {
      this.register(engine);
    }
  }

  register(engine: ExecutionEngine): void {
    this.engines.set(engine.id, engine);
  }

  get(id: ExecutionEngineId): ExecutionEngine | undefined {
    return this.engines.get(id);
  }

  require(id: ExecutionEngineId): ExecutionEngine {
    const engine = this.engines.get(id);
    if (!engine) throw new Error(`Execution engine "${id}" is not registered`);
    return engine;
  }

  list(): ExecutionEngine[] {
    return [...this.engines.values()];
  }
}

export const createDefaultExecutionEngineRegistry = () => new ExecutionEngineRegistry();
