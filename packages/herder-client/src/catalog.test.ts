import { describe, expect, it } from 'vitest';
import { discoverHerdrBuiltinAgents, resolveHerdrShellExecutable } from './catalog.js';

describe('discoverHerdrBuiltinAgents', () => {
  it('discovers installed Herdr-native CLIs such as omp with pty + herder engine', () => {
    const discovered = discoverHerdrBuiltinAgents({
      dependencies: {
        commandExists: command => command === 'omp' || command === 'hermes',
        cliVersion: command => `${command} 1.2.3`
      }
    });

    expect(discovered).toEqual([
      {
        id: 'hermes',
        name: 'Hermes',
        command: 'hermes',
        args: [],
        protocol: 'pty',
        engine: 'herder',
        env: {},
        permissionMode: 'full-trust',
        timeout: 600,
        capabilities: { pause: false, resume: true },
        builtin: true,
        version: 'hermes 1.2.3'
      },
      {
        id: 'omp',
        name: 'OMP',
        command: 'omp',
        args: [],
        protocol: 'pty',
        engine: 'herder',
        env: {},
        permissionMode: 'full-trust',
        timeout: 600,
        capabilities: { pause: false, resume: true },
        builtin: true,
        version: 'omp 1.2.3'
      }
    ]);
  });

  it('excludes agents already covered by agentId, herdrKind, or CLI command', () => {
    const discovered = discoverHerdrBuiltinAgents({
      excludeIds: ['pi', 'agy'],
      excludeCommands: ['/usr/local/bin/claude', 'kiro-cli-chat'],
      dependencies: {
        commandExists: command => ['pi', 'agy', 'claude', 'kiro', 'omp'].includes(command),
        cliVersion: () => '2.0.0'
      }
    });

    expect(discovered.map(agent => agent.id)).toEqual(['omp']);
  });

  it('omits version when cliVersion returns undefined', () => {
    const discovered = discoverHerdrBuiltinAgents({
      dependencies: {
        commandExists: command => command === 'omp',
        cliVersion: () => undefined
      }
    });

    expect(discovered).toHaveLength(1);
    expect(discovered[0]).not.toHaveProperty('version');
    expect(discovered[0]).toMatchObject({
      id: 'omp',
      command: 'omp',
      protocol: 'pty',
      engine: 'herder',
      builtin: true
    });
  });

  it('does not treat bare `cursor` IDE launcher as the Cursor Agent CLI executable', () => {
    const discovered = discoverHerdrBuiltinAgents({
      dependencies: {
        commandExists: command => command === 'cursor',
        cliVersion: () => '1.0.0'
      }
    });
    expect(discovered.some(agent => agent.id === 'cursor')).toBe(false);
    expect(resolveHerdrShellExecutable({ id: 'cursor', command: 'cursor' }, command => command === 'cursor')).toBe('cursor-agent');
  });
});
