import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createRepositories } from './index.js';

describe('tasks_session_created index and firstPromptBySessions (#26)', () => {
  it('creates tasks_session_created on fresh and legacy databases and uses the index in EXPLAIN QUERY PLAN', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agentdock-tasks-index-'));
    const file = join(dir, 'agentdock.db');
    try {
      // Simulate a legacy DB without tasks_session_created index
      const legacy = new Database(file);
      legacy.exec(`
        CREATE TABLE tasks (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, prompt TEXT NOT NULL, status TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
        INSERT INTO tasks (id, session_id, prompt, status, created_at, updated_at) VALUES
          ('t_late', 's1', 'later prompt', 'completed', '2026-10-01T00:02:00.000Z', '2026-10-01T00:02:00.000Z'),
          ('t_early_b', 's1', 'tie b', 'completed', '2026-10-01T00:01:00.000Z', '2026-10-01T00:01:00.000Z'),
          ('t_early_a', 's1', 'tie a', 'completed', '2026-10-01T00:01:00.000Z', '2026-10-01T00:01:00.000Z');
      `);
      legacy.close();

      const repos = createRepositories(file);
      try {
        const result = await repos.tasks.firstPromptBySessions(['s1']);
        expect(result).toEqual({ s1: 'tie a' });
      } finally {
        repos.close();
      }

      // Inspect index existence and query plan on the migrated DB
      const check = new Database(file, { readonly: true });
      try {
        const indexes = check.pragma('index_list(tasks)') as Array<{ name: string }>;
        expect(indexes.some(idx => idx.name === 'tasks_session_created')).toBe(true);

        const planRows = check.prepare(
          `EXPLAIN QUERY PLAN
           WITH ranked AS (
             SELECT session_id, substr(prompt, 1, 512) AS prompt,
                    ROW_NUMBER() OVER (PARTITION BY session_id ORDER BY created_at ASC, id ASC) AS rn
             FROM tasks WHERE session_id IN (?, ?)
           )
           SELECT session_id, prompt FROM ranked WHERE rn = 1`
        ).all('s1', 's2') as Array<{ detail: string }>;
        const planText = planRows.map(r => r.detail).join('\n');
        expect(planText).toContain('tasks_session_created');
        expect(planText).not.toMatch(/SCAN\s+tasks\b/i);
      } finally {
        check.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('chunks large session lists (>200) and truncates oversized prompts to 512 chars', async () => {
    const repos = createRepositories(':memory:');
    try {
      const sessionIds: string[] = [];
      const hugePrompt = 'X'.repeat(2_000);
      for (let i = 0; i < 245; i++) {
        const sid = `ses_${String(i).padStart(3, '0')}`;
        sessionIds.push(sid);
        await repos.tasks.save({
          id: `t_${i}_2`,
          sessionId: sid,
          prompt: `second-${i}`,
          status: 'completed',
          createdAt: '2026-10-02T00:00:00.000Z',
          updatedAt: '2026-10-02T00:00:00.000Z'
        });
        await repos.tasks.save({
          id: `t_${i}_1`,
          sessionId: sid,
          prompt: i === 0 ? hugePrompt : `first-${i}`,
          status: 'completed',
          createdAt: '2026-10-01T00:00:00.000Z',
          updatedAt: '2026-10-01T00:00:00.000Z'
        });
      }

      const prompts = await repos.tasks.firstPromptBySessions([...sessionIds, 'ses_000']);
      expect(Object.keys(prompts)).toHaveLength(245);
      expect(prompts.ses_000).toHaveLength(512);
      expect(prompts.ses_000).toBe('X'.repeat(512));
      expect(prompts.ses_120).toBe('first-120');
      expect(prompts.ses_244).toBe('first-244');
    } finally {
      repos.close();
    }
  });

  it('prefers first user-authored task over synthetic system origins and expands cap for protocol-prefixed prompts (#65)', async () => {
    const repos = createRepositories(':memory:');
    try {
      await repos.tasks.save({
        id: 't_sys_1',
        sessionId: 'ses_mixed',
        prompt: '📋 督办 · 1 个事项有变化',
        origin: 'injected',
        status: 'completed',
        createdAt: '2026-10-01T00:00:00.000Z',
        updatedAt: '2026-10-01T00:00:00.000Z'
      });
      await repos.tasks.save({
        id: 't_user_1',
        sessionId: 'ses_mixed',
        prompt: '排查支付接口超时',
        status: 'completed',
        createdAt: '2026-10-01T00:01:00.000Z',
        updatedAt: '2026-10-01T00:01:00.000Z'
      });
      await repos.tasks.save({
        id: 't_only_sys',
        sessionId: 'ses_sys_only',
        prompt: '🧹 整理轮次',
        origin: 'maintenance',
        status: 'completed',
        createdAt: '2026-10-01T00:00:00.000Z',
        updatedAt: '2026-10-01T00:00:00.000Z'
      });
      const protocolBlock = `[AgentDock 用户询问卡片协议]\n${'规'.repeat(700)}\n\n修复看板标题清洗`;
      await repos.tasks.save({
        id: 't_proto',
        sessionId: 'ses_proto',
        prompt: protocolBlock,
        status: 'completed',
        createdAt: '2026-10-01T00:00:00.000Z',
        updatedAt: '2026-10-01T00:00:00.000Z'
      });

      const prompts = await repos.tasks.firstPromptBySessions(['ses_mixed', 'ses_sys_only', 'ses_proto']);
      expect(prompts.ses_mixed).toBe('排查支付接口超时');
      expect(prompts.ses_sys_only).toBe('🧹 整理轮次');
      expect(prompts.ses_proto).toBe(protocolBlock);
    } finally {
      repos.close();
    }
  });

  it('migrates polluted legacy agent_title rows to NULL without touching custom_title or clean titles (#146)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agentdock-title-migration-'));
    const file = join(dir, 'agentdock.db');
    try {
      const repos = createRepositories(file);
      const now = '2026-12-21T00:00:00.000Z';
      const saveRow = (id: string) => repos.sessions.save({
        id,
        agentId: 'codex',
        state: 'idle',
        cwd: '/repo',
        permissionMode: 'full-trust',
        runId: `r_${id}`,
        createdAt: now,
        updatedAt: now
      });
      await saveRow('ses_polluted_proto');
      await repos.sessions.saveTitles('ses_polluted_proto', {
        agentTitle: '[AgentDock 用户询问卡片协议] 【强制规则】只要本轮需要向用户提问…'
      });
      await saveRow('ses_polluted_feishu');
      await repos.sessions.saveTitles('ses_polluted_feishu', {
        agentTitle: '[当前飞书会话] 名称：张三 类型：私聊 Chat ID：oc_12345'
      });
      await saveRow('ses_polluted_with_custom');
      await repos.sessions.saveTitles('ses_polluted_with_custom', {
        customTitle: '[AgentDock 用户询问卡片协议] 我手改的',
        agentTitle: '<agentdock-context> 你的名字：小橘'
      });
      await saveRow('ses_clean');
      await repos.sessions.saveTitles('ses_clean', {
        agentTitle: '延迟告警归因'
      });
      repos.close();

      // Reopen triggers idempotent startup migration
      const reopened = createRepositories(file);
      try {
        expect((await reopened.sessions.get('ses_polluted_proto'))?.agentTitle ?? null).toBeNull();
        expect((await reopened.sessions.get('ses_polluted_feishu'))?.agentTitle ?? null).toBeNull();
        expect((await reopened.sessions.get('ses_polluted_with_custom'))?.agentTitle ?? null).toBeNull();
        expect((await reopened.sessions.get('ses_polluted_with_custom'))?.customTitle).toBe('[AgentDock 用户询问卡片协议] 我手改的');
        expect((await reopened.sessions.get('ses_clean'))?.agentTitle).toBe('延迟告警归因');
      } finally {
        reopened.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('caches firstPromptBySessions and invalidates on tasks.save, sessions.delete, and external DB writes', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agentdock-prompt-cache-'));
    const file = join(dir, 'agentdock.db');
    try {
      const repos = createRepositories(file);
      try {
        // Empty session caches negative hit, then invalidates immediately on tasks.save
        expect(await repos.tasks.firstPromptBySessions(['ses_a'])).toEqual({});
        await repos.tasks.save({
          id: 't_a1',
          sessionId: 'ses_a',
          prompt: '初始任务标题',
          status: 'completed',
          createdAt: '2026-12-22T00:01:00.000Z',
          updatedAt: '2026-12-22T00:01:00.000Z'
        });
        expect(await repos.tasks.firstPromptBySessions(['ses_a'])).toEqual({ ses_a: '初始任务标题' });

        // Earlier task added later overrides cached first prompt
        await repos.tasks.save({
          id: 't_a0',
          sessionId: 'ses_a',
          prompt: '更早的用户问题',
          status: 'completed',
          createdAt: '2026-12-22T00:00:00.000Z',
          updatedAt: '2026-12-22T00:00:00.000Z'
        });
        expect(await repos.tasks.firstPromptBySessions(['ses_a'])).toEqual({ ses_a: '更早的用户问题' });

        // External SQLite connection mutation invalidates cache via PRAGMA data_version
        const ext = new Database(file);
        ext.prepare('UPDATE tasks SET prompt = ? WHERE id = ?').run('外部连接更新后的标题', 't_a0');
        ext.close();
        expect(await repos.tasks.firstPromptBySessions(['ses_a'])).toEqual({ ses_a: '外部连接更新后的标题' });

        // sessions.delete invalidates cached entry
        await repos.sessions.save({
          id: 'ses_a',
          agentId: 'codex',
          state: 'idle',
          cwd: '/repo',
          permissionMode: 'full-trust',
          runId: 'r_a',
          createdAt: '2026-12-22T00:00:00.000Z',
          updatedAt: '2026-12-22T00:00:00.000Z'
        });
        await repos.sessions.delete('ses_a');
        expect(await repos.tasks.firstPromptBySessions(['ses_a'])).toEqual({});
      } finally {
        repos.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
