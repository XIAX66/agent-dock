import { afterEach, describe, expect, it, vi } from 'vitest';
import { api } from './api';
import { LOCAL_NODE_ID } from './nodes/node-routing';

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
  vi.restoreAllMocks();
});

function mockFetchOk(payload: unknown = {}) {
  const spy = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => (
    new Response(JSON.stringify(payload), {
      status: 200,
      headers: { 'content-type': 'application/json' }
    })
  ));
  globalThis.fetch = spy as unknown as typeof fetch;
  return spy;
}

describe('node-scoped project, fs, summary, and schedule API routing (#183)', () => {
  it('routes remote node project/dir/meta/summary/schedule calls through /api/nodes/:nodeId/proxy', async () => {
    const fetchSpy = mockFetchOk({ ok: true });

    await api.listDirs('/Users/worker', false, 'node_mac');
    await api.projectsForNode('node_mac');
    await api.importProject('C:\\Users\\dev\\repo', { description: 'win repo', defaultAgentId: 'codex' }, 'node_win');
    await api.setProjectPinned('/Users/worker/app', true, 'node_mac');
    await api.removeProject('/Users/worker/app', true, 'node_mac');
    await api.updateProjectMeta('/Users/worker/app', { description: 'updated', autoSummarize: true }, 'node_mac');
    await api.projectSummary('/Users/worker/app', 'node_mac');
    await api.refreshProjectSummary('/Users/worker/app', { force: true, mode: 'auto' }, 'node_mac');
    await api.saveProjectSummaryPref({ cwd: '/Users/worker/app', agentId: 'claude', scope: 'project' }, 'node_mac');
    await api.schedules(undefined, 'node_mac');
    await api.larkConfigForNode('node_mac');
    await api.larkProjectBindings({ cwd: '/Users/worker/app' }, 'node_mac');

    const calls = fetchSpy.mock.calls.map(([url, init]) => [String(url), init?.method ?? 'GET']);
    expect(calls).toEqual([
      ['/api/nodes/node_mac/proxy/api/fs/dirs?path=%2FUsers%2Fworker', 'GET'],
      ['/api/nodes/node_mac/proxy/api/projects', 'GET'],
      ['/api/nodes/node_win/proxy/api/projects', 'POST'],
      ['/api/nodes/node_mac/proxy/api/projects/pin', 'PATCH'],
      ['/api/nodes/node_mac/proxy/api/projects', 'DELETE'],
      ['/api/nodes/node_mac/proxy/api/projects/meta', 'PATCH'],
      ['/api/nodes/node_mac/proxy/api/projects/summary?cwd=%2FUsers%2Fworker%2Fapp', 'GET'],
      ['/api/nodes/node_mac/proxy/api/projects/summary/refresh', 'POST'],
      ['/api/nodes/node_mac/proxy/api/projects/summary/prefs', 'PATCH'],
      ['/api/nodes/node_mac/proxy/api/schedules', 'GET'],
      ['/api/nodes/node_mac/proxy/api/lark/config', 'GET'],
      ['/api/nodes/node_mac/proxy/api/lark/project-bindings?cwd=%2FUsers%2Fworker%2Fapp', 'GET']
    ]);

    const importBody = JSON.parse(String(fetchSpy.mock.calls[2]?.[1]?.body));
    expect(importBody).toEqual({
      path: 'C:\\Users\\dev\\repo',
      description: 'win repo',
      defaultAgentId: 'codex'
    });
  });

  it('keeps local and explicit LOCAL_NODE_ID calls on direct /api/* endpoints without proxy prefix', async () => {
    const fetchSpy = mockFetchOk([]);

    await api.listDirs('/tmp', false);
    await api.listDirs('/tmp', false, LOCAL_NODE_ID);
    await api.importProject('/tmp/demo', undefined, LOCAL_NODE_ID);
    await api.setProjectPinned('/tmp/demo', false, LOCAL_NODE_ID);
    await api.removeProject('/tmp/demo', false, undefined);
    await api.projectSummary('/tmp/demo', LOCAL_NODE_ID);
    await api.schedules(undefined, LOCAL_NODE_ID);

    const urls = fetchSpy.mock.calls.map(([url]) => String(url));
    expect(urls).toEqual([
      '/api/fs/dirs?path=%2Ftmp',
      '/api/fs/dirs?path=%2Ftmp',
      '/api/projects',
      '/api/projects/pin',
      '/api/projects',
      '/api/projects/summary?cwd=%2Ftmp%2Fdemo',
      '/api/schedules'
    ]);
  });

  it('uses quietDenied=true on remote node errors so 403/401 does not crash the whole Hub page', async () => {
    const events: Event[] = [];
    const fakeWindow = { dispatchEvent: (event: Event) => { events.push(event); return true; } };
    const prevWindow = (globalThis as { window?: unknown }).window;
    (globalThis as { window?: unknown }).window = fakeWindow;

    globalThis.fetch = vi.fn(async () => (
      new Response(JSON.stringify({ error: { message: 'remote forbidden' } }), {
        status: 403,
        headers: { 'content-type': 'application/json' }
      })
    )) as unknown as typeof fetch;

    try {
      await expect(api.listDirs('/secret', false, 'node_mac')).rejects.toThrow('remote forbidden');
      await expect(api.projectsForNode('node_mac')).rejects.toThrow('remote forbidden');
      await expect(api.projectSummary('/work/a', 'node_mac')).rejects.toThrow('remote forbidden');
      await expect(api.importProject('/work/a', undefined, 'node_mac')).rejects.toThrow('remote forbidden');
      await expect(api.schedules(undefined, 'node_mac')).rejects.toThrow('remote forbidden');
      expect(events).toHaveLength(0);
    } finally {
      (globalThis as { window?: unknown }).window = prevWindow;
    }
  });
});
