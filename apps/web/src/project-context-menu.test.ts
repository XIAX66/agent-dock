import { describe, expect, it } from 'vitest';
import { countBoundActiveSchedules, projectContextMenuEntries, projectRemoveConfirmCopy } from './project-context-menu';
import { pruneWorkspaceFromOrder } from './sidebar-order';

describe('项目右键菜单项', () => {
  it('空项目显示「移除项目」，置顶状态随 pinnedAt 切换', () => {
    const entries = projectContextMenuEntries(
      { cwd: '/Users/me/demo', label: 'demo', pinnedAt: null, activeSessionCount: 0 },
      { locale: 'zh-CN' }
    );
    expect(entries.map(entry => entry.kind === 'item' ? entry.label : '---')).toEqual([
      '新建会话',
      '置顶项目',
      '复制项目路径',
      '---',
      '移除项目'
    ]);
    expect(entries.at(-1)).toMatchObject({ kind: 'item', action: 'remove', danger: true });
    expect(entries[2]).toMatchObject({ kind: 'item', action: 'copy-path', value: '/Users/me/demo' });
  });

  it('含活跃会话且已置顶时显示「取消置顶项目」与「归档会话并移除项目」', () => {
    const entries = projectContextMenuEntries(
      { cwd: '/Users/me/demo', label: 'demo', pinnedAt: '2026-12-14T10:00:00.000Z', activeSessionCount: 3 },
      { locale: 'zh-CN' }
    );
    expect(entries.map(entry => entry.kind === 'item' ? entry.label : '---')).toEqual([
      '新建会话',
      '取消置顶项目',
      '复制项目路径',
      '---',
      '归档会话并移除项目'
    ]);

    const enEntries = projectContextMenuEntries(
      { cwd: '/Users/me/demo', label: 'demo', pinnedAt: '2026-12-14T10:00:00.000Z', activeSessionCount: 2 },
      { locale: 'en-US' }
    );
    expect(enEntries.map(entry => entry.kind === 'item' ? entry.label : '---')).toEqual([
      'New Session',
      'Unpin Project',
      'Copy Project Path',
      '---',
      'Archive & Remove Project'
    ]);
  });

  it('路径失效（missing）时隐藏「新建会话」，保留置顶/复制/移除', () => {
    const entries = projectContextMenuEntries(
      { cwd: '/Users/me/deleted', label: 'deleted', pinnedAt: null, activeSessionCount: 0, missing: true },
      { locale: 'zh-CN' }
    );
    expect(entries.map(entry => entry.kind === 'item' ? entry.action : '---')).toEqual([
      'pin',
      'copy-path',
      '---',
      'remove'
    ]);
  });

  it('远端节点离线时禁用写操作（新建/置顶/移除），保留复制路径可用', () => {
    const entries = projectContextMenuEntries(
      { cwd: '/Users/worker/repo', label: 'repo', nodeId: 'node_mac', nodeName: 'worker-mac', offline: true, pinnedAt: null, activeSessionCount: 1 },
      { locale: 'zh-CN' }
    );
    const items = entries.filter(entry => entry.kind === 'item');
    expect(items.find(item => item.action === 'new-session')?.disabled).toBe(true);
    expect(items.find(item => item.action === 'pin')?.disabled).toBe(true);
    expect(items.find(item => item.action === 'remove')?.disabled).toBe(true);
    expect(items.find(item => item.action === 'copy-path')?.disabled).toBeUndefined();
  });
});

describe('pruneWorkspaceFromOrder', () => {
  it('同步清理 workspaces / agents / sessions 三层里目标目录的残留项，不影响其他目录', () => {
    const original = {
      workspaces: ['/repo/a', '/repo/b'],
      agents: { '/repo/a': ['codex'], '/repo/b': ['claude'] },
      sessions: {
        '/repo/a\0codex': ['s1', 's2'],
        '/repo/a\0claude': ['s3'],
        '/repo/b\0claude': ['s4']
      }
    };
    expect(pruneWorkspaceFromOrder(original, '/repo/a')).toEqual({
      workspaces: ['/repo/b'],
      agents: { '/repo/b': ['claude'] },
      sessions: { '/repo/b\0claude': ['s4'] }
    });
    // 未命中时原样返回同一引用，避免触发多余的 localStorage 写入。
    expect(pruneWorkspaceFromOrder(original, '/repo/not-present')).toBe(original);
  });
});

describe('项目移除确认文案', () => {
  it('空项目明确告知不会删除本地文件', () => {
    const copy = projectRemoveConfirmCopy({ label: 'demo', cwd: '/Users/me/demo', activeSessionCount: 0 }, 'zh-CN');
    expect(copy.title).toContain('移除项目');
    expect(copy.description).toContain('不会删除本地磁盘');
    expect(copy.confirmLabel).toBe('确认移除');
  });

  it('含活跃会话时说明归档数量、运行中停止提示、绑定定时任务提醒与主会话提醒', () => {
    const copy = projectRemoveConfirmCopy(
      { label: 'demo', cwd: '/Users/me/demo', activeSessionCount: 4, busyCount: 1, hasMainSession: true, boundScheduleCount: 2 },
      'zh-CN'
    );
    expect(copy.title).toContain('归档会话并移除');
    expect(copy.description).toContain('4 个活跃会话');
    expect(copy.description).toContain('1 个正在运行');
    expect(copy.description).toContain('2 个绑定到这些会话的定时任务');
    expect(copy.description).toContain('当前主会话');
    expect(copy.confirmLabel).toBe('归档并移除');
  });

  it('远端项目移除确认文案明确标出远端节点名称与不会删除远端磁盘文件', () => {
    const zh = projectRemoveConfirmCopy({ label: 'repo', cwd: '/Users/worker/repo', nodeName: 'worker-mac', activeSessionCount: 0 }, 'zh-CN');
    expect(zh.title).toContain('worker-mac');
    expect(zh.description).toContain('远端节点「worker-mac」磁盘上的任何文件');

    const en = projectRemoveConfirmCopy({ label: 'repo', cwd: '/Users/worker/repo', nodeName: 'worker-mac', activeSessionCount: 2 }, 'en-US');
    expect(en.title).toContain('worker-mac');
    expect(en.description).toContain('remote node "worker-mac"');
    expect(/[\u4e00-\u9fff]/.test(`${en.title}${en.description}${en.confirmLabel}`)).toBe(false);
  });
});

describe('countBoundActiveSchedules', () => {
  it('只统计启用中且固定绑定在待归档会话上的定时任务，忽略已停用与跟随主会话任务', () => {
    const schedules = [
      { enabled: true, sessionId: 'ses_1' },
      { enabled: true, sessionId: 'ses_2' },
      { enabled: false, sessionId: 'ses_1' },
      { enabled: true, sessionId: '__main__' },
      { enabled: true, sessionId: 'ses_other_project' },
      { enabled: true, sessionId: null }
    ];
    expect(countBoundActiveSchedules(schedules, ['ses_1', 'ses_2'])).toBe(2);
    expect(countBoundActiveSchedules(schedules, [])).toBe(0);
    expect(countBoundActiveSchedules(undefined, ['ses_1'])).toBe(0);
  });
});
