import { afterEach, describe, expect, it } from 'vitest';
import {
  appendQuoteDraft,
  formatWorkstreamMention,
  hasComposerContext,
  loadComposerContext,
  MAX_QUOTE_DRAFTS,
  moveQuoteDraft,
  parseLeadingWorkstreamMentions,
  reorderQuoteDraft,
  saveComposerContext,
  serializeComposerContext,
  type QuoteDraft
} from './multi-quote';

const draft = (id: string, excerpt: string, reply = ''): QuoteDraft => ({ id, excerpt, reply });

describe('多段引用构造器', () => {
  afterEach(() => {
    Reflect.deleteProperty(globalThis, 'localStorage');
  });

  it('累加不覆盖：同文去重返回已有条目 ID，空白引用忽略，最多保留最近 12 段', () => {
    let state = appendQuoteDraft([], '第一段原文', '段落');
    expect(state.addedId).toBeTruthy();
    expect(state.drafts).toHaveLength(1);
    expect(state.drafts[0]).toMatchObject({ excerpt: '第一段原文', reply: '', label: '段落' });

    const again = appendQuoteDraft(state.drafts, '  第一段原文\r\n');
    expect(again.duplicateId).toBe(state.drafts[0]!.id);
    expect(again.addedId).toBeUndefined();
    expect(again.drafts).toHaveLength(1);

    expect(appendQuoteDraft(state.drafts, '   ').drafts).toHaveLength(1);

    for (let index = 0; index < MAX_QUOTE_DRAFTS + 3; index++) {
      state = appendQuoteDraft(state.drafts, `第 ${index} 段`);
    }
    expect(state.drafts).toHaveLength(MAX_QUOTE_DRAFTS);
    expect(state.drafts.at(-1)!.excerpt).toBe(`第 ${MAX_QUOTE_DRAFTS + 2} 段`);
  });

  it('上下移动与拖拽重排都不越界', () => {
    const list = [draft('a', 'A'), draft('b', 'B'), draft('c', 'C')];
    expect(moveQuoteDraft(list, 'b', -1).map(item => item.id)).toEqual(['b', 'a', 'c']);
    expect(moveQuoteDraft(list, 'c', 1).map(item => item.id)).toEqual(['a', 'b', 'c']);
    expect(moveQuoteDraft(list, 'missing', 1).map(item => item.id)).toEqual(['a', 'b', 'c']);
    expect(reorderQuoteDraft(list, 'c', 'a').map(item => item.id)).toEqual(['c', 'a', 'b']);
    expect(reorderQuoteDraft(list, 'a', 'c').map(item => item.id)).toEqual(['b', 'c', 'a']);
    expect(reorderQuoteDraft(list, 'a', 'a')).not.toBe(list);
  });

  it('@事项 胶囊序列化带事项 ID、阶段、未合入分支、下一步与最多 4 个合法便签 ID', () => {
    const text = formatWorkstreamMention({
      id: 'ws_1',
      title: '决策收件箱',
      stage: '合入 main',
      branch: 'feat/inbox',
      unmerged: true,
      nextAction: '确认无误后合入',
      taskIds: ['atask_a1', 'atask_b2', 'not-a-task', 'atask_c3', 'atask_d4', 'atask_e5']
    });
    expect(text).toBe('@事项「决策收件箱」(ws_1) · 阶段：合入 main · 分支：feat/inbox（未合入 main） · 下一步：确认无误后合入 · 便签：atask_a1, atask_b2, atask_c3, atask_d4');
    expect(formatWorkstreamMention({ id: 'ws_2', title: '周报' })).toBe('@事项「周报」(ws_2)');
  });

  it('从用户消息开头解析 @事项 行用于气泡紧凑呈现，正文与普通消息不受影响', () => {
    const raw = [
      '@事项「发布 beta 版本」(ws_45123465-2677) · 阶段：执行受阻 · 便签：atask_1',
      '@事项「数据层选型」(ws_230c5195) · 阶段：等你拍板',
      '',
      '> 引用段落',
      '',
      '给个合并建议'
    ].join('\n');
    const parsed = parseLeadingWorkstreamMentions(raw);
    expect(parsed.mentions).toEqual([
      { id: 'ws_45123465-2677', title: '发布 beta 版本', stage: '执行受阻', raw: '@事项「发布 beta 版本」(ws_45123465-2677) · 阶段：执行受阻 · 便签：atask_1' },
      { id: 'ws_230c5195', title: '数据层选型', stage: '等你拍板', raw: '@事项「数据层选型」(ws_230c5195) · 阶段：等你拍板' }
    ]);
    expect(parsed.body).toBe('> 引用段落\n\n给个合并建议');
    expect(parseLeadingWorkstreamMentions('普通消息 @事项')).toEqual({ mentions: [], body: '普通消息 @事项' });
  });

  it('序列化为标准 Markdown：事项行在前，每段引用紧跟批注，有批注时正文前加分隔线', () => {
    const quotes = [draft('a', '第一行\n\n第二行', '这里要改'), draft('b', '只引用不批注')];
    const text = serializeComposerContext(quotes, [{ id: 'ws_1', title: '收件箱' }], '  总补充说明 ');
    expect(text).toBe([
      '@事项「收件箱」(ws_1)',
      '> 第一行\n>\n> 第二行\n\n这里要改',
      '> 只引用不批注',
      '---\n总补充说明'
    ].join('\n\n'));
    expect(serializeComposerContext([draft('a', '原文')], [], '正文')).toBe('> 原文\n\n正文');
    expect(serializeComposerContext([], [], '  ')).toBe('');
    expect(hasComposerContext([], [])).toBe(false);
    expect(hasComposerContext([draft('a', 'x')], [])).toBe(true);
    expect(hasComposerContext([draft('a', '   ')], [])).toBe(false);
    expect(hasComposerContext([], [{ id: 'ws_1', title: '收件箱' }])).toBe(true);
    expect(hasComposerContext([], [{ id: 'ws_1', title: '   ' }])).toBe(false);
  });

  it('按会话持久化草稿；清空时移除存储，坏数据与纯空白条目回退为空', () => {
    const memory = new Map<string, string>();
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      value: {
        getItem: (key: string) => memory.get(key) ?? null,
        setItem: (key: string, value: string) => { memory.set(key, value); },
        removeItem: (key: string) => { memory.delete(key); }
      }
    });
    saveComposerContext('ses_1', [draft('a', '原文', '批注')], [{ id: 'ws_1', title: '收件箱' }]);
    expect(loadComposerContext('ses_1')).toEqual({ drafts: [draft('a', '原文', '批注')], mentions: [{ id: 'ws_1', title: '收件箱' }] });
    expect(loadComposerContext('ses_2')).toEqual({ drafts: [], mentions: [] });
    saveComposerContext('ses_1', [], []);
    expect(memory.size).toBe(0);
    memory.set('agentdock.composer-context.ses_3', '{broken');
    expect(loadComposerContext('ses_3')).toEqual({ drafts: [], mentions: [] });
    memory.set('agentdock.composer-context.ses_4', JSON.stringify({
      drafts: [{ id: 'blank', excerpt: '   ', reply: '' }],
      mentions: [{ id: 'ws_blank', title: '   ' }]
    }));
    expect(loadComposerContext('ses_4')).toEqual({ drafts: [], mentions: [] });

    // 锚点中的 turnId 随草稿持久化无损保留，供长会话刷新后精准直跳定位（SF-5）
    saveComposerContext('ses_5', [{
      id: 'q_turn',
      excerpt: 'Early turn excerpt',
      reply: 'Check this',
      anchor: { turnId: 'turn-task_3', messageKey: 'evt_7', occurrence: 0, kind: 'selection' }
    }], []);
    expect(loadComposerContext('ses_5').drafts[0]?.anchor).toEqual({
      turnId: 'turn-task_3',
      messageKey: 'evt_7',
      occurrence: 0,
      kind: 'selection'
    });
  });
});
