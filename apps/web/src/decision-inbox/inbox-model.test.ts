import { describe, expect, it } from 'vitest';
import type { DecisionInboxCard } from '@agent-dock/agent-dock-shared';
import {
  canAnswerInline,
  cardKey,
  emptyDraft,
  findTimelineCard,
  isDraftComplete,
  keyQuestionId,
  pickOption,
  toBatchItem
} from './inbox-model';

const base = { taskId: 'task_1', turnIndex: 1, distance: 0, staleAfter: 6, createdAt: '2026-12-01T00:00:00.000Z' };

const askCard: DecisionInboxCard = {
  ...base,
  pluginId: 'builtin:ask-user-question',
  instanceId: 'q_db',
  kind: 'ask',
  title: '选择数据库',
  spec: {
    id: 'q_db',
    questions: [
      { id: 'engine', prompt: '用哪个引擎？', multi: false, allowOther: true, options: [{ value: 'sqlite', label: 'SQLite' }, { value: 'pg', label: 'PostgreSQL' }] },
      { id: 'extras', prompt: '附加能力？', multi: true, allowOther: false, options: [{ value: 'fts', label: '全文检索' }, { value: 'wal', label: 'WAL' }] }
    ]
  }
};

const confirmCard: DecisionInboxCard = {
  ...base,
  pluginId: 'builtin:confirm-action',
  instanceId: 'c_deploy',
  kind: 'confirm',
  title: '发布到生产',
  risk: 'high',
  spec: { id: 'c_deploy', title: '发布到生产', summary: '推送 beta', risk: 'high', confirmLabel: '立即发布', cancelLabel: '先不发', details: [], allowComment: true }
};

const declarative = (fields: unknown[]): DecisionInboxCard => ({
  ...base,
  pluginId: 'local:deploy-approval',
  instanceId: 'd_1',
  kind: 'declarative',
  title: '发布审批',
  spec: { id: 'd_1', fields, actions: [{ value: 'approve', label: '批准' }, { value: 'reject', label: '驳回' }] }
});

describe('决策收件箱草稿模型', () => {
  it('卡片键与输出插件实例键同格式，询问卡按题依次作答，多选可切换', () => {
    expect(cardKey(askCard)).toBe('builtin:ask-user-question:q_db');
    let draft = emptyDraft();
    expect(isDraftComplete(askCard, draft)).toBe(false);
    expect(keyQuestionId(askCard, draft)).toBe('engine');

    draft = pickOption(askCard, draft, 'engine', 'sqlite');
    draft = pickOption(askCard, draft, 'engine', 'pg');
    expect(draft.answers.engine).toEqual(['pg']);
    expect(keyQuestionId(askCard, draft)).toBe('extras');

    draft = pickOption(askCard, draft, 'extras', 'fts');
    draft = pickOption(askCard, draft, 'extras', 'wal');
    draft = pickOption(askCard, draft, 'extras', 'fts');
    expect(draft.answers.extras).toEqual(['wal']);
    expect(isDraftComplete(askCard, draft)).toBe(true);
    expect(keyQuestionId(askCard, draft)).toBe('extras');

    const item = toBatchItem(askCard, { ...draft, other: { engine: '  自建  ' } });
    expect(item).toMatchObject({ pluginId: 'builtin:ask-user-question', instanceId: 'q_db', title: '选择数据库' });
    expect(item.answers).toEqual([
      { questionId: 'engine', prompt: '用哪个引擎？', selectedValues: ['pg'], selectedLabels: ['PostgreSQL'], otherText: '自建' },
      { questionId: 'extras', prompt: '附加能力？', selectedValues: ['wal'], selectedLabels: ['WAL'] }
    ]);
  });

  it('「其他」文本也算作答', () => {
    const draft = { ...emptyDraft(), other: { engine: '自建', extras: ' ' }, answers: { extras: ['fts'] } };
    expect(isDraftComplete(askCard, draft)).toBe(true);
    expect(isDraftComplete(askCard, undefined)).toBe(false);
  });

  it('确认卡带决策文案、风险与批注', () => {
    expect(isDraftComplete(confirmCard, emptyDraft())).toBe(false);
    const item = toBatchItem(confirmCard, { ...emptyDraft(), decision: 'cancel', comment: '  等周一  ' });
    expect(item).toEqual({
      pluginId: 'builtin:confirm-action', instanceId: 'c_deploy', title: '发布到生产',
      decision: 'cancel', decisionLabel: '先不发', risk: 'high', comment: '等周一'
    });
  });

  it('声明式卡片只有纯按钮时才能就地作答', () => {
    const buttons = declarative([]);
    const form = declarative([{ name: 'env', label: '环境', type: 'text' }]);
    expect(canAnswerInline(buttons)).toBe(true);
    expect(canAnswerInline(form)).toBe(false);
    expect(canAnswerInline(askCard)).toBe(true);
    expect(isDraftComplete(form, { ...emptyDraft(), action: 'approve' })).toBe(false);
    expect(isDraftComplete(buttons, { ...emptyDraft(), action: 'approve' })).toBe(true);
    expect(toBatchItem(buttons, { ...emptyDraft(), action: 'reject' })).toEqual({
      pluginId: 'local:deploy-approval', instanceId: 'd_1', title: '发布审批', actionValue: 'reject', actionLabel: '驳回'
    });
  });

  it('定位原卡：三类卡片属性都能命中，同一实例取最后一张', () => {
    const nodes = [{ id: 'old' }, { id: 'new' }];
    let selector = '';
    const root = {
      querySelectorAll: (query: string) => {
        selector = query;
        return nodes;
      }
    } as unknown as ParentNode;
    expect(findTimelineCard(root, 'q_db')).toBe(nodes[1]);
    expect(selector).toContain('[data-ask-card-id="q_db"]');
    expect(selector).toContain('[data-confirm-card-id="q_db"]');
    expect(selector).toContain('[data-output-plugin-instance="q_db"]');
    const empty = { querySelectorAll: () => [] } as unknown as ParentNode;
    expect(findTimelineCard(empty, 'x')).toBeNull();
  });
});
