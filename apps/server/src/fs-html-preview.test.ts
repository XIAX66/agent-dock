import Fastify from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { registerFsRoutes } from './fs-routes.js';
import { buildHtmlPreviewCspHeader, isHtmlFilename } from './fs-html-preview.js';

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(directories.splice(0).map(path => rm(path, { recursive: true, force: true })));
});

async function buildApp(options: { cwd: string; sshHost?: string; homeDir: string; tempDir: string }) {
  const app = Fastify();
  app.addHook('onRequest', async request => {
    (request as unknown as { webClaim: { kind: string } }).webClaim = {
      kind: request.headers['x-test-claim'] === 'session' ? 'session' : 'master'
    };
  });
  await registerFsRoutes(
    app,
    { getSession: async () => ({ id: 'ses_1', cwd: options.cwd, ...(options.sshHost ? { sshHost: options.sshHost } : {}) }) } as any,
    { homeDir: options.homeDir, tempDir: options.tempDir }
  );
  return app;
}

describe('HTML sandbox preview route (/api/sessions/:id/fs/preview-html)', () => {
  it('identifies .html and .htm filenames case-insensitively', () => {
    expect(isHtmlFilename('index.html')).toBe(true);
    expect(isHtmlFilename('report.HTM')).toBe(true);
    expect(isHtmlFilename('page.Html')).toBe(true);
    expect(isHtmlFilename('README.md')).toBe(false);
    expect(isHtmlFilename('icon.svg')).toBe(false);
    expect(isHtmlFilename('app.html.js')).toBe(false);
  });

  it('constructs strict CSP header without allow-same-origin or allow-top-navigation', () => {
    const scripted = buildHtmlPreviewCspHeader({ allowScripts: true });
    expect(scripted).toContain('sandbox allow-scripts;');
    expect(scripted).toContain("default-src 'none'");
    expect(scripted).toContain("script-src 'unsafe-inline'");
    expect(scripted).toContain("connect-src 'none'");
    expect(scripted).toContain("form-action 'none'");
    expect(scripted).toContain("frame-ancestors 'self'");
    expect(scripted).not.toContain('allow-same-origin');
    expect(scripted).not.toContain('allow-top-navigation');
    expect(scripted).not.toContain('allow-modals');

    const staticOnly = buildHtmlPreviewCspHeader({ allowScripts: false });
    expect(staticOnly).toMatch(/^sandbox;/);
    expect(staticOnly).toContain("script-src 'none'");
    expect(staticOnly).not.toContain('allow-scripts');
    expect(staticOnly).not.toContain('allow-same-origin');
  });

  it('serves .html and .htm with opaque-origin CSP sandbox headers and supports scripts=0 static mode', async () => {
    const root = await mkdtemp(join(tmpdir(), 'agentdock-html-preview-'));
    directories.push(root);
    const workspace = join(root, 'workspace');
    const homeDir = join(root, 'home');
    await mkdir(workspace, { recursive: true });
    await mkdir(homeDir, { recursive: true });

    const htmlBody = '<!DOCTYPE html><html><body><h1>Demo</h1></body></html>';
    await writeFile(join(workspace, 'demo.html'), htmlBody);
    await writeFile(join(workspace, 'legacy.HTM'), '<p>HTM file</p>');

    const app = await buildApp({ cwd: workspace, homeDir, tempDir: root });
    try {
      const res = await app.inject({ url: '/api/sessions/ses_1/fs/preview-html?path=demo.html' });
      expect(res.statusCode).toBe(200);
      expect(res.headers['content-type']).toBe('text/html; charset=utf-8');
      expect(res.headers['x-content-type-options']).toBe('nosniff');
      expect(res.headers['referrer-policy']).toBe('no-referrer');
      expect(res.headers['cross-origin-opener-policy']).toBe('same-origin');
      expect(res.headers['cache-control']).toBe('private, no-store');
      const csp = String(res.headers['content-security-policy'] ?? '');
      expect(csp).toContain('sandbox allow-scripts');
      expect(csp).not.toContain('allow-same-origin');
      expect(csp).not.toContain('allow-top-navigation');
      expect(csp).toContain("connect-src 'none'");
      expect(res.body).toBe(htmlBody);

      const staticRes = await app.inject({ url: '/api/sessions/ses_1/fs/preview-html?path=legacy.HTM&scripts=0' });
      expect(staticRes.statusCode).toBe(200);
      expect(String(staticRes.headers['content-security-policy'] ?? '')).toMatch(/^sandbox;/);
      expect(String(staticRes.headers['content-security-policy'] ?? '')).toContain("script-src 'none'");
      expect(staticRes.body).toBe('<p>HTM file</p>');
    } finally {
      await app.close();
    }
  });

  it('rejects non-HTML files, oversized files, binary payloads, SSH sessions, sensitive targets, and path escapes', async () => {
    const root = await mkdtemp(join(tmpdir(), 'agentdock-html-sec-'));
    directories.push(root);
    const workspace = join(root, 'workspace');
    const outsideDir = join(root, 'outside');
    const homeDir = join(root, 'home');
    await mkdir(workspace, { recursive: true });
    await mkdir(outsideDir, { recursive: true });
    await mkdir(homeDir, { recursive: true });

    await writeFile(join(workspace, 'script.js'), 'alert(1)');
    await writeFile(join(workspace, 'notes.md'), '# Note');
    await writeFile(join(workspace, 'binary.html'), Buffer.from([0x00, 0x01, 0x02, 0x03]));
    await writeFile(join(workspace, 'huge.html'), 'a'.repeat(1024 * 1024 + 16));
    await writeFile(join(workspace, '.env'), 'SECRET=1');
    await symlink(join(workspace, '.env'), join(workspace, 'secret-alias.html'));
    const outsideHtml = join(outsideDir, 'outside.html');
    await writeFile(outsideHtml, '<h1>Outside</h1>');
    await symlink(outsideHtml, join(workspace, 'escape.html'));

    const localApp = await buildApp({ cwd: workspace, homeDir, tempDir: root });
    const sshApp = await buildApp({ cwd: workspace, sshHost: 'remote-dev', homeDir, tempDir: root });
    try {
      // Non-HTML rejected with 415
      expect((await localApp.inject({ url: '/api/sessions/ses_1/fs/preview-html?path=script.js' })).statusCode).toBe(415);
      expect((await localApp.inject({ url: '/api/sessions/ses_1/fs/preview-html?path=notes.md' })).statusCode).toBe(415);
      // Binary & oversized rejected with 415
      expect((await localApp.inject({ url: '/api/sessions/ses_1/fs/preview-html?path=binary.html' })).statusCode).toBe(415);
      expect((await localApp.inject({ url: '/api/sessions/ses_1/fs/preview-html?path=huge.html' })).statusCode).toBe(415);
      // Symlink to .env blocked for all roles (403)
      expect((await localApp.inject({ url: '/api/sessions/ses_1/fs/preview-html?path=secret-alias.html' })).statusCode).toBe(403);
      // Relative symlink escape outside cwd blocked (400)
      expect((await localApp.inject({ url: '/api/sessions/ses_1/fs/preview-html?path=escape.html' })).statusCode).toBe(400);
      // Session share link blocked from outside absolute path (403)
      expect((await localApp.inject({
        url: `/api/sessions/ses_1/fs/preview-html?path=${encodeURIComponent(outsideHtml)}`,
        headers: { 'x-test-claim': 'session' }
      })).statusCode).toBe(403);
      // Master can still preview non-sensitive external HTML by absolute path
      expect((await localApp.inject({
        url: `/api/sessions/ses_1/fs/preview-html?path=${encodeURIComponent(outsideHtml)}`
      })).statusCode).toBe(200);
      // SSH remote session blocked (400)
      expect((await sshApp.inject({ url: '/api/sessions/ses_1/fs/preview-html?path=notes.md' })).statusCode).toBe(400);
    } finally {
      await localApp.close();
      await sshApp.close();
    }
  });
});
