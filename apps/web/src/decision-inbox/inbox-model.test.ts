import { describe, expect, it } from 'vitest';
import { STEWARD_PROPOSAL_PLUGIN_ID, type DecisionInboxCard, type StewardActionProposal } from '@agent-dock/agent-dock-shared';
import {
  archivableSessionCountForSelection,
  canAnswerInline,
  cardKey,
  emptyDraft,
  findTimelineCard,
  isDraftComplete,
  keyQuestionId,
  pickOption,
  selectedProposalRisk,
  selectedProposalWorkstreamIds,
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

  it('管家 Agentic 完结提案卡：支持逐项勾选、剔除未合入项后动态降级风险、空选阻断与联动归档计数', () => {
    const proposal: StewardActionProposal = {
      id: 'sprop_1',
      kind: 'close_workstreams',
      summary: '完结 2 个事项',
      workstreamIds: ['ws_clean', 'ws_unmerged'],
      risk: 'high',
      status: 'pending',
      createdAt: '2026-12-01T00:00:00.000Z',
      items: [
        {
          id: 'ws_clean',
          title: '已完成文档整理',
          status: 'open',
          ball: 'ready_to_close',
          stage: '建议完结',
          unmerged: false,
          activeTaskCount: 0,
          activeSessionCount: 0,
          archivableSessionIds: ['ses_1', 'ses_2'],
          lastActivityAt: '2026-12-01T00:00:00.000Z',
          inactiveHours: 52,
          riskReasons: []
        },
        {
          id: 'ws_unmerged',
          title: '未合入分支实验',
          status: 'open',
          ball: 'user_review_merge',
          stage: '合入 main',
          branch: 'feat/exp',
          unmerged: true,
          aheadCount: 3,
          activeTaskCount: 0,
          activeSessionCount: 0,
          archivableSessionIds: ['ses_2', 'ses_3'],
          lastActivityAt: '2026-12-01T00:00:00.000Z',
          inactiveHours: 4,
          riskReasons: ['分支 feat/exp 还有 3 个提交未合入']
        }
      ]
    };
    const stewardCard: DecisionInboxCard = {
      ...base,
      pluginId: STEWARD_PROPOSAL_PLUGIN_ID,
      instanceId: proposal.id,
      kind: 'confirm',
      source: 'steward',
      title: proposal.summary,
      risk: 'high',
      spec: { id: proposal.id, title: proposal.summary, summary: '确认完结', risk: 'high', confirmLabel: '确认完结', cancelLabel: '暂不执行', details: [], allowComment: true },
      stewardProposal: proposal
    };

    expect(selectedProposalWorkstreamIds(proposal)).toEqual(['ws_clean', 'ws_unmerged']);
    expect(selectedProposalRisk(proposal)).toBe('high');
    expect(archivableSessionCountForSelection(proposal)).toBe(3);

    // 取消勾选未合入项后：风险立刻降级为 low，且可归档会话数动态重算为 2
    expect(selectedProposalRisk(proposal, ['ws_clean'])).toBe('low');
    expect(selectedProposalRisk(proposal, ['ws_clean'], true)).toBe('medium');
    expect(archivableSessionCountForSelection(proposal, ['ws_clean'])).toBe(2);

    // 空勾选时不能提交确认，但允许选「暂不执行」
    expect(isDraftComplete(stewardCard, { ...emptyDraft(), decision: 'confirm', selectedWorkstreamIds: [] })).toBe(false);
    expect(isDraftComplete(stewardCard, { ...emptyDraft(), decision: 'cancel', selectedWorkstreamIds: [] })).toBe(true);
    expect(isDraftComplete(stewardCard, { ...emptyDraft(), decision: 'confirm', selectedWorkstreamIds: ['ws_clean'] })).toBe(true);
  });
});
