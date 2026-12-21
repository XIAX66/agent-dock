import { readFileSync } from 'node:fs';
import type { AgentDockRuntime } from '@agent-dock/agent-dock-runtime';
import {
  resolveSessionTitle,
  type AgentConfig,
  type ConfigRepository,
  type RepositoryBundle
} from '@agent-dock/agent-dock-shared';
import { platformLocaleConfigKey } from '../locale-service.js';
import { isSensitiveKeyName } from './redact.js';
import { normalizeTraceExportLang, type TraceExportAgentMeta, type TraceExportDataSource, type TraceExportLang } from './types.js';

export * from './types.js';
export * from './redact.js';
export * from './i18n.js';
export * from './engine.js';

let cachedPackageVersion: string | undefined;

export function readServerPackageVersion(): string | undefined {
  if (cachedPackageVersion !== undefined) return cachedPackageVersion || undefined;
  try {
    const pkg = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as { version?: string };
    cachedPackageVersion = pkg.version?.trim() ?? '';
  } catch {
    cachedPackageVersion = '';
  }
  return cachedPackageVersion || undefined;
}

function collectAgentEnvSecrets(agents: readonly AgentConfig[]): string[] {
  const secrets: string[] = [];
  for (const agent of agents) {
    if (!agent.env) continue;
    for (const [key, value] of Object.entries(agent.env)) {
      if (typeof value === 'string' && value.trim().length >= 6 && isSensitiveKeyName(key)) {
        secrets.push(value.trim());
      }
    }
  }
  return secrets;
}

function toAgentMeta(agent: AgentConfig | undefined): TraceExportAgentMeta | undefined {
  if (!agent) return undefined;
  return {
    id: agent.id,
    name: agent.name,
    ...(agent.version ? { version: agent.version } : {}),
    ...(agent.protocol ? { protocol: agent.protocol } : {}),
    ...(agent.engine ? { engine: agent.engine } : {})
  };
}

/**
 * Adapter over `AgentDockRuntime` used by the Web HTTP API (`GET /api/sessions/:id/trace/export`).
 * Uses bounded `getEventPage` queries so streaming exports never lock SQLite or OOM on large sessions.
 */
export function createRuntimeTraceDataSource(
  runtime: AgentDockRuntime,
  options: { config?: ConfigRepository; appVersion?: string } = {}
): TraceExportDataSource {
  let cachedAgents: Promise<AgentConfig[]> | undefined;
  const loadAgents = () => {
    if (!cachedAgents) {
      cachedAgents = typeof runtime.listAgents === 'function'
        ? runtime.listAgents(true).catch(() => [])
        : Promise.resolve([]);
    }
    return cachedAgents;
  };
  return {
    getSession: sessionId => typeof runtime.getSessionWithTitle === 'function'
      ? runtime.getSessionWithTitle(sessionId)
      : runtime.getSession(sessionId),
    getAgent: async agentId => toAgentMeta((await loadAgents()).find(item => item.id === agentId)),
    getTasks: sessionId => runtime.getTasks(sessionId),
    getTurns: sessionId => runtime.getTurns(sessionId),
    getEventPage: (sessionId, after, limit) => runtime.getEventPage(sessionId, after, limit),
    maxEventSequence: sessionId => runtime.maxEventSequence(sessionId),
    getSessionUsage: sessionId => typeof runtime.getSessionUsage === 'function'
      ? runtime.getSessionUsage(sessionId)
      : Promise.resolve(undefined),
    getExtraSecrets: async () => collectAgentEnvSecrets(await loadAgents()),
    ...(options.config ? { config: options.config } : {}),
    appVersion: options.appVersion ?? readServerPackageVersion()
  };
}

/**
 * Adapter over `RepositoryBundle` used by the CLI (`agent-dock session export`).
 * Shares the exact same data scope, pagination, redaction, and formatting engine as the Web API.
 */
export function createReposTraceDataSource(
  repos: RepositoryBundle,
  options: { appVersion?: string } = {}
): TraceExportDataSource {
  let cachedAgents: Promise<AgentConfig[]> | undefined;
  const loadAgents = () => {
    if (!cachedAgents) cachedAgents = repos.agents.list().catch(() => []);
    return cachedAgents;
  };
  return {
    getSession: async sessionId => {
      const session = await repos.sessions.get(sessionId);
      if (!session) return undefined;
      const firstPrompts = await repos.tasks.firstPromptBySessions([sessionId]).catch(() => ({} as Record<string, string>));
      const resolved = resolveSessionTitle({
        customTitle: session.customTitle,
        agentTitle: session.agentTitle,
        firstPrompt: firstPrompts[sessionId],
        source: session.source
      });
      return resolved ? { ...session, title: resolved.title, titleSource: resolved.source } : session;
    },
    getAgent: async agentId => toAgentMeta((await loadAgents()).find(item => item.id === agentId)),
    getTasks: sessionId => repos.tasks.listBySession(sessionId),
    getTurns: sessionId => repos.events.listTurns(sessionId),
    getEventPage: (sessionId, after, limit) => repos.events.listPage(sessionId, { after, limit }),
    maxEventSequence: sessionId => repos.events.maxSequence(sessionId),
    getSessionUsage: sessionId => repos.usage.getSessionUsage(sessionId),
    getExtraSecrets: async () => collectAgentEnvSecrets(await loadAgents()),
    config: repos.config,
    appVersion: options.appVersion ?? readServerPackageVersion()
  };
}

/** Resolve default CLI export language from persisted platform locale config when `--lang` is omitted. */
export async function resolveStoredTraceLang(config?: ConfigRepository): Promise<TraceExportLang> {
  if (!config) return 'zh';
  try {
    const raw = await config.get(platformLocaleConfigKey);
    if (!raw?.trim()) return 'zh';
    const parsed = JSON.parse(raw) as { locale?: string };
    return normalizeTraceExportLang(parsed.locale) ?? 'zh';
  } catch {
    return 'zh';
  }
}
