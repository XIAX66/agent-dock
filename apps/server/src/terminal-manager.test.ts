import { describe, expect, it, vi } from 'vitest';
import { buildSshTerminalCommand, encodeFrame, parseTerminalFrame, resolveLoginShell, TerminalManager } from './terminal-manager.js';

describe('parseTerminalFrame', () => {
  it('accepts input frames', () => {
    expect(parseTerminalFrame(JSON.stringify({ type: 'input', data: 'ls\n' }))).toEqual({ type: 'input', data: 'ls\n' });
  });
  it('accepts resize frames and clamps to sane integer bounds', () => {
    expect(parseTerminalFrame(JSON.stringify({ type: 'resize', cols: 120.9, rows: 40 }))).toEqual({ type: 'resize', cols: 120, rows: 40 });
    expect(parseTerminalFrame(JSON.stringify({ type: 'resize', cols: 0, rows: -5 }))).toEqual({ type: 'resize', cols: 1, rows: 1 });
    expect(parseTerminalFrame(JSON.stringify({ type: 'resize', cols: 99999, rows: 99999 }))).toEqual({ type: 'resize', cols: 1000, rows: 1000 });
  });
  it.each([
    ['not json'],
    ['null'],
    ['{}'],
    [JSON.stringify({ type: 'output', data: 'x' })],
    [JSON.stringify({ type: 'input', data: '' })],
    [JSON.stringify({ type: 'input', data: 42 })],
    [JSON.stringify({ type: 'resize', cols: 80 })],
    [JSON.stringify({ type: 'resize', cols: 'a', rows: 40 })],
  ])('rejects %s', raw => {
    expect(parseTerminalFrame(raw)).toBeNull();
  });
});

describe('encodeFrame', () => {
  it('round-trips through parse for input frames', () => {
    const frame = { type: 'input' as const, data: 'echo hi\n' };
    expect(parseTerminalFrame(encodeFrame(frame))).toEqual(frame);
  });
});

describe('resolveLoginShell', () => {
  it('uses $SHELL with login flag when set', () => {
    expect(resolveLoginShell({ SHELL: '/opt/homebrew/bin/zsh' })).toEqual({ file: '/opt/homebrew/bin/zsh', args: ['-l'] });
  });
  it('falls back to zsh on darwin without $SHELL', () => {
    const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
    Object.defineProperty(process, 'platform', { value: 'darwin' });
    try { expect(resolveLoginShell({})).toEqual({ file: '/bin/zsh', args: ['-l'] }); }
    finally { if (originalPlatform) Object.defineProperty(process, 'platform', originalPlatform); }
  });
  it('falls back to bash on other platforms', () => {
    const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
    Object.defineProperty(process, 'platform', { value: 'linux' });
    try { expect(resolveLoginShell({})).toEqual({ file: '/bin/bash', args: ['-l'] }); }
    finally { if (originalPlatform) Object.defineProperty(process, 'platform', originalPlatform); }
  });
  it('falls back to ComSpec or cmd.exe on Windows without $SHELL', () => {
    const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
    Object.defineProperty(process, 'platform', { value: 'win32' });
    try {
      expect(resolveLoginShell({ ComSpec: 'C:\\Windows\\System32\\cmd.exe' })).toEqual({ file: 'C:\\Windows\\System32\\cmd.exe', args: [] });
      expect(resolveLoginShell({})).toEqual({ file: 'cmd.exe', args: [] });
    } finally {
      if (originalPlatform) Object.defineProperty(process, 'platform', originalPlatform);
    }
  });
});

describe('buildSshTerminalCommand & SSH keepalive', () => {
  it('wraps remote shell in an isolated tmux session with graceful login-shell fallback', () => {
    const cmd = buildSshTerminalCommand('ses_abc-123/xyz', "/home/dev/my's repo");
    expect(cmd).toContain(`cd '/home/dev/my'\\''s repo' || exit 1;`);
    expect(cmd).toContain('command -v tmux >/dev/null 2>&1');
    expect(cmd).toContain(`tmux -L agentdock-term -f /dev/null new-session -A -s 'ad_ses_abc-123_xyz'`);
    expect(cmd).toContain('status off');
    expect(cmd).toContain('exec "${SHELL:-/bin/sh}" -l');
  });

  it('spawns ssh -tt with keepalive options and detached tmux attach command for sshHost sessions', () => {
    const fakePty = {
      write: vi.fn(),
      resize: vi.fn(),
      kill: vi.fn(),
      onData: vi.fn(),
      onExit: vi.fn()
    };
    const spawnSpy = vi.fn(() => fakePty as any);
    const manager = new TerminalManager({ spawn: spawnSpy });
    manager.attach('ses_remote_1', '/srv/project', { send: vi.fn(), alive: true }, { sshHost: 'devbox' });

    expect(spawnSpy).toHaveBeenCalledTimes(1);
    const [file, args] = spawnSpy.mock.calls[0] as unknown as [string, string[]];
    expect(file).toBe('ssh');
    expect(args).toContain('-tt');
    expect(args).toContain('ServerAliveInterval=15');
    expect(args).toContain('ServerAliveCountMax=3');
    expect(args).toContain('devbox');
    expect(args.at(-1)).toContain(`new-session -A -s 'ad_ses_remote_1'`);

    // closeAll kills only the local ssh pty client (detaching tmux on remote without killing tmux session).
    manager.closeAll();
    expect(fakePty.kill).toHaveBeenCalledTimes(1);
  });
});
