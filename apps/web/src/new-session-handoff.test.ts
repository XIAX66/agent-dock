import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { shouldHoldTasksForEvents, shouldShowTimelineSkeleton, timelineTasksForRender } from './new-session-handoff';

describe('timelineTasksForRender', () => {
  it('events 首包未到时隐藏 tasks，避免先渲染一列孤立的已发送消息', () => {
    expect(timelineTasksForRender(true, [{ id: 'task-1' }])).toBeUndefined();
  });

  it('events 到达后（无论成功还是为空）恢复 tasks 补行', () => {
    const tasks = [{ id: 'task-1' }];
    expect(timelineTasksForRender(false, tasks)).toBe(tasks);
    expect(timelineTasksForRender(false, undefined)).toBeUndefined();
  });
});

describe('shouldHoldTasksForEvents', () => {
  it('只在首包第一次请求正常在途时让位给骨架屏', () => {
    expect(shouldHoldTasksForEvents({ isPending: true, fetchStatus: 'fetching', failureCount: 0 })).toBe(true);
  });

  it('首包失败进入重试窗口时立即放行 tasks，不让骨架屏挂上好几秒', () => {
    expect(shouldHoldTasksForEvents({ isPending: true, fetchStatus: 'fetching', failureCount: 1 })).toBe(false);
  });

  it('离线暂停（paused）时放行 tasks', () => {
    expect(shouldHoldTasksForEvents({ isPending: true, fetchStatus: 'paused', failureCount: 0 })).toBe(false);
  });

  it('已有数据或重试耗尽报错后放行 tasks', () => {
    expect(shouldHoldTasksForEvents({ isPending: false, fetchStatus: 'idle', failureCount: 0 })).toBe(false);
    expect(shouldHoldTasksForEvents({ isPending: false, fetchStatus: 'idle', failureCount: 4 })).toBe(false);
    // 有缓存时后台刷新不算首包
    expect(shouldHoldTasksForEvents({ isPending: false, fetchStatus: 'fetching', failureCount: 0 })).toBe(false);
  });
});

describe('shouldShowTimelineSkeleton', () => {
  it('还没有 events 数据且无可渲染行时显示骨架屏（含离线 paused），而不是空状态', () => {
    expect(shouldShowTimelineSkeleton(true, 0)).toBe(true);
  });

  it('已有乐观消息或 tasks 行时绝不覆盖为骨架屏', () => {
    expect(shouldShowTimelineSkeleton(true, 1)).toBe(false);
    expect(shouldShowTimelineSkeleton(false, 0)).toBe(false);
  });
});

describe('SessionPane 首包判定统一', () => {
  const source = readFileSync(new URL('./SessionPane.tsx', import.meta.url), 'utf8');

  it('骨架屏、空状态居中与入场静态样式都按 events.isPending 判定，不再混用 isLoading', () => {
    expect(source).not.toMatch(/events\.isLoading/);
    expect(source).toContain('shouldShowTimelineSkeleton(!isRemoteNodeOffline && events.isPending, timeline.length)');
    expect(source).toContain('useRef(events.isPending).current');
  });

  it('tasks 门控只在首包正常在途时生效', () => {
    expect(source).toContain('timelineTasksForRender(shouldHoldTasksForEvents(events), tasks.data)');
  });
});
