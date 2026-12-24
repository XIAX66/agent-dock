import Fastify from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { registerFsRoutes } from './fs-routes.js';

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(directories.splice(0).map(path => rm(path, { recursive: true, force: true })));
});

async function buildApp(options: { cwd: string; sshHost?: string; homeDir: string; tempDir: string; maxDirEntries?: number }) {
  const app = Fastify();
  app.addHook('onRequest', async request => {
    (request as unknown as { webClaim: { kind: string } }).webClaim = {
      kind: request.headers['x-test-claim'] === 'session' ? 'session' : 'master'
    };
  });
  await registerFsRoutes(
    app,
    { getSession: async () => ({ id: 'ses_1', cwd: options.cwd, ...(options.sshHost ? { sshHost: options.sshHost } : {}) }) } as any,
    {
      homeDir: options.homeDir,
      tempDir: options.tempDir,
      ...(options.maxDirEntries !== undefined ? { maxDirEntries: options.maxDirEntries } : {})
    }
  );
  return app;
}

describe('session file preview security & formats', () => {
  it('enforces tiered allowlist for master vs session roles and blocks symlink escape', async () => {
    const root = await mkdtemp(join(tmpdir(), 'agentdock-preview-'));
    directories.push(root);
    const homeDir = join(root, 'home');
    const tempDir = join(root, 'tmp-area');
    const workspace = join(root, 'workspace');
    const outsideDir = join(root, 'outside-forbidden');
    const geminiDir = join(homeDir, '.gemini', 'brain');
    const uploadDir = join(homeDir, '.agentdock', 'uploads', 'ses_1');
    const otherUploadDir = join(homeDir, '.agentdock', 'uploads', 'ses_other');

    await mkdir(workspace, { recursive: true });
    await mkdir(tempDir, { recursive: true });
    await mkdir(outsideDir, { recursive: true });
    await mkdir(geminiDir, { recursive: true });
    await mkdir(uploadDir, { recursive: true });
    await mkdir(otherUploadDir, { recursive: true });

    const insideFile = join(workspace, 'inside.md');
    const geminiArtifact = join(geminiDir, 'report.md');
    const tempArtifact = join(tempDir, 'output.txt');
    const sessionUpload = join(uploadDir, 'shot.png');
    const otherSessionUpload = join(otherUploadDir, 'other.png');
    const outsideFile = join(outsideDir, 'secret-note.txt');

    await writeFile(insideFile, '# Inside');
    await writeFile(geminiArtifact, '# Gemini Artifact');
    await writeFile(tempArtifact, 'temp output');
    await writeFile(sessionUpload, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    await writeFile(otherSessionUpload, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    await writeFile(outsideFile, 'outside');
    await symlink(outsideFile, join(workspace, 'linked-outside.txt'));
    await symlink(outsideFile, join(tempDir, 'tmp-escape.txt'));

    const app = await buildApp({ cwd: workspace, homeDir, tempDir });
    try {
      // master: allowed in cwd, ~/.gemini, tempDir, uploads, and arbitrary non-sensitive local paths (absolute or ~/)
      const ownerGemini = await app.inject({ url: `/api/sessions/ses_1/fs/read?path=${encodeURIComponent(geminiArtifact)}` });
      expect(ownerGemini.statusCode).toBe(200);
      expect(ownerGemini.json().content).toBe('# Gemini Artifact');

      const ownerTemp = await app.inject({ url: `/api/sessions/ses_1/fs/read?path=${encodeURIComponent(tempArtifact)}` });
      expect(ownerTemp.statusCode).toBe(200);
      expect(ownerTemp.json().content).toBe('temp output');

      const ownerOutside = await app.inject({ url: `/api/sessions/ses_1/fs/read?path=${encodeURIComponent(outsideFile)}` });
      expect(ownerOutside.statusCode).toBe(200);
      expect(ownerOutside.json().content).toBe('outside');

      const ownerTilde = await app.inject({ url: `/api/sessions/ses_1/fs/read?path=${encodeURIComponent('~/.gemini/brain/report.md')}` });
      expect(ownerTilde.statusCode).toBe(200);
      expect(ownerTilde.json().content).toBe('# Gemini Artifact');

      // relative path symlink escape from cwd still rejected by resolveExistingInside
      const escapeFromCwd = await app.inject({ url: `/api/sessions/ses_1/fs/read?path=linked-outside.txt` });
      expect(escapeFromCwd.statusCode).toBe(400);

      // session: allowed in cwd and own uploads only
      const shared = { 'x-test-claim': 'session' };
      expect((await app.inject({ url: `/api/sessions/ses_1/fs/read?path=inside.md`, headers: shared })).statusCode).toBe(200);
      expect((await app.inject({ url: `/api/sessions/ses_1/fs/read?path=${encodeURIComponent(insideFile)}`, headers: shared })).statusCode).toBe(200);
      expect((await app.inject({ url: `/api/sessions/ses_1/fs/read?path=${encodeURIComponent(sessionUpload)}`, headers: shared })).statusCode).toBe(200);

      // session: blocked from other session uploads, ~/.gemini, tempDir, outsideDir, ~/ paths, symlink escape
      expect((await app.inject({ url: `/api/sessions/ses_1/fs/read?path=${encodeURIComponent(otherSessionUpload)}`, headers: shared })).statusCode).toBe(403);
      expect((await app.inject({ url: `/api/sessions/ses_1/fs/read?path=${encodeURIComponent(geminiArtifact)}`, headers: shared })).statusCode).toBe(403);
      expect((await app.inject({ url: `/api/sessions/ses_1/fs/read?path=${encodeURIComponent(tempArtifact)}`, headers: shared })).statusCode).toBe(403);
      expect((await app.inject({ url: `/api/sessions/ses_1/fs/read?path=${encodeURIComponent(outsideFile)}`, headers: shared })).statusCode).toBe(403);
      expect((await app.inject({ url: `/api/sessions/ses_1/fs/read?path=${encodeURIComponent('~/.gemini/brain/report.md')}`, headers: shared })).statusCode).toBe(403);
      expect((await app.inject({ url: `/api/sessions/ses_1/fs/read?path=linked-outside.txt`, headers: shared })).statusCode).toBe(400);
      expect((await app.inject({ url: `/api/sessions/ses_1/fs/list?path=${encodeURIComponent(root)}`, headers: shared })).statusCode).toBe(400);
    } finally {
      await app.close();
    }
  });

  it('allows master to read external workspace files while keeping session share links isolated', async () => {
    const root = await mkdtemp(join(tmpdir(), 'agentdock-escape-'));
    directories.push(root);
    const workspace = join(root, 'workspace');
    const homeDir = join(root, 'home');
    const externalWorkspace = join(homeDir, '.agentdock', 'workspace', 'ai-song-video');
    await mkdir(workspace, { recursive: true });
    await mkdir(externalWorkspace, { recursive: true });
    const readme = join(externalWorkspace, 'README.md');
    await writeFile(readme, '# AI Song Demo');
    await symlink(readme, join(workspace, 'external-link.md'));

    const app = await buildApp({ cwd: workspace, homeDir, tempDir: root });
    try {
      // master can read external workspace via absolute path or ~/ path
      const masterAbs = await app.inject({ url: `/api/sessions/ses_1/fs/read?path=${encodeURIComponent(readme)}` });
      expect(masterAbs.statusCode).toBe(200);
      expect(masterAbs.json().content).toBe('# AI Song Demo');

      const masterTilde = await app.inject({ url: `/api/sessions/ses_1/fs/read?path=${encodeURIComponent('~/.agentdock/workspace/ai-song-video/README.md')}` });
      expect(masterTilde.statusCode).toBe(200);
      expect(masterTilde.json().content).toBe('# AI Song Demo');

      // session share link is still strictly isolated from external workspace and system paths
      const shared = { 'x-test-claim': 'session' };
      expect((await app.inject({ url: `/api/sessions/ses_1/fs/read?path=${encodeURIComponent(readme)}`, headers: shared })).statusCode).toBe(403);
      expect((await app.inject({ url: `/api/sessions/ses_1/fs/read?path=${encodeURIComponent('/etc/hosts')}`, headers: shared })).statusCode).toBe(403);
      expect((await app.inject({ url: `/api/sessions/ses_1/fs/read?path=external-link.md`, headers: shared })).statusCode).toBe(400);
    } finally {
      await app.close();
    }
  });

  it('streams video and audio previews with HTTP Range support', async () => {
    const root = await mkdtemp(join(tmpdir(), 'agentdock-media-'));
    directories.push(root);
    const workspace = join(root, 'workspace');
    const homeDir = join(root, 'home');
    const videoDir = join(homeDir, '.agentdock', 'workspace', 'ai-song-video');
    await mkdir(workspace, { recursive: true });
    await mkdir(videoDir, { recursive: true });
    const videoFile = join(videoDir, 'yibanlaishuo_ai_song.mp4');
    const payload = Buffer.from('0123456789abcdef', 'utf8');
    await writeFile(videoFile, payload);

    const app = await buildApp({ cwd: workspace, homeDir, tempDir: root });
    try {
      const full = await app.inject({ url: `/api/sessions/ses_1/fs/read?path=${encodeURIComponent(videoFile)}` });
      expect(full.statusCode).toBe(200);
      expect(full.headers['content-type']).toBe('video/mp4');
      expect(full.headers['accept-ranges']).toBe('bytes');
      expect(full.headers['content-length']).toBe(String(payload.length));
      expect(full.rawPayload).toEqual(payload);

      const partial = await app.inject({
        url: `/api/sessions/ses_1/fs/read?path=${encodeURIComponent(videoFile)}`,
        headers: { range: 'bytes=4-9' }
      });
      expect(partial.statusCode).toBe(206);
      expect(partial.headers['content-type']).toBe('video/mp4');
      expect(partial.headers['content-range']).toBe('bytes 4-9/16');
      expect(partial.headers['content-length']).toBe('6');
      expect(partial.body).toBe('456789');

      const invalidRange = await app.inject({
        url: `/api/sessions/ses_1/fs/read?path=${encodeURIComponent(videoFile)}`,
        headers: { range: 'bytes=100-200' }
      });
      expect(invalidRange.statusCode).toBe(416);
      expect(invalidRange.headers['content-range']).toBe('bytes */16');
    } finally {
      await app.close();
    }
  });

  it('blocks sensitive files for ALL roles including master and symlink aliases', async () => {
    const root = await mkdtemp(join(tmpdir(), 'agentdock-sensitive-'));
    directories.push(root);
    const workspace = join(root, 'workspace');
    const homeDir = join(root, 'home');
    await mkdir(workspace, { recursive: true });
    await mkdir(homeDir, { recursive: true });
    await writeFile(join(workspace, '.env'), 'SECRET=1');
    await writeFile(join(workspace, '.env.local'), 'SECRET=2');
    await writeFile(join(workspace, '.npmrc'), '//registry/:_authToken=xyz');
    await writeFile(join(workspace, 'server.key'), 'PRIVATE KEY');
    await writeFile(join(workspace, 'auth.json'), '{"token":"secret"}');
    await symlink(join(workspace, '.env'), join(workspace, 'safe-looking.txt'));

    const app = await buildApp({ cwd: workspace, homeDir, tempDir: root });
    try {
      for (const name of ['.env', '.env.local', '.npmrc', 'server.key', 'auth.json', 'safe-looking.txt']) {
        const res = await app.inject({ url: `/api/sessions/ses_1/fs/read?path=${encodeURIComponent(name)}` });
        expect(res.statusCode, name).toBe(403);
        const dl = await app.inject({ url: `/api/sessions/ses_1/fs/read?path=${encodeURIComponent(name)}&download=1` });
        expect(dl.statusCode, `${name} download`).toBe(403);
      }
    } finally {
      await app.close();
    }
  });

  it('serves SVG as image/svg+xml with CSP sandbox & nosniff, and supports ?format=text & ?download=1', async () => {
    const root = await mkdtemp(join(tmpdir(), 'agentdock-svg-'));
    directories.push(root);
    const workspace = join(root, 'workspace');
    const homeDir = join(root, 'home');
    await mkdir(workspace, { recursive: true });
    await mkdir(homeDir, { recursive: true });
    const svgContent = '<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32"><circle cx="16" cy="16" r="10"/></svg>';
    await writeFile(join(workspace, 'icon.svg'), svgContent);

    const app = await buildApp({ cwd: workspace, homeDir, tempDir: root });
    try {
      const raw = await app.inject({ url: `/api/sessions/ses_1/fs/read?path=icon.svg` });
      expect(raw.statusCode).toBe(200);
      expect(raw.headers['content-type']).toBe('image/svg+xml');
      expect(raw.headers['content-security-policy']).toBe('sandbox');
      expect(raw.headers['x-content-type-options']).toBe('nosniff');
      expect(raw.body).toBe(svgContent);

      const source = await app.inject({ url: `/api/sessions/ses_1/fs/read?path=icon.svg&format=text` });
      expect(source.statusCode).toBe(200);
      expect(source.json().content).toBe(svgContent);

      const dl = await app.inject({ url: `/api/sessions/ses_1/fs/read?path=icon.svg&download=1` });
      expect(dl.statusCode).toBe(200);
      expect(dl.headers['content-disposition']).toContain('attachment');
      expect(dl.headers['content-security-policy']).toBe('sandbox');
      expect(dl.headers['x-content-type-options']).toBe('nosniff');
    } finally {
      await app.close();
    }
  });

  it('rejects binary files disguised as text and blocks SSH remote sessions', async () => {
    const root = await mkdtemp(join(tmpdir(), 'agentdock-bin-'));
    directories.push(root);
    const workspace = join(root, 'workspace');
    const homeDir = join(root, 'home');
    await mkdir(workspace, { recursive: true });
    await mkdir(homeDir, { recursive: true });
    await writeFile(join(workspace, 'fake.txt'), Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x00, 0x01, 0x02]));

    const localApp = await buildApp({ cwd: workspace, homeDir, tempDir: root });
    const sshApp = await buildApp({ cwd: workspace, sshHost: 'prod-box', homeDir, tempDir: root });
    try {
      const binRes = await localApp.inject({ url: `/api/sessions/ses_1/fs/read?path=fake.txt` });
      expect(binRes.statusCode).toBe(415);

      expect((await sshApp.inject({ url: `/api/sessions/ses_1/fs/list` })).statusCode).toBe(400);
      expect((await sshApp.inject({ url: `/api/sessions/ses_1/fs/read?path=fake.txt` })).statusCode).toBe(400);
    } finally {
      await localApp.close();
      await sshApp.close();
    }
  });

  it('returns structured directory listings with sorting, hidden toggle, truncation, and security boundaries', async () => {
    const root = await mkdtemp(join(tmpdir(), 'agentdock-dir-preview-'));
    directories.push(root);
    const workspace = join(root, 'workspace');
    const homeDir = join(root, 'home');
    const externalDir = join(homeDir, 'projects', 'demo-site');
    const nestedDir = join(externalDir, 'src');
    const sshDir = join(homeDir, '.ssh');

    await mkdir(join(workspace, 'docs'), { recursive: true });
    await mkdir(nestedDir, { recursive: true });
    await mkdir(join(externalDir, 'assets'), { recursive: true });
    await mkdir(join(externalDir, '.github'), { recursive: true });
    await mkdir(sshDir, { recursive: true });

    await writeFile(join(workspace, 'docs', 'guide.md'), '# Guide');
    await writeFile(join(externalDir, 'README.md'), '# Demo Site');
    await writeFile(join(externalDir, 'package.json'), '{"name":"demo-site"}');
    await writeFile(join(externalDir, '.gitignore'), 'node_modules\n');
    await writeFile(join(externalDir, '.DS_Store'), 'junk');
    await writeFile(join(nestedDir, 'index.ts'), 'export const ok = true;\n');

    const app = await buildApp({ cwd: workspace, homeDir, tempDir: root, maxDirEntries: 3 });
    try {
      // 1. master previews external directory via absolute path (hidden filtered by default, folders first)
      const extRes = await app.inject({ url: `/api/sessions/ses_1/fs/read?path=${encodeURIComponent(externalDir)}` });
      expect(extRes.statusCode).toBe(200);
      const extBody = extRes.json();
      expect(extBody.kind).toBe('directory');
      expect(extBody.includeHidden).toBe(false);
      expect(extBody.hiddenCount).toBe(2); // .github, .gitignore (.DS_Store ignored)
      expect(extBody.totalCount).toBe(4); // assets, src, package.json, README.md
      expect(extBody.truncated).toBe(true);
      expect(extBody.entries.map((e: any) => [e.name, e.kind])).toEqual([
        ['assets', 'directory'],
        ['src', 'directory'],
        ['package.json', 'file']
      ]);
      expect(extBody.entries[2].size).toBeGreaterThan(0);
      expect(extBody.parentPath).toBeTruthy();

      // 2. master previews via ~/ path with ?hidden=1
      const tildeRes = await app.inject({ url: `/api/sessions/ses_1/fs/read?path=${encodeURIComponent('~/projects/demo-site')}&hidden=1` });
      expect(tildeRes.statusCode).toBe(200);
      const tildeBody = tildeRes.json();
      expect(tildeBody.kind).toBe('directory');
      expect(tildeBody.includeHidden).toBe(true);
      expect(tildeBody.totalCount).toBe(6);
      expect(tildeBody.entries.map((e: any) => e.name)).toEqual(['.github', 'assets', 'src']);

      // 3. download=1 on directory is rejected
      const dlRes = await app.inject({ url: `/api/sessions/ses_1/fs/read?path=${encodeURIComponent(externalDir)}&download=1` });
      expect(dlRes.statusCode).toBe(400);

      // 4. sensitive directory (~/.ssh) blocked for master too
      const sshRes = await app.inject({ url: `/api/sessions/ses_1/fs/read?path=${encodeURIComponent('~/.ssh')}` });
      expect(sshRes.statusCode).toBe(403);

      // 5. session share link can list workspace subdirectory, cannot escape above workspace root
      const shared = { 'x-test-claim': 'session' };
      const wsSubRes = await app.inject({ url: `/api/sessions/ses_1/fs/read?path=docs`, headers: shared });
      expect(wsSubRes.statusCode).toBe(200);
      const wsSubBody = wsSubRes.json();
      expect(wsSubBody.kind).toBe('directory');
      expect(wsSubBody.entries).toHaveLength(1);
      expect(wsSubBody.entries[0].path).toBe('docs/guide.md');
      expect(wsSubBody.parentPath).toBeTruthy();

      const wsRootRes = await app.inject({ url: `/api/sessions/ses_1/fs/read?path=${encodeURIComponent(wsSubBody.parentPath)}`, headers: shared });
      expect(wsRootRes.statusCode).toBe(200);
      expect(wsRootRes.json().parentPath).toBeNull();

      // 6. session share link blocked from external directory and ~/
      expect((await app.inject({ url: `/api/sessions/ses_1/fs/read?path=${encodeURIComponent(externalDir)}`, headers: shared })).statusCode).toBe(403);
      expect((await app.inject({ url: `/api/sessions/ses_1/fs/read?path=${encodeURIComponent('~/projects/demo-site')}`, headers: shared })).statusCode).toBe(403);
    } finally {
      await app.close();
    }
  });

  it('lists subdirectories via /api/fs/dirs with git detection and blocks session role', async () => {
    const root = await mkdtemp(join(tmpdir(), 'agentdock-dirpicker-'));
    directories.push(root);
    const homeDir = join(root, 'home');
    const tempDir = join(root, 'tmp');
    const workspace = join(root, 'workspace');
    const repoA = join(homeDir, 'repo-a');
    const folderB = join(homeDir, 'folder-b');
    await mkdir(join(repoA, '.git'), { recursive: true });
    await mkdir(folderB, { recursive: true });
    await mkdir(join(homeDir, '.ssh'), { recursive: true });
    await mkdir(workspace, { recursive: true });
    await mkdir(tempDir, { recursive: true });
    await writeFile(join(homeDir, 'plain.txt'), 'not a dir');

    const app = await buildApp({ cwd: workspace, homeDir, tempDir });
    try {
      const res = await app.inject({ url: '/api/fs/dirs' });
      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.entries).toEqual([
        { name: 'folder-b', path: expect.stringContaining('folder-b'), isGitRepo: false },
        { name: 'repo-a', path: expect.stringContaining('repo-a'), isGitRepo: true }
      ]);

      // session share link cannot browse host directories
      const forbidden = await app.inject({ url: '/api/fs/dirs', headers: { 'x-test-claim': 'session' } });
      expect(forbidden.statusCode).toBe(403);

      // sensitive dir blocked
      const sshRes = await app.inject({ url: `/api/fs/dirs?path=${encodeURIComponent('~/.ssh')}` });
      expect(sshRes.statusCode).toBe(403);
    } finally {
      await app.close();
    }
  });

  it('filters symlinked sensitive subdirectories in /api/fs/dirs and sorts deterministically before maxDirEntries truncation', async () => {
    const root = await mkdtemp(join(tmpdir(), 'agentdock-dirpicker-sec-'));
    directories.push(root);
    const homeDir = join(root, 'home');
    const tempDir = join(root, 'tmp');
    const workspace = join(root, 'workspace');
    const sshDir = join(homeDir, '.ssh');
    await mkdir(join(sshDir, '.git'), { recursive: true });
    await mkdir(join(homeDir, 'zeta'), { recursive: true });
    await mkdir(join(homeDir, 'alpha'), { recursive: true });
    await mkdir(join(homeDir, 'beta'), { recursive: true });
    await mkdir(workspace, { recursive: true });
    await mkdir(tempDir, { recursive: true });
    // Symlink with benign name pointing to ~/.ssh must be filtered out via realpath + isSensitivePath
    await symlink(sshDir, join(homeDir, 'a-secret-link'));

    const app = await buildApp({ cwd: workspace, homeDir, tempDir, maxDirEntries: 2 });
    try {
      const res = await app.inject({ url: '/api/fs/dirs' });
      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.entries.map((entry: { name: string }) => entry.name)).toEqual(['alpha', 'beta']);
    } finally {
      await app.close();
    }
  });

  it('serves private no-cache + ETag/304 + mtime on /fs/read (text, image, pdf, media) and /fs/list, invalidating immediately on disk updates (#174)', async () => {
    const root = await mkdtemp(join(tmpdir(), 'agentdock-refresh-cache-'));
    directories.push(root);
    const homeDir = join(root, 'home');
    const workspace = join(root, 'workspace');
    await mkdir(homeDir, { recursive: true });
    await mkdir(workspace, { recursive: true });

    const notePath = join(workspace, 'notes.md');
    const svgPath = join(workspace, 'badge.svg');
    const pdfPath = join(workspace, 'doc.pdf');
    const videoPath = join(workspace, 'clip.mp4');
    await writeFile(notePath, '# Version 1\nLine 2\n');
    await writeFile(svgPath, '<svg xmlns="http://www.w3.org/2000/svg"><text>v1</text></svg>');
    await writeFile(pdfPath, Buffer.from('%PDF-1.4\nv1\n'));
    await writeFile(videoPath, Buffer.from('0123456789abcdef', 'utf8'));

    const app = await buildApp({ cwd: workspace, homeDir, tempDir: root });
    try {
      // 1. Text /fs/read: includes mtime, Cache-Control: private, no-cache, weak ETag, supports 304 and invalidates on write
      const text1 = await app.inject({ url: '/api/sessions/ses_1/fs/read?path=notes.md' });
      expect(text1.statusCode).toBe(200);
      expect(text1.headers['cache-control']).toBe('private, no-cache');
      expect(typeof text1.headers.etag).toBe('string');
      const textBody1 = text1.json();
      expect(textBody1.content).toContain('Version 1');
      expect(typeof textBody1.mtime).toBe('string');

      const text304 = await app.inject({
        url: '/api/sessions/ses_1/fs/read?path=notes.md',
        headers: { 'if-none-match': String(text1.headers.etag) }
      });
      expect(text304.statusCode).toBe(304);

      await writeFile(notePath, '# Version 2\nLine 2 updated\n');
      const text2 = await app.inject({
        url: '/api/sessions/ses_1/fs/read?path=notes.md',
        headers: { 'if-none-match': String(text1.headers.etag) }
      });
      expect(text2.statusCode).toBe(200);
      expect(text2.headers.etag).not.toBe(text1.headers.etag);
      expect(text2.json().content).toContain('Version 2');

      // 2. SVG & PDF /fs/read: uses private, no-cache (not max-age=60) + ETag/304 + cache-busting &v= accepted
      const svg1 = await app.inject({ url: '/api/sessions/ses_1/fs/read?path=badge.svg' });
      expect(svg1.statusCode).toBe(200);
      expect(svg1.headers['cache-control']).toBe('private, no-cache');
      expect(svg1.headers['content-security-policy']).toBe('sandbox');
      expect(typeof svg1.headers.etag).toBe('string');

      const svg304 = await app.inject({
        url: '/api/sessions/ses_1/fs/read?path=badge.svg',
        headers: { 'if-none-match': String(svg1.headers.etag) }
      });
      expect(svg304.statusCode).toBe(304);

      await writeFile(svgPath, '<svg xmlns="http://www.w3.org/2000/svg"><text>v2</text></svg>');
      const svg2 = await app.inject({
        url: '/api/sessions/ses_1/fs/read?path=badge.svg&v=2',
        headers: { 'if-none-match': String(svg1.headers.etag) }
      });
      expect(svg2.statusCode).toBe(200);
      expect(svg2.body).toContain('v2');
      expect(svg2.headers.etag).not.toBe(svg1.headers.etag);

      const pdf1 = await app.inject({ url: '/api/sessions/ses_1/fs/read?path=doc.pdf&v=1' });
      expect(pdf1.statusCode).toBe(200);
      expect(pdf1.headers['content-type']).toBe('application/pdf');
      expect(pdf1.headers['cache-control']).toBe('private, no-cache');
      expect(typeof pdf1.headers.etag).toBe('string');

      // 3. Video /fs/read: private, no-cache + ETag/304 while preserving HTTP 206 Range streaming
      const vid1 = await app.inject({ url: '/api/sessions/ses_1/fs/read?path=clip.mp4' });
      expect(vid1.statusCode).toBe(200);
      expect(vid1.headers['cache-control']).toBe('private, no-cache');
      expect(typeof vid1.headers.etag).toBe('string');

      const vid304 = await app.inject({
        url: '/api/sessions/ses_1/fs/read?path=clip.mp4',
        headers: { 'if-none-match': String(vid1.headers.etag) }
      });
      expect(vid304.statusCode).toBe(304);

      const vidRange = await app.inject({
        url: '/api/sessions/ses_1/fs/read?path=clip.mp4',
        headers: { range: 'bytes=0-3', 'if-none-match': String(vid1.headers.etag) }
      });
      expect(vidRange.statusCode).toBe(206);
      expect(vidRange.body).toBe('0123');

      // 4. /fs/list supports ETag/304 and invalidates when a new file is added
      const list1 = await app.inject({ url: '/api/sessions/ses_1/fs/list' });
      expect(list1.statusCode).toBe(200);
      expect(list1.headers['cache-control']).toBe('private, no-cache');
      const list304 = await app.inject({
        url: '/api/sessions/ses_1/fs/list',
        headers: { 'if-none-match': String(list1.headers.etag) }
      });
      expect(list304.statusCode).toBe(304);

      await writeFile(join(workspace, 'added.txt'), 'new');
      const list2 = await app.inject({
        url: '/api/sessions/ses_1/fs/list',
        headers: { 'if-none-match': String(list1.headers.etag) }
      });
      expect(list2.statusCode).toBe(200);
      expect(list2.json().entries.some((entry: { name: string }) => entry.name === 'added.txt')).toBe(true);
    } finally {
      await app.close();
    }
  });

  it('exposes lightweight /fs/stat metadata probe with ETag/304, instant version change detection, and full security parity (#174)', async () => {
    const root = await mkdtemp(join(tmpdir(), 'agentdock-fs-stat-'));
    directories.push(root);
    const homeDir = join(root, 'home');
    const workspace = join(root, 'workspace');
    const outsideDir = join(root, 'outside');
    await mkdir(homeDir, { recursive: true });
    await mkdir(workspace, { recursive: true });
    await mkdir(outsideDir, { recursive: true });

    const notePath = join(workspace, 'watch.txt');
    const envPath = join(workspace, '.env');
    const outsideFile = join(outsideDir, 'outside.txt');
    await writeFile(notePath, 'initial');
    await writeFile(envPath, 'SECRET=1');
    await writeFile(outsideFile, 'outside');
    await symlink(envPath, join(workspace, 'alias.txt'));

    const app = await buildApp({ cwd: workspace, homeDir, tempDir: root });
    const sshApp = await buildApp({ cwd: workspace, sshHost: 'remote-box', homeDir, tempDir: root });
    try {
      const stat1 = await app.inject({ url: '/api/sessions/ses_1/fs/stat?path=watch.txt' });
      expect(stat1.statusCode).toBe(200);
      expect(stat1.headers['cache-control']).toBe('private, no-cache');
      const body1 = stat1.json();
      expect(body1).toMatchObject({ kind: 'file', path: 'watch.txt', size: 7 });
      expect(typeof body1.version).toBe('string');

      const stat304 = await app.inject({
        url: '/api/sessions/ses_1/fs/stat?path=watch.txt',
        headers: { 'if-none-match': String(stat1.headers.etag) }
      });
      expect(stat304.statusCode).toBe(304);

      await writeFile(notePath, 'updated content!');
      const stat2 = await app.inject({
        url: '/api/sessions/ses_1/fs/stat?path=watch.txt',
        headers: { 'if-none-match': String(stat1.headers.etag) }
      });
      expect(stat2.statusCode).toBe(200);
      const body2 = stat2.json();
      expect(body2.size).toBe(16);
      expect(body2.version).not.toBe(body1.version);

      // Security parity: sensitive files, symlink escapes, session isolation, SSH remote block
      expect((await app.inject({ url: '/api/sessions/ses_1/fs/stat?path=.env' })).statusCode).toBe(403);
      expect((await app.inject({ url: '/api/sessions/ses_1/fs/stat?path=alias.txt' })).statusCode).toBe(403);
      expect((await app.inject({
        url: `/api/sessions/ses_1/fs/stat?path=${encodeURIComponent(outsideFile)}`,
        headers: { 'x-test-claim': 'session' }
      })).statusCode).toBe(403);
      expect((await sshApp.inject({ url: '/api/sessions/ses_1/fs/stat?path=watch.txt' })).statusCode).toBe(400);
    } finally {
      await app.close();
      await sshApp.close();
    }
  });
});
