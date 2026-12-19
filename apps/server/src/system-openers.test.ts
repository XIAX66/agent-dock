import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { isAllowedNodeProxyPath } from '@agent-dock/agent-dock-shared';
import { buildApp } from './app.js';
import { issueMasterToken, issueSessionToken, sessionTokenAllows } from './web-access.js';
import {
  buildOpenLaunchCommand,
  createSystemOpenerService,
  detectSystemOpenerRecords,
  parseAndResolveOpenPath,
  parseDesktopExecBinary,
  type LaunchCommand
} from './system-openers.js';

const tempDirs: string[] = [];

function makeTempDir(prefix = 'agentdock-openers-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('system-openers: cross-platform client detection', () => {
  it('detects macOS apps in priority order and falls back to Finder', () => {
    const existing = new Set([
      '/Applications/Visual Studio Code.app',
      '/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code',
      '/Applications/Cursor.app',
      '/Applications/Cursor.app/Contents/Resources/app/bin/cursor',
      '/Applications/Antigravity.app',
      '/Users/tester/Applications/Trae.app',
      '/Users/tester/Applications/JetBrains Toolbox/WebStorm.app'
    ]);
    const execs = new Set([
      '/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code',
      '/Applications/Cursor.app/Contents/Resources/app/bin/cursor',
      '/usr/local/bin/zed'
    ]);
    const detected = detectSystemOpenerRecords({
      platform: 'darwin',
      homeDir: '/Users/tester',
      env: { PATH: '/usr/local/bin:/usr/bin' },
      existsSync: target => existing.has(target),
      isExecutableSync: target => execs.has(target)
    });

    expect(detected.platform).toBe('darwin');
    expect(detected.records.map(item => item.id)).toEqual([
      'cursor',
      'trae',
      'vscode',
      'antigravity',
      'zed',
      'webstorm',
      'finder'
    ]);
    expect(detected.defaultAppId).toBe('cursor');
    expect(detected.records.at(-1)).toMatchObject({ id: 'finder', kind: 'file_manager', available: true });
  });

  it('falls back to Finder on macOS when no editors are installed', () => {
    const detected = detectSystemOpenerRecords({
      platform: 'darwin',
      homeDir: '/Users/empty',
      env: { PATH: '' },
      existsSync: () => false,
      isExecutableSync: () => false
    });
    expect(detected.records.map(item => item.id)).toEqual(['finder']);
    expect(detected.defaultAppId).toBe('finder');
  });

  it('detects Windows editors via LOCALAPPDATA, ProgramFiles, JetBrains versioned dir, and .cmd sibling .exe', () => {
    const execs = new Set([
      'C:\\Users\\dev\\AppData\\Local\\Programs\\Trae\\Trae.exe',
      'C:\\Program Files\\Microsoft VS Code\\Code.exe',
      'C:\\Program Files\\JetBrains\\WebStorm 2025.2\\bin\\webstorm64.exe',
      'D:\\Tools\\Cursor\\Cursor.exe'
    ]);
    const existing = new Set([
      'C:\\Program Files\\JetBrains',
      'D:\\Tools\\Cursor\\bin\\cursor.cmd'
    ]);
    const detected = detectSystemOpenerRecords({
      platform: 'win32',
      homeDir: 'C:\\Users\\dev',
      env: {
        LOCALAPPDATA: 'C:\\Users\\dev\\AppData\\Local',
        ProgramFiles: 'C:\\Program Files',
        'ProgramFiles(x86)': 'C:\\Program Files (x86)',
        PATH: 'D:\\Tools\\Cursor\\bin;C:\\Windows\\System32'
      },
      existsSync: target => existing.has(target),
      isExecutableSync: target => execs.has(target),
      readdirSync: dir => (dir === 'C:\\Program Files\\JetBrains' ? ['WebStorm 2025.2', 'Other'] : [])
    });

    expect(detected.platform).toBe('win32');
    expect(detected.records.map(item => item.id)).toEqual(['cursor', 'trae', 'vscode', 'webstorm', 'explorer']);
    expect(detected.defaultAppId).toBe('cursor');
    expect(detected.records[0]?.executablePath).toBe('D:\\Tools\\Cursor\\Cursor.exe');
  });

  it('detects Linux editors via PATH and .desktop Exec entries, falling back to xdg-open', () => {
    const desktopFiles: Record<string, string> = {
      '/usr/share/applications/cursor.desktop': '[Desktop Entry]\nName=Cursor\nExec=env ELECTRON_OZONE_PLATFORM_HINT=auto "/opt/Cursor/cursor" --no-sandbox %F\n',
      '/home/dev/.local/share/applications/dev.zed.Zed.desktop': '[Desktop Entry]\nExec=/opt/zed/bin/zed %U\n'
    };
    const execs = new Set([
      '/opt/Cursor/cursor',
      '/usr/bin/code',
      '/opt/zed/bin/zed',
      '/usr/bin/xdg-open'
    ]);
    const detected = detectSystemOpenerRecords({
      platform: 'linux',
      homeDir: '/home/dev',
      env: { PATH: '/usr/local/bin:/usr/bin' },
      existsSync: target => target in desktopFiles,
      isExecutableSync: target => execs.has(target),
      readFileSync: target => desktopFiles[target] ?? ''
    });

    expect(detected.platform).toBe('linux');
    expect(detected.records.map(item => item.id)).toEqual(['cursor', 'vscode', 'zed', 'file_manager']);
    expect(detected.defaultAppId).toBe('cursor');
    expect(detected.records[0]?.executablePath).toBe('/opt/Cursor/cursor');
    expect(detected.records[3]?.executablePath).toBe('/usr/bin/xdg-open');
  });

  it('parses Linux .desktop Exec binaries safely without shell expansion', () => {
    expect(parseDesktopExecBinary('Exec=/usr/share/code/code --unity-launch %F')).toBe('/usr/share/code/code');
    expect(parseDesktopExecBinary('Exec=env FOO=bar "/opt/My App/bin/app" %U')).toBe('/opt/My App/bin/app');
    expect(parseDesktopExecBinary('Exec=%U')).toBeUndefined();
  });

  it('caches detection results within TTL and refreshes on demand', () => {
    let clock = 1_000;
    let hasCursor = false;
    const service = createSystemOpenerService({
      platform: 'darwin',
      homeDir: '/Users/tester',
      env: { PATH: '' },
      now: () => clock,
      cacheTtlMs: 30_000,
      existsSync: target => hasCursor && target === '/Applications/Cursor.app',
      isExecutableSync: () => false
    });

    expect(service.getOpeners().defaultAppId).toBe('finder');
    hasCursor = true;
    // Still inside TTL
    clock += 10_000;
    expect(service.getOpeners().defaultAppId).toBe('finder');
    // Explicit refresh bypasses cache
    expect(service.getOpeners({ refresh: true }).defaultAppId).toBe('cursor');
    // After TTL expires, refreshes automatically
    hasCursor = false;
    clock += 31_000;
    expect(service.getOpeners().defaultAppId).toBe('finder');
  });
});

describe('system-openers: path decoding, anchor parsing & argv construction', () => {
  it('decodes file:// URLs with Chinese chars, spaces, and #L line ranges', () => {
    const parsed = parseAndResolveOpenPath('file:///Users/codeax/%E6%96%87%E6%A1%A3/my%20note.md#L12-L20', {
      platform: 'darwin',
      homeDir: '/Users/codeax'
    });
    expect(parsed).toEqual({
      path: '/Users/codeax/文档/my note.md',
      line: 12,
      endLine: 20
    });
  });

  it('parses relative paths with cwd and :line:column suffixes', () => {
    const parsed = parseAndResolveOpenPath('apps/server/src/app.ts:42:7', {
      cwd: '/Users/codeax/workspace/agent-dock',
      platform: 'darwin',
      homeDir: '/Users/codeax',
      existsSync: () => false
    });
    expect(parsed).toEqual({
      path: '/Users/codeax/workspace/agent-dock/apps/server/src/app.ts',
      line: 42,
      column: 7
    });
  });

  it('parses Windows file:// URLs and Windows drive paths with :line:col without breaking drive letter', () => {
    const fromUrl = parseAndResolveOpenPath('file:///C:/Users/dev/My%20Repo/src/index.ts#L15', {
      platform: 'win32',
      homeDir: 'C:\\Users\\dev'
    });
    expect(fromUrl).toEqual({
      path: 'C:\\Users\\dev\\My Repo\\src\\index.ts',
      line: 15
    });

    const fromWinPath = parseAndResolveOpenPath('C:\\Users\\dev\\repo\\main.ts:28:4', {
      platform: 'win32',
      homeDir: 'C:\\Users\\dev',
      existsSync: () => false
    });
    expect(fromWinPath).toEqual({
      path: 'C:\\Users\\dev\\repo\\main.ts',
      line: 28,
      column: 4
    });
  });

  it('expands ~ home paths and rejects unsafe schemes, control chars, or missing cwd', () => {
    expect(parseAndResolveOpenPath('~/notes/plan.md', { platform: 'darwin', homeDir: '/Users/codeax' })).toEqual({
      path: '/Users/codeax/notes/plan.md'
    });

    expect(() => parseAndResolveOpenPath('https://example.com/a.ts', { platform: 'darwin' })).toThrow(/仅支持本地/);
    expect(() => parseAndResolveOpenPath('file://evil.example/etc/passwd', { platform: 'darwin' })).toThrow(/本机/);
    expect(() => parseAndResolveOpenPath('/tmp/bad\0path', { platform: 'darwin' })).toThrow(/非法/);
    expect(() => parseAndResolveOpenPath('apps/server/src/app.ts', { platform: 'darwin' })).toThrow(/cwd/);
  });

  it('builds safe argv arrays for macOS, Windows, and Linux without shell concatenation', () => {
    const trickyPath = '/tmp/a; rm -rf /; $(whoami).ts';

    // macOS Finder reveal file vs open dir
    expect(buildOpenLaunchCommand({
      platform: 'darwin',
      opener: { id: 'finder', name: 'Finder', kind: 'file_manager', available: true, executablePath: '/usr/bin/open' },
      resolvedPath: trickyPath,
      targetKind: 'file',
      mode: 'reveal'
    })).toEqual({ command: '/usr/bin/open', args: ['-R', trickyPath] });

    expect(buildOpenLaunchCommand({
      platform: 'darwin',
      opener: { id: 'finder', name: 'Finder', kind: 'file_manager', available: true, executablePath: '/usr/bin/open' },
      resolvedPath: '/tmp/workspace',
      targetKind: 'directory',
      mode: 'reveal'
    })).toEqual({ command: '/usr/bin/open', args: ['/tmp/workspace'] });

    // macOS Cursor: bundle open for directory, CLI --goto for line jump
    const macCursor = {
      id: 'cursor',
      name: 'Cursor',
      kind: 'editor' as const,
      available: true,
      lineArgStyle: 'vscode' as const,
      appBundlePath: '/Applications/Cursor.app',
      executablePath: '/Applications/Cursor.app/Contents/Resources/app/bin/cursor'
    };
    expect(buildOpenLaunchCommand({
      platform: 'darwin',
      opener: macCursor,
      resolvedPath: '/tmp/workspace',
      targetKind: 'directory',
      mode: 'open'
    })).toEqual({ command: '/usr/bin/open', args: ['-a', '/Applications/Cursor.app', '/tmp/workspace'] });

    expect(buildOpenLaunchCommand({
      platform: 'darwin',
      opener: macCursor,
      resolvedPath: trickyPath,
      targetKind: 'file',
      mode: 'open',
      line: 12,
      column: 3
    })).toEqual({
      command: '/Applications/Cursor.app/Contents/Resources/app/bin/cursor',
      args: ['--goto', `${trickyPath}:12:3`]
    });

    // Windows Explorer reveal file vs open dir
    expect(buildOpenLaunchCommand({
      platform: 'win32',
      opener: { id: 'explorer', name: 'File Explorer', kind: 'file_manager', available: true, executablePath: 'explorer.exe' },
      resolvedPath: 'C:\\Users\\dev\\my file.ts',
      targetKind: 'file',
      mode: 'reveal'
    })).toEqual({ command: 'explorer.exe', args: ['/select,C:\\Users\\dev\\my file.ts'] });

    expect(buildOpenLaunchCommand({
      platform: 'win32',
      opener: { id: 'explorer', name: 'File Explorer', kind: 'file_manager', available: true, executablePath: 'explorer.exe' },
      resolvedPath: 'C:\\Users\\dev\\repo',
      targetKind: 'directory',
      mode: 'reveal'
    })).toEqual({ command: 'explorer.exe', args: ['C:\\Users\\dev\\repo'] });

    // Linux reveal file opens parent dir via xdg-open
    expect(buildOpenLaunchCommand({
      platform: 'linux',
      opener: { id: 'file_manager', name: 'File Manager', kind: 'file_manager', available: true, executablePath: '/usr/bin/xdg-open' },
      resolvedPath: '/home/dev/repo/src/app.ts',
      targetKind: 'file',
      mode: 'reveal'
    })).toEqual({ command: '/usr/bin/xdg-open', args: ['/home/dev/repo/src'] });

    // Zed and JetBrains line argument styles
    expect(buildOpenLaunchCommand({
      platform: 'linux',
      opener: { id: 'zed', name: 'Zed', kind: 'editor', available: true, lineArgStyle: 'zed', executablePath: '/usr/bin/zed' },
      resolvedPath: '/home/dev/a.ts',
      targetKind: 'file',
      mode: 'open',
      line: 9,
      column: 2
    })).toEqual({ command: '/usr/bin/zed', args: ['/home/dev/a.ts:9:2'] });

    expect(buildOpenLaunchCommand({
      platform: 'linux',
      opener: { id: 'webstorm', name: 'WebStorm', kind: 'editor', available: true, lineArgStyle: 'jetbrains', executablePath: '/usr/bin/webstorm' },
      resolvedPath: '/home/dev/a.ts',
      targetKind: 'file',
      mode: 'open',
      line: 9
    })).toEqual({ command: '/usr/bin/webstorm', args: ['--line', '9', '/home/dev/a.ts'] });
  });

  it('validates path existence on disk and invokes injected launcher safely', async () => {
    const dir = makeTempDir();
    const file = join(dir, 'hello.ts');
    writeFileSync(file, 'export const x = 1;\n');
    const sub = join(dir, 'nested');
    mkdirSync(sub);

    const launched: LaunchCommand[] = [];
    const service = createSystemOpenerService({
      platform: 'darwin',
      homeDir: dir,
      env: { PATH: '' },
      existsSync: target => target === '/Applications/Cursor.app' || target === file || target === sub || target === dir,
      isExecutableSync: () => false,
      launch: async spec => { launched.push(spec); }
    });

    const revealRes = await service.openPath({ path: 'hello.ts', cwd: dir, mode: 'reveal' });
    expect(revealRes).toEqual({
      ok: true,
      appId: 'finder',
      appName: 'Finder',
      resolvedPath: file,
      targetKind: 'file',
      mode: 'reveal'
    });
    expect(launched[0]).toEqual({ command: '/usr/bin/open', args: ['-R', file] });

    const dirRes = await service.openPath({ path: sub, appId: 'cursor', mode: 'open' });
    expect(dirRes).toEqual({
      ok: true,
      appId: 'cursor',
      appName: 'Cursor',
      resolvedPath: sub,
      targetKind: 'directory',
      mode: 'open'
    });
    expect(launched[1]).toEqual({ command: '/usr/bin/open', args: ['-a', '/Applications/Cursor.app', sub] });

    await expect(service.openPath({ path: join(dir, 'missing.ts'), mode: 'reveal' }))
      .rejects.toMatchObject({ code: 'PATH_NOT_FOUND', statusCode: 404 });

    await expect(service.openPath({ path: file, appId: 'nonexistent-ide', mode: 'open' }))
      .rejects.toMatchObject({ code: 'OPENER_UNAVAILABLE', statusCode: 404 });
  });
});

describe('system-openers: HTTP routes & auth/proxy guardrails', () => {
  const minimalRuntime = {
    subscribe: () => () => undefined,
    listAgents: async () => [],
    listSessions: async () => [],
    getSession: async () => undefined
  } as unknown as Parameters<typeof buildApp>[0];

  it('blocks restricted session tokens and cross-node proxy paths while allowing master auth', async () => {
    expect(sessionTokenAllows('GET', '/api/system/openers', 'ses_1')).toBe(false);
    expect(sessionTokenAllows('POST', '/api/system/open-path', 'ses_1')).toBe(false);
    expect(isAllowedNodeProxyPath('/api/system/openers')).toBe(false);
    expect(isAllowedNodeProxyPath('/api/system/open-path')).toBe(false);

    const secret = 'test-secret-for-openers-auth-guard-0123456789';
    const masterToken = issueMasterToken(secret);
    const sessionToken = issueSessionToken('ses_1', secret);
    const remote = { remoteAddress: '198.51.100.25', headers: { host: 'dock.example.com' } };

    const dir = makeTempDir();
    const file = join(dir, 'readme.md');
    writeFileSync(file, '# hi\n');
    const launch = vi.fn(async () => undefined);

    const openers = createSystemOpenerService({
      platform: 'darwin',
      homeDir: dir,
      env: { PATH: '' },
      existsSync: target => target === '/Applications/Cursor.app' || target === file || target === dir,
      isExecutableSync: () => false,
      launch
    });

    const app = await buildApp(minimalRuntime, {
      webAuth: { enabled: true, secret },
      system: { platform: 'darwin', openers }
    });

    try {
      // Session-scoped share token must be blocked on both endpoints
      const sessionGet = await app.inject({ method: 'GET', url: `/api/system/openers?t=${sessionToken}`, ...remote });
      expect(sessionGet.statusCode).toBe(403);

      const sessionPost = await app.inject({
        method: 'POST',
        url: `/api/system/open-path?t=${sessionToken}`,
        payload: { path: file, mode: 'reveal' },
        ...remote
      });
      expect(sessionPost.statusCode).toBe(403);
      expect(launch).not.toHaveBeenCalled();

      // Master token succeeds
      const masterGet = await app.inject({ method: 'GET', url: `/api/system/openers?t=${masterToken}`, ...remote });
      expect(masterGet.statusCode).toBe(200);
      expect(masterGet.json()).toEqual({
        platform: 'darwin',
        defaultAppId: 'cursor',
        apps: [
          { id: 'cursor', name: 'Cursor', kind: 'editor', available: true },
          { id: 'finder', name: 'Finder', kind: 'file_manager', available: true }
        ]
      });

      const masterPost = await app.inject({
        method: 'POST',
        url: `/api/system/open-path?t=${masterToken}`,
        payload: { path: file, appId: 'cursor', mode: 'open' },
        ...remote
      });
      expect(masterPost.statusCode).toBe(200);
      expect(masterPost.json()).toMatchObject({ ok: true, appId: 'cursor', resolvedPath: file, targetKind: 'file' });
      expect(launch).toHaveBeenCalledTimes(1);

      // Missing path returns 404
      const missingRes = await app.inject({
        method: 'POST',
        url: `/api/system/open-path?t=${masterToken}`,
        payload: { path: join(dir, 'nope.txt'), mode: 'reveal' },
        ...remote
      });
      expect(missingRes.statusCode).toBe(404);
      expect(missingRes.json().error.code).toBe('PATH_NOT_FOUND');

      // Invalid payload returns 400
      const badModeRes = await app.inject({
        method: 'POST',
        url: `/api/system/open-path?t=${masterToken}`,
        payload: { path: file, mode: 'exec' },
        ...remote
      });
      expect(badModeRes.statusCode).toBe(400);
    } finally {
      await app.close();
    }
  });
});
