import { createServer, type Server } from 'node:http';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { writeState } from './daemon/daemon.js';
import {
  redactDaemonSecrets,
  resolveApiRequest,
  runApiCommand,
  validateApiPath
} from './api-cli.js';

const NOW = '2026-12-13T00:00:00.000Z';

describe('agent-dock api path validation', () => {
  it('accepts valid local /api/ paths including query strings and benign dots', () => {
    expect(validateApiPath('/api/assistant/routing-policy')).toBe('/api/assistant/routing-policy');
    expect(validateApiPath('/api/sessions?limit=10&state=idle')).toBe('/api/sessions?limit=10&state=idle');
    expect(validateApiPath('/api/sessions/foo..bar/events')).toBe('/api/sessions/foo..bar/events');
    expect(validateApiPath('/api/sessions?q=..')).toBe('/api/sessions?q=..');
  });

  it.each([
    ['empty string', ''],
    ['whitespace only', '   '],
    ['full http URL', 'http://127.0.0.1:4310/api/assistant/routing-policy'],
    ['full https URL', 'https://evil.example.com/api/assistant/routing-policy'],
    ['file scheme URL', 'file:///etc/passwd'],
    ['protocol-relative URL', '//evil.example.com/api/sessions'],
    ['triple slash', '///api/sessions'],
    ['non-/api/ root path', '/health'],
    ['bare /api without trailing slash', '/api'],
    ['relative path without leading slash', 'api/sessions'],
    ['plain dot-dot traversal', '/api/../health'],
    ['nested dot-dot traversal', '/api/sessions/../../etc/passwd'],
    ['trailing dot-dot segment', '/api/..'],
    ['lowercase encoded dot-dot', '/api/%2e%2e/health'],
    ['uppercase encoded dot-dot with encoded slash', '/api/%2E%2E%2Fhealth'],
    ['mixed encoded dot-dot', '/api/a/.%2e/b'],
    ['backslash in path', '/api/foo\\bar'],
    ['encoded backslash', '/api/%5c../health'],
    ['whitespace in path', '/api/sessions list'],
    ['CRLF header injection', '/api/sessions\r\nX-Test: 1'],
    ['fragment identifier', '/api/sessions#frag'],
    ['malformed percent encoding', '/api/%E0%A4%A']
  ])('rejects unsafe path (%s): %s', (_label, candidate) => {
    expect(() => validateApiPath(candidate)).toThrow();
  });
});

describe('agent-dock api request parsing', () => {
  const tempDirs: string[] = [];
  afterEach(() => {
    for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it('defaults to GET without body and POST when body is supplied', () => {
    expect(resolveApiRequest('/api/assistant/routing-policy')).toEqual({
      method: 'GET',
      path: '/api/assistant/routing-policy',
      timeoutMs: 15_000,
      compact: false,
      raw: false
    });

    expect(resolveApiRequest('/api/sessions', undefined, { data: '{"agentId":"codex"}' })).toEqual({
      method: 'POST',
      path: '/api/sessions',
      body: { agentId: 'codex' },
      timeoutMs: 15_000,
      compact: false,
      raw: false
    });

    expect(resolveApiRequest('/api/sessions', undefined, { dataFile: '-' }, { readStdin: () => '{"ok":true}' })).toEqual({
      method: 'POST',
      path: '/api/sessions',
      body: { ok: true },
      timeoutMs: 15_000,
      compact: false,
      raw: false
    });
  });

  it('recognizes positional HTTP methods case-insensitively and -X/--method', () => {
    expect(resolveApiRequest('PUT', '/api/assistant/routing-policy', { data: '{"enabled":true}' })).toMatchObject({
      method: 'PUT',
      path: '/api/assistant/routing-policy',
      body: { enabled: true }
    });
    expect(resolveApiRequest('patch', '/api/boards/brd_1', { data: '{"name":"Sprint"}' })).toMatchObject({
      method: 'PATCH',
      path: '/api/boards/brd_1',
      body: { name: 'Sprint' }
    });
    expect(resolveApiRequest('/api/assistant/routing-policy', undefined, { method: 'delete' })).toMatchObject({
      method: 'DELETE',
      path: '/api/assistant/routing-policy'
    });
    expect(resolveApiRequest('DELETE', '/api/assistant/main', { data: '{"from":"ses_1"}' })).toMatchObject({
      method: 'DELETE',
      path: '/api/assistant/main',
      body: { from: 'ses_1' }
    });
    expect(resolveApiRequest('PUT', '/api/assistant/routing-policy', { method: 'put', data: '{}' })).toMatchObject({
      method: 'PUT',
      path: '/api/assistant/routing-policy',
      body: {}
    });
  });

  it('reads JSON payloads from -d @file, --data-file <path>, -d -, and --data-file -', () => {
    const dir = mkdtempSync(join(tmpdir(), 'agentdock-api-cli-body-'));
    tempDirs.push(dir);
    const filePath = join(dir, 'payload.json');
    writeFileSync(filePath, JSON.stringify({ enabled: true, routes: [] }));

    expect(resolveApiRequest('PUT', '/api/assistant/routing-policy', { data: `@${filePath}` })).toMatchObject({
      method: 'PUT',
      body: { enabled: true, routes: [] }
    });
    expect(resolveApiRequest('PUT', '/api/assistant/routing-policy', { dataFile: 'payload.json' }, { cwd: dir })).toMatchObject({
      method: 'PUT',
      body: { enabled: true, routes: [] }
    });
    expect(resolveApiRequest('POST', '/api/foo', { data: '-' }, { readStdin: () => '[1,2,3]' })).toMatchObject({
      method: 'POST',
      body: [1, 2, 3]
    });
    expect(resolveApiRequest('POST', '/api/foo', { dataFile: '-' }, { readStdin: () => '{"from":"stdin"}' })).toMatchObject({
      method: 'POST',
      body: { from: 'stdin' }
    });
  });

  it('rejects invalid method combinations, bodies, timeouts, and output flags', () => {
    expect(() => resolveApiRequest('PUT', '/api/foo', { method: 'DELETE' })).toThrow('冲突');
    expect(() => resolveApiRequest('PUT')).toThrow('缺少 API 路径');
    expect(() => resolveApiRequest('HEAD', '/api/foo')).toThrow('不支持的 HTTP 方法');
    expect(() => resolveApiRequest('/api/foo', '/api/bar')).toThrow('不支持的 HTTP 方法');
    expect(() => resolveApiRequest('/api/foo', undefined, { method: 'TRACE' })).toThrow('不支持的 HTTP 方法');
    expect(() => resolveApiRequest('GET', '/api/foo', { data: '{"a":1}' })).toThrow('GET 请求不支持携带请求体');
    expect(() => resolveApiRequest('/api/foo', undefined, { method: 'GET', data: '{"a":1}' })).toThrow('GET 请求不支持携带请求体');
    expect(() => resolveApiRequest('POST', '/api/foo', { data: '{}', dataFile: 'a.json' })).toThrow('不能同时使用');
    expect(() => resolveApiRequest('POST', '/api/foo', { data: '@' })).toThrow('文件路径');
    expect(() => resolveApiRequest('POST', '/api/foo', { data: '{invalid' })).toThrow('合法 JSON');
    expect(() => resolveApiRequest('POST', '/api/foo', { data: '-' }, { readStdin: () => '   ' })).toThrow('请求体为空');
    expect(() => resolveApiRequest('/api/foo', undefined, { timeoutMs: '0' })).toThrow('--timeout-ms');
    expect(() => resolveApiRequest('/api/foo', undefined, { timeoutMs: '-100' })).toThrow('--timeout-ms');
    expect(() => resolveApiRequest('/api/foo', undefined, { timeoutMs: 'abc' })).toThrow('--timeout-ms');
    expect(() => resolveApiRequest('/api/foo', undefined, { compact: true, raw: true })).toThrow('不能同时使用');
  });
});

describe('agent-dock api execution against daemon', () => {
  const tempDirs: string[] = [];
  const servers: Server[] = [];

  afterEach(async () => {
    await Promise.all(servers.splice(0).map(server => new Promise<void>(resolveClose => server.close(() => resolveClose()))));
    for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  async function createDaemonFixture(
    handler: (req: { method: string; url: string; cookie?: string; contentType?: string; body: string }) => Promise<{ status?: number; contentType?: string; body: string }> | { status?: number; contentType?: string; body: string },
    token = 'tok_super_secret_98765'
  ) {
    const root = mkdtempSync(join(tmpdir(), 'agentdock-api-cli-'));
    tempDirs.push(root);
    const daemonDir = join(root, 'daemon');
    const database = join(root, 'agentdock.db');
    const seen: Array<{ method: string; url: string; cookie?: string; contentType?: string; body: string }> = [];

    const server = createServer(async (request, response) => {
      let body = '';
      for await (const chunk of request) body += chunk;
      const entry = {
        method: request.method ?? '',
        url: request.url ?? '',
        cookie: typeof request.headers.cookie === 'string' ? request.headers.cookie : undefined,
        contentType: typeof request.headers['content-type'] === 'string' ? request.headers['content-type'] : undefined,
        body
      };
      seen.push(entry);
      const reply = await handler(entry);
      response.statusCode = reply.status ?? 200;
      response.setHeader('content-type', reply.contentType ?? 'application/json');
      response.end(reply.body);
    });
    servers.push(server);
    await new Promise<void>(resolveListen => server.listen(0, '127.0.0.1', resolveListen));
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('Expected TCP address');

    writeState(daemonDir, {
      pid: process.pid,
      ready: true,
      startedAt: NOW,
      cwd: root,
      database,
      address: `http://127.0.0.1:${addr.port}`,
      webConsoleUrl: `http://127.0.0.1:${addr.port}/?t=${encodeURIComponent(token)}`
    });

    return { daemonDir, seen, token, port: addr.port };
  }

  it('attaches daemon login cookie and formats pretty, compact, and raw responses', async () => {
    const { daemonDir, seen, token } = await createDaemonFixture(req => {
      if (req.url === '/api/plain') {
        return { contentType: 'text/plain; charset=utf-8', body: 'plain text response' };
      }
      if (req.url === '/api/empty') {
        return { status: 204, body: '' };
      }
      return { body: JSON.stringify({ method: req.method, path: req.url, received: req.body ? JSON.parse(req.body) : null }) };
    });

    const prettyOut = await runApiCommand('/api/assistant/routing-policy?foo=bar', undefined, {}, { daemonDir });
    expect(prettyOut).toContain('\n  "method": "GET"');
    expect(prettyOut.endsWith('\n')).toBe(true);
    expect(prettyOut).not.toContain(token);
    expect(prettyOut).not.toContain('agentdock_web');
    expect(prettyOut).not.toContain('?t=');
    expect(prettyOut).not.toContain('webConsoleUrl');

    const compactOut = await runApiCommand('PUT', '/api/assistant/routing-policy', {
      data: '{"enabled":true}',
      compact: true
    }, { daemonDir });
    expect(compactOut).toBe('{"method":"PUT","path":"/api/assistant/routing-policy","received":{"enabled":true}}\n');

    const rawOut = await runApiCommand('/api/plain', undefined, { raw: true }, { daemonDir });
    expect(rawOut).toBe('plain text response');

    await expect(runApiCommand('/api/plain', undefined, {}, { daemonDir }))
      .rejects.toThrow(/text\/plain.*--raw/);

    const emptyOut = await runApiCommand('/api/empty', undefined, {}, { daemonDir });
    expect(emptyOut).toBe('{}\n');

    expect(seen).toEqual([
      {
        method: 'GET',
        url: '/api/assistant/routing-policy?foo=bar',
        cookie: `agentdock_web=${encodeURIComponent(token)}`,
        contentType: undefined,
        body: ''
      },
      {
        method: 'PUT',
        url: '/api/assistant/routing-policy',
        cookie: `agentdock_web=${encodeURIComponent(token)}`,
        contentType: 'application/json',
        body: '{"enabled":true}'
      },
      {
        method: 'GET',
        url: '/api/plain',
        cookie: `agentdock_web=${encodeURIComponent(token)}`,
        contentType: undefined,
        body: ''
      },
      {
        method: 'GET',
        url: '/api/plain',
        cookie: `agentdock_web=${encodeURIComponent(token)}`,
        contentType: undefined,
        body: ''
      },
      {
        method: 'GET',
        url: '/api/empty',
        cookie: `agentdock_web=${encodeURIComponent(token)}`,
        contentType: undefined,
        body: ''
      }
    ]);
  });

  it('surfaces HTTP status, error.code, and error.message on non-2xx responses without leaking tokens', async () => {
    const secretToken = 'tok_leak_guard_xyz987';
    const { daemonDir } = await createDaemonFixture(req => {
      if (req.url === '/api/bad') {
        return {
          status: 400,
          body: JSON.stringify({
            error: {
              code: 'INVALID_ROUTING_POLICY',
              message: `Bad payload for webConsoleUrl http://127.0.0.1:4310/?t=${secretToken} cookie agentdock_web=${secretToken}`
            }
          })
        };
      }
      return {
        status: 404,
        body: JSON.stringify({
          statusCode: 404,
          error: 'Not Found',
          message: `Route ${req.method}:${req.url} not found`
        })
      };
    }, secretToken);

    let badError: Error | undefined;
    try {
      await runApiCommand('PUT', '/api/bad', { data: '{}' }, { daemonDir });
    } catch (error) {
      badError = error as Error;
    }
    expect(badError).toBeInstanceOf(Error);
    expect(badError!.message).toContain('HTTP 400 [INVALID_ROUTING_POLICY]:');
    expect(badError!.message).not.toContain(secretToken);
    expect(badError!.message).not.toContain('?t=');
    expect(badError!.message).not.toContain('agentdock_web');
    expect(badError!.message).not.toContain('webConsoleUrl');

    await expect(runApiCommand('/api/does-not-exist', undefined, {}, { daemonDir }))
      .rejects.toThrow('HTTP 404: Route GET:/api/does-not-exist not found');
  });

  it('respects --timeout-ms and redacts secrets on timeout/network failures', async () => {
    const secretToken = 'tok_timeout_secret_555';
    const { daemonDir } = await createDaemonFixture(async () => {
      await new Promise(resolveDelay => setTimeout(resolveDelay, 200));
      return { body: '{"ok":true}' };
    }, secretToken);

    let timeoutError: Error | undefined;
    try {
      await runApiCommand('/api/slow', undefined, { timeoutMs: '40' }, { daemonDir });
    } catch (error) {
      timeoutError = error as Error;
    }
    expect(timeoutError).toBeInstanceOf(Error);
    expect(timeoutError!.message).toContain('超时');
    expect(timeoutError!.message).not.toContain(secretToken);
    expect(timeoutError!.message).not.toContain('?t=');
    expect(timeoutError!.message).not.toContain('agentdock_web');
    expect(timeoutError!.message).not.toContain('webConsoleUrl');
  });

  it('redacts tokens, query secrets, cookies, and webConsoleUrl labels directly', () => {
    const cleaned = redactDaemonSecrets(
      'webConsoleUrl=http://127.0.0.1:4310/?t=abc%2F123 cookie agentdock_web=abc%2F123 raw=abc/123',
      ['abc/123', 'abc%2F123']
    );
    expect(cleaned).not.toContain('abc/123');
    expect(cleaned).not.toContain('abc%2F123');
    expect(cleaned).not.toContain('?t=');
    expect(cleaned).not.toContain('agentdock_web');
    expect(cleaned).not.toContain('webConsoleUrl');
  });
});
