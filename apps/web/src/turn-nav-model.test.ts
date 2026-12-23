import { describe, expect, it, vi } from 'vitest';
import {
  ASK_USER_QUESTION_ANSWER_ORIGIN,
  ASSISTANT_REPLY_ORIGIN,
  defaultOutputPluginRegistry,
  OutputPluginRegistry,
  serializeAskUserQuestionAnswer,
  TASK_RECOVERY_ORIGIN
} from '@agent-dock/agent-dock-shared';
import type { Task } from './api';
import {
  buildTimelineSections,
  EMOJI_TRIGGER_ORIGIN,
  groupTimelineSections,
  type TimelineEvent,
  type TimelineSection,
  type TimelineTurn
} from './timeline';
import { resolveRovingTickNextIndex } from './TurnNavRail';
import {
  buildCompressedTurnNavTicks,
  buildFullTurnNavItems,
  buildTurnNavItemFromPreview,
  buildTurnNavItems,
  clampPopoverTop,
  cleanPreviewText,
  computeCenteredTrackScrollTop,
  extractEditedFilesFromToolCall,
  isNavigableTurnOrigin,
  resolveActiveTurnIdFromOffsets,
  resolveActiveTurnIdFromViewport,
  resolveAdaptiveVisualTickCount,
  resolveMaxVisibleTicksForHeight,
  resolveTurnIndexFromTrackPointer,
  resolveTurnJumpScrollPlan,
  resolveVisibleBucketTurnIds,
  sliceBucketTurnsWindow
} from './turn-nav-model';

let seqCounter = 1;

function makeEvent(
  type: TimelineEvent['type'],
  data: TimelineEvent['data'],
  timestamp = '2026-12-14T10:15:00.000Z'
): TimelineEvent {
  const seq = seqCounter++;
  return {
    id: `ev-${seq}`,
    sequence: seq,
    timestamp,
    type,
    data
  };
}

function makeTurn(input: {
  turnId: string;
  sections: TimelineSection[];
  terminal?: boolean;
  sentAt?: string;
  completedAt?: string;
}): TimelineTurn {
  return {
    turnId: input.turnId,
    sections: input.sections,
    terminal: input.terminal ?? true,
    sentAt: input.sentAt ?? '2026-12-14T10:15:00.000Z',
    completedAt: input.completedAt
  };
}

function makeUserSection(
  turnId: string,
  text: string,
  extraData: Record<string, unknown> = {},
  terminal = true
): TimelineSection {
  return {
    kind: 'event',
    turnId,
    terminal,
    sentAt: '2026-12-14T10:15:00.000Z',
    final: false,
    event: makeEvent('text', { role: 'user', text, ...extraData })
  };
}

function makeAssistantSection(
  turnId: string,
  text: string,
  terminal = true
): TimelineSection {
  return {
    kind: 'event',
    turnId,
    terminal,
    sentAt: '2026-12-14T10:15:00.000Z',
    completedAt: terminal ? '2026-12-14T10:16:00.000Z' : undefined,
    final: true,
    event: makeEvent('text', { role: 'assistant', text })
  };
}

function makeActivitySection(
  turnId: string,
  toolEvents: TimelineEvent[],
  taskStatus = 'completed',
  terminal = true
): TimelineSection {
  return {
    kind: 'activity',
    id: `act-${turnId}`,
    turnId,
    terminal,
    taskStatus,
    hasAnswer: true,
    isLatestTurn: !terminal,
    startedAt: '2026-12-14T10:15:05.000Z',
    completedAt: terminal ? '2026-12-14T10:15:50.000Z' : undefined,
    groups: [
      {
        id: `grp-${turnId}`,
        label: '修改代码',
        labelTitle: '修改代码',
        events: toolEvents,
        startedAt: '2026-12-14T10:15:05.000Z',
        completedAt: terminal ? '2026-12-14T10:15:50.000Z' : undefined
      }
    ]
  };
}

describe('turn-nav-model', () => {
  describe('buildTurnNavItems filtering & numbering', () => {
    it('filters out maintenance, handoff, recovery, injected, emoji, and userless turns while keeping companion-dispatched instructions and sequential 1-based numbering', () => {
      const kittenCardAnswer = serializeAskUserQuestionAnswer({
        version: 1,
        questionId: 'q-1',
        title: '技术选型',
        source: 'assistant',
        responderName: '程板凳',
        answeredAt: '2026-12-14T10:15:00.000Z',
        answers: [
          {
            questionId: 'q_tech',
            prompt: '用什么？',
            selectedValues: ['react'],
            selectedLabels: ['React']
          }
        ]
      });
      const humanCardAnswer = serializeAskUserQuestionAnswer({
        version: 1,
        questionId: 'q-2',
        title: '布局位置',
        source: 'web',
        answeredAt: '2026-12-14T10:15:00.000Z',
        answers: [
          {
            questionId: 'q_pos',
            prompt: '放哪边？',
            selectedValues: ['left'],
            selectedLabels: ['左侧居中']
          }
        ]
      });

      const turns: TimelineTurn[] = [
        makeTurn({
          turnId: 't-user-1',
          sections: [
            makeUserSection('t-user-1', '第一轮真实用户提问'),
            makeAssistantSection('t-user-1', '第一轮助手回答')
          ]
        }),
        makeTurn({
          turnId: 't-maint',
          sections: [
            makeUserSection('t-maint', '系统整理便签', { origin: 'maintenance' }),
            makeAssistantSection('t-maint', '已整理完成')
          ]
        }),
        makeTurn({
          turnId: 't-handoff',
          sections: [
            makeUserSection('t-handoff', '交接上下文', { origin: 'handoff' }),
            makeAssistantSection('t-handoff', '交接完毕')
          ]
        }),
        makeTurn({
          turnId: 't-recovery',
          sections: [
            makeUserSection('t-recovery', '断点续跑自检', { origin: TASK_RECOVERY_ORIGIN }),
            makeAssistantSection('t-recovery', '继续执行')
          ]
        }),
        makeTurn({
          turnId: 't-injected',
          sections: [
            makeUserSection('t-injected', '督办提醒', { origin: 'injected' })
          ]
        }),
        makeTurn({
          turnId: 't-emoji',
          sections: [
            makeUserSection('t-emoji', '👍', { origin: EMOJI_TRIGGER_ORIGIN }),
            makeAssistantSection('t-emoji', '收到')
          ]
        }),
        makeTurn({
          turnId: 't-kitten-reply',
          sections: [
            makeUserSection('t-kitten-reply', '用户新指令（转达）：请只做下面三件事', {
              origin: `${ASSISTANT_REPLY_ORIGIN}:程板凳`
            }),
            makeAssistantSection('t-kitten-reply', '好的马上按指令处理')
          ]
        }),
        makeTurn({
          turnId: 't-kitten-card',
          sections: [
            makeUserSection('t-kitten-card', kittenCardAnswer, { origin: ASK_USER_QUESTION_ANSWER_ORIGIN }),
            makeAssistantSection('t-kitten-card', '已按小猫选择继续')
          ]
        }),
        makeTurn({
          turnId: 't-no-user',
          sections: [makeAssistantSection('t-no-user', '无用户消息的系统播报')]
        }),
        makeTurn({
          turnId: 't-human-card',
          sections: [
            makeUserSection('t-human-card', humanCardAnswer, { origin: ASK_USER_QUESTION_ANSWER_ORIGIN }),
            makeAssistantSection('t-human-card', '好的，按左侧居中实现')
          ]
        }),
        makeTurn({
          turnId: 't-user-3',
          sections: [
            makeUserSection('t-user-3', '[文件] /Users/me/demo.ts\n\n> 引用的旧消息\n\n帮我检查一下这个函数为什么慢'),
            makeAssistantSection('t-user-3', '### 原因分析\n主要瓶颈在**每次渲染**都执行了 `JSON.stringify` 全量数据。')
          ]
        })
      ];

      const items = buildTurnNavItems(turns, { locale: 'zh-CN' });
      expect(items.map(item => ({ id: item.turnId, index: item.index, sourceBadge: item.sourceBadge }))).toEqual([
        { id: 't-user-1', index: 1, sourceBadge: undefined },
        { id: 't-kitten-reply', index: 2, sourceBadge: '程板凳回复' },
        { id: 't-kitten-card', index: 3, sourceBadge: '程板凳代答' },
        { id: 't-human-card', index: 4, sourceBadge: undefined },
        { id: 't-user-3', index: 5, sourceBadge: undefined }
      ]);

      expect(items[1]!.userTitle).toBe('用户新指令（转达）：请只做下面三件事');
      expect(items[2]!.userTitle).toContain('技术选型');
      expect(items[3]!.userTitle).toContain('布局位置');
      expect(items[3]!.userTitle).toContain('左侧居中');
      // 剥离前导 [文件] 与 > 引用块，精准提取用户问题正文
      expect(items[4]!.userTitle).toBe('帮我检查一下这个函数为什么慢');
      // 剥离 Markdown 标题/加粗/反引号记号
      expect(items[4]!.assistantPreview).toBe(
        '原因分析 主要瓶颈在每次渲染都执行了 JSON.stringify 全量数据。'
      );
    });
  });

  describe('editedFiles extraction (only assistant tool writes/edits)', () => {
    it('collects only files written or edited by assistant tools in deduplicated order and ignores user attachments, reads, searches, deletes, and failed edits', () => {
      const toolEvents: TimelineEvent[] = [
        // 读取文件：应忽略
        makeEvent('tool_call', { name: 'read_file', input: { Path: '/repo/src/SessionPane.tsx' } }),
        // 搜索内容：应忽略
        makeEvent('tool_call', { name: 'grep', input: { query: 'TimelineTurn', path: '/repo/src' } }),
        // 写入新文件 #1
        makeEvent('tool_call', { name: 'write_file', input: { Path: '/repo/src/turn-nav-model.ts', Content: '...' } }),
        // 编辑文件 #2
        makeEvent('tool_call', { name: 'edit_file', input: { Path: '/repo/src/TurnNavRail.tsx', Target: 'a', Replacement: 'b' } }),
        // 再次编辑同一个文件 #1：应去重并保持首次顺序
        makeEvent('tool_call', { name: 'File /repo/src/turn-nav-model.ts', input: { Target: 'x', Replacement: 'y' } }),
        // Codex apply_patch 一次修改两个文件（其中一个已存在，一个新增 #3）
        makeEvent('tool_call', {
          name: 'apply_patch',
          input: {
            patch: [
              '*** Begin Patch',
              '*** Update File: apps/web/src/TurnNavRail.tsx',
              '*** Update File: apps/web/src/SessionPane.tsx',
              '*** Delete File: apps/web/src/obsolete-temp.ts',
              '*** End Patch'
            ].join('\n')
          }
        }),
        // 纯删除工具：应忽略
        makeEvent('tool_call', { name: 'delete_file', input: { path: '/repo/src/removed.ts' } }),
        // 失败的写入调用：应忽略
        makeEvent('tool_call', {
          name: 'write_file',
          status: 'error',
          input: { Path: '/repo/src/failed-write.ts', Content: 'err' }
        })
      ];

      const turn = makeTurn({
        turnId: 't-files',
        sections: [
          // 用户提问里带了上传文件，不应计入 editedFiles
          makeUserSection('t-files', '[文件] /repo/README.md\n\n请实现侧边导航条'),
          makeActivitySection('t-files', toolEvents),
          makeAssistantSection('t-files', '已完成侧边导航条实现。')
        ]
      });

      const [item] = buildTurnNavItems([turn], { locale: 'zh-CN' });
      expect(item).toBeDefined();
      expect(item!.editedFiles).toEqual({
        firstFile: 'turn-nav-model.ts',
        extraCount: 2,
        allFiles: ['turn-nav-model.ts', 'TurnNavRail.tsx', 'SessionPane.tsx']
      });
    });

    it('returns null editedFiles when turn only reads files or runs shell tests', () => {
      const toolEvents: TimelineEvent[] = [
        makeEvent('tool_call', { name: 'read_file', input: { Path: '/repo/package.json' } }),
        makeEvent('tool_call', { name: 'run_command', input: { CommandLine: 'pnpm test' } })
      ];
      const turn = makeTurn({
        turnId: 't-readonly',
        sections: [
          makeUserSection('t-readonly', '跑一下测试'),
          makeActivitySection('t-readonly', toolEvents),
          makeAssistantSection('t-readonly', '测试全部通过。')
        ]
      });
      const [item] = buildTurnNavItems([turn]);
      expect(item!.editedFiles).toBeNull();
    });

    it('extracts target basename from move_file tool call', () => {
      const moveEvent = makeEvent('tool_call', {
        name: 'move_file',
        input: { source: '/repo/old-name.ts', destination: '/repo/new-name.ts' }
      });
      expect(extractEditedFilesFromToolCall(moveEvent)).toEqual(['new-name.ts']);
    });
  });

  describe('turn status & text truncation', () => {
    it('marks ongoing, interrupted, and failed turns accurately', () => {
      const turns: TimelineTurn[] = [
        makeTurn({
          turnId: 't-interrupted',
          terminal: true,
          sections: [
            makeUserSection('t-interrupted', '帮我重构整个仓库'),
            makeActivitySection('t-interrupted', [], 'interrupted', true)
          ]
        }),
        makeTurn({
          turnId: 't-failed',
          terminal: true,
          sections: [
            makeUserSection('t-failed', '继续执行'),
            {
              kind: 'event',
              turnId: 't-failed',
              terminal: true,
              final: false,
              event: makeEvent('error', { message: 'API Quota Exceeded' })
            }
          ]
        }),
        makeTurn({
          turnId: 't-ongoing',
          terminal: false,
          sections: [
            makeUserSection('t-ongoing', '正在流式输出的提问', {}, false),
            makeActivitySection('t-ongoing', [], 'running', false)
          ]
        })
      ];

      const items = buildTurnNavItems(turns, { sessionBusy: true });
      expect(items.map(item => item.status)).toEqual(['interrupted', 'failed', 'ongoing']);
    });

    it('marks non-terminal idle turn without reply as waiting rather than ongoing', () => {
      const turn = makeTurn({
        turnId: 't-idle-waiting',
        terminal: false,
        sections: [makeUserSection('t-idle-waiting', '发完消息还没开始跑', {}, false)]
      });
      const [item] = buildTurnNavItems([turn], { sessionBusy: false });
      expect(item!.status).toBe('waiting');
    });

    it('truncates overly long preview strings with an ellipsis', () => {
      const longText = `开头内容 ${'非常长的分析细节 '.repeat(30)}`;
      const preview = cleanPreviewText(longText, 40);
      expect(preview.length).toBeLessThanOrEqual(40);
      expect(preview.endsWith('…')).toBe(true);
    });
  });

  describe('resolveTurnJumpScrollPlan', () => {
    it('uses smooth scroll for nearby turns and instant auto jump for distant turns or reduced motion', () => {
      // 近距离（同一屏或相邻轮次，距离 400 <= 600 * 1.15 = 690）-> smooth
      expect(
        resolveTurnJumpScrollPlan({
          currentScrollTop: 5000,
          targetScrollTop: 4600,
          containerHeight: 600
        }).behavior
      ).toBe('smooth');

      // 远距离跨多轮（距离 2400 > 690）-> auto 瞬达
      expect(
        resolveTurnJumpScrollPlan({
          currentScrollTop: 5000,
          targetScrollTop: 2600,
          containerHeight: 600
        }).behavior
      ).toBe('auto');

      // 系统开启减少动态效果 -> 一律 auto 瞬达
      expect(
        resolveTurnJumpScrollPlan({
          currentScrollTop: 5000,
          targetScrollTop: 4800,
          containerHeight: 600,
          reducedMotion: true
        }).behavior
      ).toBe('auto');
    });
  });

  describe('viewport geometry helpers', () => {
    it('selects turn crossing the upper reading reference line and highlights short final turn when scrolled to bottom', () => {
      const rects = [
        { turnId: 't-1', top: -900, bottom: -300 },
        { turnId: 't-2', top: -280, bottom: 420 },
        { turnId: 't-3', top: 460, bottom: 580 }
      ];

      // 未到底部（gap = 240）：参考线 800 * 0.28 = 224，落在 t-2 内
      expect(
        resolveActiveTurnIdFromViewport({
          rects,
          containerHeight: 800,
          scrollBottomGap: 240
        })
      ).toBe('t-2');

      // 已滚到底部（gap = 4）：虽然 t-3 很短（top=460 > 224），仍应高亮最后一轮 t-3
      expect(
        resolveActiveTurnIdFromViewport({
          rects,
          containerHeight: 800,
          scrollBottomGap: 4
        })
      ).toBe('t-3');

      // 基于缓存内容偏移表的 O(log N) 二分查找必须与实时视口计算完全一致
      const scrollTop = 1000;
      const offsets = rects.map(r => ({
        turnId: r.turnId,
        top: r.top + scrollTop,
        bottom: r.bottom + scrollTop
      }));
      expect(
        resolveActiveTurnIdFromOffsets({
          offsets,
          scrollTop,
          containerHeight: 800,
          scrollBottomGap: 240
        })
      ).toBe('t-2');
      expect(
        resolveActiveTurnIdFromOffsets({
          offsets,
          scrollTop,
          containerHeight: 800,
          scrollBottomGap: 4
        })
      ).toBe('t-3');
    });

    it('falls back to first turn when a tall SystemPrompt pushes all turns below the reference line', () => {
      const rects = [
        { turnId: 't-1', top: 340, bottom: 700 },
        { turnId: 't-2', top: 720, bottom: 1100 }
      ];
      expect(
        resolveActiveTurnIdFromViewport({
          rects,
          containerHeight: 800,
          scrollBottomGap: 300
        })
      ).toBe('t-1');
    });

    it('adapts max visible ticks to short containers and clamps popover top within margins', () => {
      expect(resolveMaxVisibleTicksForHeight(900, 30)).toBe(30);
      expect(resolveMaxVisibleTicksForHeight(260, 30)).toBe(13);
      expect(clampPopoverTop({ anchorCenterY: 20, popoverHeight: 110, containerHeight: 500 })).toBe(12);
      expect(clampPopoverTop({ anchorCenterY: 490, popoverHeight: 110, containerHeight: 500 })).toBe(378);
      expect(clampPopoverTop({ anchorCenterY: 250, popoverHeight: 100, containerHeight: 500 })).toBe(200);
    });

    it('computes centered scrollTop for scrollable full-list track across top, middle, and bottom turns', () => {
      // 69 轮 * 11px = 759px，轨道可视高 330px，最大 scrollTop = 429px
      expect(
        computeCenteredTrackScrollTop({ activeIndex: 0, totalCount: 69, viewportHeightPx: 330 })
      ).toBe(0);
      expect(
        computeCenteredTrackScrollTop({ activeIndex: 68, totalCount: 69, viewportHeightPx: 330 })
      ).toBe(429);
      // index 34 (#35) 中心 Y = 34 * 11 + 5.5 = 379.5，居中 scrollTop = 379.5 - 165 = 214.5 -> 215
      expect(
        computeCenteredTrackScrollTop({ activeIndex: 34, totalCount: 69, viewportHeightPx: 330 })
      ).toBe(215);
      // 轮次未超出轨道高度时始终为 0
      expect(
        computeCenteredTrackScrollTop({ activeIndex: 10, totalCount: 20, viewportHeightPx: 330 })
      ).toBe(0);
    });
  });

  describe('real timeline grouping, terminal cache, image fallback, and roving keyboard nav', () => {
    it('distinguishes pre-output user interruption from completed-without-reply via real groupTimelineSections', () => {
      const interruptedTask: Task = {
        id: 'task-int-1',
        sessionId: 'sess-1',
        prompt: '帮我分析一下性能瓶颈',
        status: 'interrupted',
        createdAt: '2026-12-14T10:00:00.000Z',
        updatedAt: '2026-12-14T10:00:02.000Z'
      };
      const completedSilentTask: Task = {
        id: 'task-done-2',
        sessionId: 'sess-1',
        prompt: '静默执行即可',
        status: 'completed',
        createdAt: '2026-12-14T10:01:00.000Z',
        updatedAt: '2026-12-14T10:01:05.000Z'
      };
      const timeline: TimelineEvent[] = [
        makeEvent('text', { role: 'user', text: interruptedTask.prompt, taskId: interruptedTask.id }, interruptedTask.createdAt),
        makeEvent('text', { role: 'user', text: completedSilentTask.prompt, taskId: completedSilentTask.id }, completedSilentTask.createdAt)
      ];

      const sections = buildTimelineSections(timeline, [interruptedTask, completedSilentTask]);
      const turns = groupTimelineSections(sections);
      const items = buildTurnNavItems(turns, { locale: 'zh-CN' });

      expect(items).toHaveLength(2);
      expect(items[0]).toMatchObject({
        userTitle: '帮我分析一下性能瓶颈',
        assistantPreview: '',
        status: 'interrupted'
      });
      expect(items[1]).toMatchObject({
        userTitle: '静默执行即可',
        assistantPreview: '',
        status: 'completed'
      });
    });

    it('reuses terminal turn cache across newly allocated TimelineTurn objects and custom registries, and invalidates on content/locale/registry changes', () => {
      const customRegistry = new OutputPluginRegistry(defaultOutputPluginRegistry.list());
      const splitSpy = vi.spyOn(customRegistry, 'splitStreamingOutput');

      const buildClonedTurn = (assistantText: string): TimelineTurn => ({
        turnId: 'turn-cache-test-1',
        terminal: true,
        sentAt: '2026-12-14T10:10:00.000Z',
        completedAt: '2026-12-14T10:10:10.000Z',
        taskStatus: 'completed',
        sections: [
          {
            kind: 'event',
            turnId: 'turn-cache-test-1',
            terminal: true,
            final: false,
            event: {
              id: 'ev-cache-user',
              sequence: 100,
              timestamp: '2026-12-14T10:10:00.000Z',
              type: 'text',
              data: { role: 'user', text: '缓存命中测试' }
            }
          },
          {
            kind: 'event',
            turnId: 'turn-cache-test-1',
            terminal: true,
            final: true,
            event: {
              id: 'ev-cache-assistant',
              sequence: 101,
              timestamp: '2026-12-14T10:10:10.000Z',
              type: 'text',
              data: { role: 'assistant', text: assistantText }
            }
          }
        ]
      });

      const first = buildTurnNavItems([buildClonedTurn('回复内容 Alpha')], {
        locale: 'zh-CN',
        registry: customRegistry
      });
      expect(first[0]?.assistantPreview).toBe('回复内容 Alpha');
      expect(splitSpy).toHaveBeenCalledTimes(1);

      // 模拟流式 SSE 重分组：传入全新的 TimelineTurn 对象，内容完全不变 -> 命中缓存，不再重解析
      const second = buildTurnNavItems([buildClonedTurn('回复内容 Alpha')], {
        locale: 'zh-CN',
        registry: customRegistry
      });
      expect(second[0]?.assistantPreview).toBe('回复内容 Alpha');
      expect(splitSpy).toHaveBeenCalledTimes(1);

      // 历史事件文本被更正（同长度修正） -> 缓存失效并重新提取
      const corrected = buildTurnNavItems([buildClonedTurn('回复内容 Bravo')], {
        locale: 'zh-CN',
        registry: customRegistry
      });
      expect(corrected[0]?.assistantPreview).toBe('回复内容 Bravo');
      expect(splitSpy).toHaveBeenCalledTimes(2);

      // 切换语言 -> 独立缓存槽，重新提取
      buildTurnNavItems([buildClonedTurn('回复内容 Bravo')], {
        locale: 'en-US',
        registry: customRegistry
      });
      expect(splitSpy).toHaveBeenCalledTimes(3);

      // 切换插件注册表 -> 独立缓存槽，重新提取
      const otherRegistry = new OutputPluginRegistry(defaultOutputPluginRegistry.list());
      const otherSpy = vi.spyOn(otherRegistry, 'splitStreamingOutput');
      buildTurnNavItems([buildClonedTurn('回复内容 Bravo')], {
        locale: 'en-US',
        registry: otherRegistry
      });
      expect(otherSpy).toHaveBeenCalledTimes(1);
    });

    it('falls back to basename for image-only uploaded prompts without leaking .agentdock/uploads path', () => {
      const turn: TimelineTurn = {
        turnId: 'turn-img-only',
        terminal: true,
        sections: [
          {
            kind: 'event',
            turnId: 'turn-img-only',
            terminal: true,
            final: false,
            event: makeEvent('text', {
              role: 'user',
              text: '/file /Users/dev/project/.agentdock/uploads/screenshot-01.png'
            })
          }
        ]
      };

      const zh = buildTurnNavItems([turn], { locale: 'zh-CN' });
      const en = buildTurnNavItems([turn], { locale: 'en-US' });
      expect(zh[0]?.userTitle).toBe('[图片] screenshot-01.png');
      expect(zh[0]?.userTitle).not.toContain('.agentdock/uploads');
      expect(en[0]?.userTitle).toBe('[Image] screenshot-01.png');
    });

    it('computes roving tabIndex target indices for ArrowUp/ArrowDown/Home/End', () => {
      expect(resolveRovingTickNextIndex('ArrowUp', 0, 100)).toBe(0);
      expect(resolveRovingTickNextIndex('ArrowUp', 5, 100)).toBe(4);
      expect(resolveRovingTickNextIndex('ArrowDown', 5, 100)).toBe(6);
      expect(resolveRovingTickNextIndex('ArrowDown', 99, 100)).toBe(99);
      expect(resolveRovingTickNextIndex('Home', 42, 100)).toBe(0);
      expect(resolveRovingTickNextIndex('End', 42, 100)).toBe(99);
      expect(resolveRovingTickNextIndex('Tab', 42, 100)).toBeNull();
      expect(resolveRovingTickNextIndex('Enter', 42, 100)).toBeNull();
    });
  });

  describe('full turns-index hydration & lazy hover previews', () => {
    it('merges full turnsIndex with loaded tail turns, cached hover previews, system-origin filtering, and optimistic tail turn', () => {
      expect(isNavigableTurnOrigin(undefined)).toBe(true);
      expect(isNavigableTurnOrigin(EMOJI_TRIGGER_ORIGIN)).toBe(false);
      expect(isNavigableTurnOrigin('injected')).toBe(false);
      expect(isNavigableTurnOrigin(TASK_RECOVERY_ORIGIN)).toBe(false);
      expect(isNavigableTurnOrigin('maintenance')).toBe(false);
      expect(isNavigableTurnOrigin('handoff')).toBe(false);

      const loadedTailTurn: TimelineTurn = {
        turnId: 'turn-t3',
        terminal: true,
        sentAt: '2026-12-22T00:03:00.000Z',
        sections: [
          {
            kind: 'event',
            turnId: 'turn-t3',
            terminal: true,
            final: false,
            event: makeEvent('text', { role: 'user', taskId: 't3', text: 'Loaded turn 3 prompt' })
          },
          {
            kind: 'event',
            turnId: 'turn-t3',
            terminal: true,
            final: true,
            event: makeEvent('text', { role: 'assistant', text: 'Loaded turn 3 reply' })
          }
        ]
      };
      const optimisticNewTurn: TimelineTurn = {
        turnId: 'turn-opt-4',
        terminal: false,
        sentAt: '2026-12-22T00:04:00.000Z',
        sections: [
          {
            kind: 'event',
            turnId: 'turn-opt-4',
            terminal: false,
            final: false,
            event: makeEvent('text', { role: 'user', taskId: 'opt-4', text: 'Brand new optimistic prompt', optimistic: true })
          }
        ]
      };

      const turnsIndex = {
        sessionId: 'ses_1',
        totalTurns: 4,
        totalEvents: 100,
        latestSequence: 100,
        turns: [
          { turnIndex: 1, turnId: 'turn-t1', taskId: 't1', startSequence: 1, endSequence: 20, timestamp: '2026-12-22T00:01:00.000Z' },
          { turnIndex: 2, turnId: 'turn-sys', taskId: 'sys', startSequence: 21, endSequence: 30, timestamp: '2026-12-22T00:01:30.000Z', origin: 'injected' },
          { turnIndex: 3, turnId: 'turn-t2', taskId: 't2', startSequence: 31, endSequence: 60, timestamp: '2026-12-22T00:02:00.000Z' },
          { turnIndex: 4, turnId: 'turn-t3', taskId: 't3', startSequence: 61, endSequence: 100, timestamp: '2026-12-22T00:03:00.000Z' }
        ]
      };

      const previewsByTurnId = new Map([
        [
          'turn-t1',
          {
            turnId: 'turn-t1',
            turnIndex: 1,
            startSequence: 1,
            endSequence: 20,
            timestamp: '2026-12-22T00:01:00.000Z',
            userText: 'Lazy preview turn 1',
            assistantText: 'Lazy reply turn 1',
            status: 'completed' as const,
            editedFiles: ['app.ts', 'index.ts']
          }
        ]
      ]);
      const loadingTurnIds = new Set(['turn-t2']);

      const items = buildFullTurnNavItems({
        turnsIndex,
        loadedTurns: [loadedTailTurn, optimisticNewTurn],
        previewsByTurnId,
        loadingTurnIds,
        sessionBusy: true,
        locale: 'zh-CN'
      });

      // System round 'turn-sys' is filtered out; optimistic turn-opt-4 is appended at the tail
      expect(items.map(i => ({ index: i.index, turnId: i.turnId, loaded: i.previewLoaded, loading: i.previewLoading }))).toEqual([
        { index: 1, turnId: 'turn-t1', loaded: true, loading: false },
        { index: 2, turnId: 'turn-t2', loaded: false, loading: true },
        { index: 3, turnId: 'turn-t3', loaded: true, loading: false },
        { index: 4, turnId: 'turn-opt-4', loaded: true, loading: false }
      ]);
      expect(items[0]?.userTitle).toBe('Lazy preview turn 1');
      expect(items[0]?.assistantPreview).toBe('Lazy reply turn 1');
      expect(items[0]?.editedFiles).toEqual({ firstFile: 'app.ts', extraCount: 1, allFiles: ['app.ts', 'index.ts'] });
      expect(items[2]?.userTitle).toBe('Loaded turn 3 prompt');
      expect(items[3]?.userTitle).toBe('Brand new optimistic prompt');

      const direct = buildTurnNavItemFromPreview(previewsByTurnId.get('turn-t1')!, 1, { locale: 'en-US' });
      expect(direct.userTitle).toBe('Lazy preview turn 1');
    });
  });

  describe('adaptive visual tick sampling & continuous pointer precision mapping', () => {
    it('caps visual ticks strictly at <= 30 and adapts further for short viewports', () => {
      expect(resolveAdaptiveVisualTickCount(0)).toBe(0);
      expect(resolveAdaptiveVisualTickCount(15)).toBe(15);
      expect(resolveAdaptiveVisualTickCount(30)).toBe(30);
      expect(resolveAdaptiveVisualTickCount(31)).toBe(30);
      expect(resolveAdaptiveVisualTickCount(300)).toBe(30);
      // Tall desktop viewport (900px) -> strictly capped at 30 clean ticks
      expect(resolveAdaptiveVisualTickCount(300, { containerHeight: 900 })).toBe(30);
      // Short laptop pane (360px) -> adapts down to 25 ticks so rail fits without inner scroll
      expect(resolveAdaptiveVisualTickCount(300, { containerHeight: 360 })).toBe(25);
      // Very short pane (200px) -> respects minimum 12 ticks
      expect(resolveAdaptiveVisualTickCount(300, { containerHeight: 200 })).toBe(12);
      // Short session (<= 30 turns) on tall viewport -> stays uncompressed 1:1
      expect(resolveAdaptiveVisualTickCount(15, { containerHeight: 900 })).toBe(15);
      expect(resolveAdaptiveVisualTickCount(30, { containerHeight: 900 })).toBe(30);
    });

    it('maps continuous pointer Y across the 30-tick rail linearly to EVERY exact turn (1..300) for WYSIWYG jumps', () => {
      const trackTop = 100;
      const trackHeight = 330; // 30 ticks * 11px
      expect(resolveTurnIndexFromTrackPointer({ clientY: 80, trackTop, trackHeight, totalTurns: 300 })).toBe(0);
      expect(resolveTurnIndexFromTrackPointer({ clientY: 100, trackTop, trackHeight, totalTurns: 300 })).toBe(0);
      expect(resolveTurnIndexFromTrackPointer({ clientY: 100 + trackHeight, trackTop, trackHeight, totalTurns: 300 })).toBe(299);
      expect(resolveTurnIndexFromTrackPointer({ clientY: 900, trackTop, trackHeight, totalTurns: 300 })).toBe(299);

      // Sweeping pixel-by-pixel across 330px reaches EVERY single one of the 300 turns (0..299),
      // proving intermediate turns like #3, #4, #157 are all directly reachable without being locked to bucket starts!
      const reachable = new Set<number>();
      for (let y = trackTop; y <= trackTop + trackHeight; y += 1) {
        reachable.add(resolveTurnIndexFromTrackPointer({ clientY: y, trackTop, trackHeight, totalTurns: 300 }));
      }
      expect(reachable.size).toBe(300);
      expect(reachable.has(2)).toBe(true); // Turn #3
      expect(reachable.has(156)).toBe(true); // Turn #157
    });

    it('partitions 300 turns evenly into <= 30 adaptive visual ticks while preserving all 300 turns, endpoints, and exact active highlight', () => {
      const items300 = Array.from({ length: 300 }, (_, i) => ({
        turnId: `turn-t_${i + 1}`,
        index: i + 1,
        userTitle: `Prompt #${i + 1}`,
        assistantPreview: `Reply #${i + 1}`,
        status: i === 299 ? ('ongoing' as const) : ('completed' as const),
        editedFiles: null,
        timestamp: '2026-12-22T00:00:00.000Z',
        startSequence: i * 50 + 2,
        previewLoaded: true
      }));

      // Active on Turn #3: bucket 0 (#1..#10) highlights active and uses exact Turn #3 as representative
      const planActive3 = buildCompressedTurnNavTicks(items300, 'turn-t_3', { containerHeight: 800 });
      expect(planActive3.compressed).toBe(true);
      expect(planActive3.totalTurns).toBe(300);
      expect(planActive3.buckets).toHaveLength(30);
      expect(planActive3.step).toBe(10);
      expect(planActive3.activeBucketIndex).toBe(0);

      // Exact partition: all 300 turns covered contiguously with zero gaps or overlaps
      const flattenedIndices = planActive3.buckets.flatMap(b => b.turns.map(t => t.index));
      expect(flattenedIndices).toHaveLength(300);
      expect(flattenedIndices[0]).toBe(1);
      expect(flattenedIndices[299]).toBe(300);
      for (let i = 1; i < flattenedIndices.length; i++) {
        expect(flattenedIndices[i]).toBe(flattenedIndices[i - 1]! + 1);
      }

      // First bucket contains #1..#10 and active #3
      expect(planActive3.buckets[0]?.containsFirst).toBe(true);
      expect(planActive3.buckets[0]?.containsActive).toBe(true);
      expect(planActive3.buckets[0]?.representative.turnId).toBe('turn-t_3');

      // Last bucket contains #291..#300 and ongoing status
      const lastBucket = planActive3.buckets[29]!;
      expect(lastBucket.containsLast).toBe(true);
      expect(lastBucket.hasOngoing).toBe(true);
      expect(lastBucket.representative.turnId).toBe('turn-t_300');

      // Active on middle Turn #157 -> containing bucket highlights active and represents exact #157
      const planActive157 = buildCompressedTurnNavTicks(items300, 'turn-t_157', { containerHeight: 800 });
      const activeBucket = planActive157.buckets[planActive157.activeBucketIndex]!;
      expect(activeBucket.containsActive).toBe(true);
      expect(activeBucket.startIndex).toBeLessThanOrEqual(157);
      expect(activeBucket.endIndex).toBeGreaterThanOrEqual(157);
      expect(activeBucket.representative.turnId).toBe('turn-t_157');
      expect(planActive157.buckets[0]?.representative.turnId).toBe('turn-t_1');

      // Uncompressed path (<= 30 turns): 1:1 ticks with compressed=false
      const plan30 = buildCompressedTurnNavTicks(items300.slice(0, 30), 'turn-t_30', { containerHeight: 800 });
      expect(plan30.step).toBe(1);
      expect(plan30.compressed).toBe(false);
      expect(plan30.buckets).toHaveLength(30);
      expect(plan30.buckets[0]?.compressed).toBe(false);
      expect(plan30.buckets[29]?.containsActive).toBe(true);

      // Crossing > 30 turns (31 turns) triggers adaptive compression capped at 30 ticks
      const plan31 = buildCompressedTurnNavTicks(items300.slice(0, 31), 'turn-t_31', { containerHeight: 800 });
      expect(plan31.compressed).toBe(true);
      expect(plan31.buckets).toHaveLength(30);
    });

    it('slices oversized compressed buckets cleanly around the hovered turn for compact popover & <= 16 preview batch', () => {
      const bucket10 = Array.from({ length: 10 }, (_, i) => ({
        turnId: `turn-b_${i + 1}`,
        index: i + 1,
        userTitle: `Bucket item #${i + 1}`,
        assistantPreview: '',
        status: 'completed' as const,
        editedFiles: null,
        previewLoaded: true
      }));

      // Focused on #3 -> returns #1..#8 with 2 hidden after
      const winEarly = sliceBucketTurnsWindow(bucket10, 'turn-b_3', 8);
      expect(winEarly.items.map(t => t.index)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
      expect(winEarly.hiddenBefore).toBe(0);
      expect(winEarly.hiddenAfter).toBe(2);

      // Focused on #9 -> shifts window to tail #3..#10 with 2 hidden before
      const winLate = sliceBucketTurnsWindow(bucket10, 'turn-b_9', 8);
      expect(winLate.items.map(t => t.index)).toEqual([3, 4, 5, 6, 7, 8, 9, 10]);
      expect(winLate.hiddenBefore).toBe(2);
      expect(winLate.hiddenAfter).toBe(0);

      // Small bucket (<= 8) -> returns all items unchanged
      const winSmall = sliceBucketTurnsWindow(bucket10.slice(0, 6), 'turn-b_3', 8);
      expect(winSmall.items.map(t => t.index)).toEqual([1, 2, 3, 4, 5, 6]);
      expect(winSmall.hiddenBefore).toBe(0);
      expect(winSmall.hiddenAfter).toBe(0);
    });

    it('computes scroll-visible turn IDs inside oversized popover buckets strictly capped at <= 16', () => {
      const bucket34 = Array.from({ length: 34 }, (_, i) => ({
        turnId: `turn-big_${i + 1}`,
        index: i + 1,
        userTitle: `Big bucket turn #${i + 1}`,
        assistantPreview: '',
        status: 'completed' as const,
        editedFiles: null,
        previewLoaded: false
      }));

      // Top of scrollable 184px list (~7 visible rows + 2 overscan -> <= 16)
      const topIds = resolveVisibleBucketTurnIds({
        turns: bucket34,
        scrollTop: 0,
        viewportHeight: 184,
        maxBatch: 16
      });
      expect(topIds.length).toBeLessThanOrEqual(16);
      expect(topIds[0]).toBe('turn-big_1');
      expect(topIds).toContain('turn-big_8');

      // Scrolled down to ~row 20 (scrollTop = 20 * 26 = 520px) -> reveals turns around #19..#30
      const midIds = resolveVisibleBucketTurnIds({
        turns: bucket34,
        scrollTop: 520,
        viewportHeight: 184,
        maxBatch: 16
      });
      expect(midIds.length).toBeLessThanOrEqual(16);
      expect(midIds).toContain('turn-big_21');
      expect(midIds).toContain('turn-big_28');
      expect(midIds).not.toContain('turn-big_1');

      // 10-turn bucket (300 turns / 30 ticks) -> returns all 10 turns at once (<= 16)
      const bucket10Ids = resolveVisibleBucketTurnIds({
        turns: bucket34.slice(0, 10),
        scrollTop: 0,
        viewportHeight: 184,
        maxBatch: 16
      });
      expect(bucket10Ids).toHaveLength(10);
    });
  });
});
