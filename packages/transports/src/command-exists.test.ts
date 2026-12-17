import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { commandExists, probeAgent, withLocalBinInPath } from './index.js';

const dirs: string[] = [];
afterEach(async () => { await Promise.all(dirs.splice(0).map(path => rm(path, { recursive: true, force: true }))); });

it('recognizes the running Node executable and allows ACP sessions', () => {
  expect(commandExists(process.execPath)).toBe(true);
  expect(probeAgent({ id: 'test', name: 'Test', command: process.execPath, args: [], protocol: 'acp', env: {}, permissionMode: 'ask', timeout: 10, capabilities: { pause: false, resume: true }, builtin: false }).available).toBe(true);
});

it('rejects missing paths and directories', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'agentdock-command-'));
  dirs.push(dir);
  expect(commandExists(join(dir, 'missing.exe'))).toBe(false);
  expect(commandExists(dir)).toBe(false);
});

it.skipIf(process.platform === 'win32')('rejects files without executable permission on POSIX', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'agentdock-command-'));
  dirs.push(dir);
  const file = join(dir, 'not-executable');
  await writeFile(file, 'echo hello', { mode: 0o600 });
  expect(commandExists(file)).toBe(false);
});

it.skipIf(process.platform === 'win32')('appends ~/.local/bin to PATH without overriding precedence or duplicating entries', async () => {
  const fakeHome = await mkdtemp(join(tmpdir(), 'agentdock-home-'));
  dirs.push(fakeHome);
  const expectedLocalBin = join(fakeHome, '.local', 'bin');

  const updated = withLocalBinInPath({ HOME: fakeHome, PATH: '/usr/local/bin:/usr/bin' }, 'darwin');
  expect(updated.PATH).toBe(`/usr/local/bin:/usr/bin:${expectedLocalBin}`);

  const alreadyIncluded = withLocalBinInPath({ HOME: fakeHome, PATH: `/usr/local/bin:${expectedLocalBin}` }, 'darwin');
  expect(alreadyIncluded.PATH).toBe(`/usr/local/bin:${expectedLocalBin}`);

  const winUnchanged = withLocalBinInPath({ HOME: fakeHome, PATH: 'C:\\Windows\\System32' }, 'win32');
  expect(winUnchanged.PATH).toBe('C:\\Windows\\System32');

  await mkdir(expectedLocalBin, { recursive: true });
  const binName = 'agentdock-test-local-bin-cli';
  const binPath = join(expectedLocalBin, binName);
  await writeFile(binPath, '#!/bin/sh\nexit 0\n', { mode: 0o755 });

  const prevHome = process.env.HOME;
  const prevPath = process.env.PATH;
  try {
    process.env.HOME = fakeHome;
    process.env.PATH = '/usr/bin:/bin';
    expect(commandExists(binName)).toBe(true);
  } finally {
    process.env.HOME = prevHome;
    process.env.PATH = prevPath;
  }
});
