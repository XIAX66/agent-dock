import { afterEach, describe, expect, it } from 'vitest';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AgentConfig } from '@agent-dock/agent-dock-shared';
import { AcpxAdapter, listAcpxBuiltinAgents, resolveAcpxAgentArgv } from './index.js';

const dirs: string[] = [];

afterEach(async () => {
  await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
});

function cursorAgentConfig(overrides: Partial<AgentConfig> = {}): AgentConfig {
  return {
    id: 'cursor',
    name: 'Cursor Agent',
    command: 'cursor-agent',
    args: ['acp'],
    protocol: 'acp',
    env: {},
    permissionMode: 'full-trust',
    timeout: 10,
    capabilities: { pause: false, resume: true },
    builtin: true,
    ...overrides
  };
}

async function createFakeCursorAgentBinary(dir: string, name: string, argvLogPath: string): Promise<string> {
  const binPath = join(dir, name);
  await writeFile(binPath, `#!/usr/bin/env node
import { writeFileSync } from 'node:fs';
import readline from 'node:readline';

writeFileSync(${JSON.stringify(argvLogPath)}, JSON.stringify(process.argv.slice(2)));
const send = value => process.stdout.write(JSON.stringify(value) + '\\n');
readline.createInterface({ input: process.stdin }).on('line', line => {
  const { id, method, params } = JSON.parse(line);
  if (method === 'initialize') {
    return send({ jsonrpc: '2.0', id, result: { protocolVersion: params.protocolVersion, agentCapabilities: {}, authMethods: [] } });
  }
  if (method === 'session/new') {
    return send({ jsonrpc: '2.0', id, result: { sessionId: 'cursor-session-1' } });
  }
  if (method === 'session/prompt') {
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'cursor-session-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok' } } } });
    return send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } });
  }
});
`, 'utf8');
  await chmod(binPath, 0o755);
  return binPath;
}

describe('cursor-agent ACP --trust resolution (#125)', () => {
  it('injects --trust before acp under full-trust for cursor-agent, agent, cursor agent, and custom cursor id', () => {
    expect(resolveAcpxAgentArgv(cursorAgentConfig())).toEqual(['cursor-agent', '--trust', 'acp']);
    expect(resolveAcpxAgentArgv(cursorAgentConfig({
      command: '/usr/local/bin/cursor-agent',
      args: ['--model', 'gpt-5', 'acp']
    }))).toEqual(['/usr/local/bin/cursor-agent', '--model', 'gpt-5', '--trust', 'acp']);
    expect(resolveAcpxAgentArgv(cursorAgentConfig({
      id: 'custom-agent-bin',
      command: '/Users/codeax/.local/bin/agent',
      args: ['acp']
    }))).toEqual(['/Users/codeax/.local/bin/agent', '--trust', 'acp']);
    expect(resolveAcpxAgentArgv(cursorAgentConfig({
      id: 'custom-cursor-subcmd',
      command: 'cursor',
      args: ['agent', 'acp']
    }))).toEqual(['cursor', 'agent', '--trust', 'acp']);
    expect(resolveAcpxAgentArgv(cursorAgentConfig({
      id: 'cursor',
      command: '/opt/bin/my-cursor-wrapper',
      args: ['acp']
    }))).toEqual(['/opt/bin/my-cursor-wrapper', '--trust', 'acp']);
  });

  it('deduplicates only when --trust is already present, and still injects --trust alongside --force, -f, or --yolo', () => {
    expect(resolveAcpxAgentArgv(cursorAgentConfig({ args: ['--trust', 'acp'] }))).toEqual(['cursor-agent', '--trust', 'acp']);
    expect(resolveAcpxAgentArgv(cursorAgentConfig({ args: ['--trust=true', 'acp'] }))).toEqual(['cursor-agent', '--trust=true', 'acp']);
    expect(resolveAcpxAgentArgv(cursorAgentConfig({ args: ['acp', '--trust'] }))).toEqual(['cursor-agent', 'acp', '--trust']);
    for (const flag of ['--force', '-f', '--yolo']) {
      expect(resolveAcpxAgentArgv(cursorAgentConfig({ args: [flag, 'acp'] }))).toEqual(['cursor-agent', flag, '--trust', 'acp']);
    }
  });

  it('leaves non-full-trust permissionModes and non-cursor/non-acp commands untouched', () => {
    for (const permissionMode of ['ask', 'approve-reads', 'deny-all'] as const) {
      expect(resolveAcpxAgentArgv(cursorAgentConfig({ permissionMode }))).toEqual(['cursor-agent', 'acp']);
    }
    expect(resolveAcpxAgentArgv(cursorAgentConfig({
      id: 'codex',
      command: 'codex',
      args: ['acp']
    }))).toEqual(['codex', 'acp']);
    expect(resolveAcpxAgentArgv(cursorAgentConfig({
      id: 'custom-cursor-ide',
      command: 'cursor',
      args: ['acp']
    }))).toEqual(['cursor', 'acp']);
    expect(resolveAcpxAgentArgv(cursorAgentConfig({
      args: ['--version']
    }))).toEqual(['cursor-agent', '--version']);
  });

  it('keeps cursor default args as [acp] in listAcpxBuiltinAgents() so switching permissionMode to ask does not leave --trust behind', () => {
    const cursor = listAcpxBuiltinAgents().find(agent => agent.id === 'cursor');
    expect(cursor).toEqual({ id: 'cursor', argv: ['cursor-agent', 'acp'] });

    const persistedBuiltin = cursorAgentConfig({
      command: cursor!.argv[0]!,
      args: cursor!.argv.slice(1),
      permissionMode: 'full-trust'
    });
    expect(resolveAcpxAgentArgv(persistedBuiltin)).toEqual(['cursor-agent', '--trust', 'acp']);
    expect(resolveAcpxAgentArgv({ ...persistedBuiltin, permissionMode: 'ask' })).toEqual(['cursor-agent', 'acp']);
    expect(resolveAcpxAgentArgv({ ...persistedBuiltin, permissionMode: 'approve-reads' })).toEqual(['cursor-agent', 'acp']);
    expect(resolveAcpxAgentArgv({ ...persistedBuiltin, permissionMode: 'deny-all' })).toEqual(['cursor-agent', 'acp']);
  });

  it('spawns cursor-agent with --trust before acp in AcpxAdapter under full-trust and without it under ask', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'agentdock-cursor-trust-'));
    dirs.push(cwd);

    const trustedLog = join(cwd, 'trusted-argv.json');
    const trustedBin = await createFakeCursorAgentBinary(cwd, 'cursor-agent', trustedLog);
    const trustedAdapter = new AcpxAdapter(
      cursorAgentConfig({ command: trustedBin, args: ['acp'], cwd, permissionMode: 'full-trust' }),
      { sessionKey: `cursor-trusted-${crypto.randomUUID()}`, onEvent: () => {} }
    );
    try {
      await trustedAdapter.start();
      await trustedAdapter.send('hello');
    } finally {
      await trustedAdapter.stop({ discardSession: true });
    }
    expect(JSON.parse(await readFile(trustedLog, 'utf8'))).toEqual(['--trust', 'acp']);

    const askLog = join(cwd, 'ask-argv.json');
    const askBinDir = await mkdtemp(join(tmpdir(), 'agentdock-cursor-ask-'));
    dirs.push(askBinDir);
    const askBin = await createFakeCursorAgentBinary(askBinDir, 'cursor-agent', askLog);
    const askAdapter = new AcpxAdapter(
      cursorAgentConfig({ command: askBin, args: ['acp'], cwd, permissionMode: 'ask' }),
      { sessionKey: `cursor-ask-${crypto.randomUUID()}`, onEvent: () => {} }
    );
    try {
      await askAdapter.start();
    } finally {
      await askAdapter.stop({ discardSession: true });
    }
    expect(JSON.parse(await readFile(askLog, 'utf8'))).toEqual(['acp']);
  });
});
