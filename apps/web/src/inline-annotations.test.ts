import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, describe, expect, it } from 'vitest';
import {
  formatComposerReferenceLines,
  mentionQuery,
  replaceMentionQuery,
  type ComposerReference
} from './composer-utils';
import { TooltipProvider } from './HoverTooltip';
import { I18nProvider } from './i18n';
import {
  computeAnnotationBadgeLayouts,
  computeAnnotationPreviewPosition,
  computeDocumentInsertIndex,
  computeInlineEditorPosition,
  mergeLineRects
} from './inline-annotations';
import { InlineAnnotationEditor, splitMentionFileQuery } from './InlineAnnotationEditor';
import { useMobileSheetStore } from './mobile/sheet-store';
import {
  addQuoteDraftReference,
  draftHasAnnotationContent,
  insertQuoteDraft,
  loadComposerContext,
  moveQuoteDraft,
  removeQuoteDraft,
  removeQuoteDraftReference,
  saveComposerContext,
  serializeComposerContext,
  summarizeDraftReferences,
  updateQuoteDraft,
  type QuoteDraft
} from './multi-quote';
import { MultiQuoteSlot } from './MultiQuoteSlot';
import { TimelineItem } from './TimelineItems';
import type { TimelineEvent } from './timeline';

const CJK_RE = /[\u4e00-\u9fff]/;
const sourceDir = dirname(fileURLToPath(import.meta.url));

describe('正文原地批注：单真源双向同步、附件/技能与动态序号重排', () => {
  afterEach(() => {
    Reflect.deleteProperty(globalThis, 'localStorage');
    useMobileSheetStore.getState().closeSheet();
  });

  it('按正文出现顺序插入批注、支持同文不同锚点共存、删除与拖拽重排后序号自动对齐', () => {
    // 先批注后段（y=420），再回头批注前段（y=120）-> 按正文顺序插到 0 号位
    const first = insertQuoteDraft([], '第二处段落', {
      label: '段落',
      anchor: { messageKey: 'msg-1', occurrence: 0, kind: 'block' }
    });
    expect(first.drafts).toHaveLength(1);

    const insertIdx = computeDocumentInsertIndex(
      [{ documentOrderY: 420, documentOrderX: 24 }],
      { documentOrderY: 120, documentOrderX: 24 }
    );
    expect(insertIdx).toBe(0);

    const second = insertQuoteDraft(first.drafts, '第一处段落', {
      label: '划词',
      anchor: { messageKey: 'msg-1', occurrence: 0, kind: 'selection' },
      insertIndex: insertIdx
    });
    expect(second.drafts.map(d => d.excerpt)).toEqual(['第一处段落', '第二处段落']);

    // 同一句短语出现在不同位置（occurrence 0 vs occurrence 1）应允许各自独立批注
    const dupDiffOcc = insertQuoteDraft(second.drafts, '第一处段落', {
      label: '划词',
      anchor: { messageKey: 'msg-1', occurrence: 1, kind: 'selection' }
    });
    expect(dupDiffOcc.addedId).toBeTruthy();
    expect(dupDiffOcc.drafts).toHaveLength(3);

    // 同锚点重复触发返回 duplicateId 供重新展开编辑，不重复新增
    const sameAnchor = insertQuoteDraft(dupDiffOcc.drafts, '第一处段落', {
      label: '划词',
      anchor: { messageKey: 'msg-1', occurrence: 0, kind: 'selection' }
    });
    expect(sameAnchor.duplicateId).toBe(second.drafts[0]!.id);
    expect(sameAnchor.drafts).toHaveLength(3);

    // 删除第 1 条后剩余条目自动前移（原 #2 -> #1, 原 #3 -> #2）
    const afterDelete = removeQuoteDraft(dupDiffOcc.drafts, dupDiffOcc.drafts[0]!.id);
    expect(afterDelete.map(d => d.excerpt)).toEqual(['第二处段落', '第一处段落']);

    // 底部手动上移后与正文角标顺序保持单真源一致
    const afterMove = moveQuoteDraft(afterDelete, afterDelete[1]!.id, -1);
    expect(afterMove.map(d => d.excerpt)).toEqual(['第一处段落', '第二处段落']);
  });

  it('双向更新批注文本与富引用（图片、文件、技能），并完整序列化与持久化还原', () => {
    const base = insertQuoteDraft([], '核心缓存策略', {
      label: '划词',
      anchor: { messageKey: 'msg-2', occurrence: 0, prefix: '关于', suffix: '的说明', kind: 'selection' }
    });
    const id = base.addedId!;

    const imgRef: ComposerReference = {
      id: 'image-/tmp/.agentdock/uploads/s1/shot.png',
      kind: 'image',
      label: 'shot.png',
      value: '/tmp/.agentdock/uploads/s1/shot.png',
      url: '/api/sessions/s1/uploads/shot.png'
    };
    const skillRef: ComposerReference = {
      id: 'skill-frontend-design',
      kind: 'skill',
      label: 'frontend-design',
      value: 'frontend-design'
    };
    const fileRef: ComposerReference = {
      id: 'file-apps/web/src/App.tsx',
      kind: 'file',
      label: 'App.tsx',
      value: 'apps/web/src/App.tsx'
    };

    let drafts = updateQuoteDraft(base.drafts, id, { reply: '这里补充降级分支' });
    drafts = addQuoteDraftReference(drafts, id, imgRef);
    drafts = addQuoteDraftReference(drafts, id, skillRef);
    drafts = addQuoteDraftReference(drafts, id, fileRef);
    // 同 kind + value 去重
    drafts = addQuoteDraftReference(drafts, id, skillRef);

    expect(drafts[0]!.references).toHaveLength(3);
    expect(draftHasAnnotationContent(drafts[0]!)).toBe(true);
    expect(summarizeDraftReferences(drafts[0]!)).toEqual({ images: 1, files: 1, skills: 1, total: 3 });

    const serialized = serializeComposerContext(drafts, [], '最后请跑一次单测');
    expect(serialized).toBe([
      '> 核心缓存策略\n\n[图片] /tmp/.agentdock/uploads/s1/shot.png\n![shot.png](/tmp/.agentdock/uploads/s1/shot.png)\n[技能] frontend-design\n[文件] apps/web/src/App.tsx\n这里补充降级分支',
      '---\n最后请跑一次单测'
    ].join('\n\n'));

    // 仅含附件/技能、无文字回复时也能触发正文分隔线与结构化输出
    const onlyRefDrafts = updateQuoteDraft(drafts, id, { reply: '' });
    expect(draftHasAnnotationContent(onlyRefDrafts[0]!)).toBe(true);
    expect(serializeComposerContext(onlyRefDrafts, [], '请参考')).toContain('---\n请参考');

    // 从底部或原地移除某项引用，两侧同步清除
    const removedOne = removeQuoteDraftReference(drafts, id, fileRef.id);
    expect(removedOne[0]!.references?.map(r => r.id)).toEqual([imgRef.id, skillRef.id]);

    // localStorage 持久化无损保留 anchor 与 references
    const memory = new Map<string, string>();
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      value: {
        getItem: (key: string) => memory.get(key) ?? null,
        setItem: (key: string, value: string) => { memory.set(key, value); },
        removeItem: (key: string) => { memory.delete(key); }
      }
    });
    saveComposerContext('ses_inline_1', removedOne, []);
    const restored = loadComposerContext('ses_inline_1');
    expect(restored.drafts).toEqual(removedOne);
  });
});

describe('富能力触发器：@ 引用与目录拆分', () => {
  it('准确识别并替换光标前 @ 查询，忽略邮箱中的 @', () => {
    expect(mentionQuery('查看 @App')).toBe('App');
    expect(mentionQuery('@src/comp')).toBe('src/comp');
    expect(mentionQuery('发给 foo@bar.com')).toBeUndefined();
    expect(mentionQuery('普通文字')).toBeUndefined();
    expect(replaceMentionQuery('检查 @src/App 后回复', '', '检查 @src/App'.length)).toBe('检查  后回复');
    expect(replaceMentionQuery('@README', '', 7)).toBe('');
  });

  it('拆分子目录前缀与文件名过滤词，格式化引用标记行', () => {
    expect(splitMentionFileQuery('apps/web/src/App')).toEqual({ dir: 'apps/web/src', filter: 'app' });
    expect(splitMentionFileQuery('/README')).toEqual({ dir: '', filter: 'readme' });
    expect(formatComposerReferenceLines([
      { id: 's', kind: 'skill', label: 'plan', value: 'plan' },
      { id: 'f', kind: 'file', label: 'a.ts', value: 'src/a.ts' }
    ])).toEqual(['[技能] plan', '[文件] src/a.ts']);
  });
});

describe('正文角标排布、防碰撞与浮层几何计算', () => {
  it('行尾留白充足时行内排布，行中时自动退至右侧留白，近邻角标防碰撞错开', () => {
    const layouts = computeAnnotationBadgeLayouts(
      [
        {
          draftId: 'a',
          index: 0,
          endRect: { left: 24, top: 100, right: 320, bottom: 124, width: 296, height: 24 },
          blockRect: { left: 24, top: 100, right: 736, bottom: 124 },
          hasFollowingTextOnSameLine: false
        },
        {
          draftId: 'b',
          index: 1,
          endRect: { left: 100, top: 200, right: 260, bottom: 224, width: 160, height: 24 },
          blockRect: { left: 24, top: 200, right: 736, bottom: 224 },
          hasFollowingTextOnSameLine: true
        },
        {
          draftId: 'c',
          index: 2,
          endRect: { left: 300, top: 200, right: 480, bottom: 224, width: 180, height: 24 },
          blockRect: { left: 24, top: 200, right: 736, bottom: 224 },
          hasFollowingTextOnSameLine: true
        }
      ],
      760,
      { compact: false }
    );

    expect(layouts[0]).toMatchObject({ draftId: 'a', placement: 'inline', left: 325 });
    expect(layouts[1]).toMatchObject({ draftId: 'b', placement: 'margin' });
    // 同行两个 margin 角标不重叠
    const dx = Math.abs(layouts[1]!.left - layouts[2]!.left);
    const dy = Math.abs(layouts[1]!.top - layouts[2]!.top);
    expect(dx >= 22 || dy >= 22).toBe(true);
    // 全部角标落在内容宽度范围内，零横向溢出
    for (const item of layouts) {
      expect(item.left).toBeGreaterThanOrEqual(4);
      expect(item.left + item.size).toBeLessThanOrEqual(760);
    }
  });

  it('合并同行碎片高亮矩形，且预览卡与内联卡片不越出视口/容器边界', () => {
    const merged = mergeLineRects([
      { left: 20, top: 100, width: 60, height: 20 },
      { left: 82, top: 101, width: 40, height: 20 },
      { left: 20, top: 128, width: 90, height: 20 }
    ]);
    expect(merged).toHaveLength(2);
    expect(merged[0]!.width).toBe(102);

    // 上方空间不足时自动翻到下方
    const previewBelow = computeAnnotationPreviewPosition({
      badgeRect: { left: 360, right: 380, top: 40, bottom: 60, width: 20, height: 20 },
      cardSize: { width: 320, height: 160 },
      viewport: { width: 1280, height: 800 }
    });
    expect(previewBelow.placement).toBe('bottom');
    expect(previewBelow.top).toBe(68);

    // 上方空间充足时放上方且水平 clamp 在视口内
    const previewAbove = computeAnnotationPreviewPosition({
      badgeRect: { left: 1240, right: 1260, top: 400, bottom: 420, width: 20, height: 20 },
      cardSize: { width: 320, height: 160 },
      viewport: { width: 1280, height: 800 }
    });
    expect(previewAbove.placement).toBe('top');
    expect(previewAbove.left + 320).toBeLessThanOrEqual(1280 - 12);

    const inlinePos = computeInlineEditorPosition({
      anchorRect: { left: 520, top: 180, right: 700, bottom: 204, width: 180, height: 24 },
      contentWidth: 760
    });
    expect(inlinePos.left + inlinePos.width).toBeLessThanOrEqual(760 - 12);
    expect(inlinePos.top).toBe(214);
  });
});

describe('组件渲染、en-US 零中文泄漏与移动端护栏', () => {
  it('InlineAnnotationEditor 与 MultiQuoteSlot 在 en-US 下零中文泄漏，并同步渲染附件与技能芯片', () => {
    const qc = new QueryClient();
    const draft: QuoteDraft = {
      id: 'q_test_1',
      excerpt: 'Use hover-bridge to prevent dead zones',
      reply: 'Keep grace >= 150ms',
      label: 'Selection',
      references: [
        { id: 'skill-review', kind: 'skill', label: 'code-review', value: 'code-review' },
        { id: 'file-bridge', kind: 'file', label: 'hover-bridge.ts', value: 'apps/web/src/hover-bridge.ts' }
      ]
    };

    const editorEnHtml = renderToStaticMarkup(
      createElement(
        QueryClientProvider,
        { client: qc },
        createElement(
          I18nProvider,
          { locale: 'en-US' },
          createElement(
            TooltipProvider,
            null,
            createElement(InlineAnnotationEditor, {
              sessionId: 'ses_1',
              draft,
              index: 0,
              total: 1,
              skills: [{ name: 'code-review', description: 'Review diff', path: '/skills/code-review/SKILL.md', source: 'user' }],
              advertisedCommands: [{ name: 'plan', description: 'Make a plan' }],
              variant: 'inline',
              onUpdateDraft: () => {},
              onAddReference: () => {},
              onRemoveReference: () => {},
              onDone: () => {},
              onDelete: () => {},
              onJumpToComposer: () => {}
            })
          )
        )
      )
    );
    expect(editorEnHtml).toContain('data-testid="inline-annotation-input"');
    expect(editorEnHtml).toContain('code-review');
    expect(editorEnHtml).toContain('hover-bridge.ts');
    expect(CJK_RE.test(editorEnHtml), `en-US InlineAnnotationEditor leaked CJK: ${editorEnHtml}`).toBe(false);

    const sheetEnHtml = renderToStaticMarkup(
      createElement(
        QueryClientProvider,
        { client: qc },
        createElement(
          I18nProvider,
          { locale: 'en-US' },
          createElement(
            TooltipProvider,
            null,
            createElement(InlineAnnotationEditor, {
              sessionId: 'ses_1',
              draft,
              index: 0,
              total: 1,
              skills: [],
              advertisedCommands: [],
              variant: 'sheet',
              onUpdateDraft: () => {},
              onAddReference: () => {},
              onRemoveReference: () => {},
              onDone: () => {},
              onDelete: () => {},
              onJumpToComposer: () => {}
            })
          )
        )
      )
    );
    expect(sheetEnHtml).toContain('data-mobile-keyboard-trigger');
    expect(CJK_RE.test(sheetEnHtml), `en-US sheet InlineAnnotationEditor leaked CJK`).toBe(false);

    const slotEnHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'en-US' },
        createElement(
          TooltipProvider,
          null,
          createElement(MultiQuoteSlot, {
            drafts: [draft],
            mentions: [],
            activeDraftId: draft.id,
            onChange: () => {},
            onLocateInline: () => {},
            onMentionsChange: () => {},
            onFocusEditor: () => {},
            onSubmit: () => {}
          })
        )
      )
    );
    expect(slotEnHtml).toContain('data-testid="multi-quote-row-refs"');
    expect(slotEnHtml).toContain('data-active-inline="true"');
    expect(slotEnHtml).toContain('code-review');
    expect(slotEnHtml).toContain('hover-bridge.ts');
    expect(CJK_RE.test(slotEnHtml), `en-US MultiQuoteSlot leaked CJK: ${slotEnHtml}`).toBe(false);
  });

  it('新增批注源码零原生 <select>，移动端复用单例 SheetHost', () => {
    const editorSrc = readFileSync(join(sourceDir, 'InlineAnnotationEditor.tsx'), 'utf8');
    const layerSrc = readFileSync(join(sourceDir, 'InlineAnnotationLayer.tsx'), 'utf8');
    const slotSrc = readFileSync(join(sourceDir, 'MultiQuoteSlot.tsx'), 'utf8');

    for (const [name, src] of [
      ['InlineAnnotationEditor.tsx', editorSrc],
      ['InlineAnnotationLayer.tsx', layerSrc],
      ['MultiQuoteSlot.tsx', slotSrc]
    ] as const) {
      expect(src, `${name} must not use native <select>`).not.toMatch(/<select[\s>]/i);
    }
    expect(layerSrc).toContain('useMobileSheetStore');
    expect(layerSrc).toContain('mobile-annotation-sheet');
  });

  it('结构化发送后的用户气泡将批注正文与富引用渲染在 <blockquote> 之外，避免被引用块高度裁切', () => {
    const serialized = serializeComposerContext(
      [
        {
          id: 'q1',
          excerpt: 'CSS Custom Highlight API',
          reply: '暗色模式下核对对比度',
          references: [
            { id: 's1', kind: 'skill', label: 'code-review', value: 'code-review' },
            { id: 'f1', kind: 'file', label: 'App.tsx', value: 'apps/web/src/App.tsx' }
          ]
        }
      ],
      [],
      ''
    );
    const event = {
      id: 'u_inline_1',
      sequence: 1,
      type: 'text',
      timestamp: '2026-12-21T07:00:00.000Z',
      data: { role: 'user', text: serialized }
    } as TimelineEvent;
    const html = renderToStaticMarkup(
      createElement(TooltipProvider, null, createElement(TimelineItem, { event, sessionId: 'ses_1' }))
    );
    const bqMatch = /<blockquote>([\s\S]*?)<\/blockquote>/.exec(html);
    expect(bqMatch?.[1]).toContain('CSS Custom Highlight API');
    expect(bqMatch?.[1]).not.toContain('暗色模式下核对对比度');
    expect(bqMatch?.[1]).not.toContain('code-review');
    expect(html).toContain('暗色模式下核对对比度');
    expect(html).toContain('[技能] code-review');
  });
});
