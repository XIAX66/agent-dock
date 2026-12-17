#!/usr/bin/env node
/**
 * Assemble the runtime that ships inside the desktop installer.
 *
 *   apps/desktop/runtime/
 *     agentdock/      @agent-dock/cli + its production node_modules (patched deps)
 *     node-runtime/   a standalone Node binary (the app must not depend on the
 *                     user having Node installed)
 *
 * Node binary selection:
 *   --node <path>                          copy this executable (local testing)
 *   AGENTDOCK_DESKTOP_NODE_BIN=<path>      same via env
 *   otherwise                              download AGENTDOCK_NODE_VERSION (default 24.16.0)
 *                                          for the current platform/arch from nodejs.org
 *
 * `pnpm deploy` keeps the patched acpx / Lark SDK that the workspace relies on.
 * Hoisted linking is used on purpose: pnpm's isolated layout links packages
 * with symlinks (junctions with absolute targets on Windows), which break once
 * the runtime is copied into an installer. Hoisted mode materialises a flat
 * node_modules, so the shipped tree is relocatable. `.bin` shims are removed
 * afterwards, leaving a runtime with no symlinks at all.
 */

import { spawnSync } from 'node:child_process';
import { createWriteStream, existsSync, mkdirSync, readdirSync, rmSync, statSync, copyFileSync, chmodSync, cpSync } from 'node:fs';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { pruneExternalSymlinks, resolveDeployTarget } from './runtime-paths.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const desktopDir = resolve(here, '..');
const repoRoot = resolve(desktopDir, '..', '..');
const runtimeDir = join(desktopDir, 'runtime');
const serverDir = join(repoRoot, 'apps', 'server');
const deployedDir = join(runtimeDir, 'agentdock');
const nodeDir = join(runtimeDir, 'node-runtime');

const args = process.argv.slice(2);
const nodeArgIndex = args.indexOf('--node');
const nodeOverride = nodeArgIndex >= 0 ? args[nodeArgIndex + 1] : process.env.AGENTDOCK_DESKTOP_NODE_BIN;

function fail(message) {
  console.error(`[desktop-runtime] ${message}`);
  process.exit(1);
}

function run(command, argv, options = {}) {
  const result = spawnSync(command, argv, { stdio: 'inherit', ...options });
  if (result.error) fail(`${command}: ${result.error.message}`);
  if (result.status !== 0) fail(`${command} exited with ${result.status}`);
}

/**
 * Remove pnpm's `.bin` shims. They only exist for shell use and are symlinks;
 * on Windows electron-builder would recreate them as junctions pointing at the
 * build machine. The daemon spawns node and agent scripts by path, so they are
 * not needed inside the app.
 */
function removeBinDirectories(dir) {
  let removed = 0;
  const walk = current => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      if (!entry.isDirectory()) {
        continue;
      }
      const path = join(current, entry.name);
      if (entry.name === '.bin') {
        rmSync(path, { recursive: true, force: true });
        removed += 1;
      } else {
        walk(path);
      }
    }
  };
  walk(dir);
  return removed;
}

function copyNodeBinary(source) {
  if (!existsSync(source)) fail(`Node binary not found: ${source}`);
  mkdirSync(nodeDir, { recursive: true });
  const target = join(nodeDir, process.platform === 'win32' ? 'node.exe' : 'node');
  copyFileSync(source, target);
  if (process.platform !== 'win32') chmodSync(target, 0o755);
  console.log(`[desktop-runtime] node <- ${source}`);
}

async function downloadNode(version) {
  const osName = process.platform === 'darwin' ? 'darwin' : process.platform === 'win32' ? 'win' : 'linux';
  const arch = process.arch === 'arm64' ? 'arm64' : 'x64';
  const extension = osName === 'win' ? 'zip' : 'tar.gz';
  const archiveName = `node-v${version}-${osName}-${arch}.${extension}`;
  const url = `https://nodejs.org/dist/v${version}/${archiveName}`;
  const work = join(tmpdir(), `agentdock-node-${process.pid}`);
  const archive = join(work, archiveName);
  rmSync(work, { recursive: true, force: true });
  mkdirSync(work, { recursive: true });
  console.log(`[desktop-runtime] downloading ${url}`);
  const response = await fetch(url);
  if (!response.ok || !response.body) fail(`download failed: HTTP ${response.status}`);
  await pipeline(Readable.fromWeb(response.body), createWriteStream(archive));
  run('tar', ['-xf', archive, '-C', work]);
  const extracted = readdirSync(work).map(name => join(work, name)).find(path => statSync(path).isDirectory());
  if (!extracted) fail('Node archive did not contain a directory');
  const binary = join(extracted, 'bin', process.platform === 'win32' ? 'node.exe' : 'node');
  copyNodeBinary(existsSync(binary) ? binary : join(extracted, 'node.exe'));
  rmSync(work, { recursive: true, force: true });
}

async function main() {
  if (!existsSync(join(serverDir, 'dist', 'cli.js'))) {
    fail('apps/server/dist/cli.js is missing. Run `pnpm build` first.');
  }
  rmSync(runtimeDir, { recursive: true, force: true });
  mkdirSync(runtimeDir, { recursive: true });

  // Keep the deploy target inside the workspace on the same drive, and compute
  // the relative path against repoRoot (the cwd passed to `pnpm deploy`).
  const staging = join(runtimeDir, '.deploy');
  const deployTarget = resolveDeployTarget(process.platform, repoRoot, staging);
  rmSync(staging, { recursive: true, force: true });
  const pnpm = process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm';
  console.log('[desktop-runtime] pnpm deploy @agent-dock/cli --prod --legacy (hoisted)');
  run(pnpm, [
    '--filter',
    '@agent-dock/cli',
    'deploy',
    '--prod',
    '--legacy',
    // Flat, symlink-free node_modules; survives relocation into the app.
    '--config.node-linker=hoisted',
    // The Lark patch targets 1.71.1 while the range resolves to a newer
    // version. The shipped daemon uses the vendored bundle built from the
    // patched workspace copy, so an unused patch here must not fail the build.
    '--config.allowUnusedPatches=true',
    deployTarget
  ], { cwd: repoRoot, shell: process.platform === 'win32' });
  cpSync(staging, deployedDir, { recursive: true, dereference: false, verbatimSymlinks: true, force: true });
  rmSync(staging, { recursive: true, force: true });
  removeBinDirectories(deployedDir);
  pruneExternalSymlinks(deployedDir);

  // `pnpm deploy` copies the package through npm-packlist, whose handling of
  // `files` entries differs between platforms (directories without a glob are
  // dropped on Windows). That left the Windows runtime without dist/ and
  // public/, and the installer was then built without a daemon. Copy the build
  // outputs explicitly so the shipped runtime never depends on that behaviour.
  for (const entry of ['dist', 'public']) {
    const source = join(serverDir, entry);
    if (!existsSync(source)) fail(`${source} is missing. Run \`pnpm build\` first.`);
    const target = join(deployedDir, entry);
    // Replace whatever deploy produced instead of merging into a partial copy
    // (or a link that pruneExternalSymlinks may have left behind).
    rmSync(target, { recursive: true, force: true });
    cpSync(source, target, { recursive: true, force: true });
  }

  const describe = () => readdirSync(deployedDir).sort().join(', ');
  const deployedCli = join(deployedDir, 'dist', 'cli.js');
  if (!existsSync(join(deployedDir, 'package.json'))) fail(`deployed runtime is missing package.json (contents: ${describe()})`);
  if (!existsSync(deployedCli)) fail(`deployed runtime is missing dist/cli.js (contents: ${describe()})`);
  if (!existsSync(join(deployedDir, 'public', 'index.html'))) fail(`deployed runtime is missing the web UI; run \`pnpm build\` first (contents: ${describe()})`);

  if (nodeOverride) {
    copyNodeBinary(resolve(nodeOverride));
  } else {
    const version = process.env.AGENTDOCK_NODE_VERSION || '24.16.0';
    await downloadNode(version);
  }

  // Verify the packaged Node binary can actually execute the unpacked CLI
  // entrypoint (all production dependencies resolved cleanly, no broken links).
  const bundledNode = join(nodeDir, process.platform === 'win32' ? 'node.exe' : 'node');
  const cliCheck = spawnSync(bundledNode, [deployedCli, '--version'], { encoding: 'utf8', windowsHide: true });
  if (cliCheck.error || cliCheck.status !== 0 || !cliCheck.stdout?.trim()) {
    fail(
      `bundled CLI smoke check failed (${bundledNode} ${deployedCli} --version): ` +
      `status=${cliCheck.status ?? 'null'} error=${cliCheck.error?.message ?? ''} stderr=${(cliCheck.stderr ?? '').trim()}`
    );
  }
  console.log(`[desktop-runtime] verified bundled CLI: v${cliCheck.stdout.trim()}`);

  const size = (dir) => {
    const result = spawnSync('du', ['-sh', dir], { encoding: 'utf8' });
    return (result.stdout || '').split(/\s+/)[0] || '?';
  };
  console.log(`[desktop-runtime] ready: ${deployedDir} (${size(deployedDir)}), ${nodeDir} (${size(nodeDir)})`);
}

main().catch(error => fail(error instanceof Error ? error.stack ?? error.message : String(error)));
