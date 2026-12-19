import { afterEach, describe, expect, it } from 'vitest';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { AgentConfig } from '@agent-dock/agent-dock-shared';
import { listExternalSessions, loadExternalSessionTranscript } from './external-sessions.js';

const dirs: string[] = [];

afterEach(async () => {
  await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
});

function makeAgentConfig(overrides: Partial<AgentConfig> = {}): AgentConfig {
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

async function createFakeAcpExternalBinary(dir: string, name: string, argvLogPath: string): Promise<string> {
  const binPath = join(dir, name);
  await writeFile(binPath, `#!/usr/bin/env node
import { writeFileSync } from 'node:fs';
import readline from 'node:readline';

writeFileSync(${JSON.stringify(argvLogPath)}, JSON.stringify(process.argv.slice(2)));
const send = value => process.stdout.write(JSON.stringify(value) + '\\n');
readline.createInterface({ input: process.stdin }).on('line', line => {
  const { id, method, params } = JSON.parse(line);
  if (method === 'initialize') {
    return send({
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: params.protocolVersion,
        agentCapabilities: {
          loadSession: true,
          sessionCapabilities: { list: {} }
        },
        authMethods: []
      }
    });
  }
  if (method === 'session/list') {
    return send({
      jsonrpc: '2.0',
      id,
      result: {
        sessions: [{ sessionId: 'ext-1', cwd: '/tmp/ws', title: 'External Session' }]
      }
    });
  }
  if (method === 'session/load') {
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: params.sessionId,
        update: { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'hi' } }
      }
    });
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: params.sessionId,
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'hello' } }
      }
    });
    return send({ jsonrpc: '2.0', id, result: {} });
  }
});
`, 'utf8');
  await chmod(binPath, 0o755);
  return binPath;
}

describe('loadExternalSessionTranscript spawn failure handling', () => {
  it('rejects cleanly instead of crashing or hanging when agent cwd does not exist', async () => {
    const missingCwd = join(tmpdir(), `agent-dock-missing-cwd-${Date.now()}-${Math.random().toString(16).slice(2)}`);
    await expect(
      loadExternalSessionTranscript(
        {
          id: 'codex',
          name: 'Codex',
          command: process.execPath,
          args: ['-e', 'process.exit(0)'],
          protocol: 'acp',
          cwd: missingCwd,
          env: {},
          permissionMode: 'full-trust',
          timeout: 10,
          capabilities: { pause: false, resume: true }
        },
        'ext-1',
        missingCwd,
        { timeoutMs: 2_000 }
      )
    ).rejects.toThrow();
  });
});

describe('external-sessions cursor-agent --trust resolution (#131)', () => {
  it('injects --trust before acp for cursor-agent under full-trust in both listExternalSessions and loadExternalSessionTranscript', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'agentdock-ext-trust-'));
    dirs.push(cwd);

    const listLog = join(cwd, 'list-argv.json');
    const listBin = await createFakeAcpExternalBinary(cwd, 'cursor-agent', listLog);
    const listResult = await listExternalSessions(
      makeAgentConfig({ command: listBin, args: ['acp'], cwd, permissionMode: 'full-trust' }),
      { timeoutMs: 5_000 }
    );
    expect(listResult).toEqual({
      supported: true,
      sessions: [{ sessionId: 'ext-1', cwd: '/tmp/ws', title: 'External Session' }]
    });
    expect(JSON.parse(await readFile(listLog, 'utf8'))).toEqual(['--trust', 'acp']);

    const loadLog = join(cwd, 'load-argv.json');
    const loadBin = await createFakeAcpExternalBinary(cwd, 'cursor-agent', loadLog);
    const loadResult = await loadExternalSessionTranscript(
      makeAgentConfig({ command: loadBin, args: ['--model', 'gpt-5', 'acp'], cwd, permissionMode: 'full-trust' }),
      'ext-1',
      '/tmp/ws',
      { timeoutMs: 5_000 }
    );
    expect(loadResult.replayed).toBe(true);
    expect(loadResult.turns).toEqual([{
      prompt: 'hi',
      finalText: 'hello',
      events: [{ type: 'text', data: { text: 'hello' } }]
    }]);
    expect(JSON.parse(await readFile(loadLog, 'utf8'))).toEqual(['--model', 'gpt-5', '--trust', 'acp']);
  });

  it('does not inject --trust for non-full-trust modes (ask) in listExternalSessions or loadExternalSessionTranscript', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'agentdock-ext-ask-'));
    dirs.push(cwd);

    const listLog = join(cwd, 'list-ask-argv.json');
    const bin = await createFakeAcpExternalBinary(cwd, 'cursor-agent', listLog);
    await listExternalSessions(
      makeAgentConfig({ command: bin, args: ['acp'], cwd, permissionMode: 'ask' }),
      { timeoutMs: 5_000 }
    );
    expect(JSON.parse(await readFile(listLog, 'utf8'))).toEqual(['acp']);

    const loadLog = join(cwd, 'load-ask-argv.json');
    const loadBin = await createFakeAcpExternalBinary(cwd, 'cursor-agent', loadLog);
    await loadExternalSessionTranscript(
      makeAgentConfig({ command: loadBin, args: ['acp'], cwd, permissionMode: 'ask' }),
      'ext-1',
      '/tmp/ws',
      { timeoutMs: 5_000 }
    );
    expect(JSON.parse(await readFile(loadLog, 'utf8'))).toEqual(['acp']);
  });

  it('does not duplicate --trust when --trust or --trust=true is already configured', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'agentdock-ext-dedup-'));
    dirs.push(cwd);

    const trustLog = join(cwd, 'trust-dedup.json');
    const trustBin = await createFakeAcpExternalBinary(cwd, 'cursor-agent', trustLog);
    await listExternalSessions(
      makeAgentConfig({ command: trustBin, args: ['--trust', 'acp'], cwd, permissionMode: 'full-trust' }),
      { timeoutMs: 5_000 }
    );
    expect(JSON.parse(await readFile(trustLog, 'utf8'))).toEqual(['--trust', 'acp']);

    const trustEqLog = join(cwd, 'trust-eq-dedup.json');
    const trustEqBin = await createFakeAcpExternalBinary(cwd, 'cursor-agent', trustEqLog);
    await loadExternalSessionTranscript(
      makeAgentConfig({ command: trustEqBin, args: ['--trust=true', 'acp'], cwd, permissionMode: 'full-trust' }),
      'ext-1',
      '/tmp/ws',
      { timeoutMs: 5_000 }
    );
    expect(JSON.parse(await readFile(trustEqLog, 'utf8'))).toEqual(['--trust=true', 'acp']);
  });

  it('leaves non-cursor agents untouched even under full-trust', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'agentdock-ext-codex-'));
    dirs.push(cwd);

    const codexListLog = join(cwd, 'codex-list.json');
    const codexBin = await createFakeAcpExternalBinary(cwd, 'codex', codexListLog);
    await listExternalSessions(
      makeAgentConfig({ id: 'codex', name: 'Codex', command: codexBin, args: ['acp'], cwd, permissionMode: 'full-trust' }),
      { timeoutMs: 5_000 }
    );
    expect(JSON.parse(await readFile(codexListLog, 'utf8'))).toEqual(['acp']);

    const codexLoadLog = join(cwd, 'codex-load.json');
    const codexLoadBin = await createFakeAcpExternalBinary(cwd, 'codex', codexLoadLog);
    await loadExternalSessionTranscript(
      makeAgentConfig({ id: 'codex', name: 'Codex', command: codexLoadBin, args: ['acp'], cwd, permissionMode: 'full-trust' }),
      'ext-1',
      '/tmp/ws',
      { timeoutMs: 5_000 }
    );
    expect(JSON.parse(await readFile(codexLoadLog, 'utf8'))).toEqual(['acp']);
  });
});
