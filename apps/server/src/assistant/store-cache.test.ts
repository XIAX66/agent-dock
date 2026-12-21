import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { openDatabase } from '@agent-dock/agent-dock-storage';
import { AssistantStore } from './store.js';
import { AssistantLifecycle } from './lifecycle-service.js';

const dirs: string[] = [];
const stores: AssistantStore[] = [];

afterEach(() => {
  for (const store of stores.splice(0)) store.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function createTempStore() {
  const dir = mkdtempSync(join(tmpdir(), 'agentdock-store-cache-'));
  dirs.push(dir);
  const file = join(dir, 'assistant.db');
  const store = new AssistantStore(file);
  stores.push(store);
  return { file, store };
}

describe('AssistantStore & AssistantLifecycle read-through cache coherency', () => {
  it('caches listTasks(), isolates caller mutations, invalidates on all writes & rollbacks, and detects external SQLite writes', () => {
    const { file, store } = createTempStore();

    const t1 = store.createTask({ title: '任务一', doneWhen: ['check-1'], state: 'running' });
    const first = store.listTasks();
    expect(first).toHaveLength(1);
    expect(first[0]?.title).toBe('任务一');

    // Mutating returned objects/arrays must NOT corrupt the internal cache
    first[0]!.title = '被篡改的标题';
    first[0]!.doneWhen.push('injected-check');
    const second = store.listTasks();
    expect(second[0]?.title).toBe('任务一');
    expect(second[0]?.doneWhen).toEqual(['check-1']);

    // saveTask invalidates cache
    store.saveTask({ ...t1, state: 'closed', closedAt: '2026-12-22T00:00:00.000Z' });
    expect(store.listTasks()[0]?.state).toBe('closed');

    // archiveTasks & unarchiveTasks invalidate cache
    const archived = store.archiveTasks([t1.id], 'aarch_1', '2026-12-22T01:00:00.000Z');
    expect(archived).toEqual([t1.id]);
    expect(store.listTasks()[0]?.archivedAt).toBe('2026-12-22T01:00:00.000Z');

    const restored = store.unarchiveTasks([t1.id], '2026-12-22T02:00:00.000Z');
    expect(restored).toEqual([t1.id]);
    expect(store.listTasks()[0]?.archivedAt).toBeUndefined();
    expect(store.listTasks()[0]?.restoredAt).toBe('2026-12-22T02:00:00.000Z');

    // setTaskOwner & setTaskStaleNotifiedAt invalidate cache
    expect(store.setTaskOwner(t1.id, 'ses_owner_1')).toBe(true);
    expect(store.listTasks()[0]?.ownerSessionId).toBe('ses_owner_1');
    expect(store.setTaskStaleNotifiedAt(t1.id, '2026-12-22T03:00:00.000Z')).toBe(true);
    expect(store.listTasks()[0]?.staleNotifiedAt).toBe('2026-12-22T03:00:00.000Z');

    // Rolled-back transaction must NOT leak uncommitted task into cache
    expect(() => {
      store.transaction(() => {
        store.createTask({ title: '会回滚的任务', state: 'running' });
        expect(store.listTasks()).toHaveLength(2);
        throw new Error('force rollback');
      });
    }).toThrow('force rollback');
    expect(store.listTasks()).toHaveLength(1);

    // External SQLite connection mutation invalidates cache via PRAGMA data_version
    const external = openDatabase(file);
    external.prepare('UPDATE assistant_tasks SET title = ? WHERE id = ?').run('外部写入标题', t1.id);
    external.close();
    expect(store.listTasks()[0]?.title).toBe('外部写入标题');

    // deleteTaskWithReviews invalidates cache
    expect(store.deleteTaskWithReviews(t1.id)).toBe(true);
    expect(store.listTasks()).toHaveLength(0);
  });

  it('caches AssistantLifecycle.getConfig() without repeated DB reads and invalidates on updateConfig() or external writes', () => {
    const { file, store } = createTempStore();
    const getSettingSpy = vi.spyOn(store, 'getSetting');

    const lifecycle = new AssistantLifecycle({
      store,
      runtime: {} as never,
      repos: {} as never,
      log: { info: () => undefined, warn: () => undefined },
      host: {
        mainSessionId: () => undefined,
        switchMainPointer: async () => undefined,
        companionProfile: async () => undefined,
        saveCompanionProfile: () => undefined,
        nameSession: async () => undefined,
        mainSystemPrompt: () => '',
        normalizeName: () => undefined,
        agentCatalog: async () => undefined
      }
    });

    const cfg1 = lifecycle.getConfig();
    const cfg2 = lifecycle.getConfig();
    const cfg3 = lifecycle.getConfig();
    expect(cfg1).toBe(cfg2);
    expect(cfg2).toBe(cfg3);
    expect(getSettingSpy).toHaveBeenCalledTimes(1);

    // updateConfig invalidates cache immediately
    const updated = lifecycle.updateConfig({ staleWaitingAfterHours: 48 });
    expect(updated.staleWaitingAfterHours).toBe(48);
    expect(lifecycle.getConfig().staleWaitingAfterHours).toBe(48);
    expect(getSettingSpy).toHaveBeenCalledTimes(2);

    // Repeated reads stay cached
    expect(lifecycle.getConfig().staleWaitingAfterHours).toBe(48);
    expect(getSettingSpy).toHaveBeenCalledTimes(2);

    // External SQLite update invalidates cache via PRAGMA data_version
    const external = openDatabase(file);
    const patched = { ...updated, staleWaitingAfterHours: 72 };
    external.prepare('UPDATE assistant_settings SET value = ? WHERE key = ?')
      .run(JSON.stringify(patched), 'assistant.lifecycle.config');
    external.close();

    expect(lifecycle.getConfig().staleWaitingAfterHours).toBe(72);
    expect(getSettingSpy).toHaveBeenCalledTimes(3);
  });
});
