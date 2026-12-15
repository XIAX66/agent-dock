import { describe, expect, it } from 'vitest';
import {
  ASK_USER_QUESTION_ANSWER_ORIGIN,
  ASSISTANT_REPLY_ORIGIN,
  serializeAskUserQuestionAnswer,
  TASK_RECOVERY_ORIGIN
} from '@agent-dock/agent-dock-shared';
import { EMOJI_TRIGGER_ORIGIN, type TimelineEvent, type TimelineSection, type TimelineTurn } from './timeline';
import {
  buildTurnNavItems,
  clampPopoverTop,
  cleanPreviewText,
  computeCenteredTrackScrollTop,
  extractEditedFilesFromToolCall,
  resolveActiveTurnIdFromViewport,
  resolveMaxVisibleTicksForHeight,
  resolveTurnJumpScrollPlan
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
});
