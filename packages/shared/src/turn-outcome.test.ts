import { describe, expect, it } from 'vitest';
import { agentWarningPrefix, antigravityAuthErrorPattern, extractAgentStreamErrorSuffix, extractTurnStatusFailure, findUnrecoveredStatusFailure, formatTurnStatusFailureMessage, hasUnresolvedToolCalls, isAgentAuthErrorText, isAgentStreamErrorText, isAgentWarningText, isDeferredAsyncWaitText, isTurnActivity, isTurnStatusFailure, pickFinalAssistantEntry, pickFinalAssistantText, stripAgentStreamErrorSuffix, unresolvedToolCallsAfterAnswer } from './turn-outcome.js';

const text = (value: string, role: 'user' | 'assistant' = 'assistant') => ({ type: 'text', data: { role, text: value } });
const thinking = () => ({ type: 'thinking', data: { text: '…' } });
const toolCall = (id: string, status = 'running') => ({ type: 'tool_call', data: { id, status, name: 'bash' } });
const toolResult = (id: string, status = 'completed') => ({ type: 'tool_result', data: { id, status } });
const warning = (value = 'Skill descriptions were shortened to fit the skills context budget') => text(`Warning: ${value}`);

describe('isTurnActivity', () => {
  it('思考与工具调用算活动，文本与状态类事件不算', () => {
    expect(isTurnActivity(thinking())).toBe(true);
    expect(isTurnActivity(toolCall('a'))).toBe(true);
    expect(isTurnActivity(toolResult('a'))).toBe(true);
    for (const type of ['text', 'status', 'error', 'permission_request', 'completed']) {
      expect(isTurnActivity({ type, data: {} })).toBe(false);
    }
  });
});

describe('pickFinalAssistantEntry', () => {
  it('取最后一次活动之后的最后一条 assistant 文本', () => {
    const events = [text('开始处理'), toolCall('a'), toolResult('a'), text('最终结果')];
    expect(pickFinalAssistantEntry(events)?.data.text).toBe('最终结果');
  });

  it('活动之后再无文本时退化为末条文本——答案是真实存在的，不该报「未返回最终输出」', () => {
    // 线上实测（Trae / Codex 走网关）：Agent 会写完回答再执行收尾动作（飞书群里答完再
    // group send 一条），末尾没有新文本。严格规则取不到，但回答确实产出了——此时按
    // 「未返回最终输出」判失败，会让整轮被标红、卡片丢掉回答。
    const events = [text('我先跑个命令'), toolCall('a'), toolResult('a')];
    expect(pickFinalAssistantEntry(events)?.data.text).toBe('我先跑个命令');
  });

  it('文本之后卡着未返回结果的工具调用时不退化——那是说到一半去干活没回来', () => {
    // 「我先看一下文件」+ 一次没收口的调用：那句是开场白，不是回答，整轮仍按失败处理。
    expect(pickFinalAssistantEntry([text('我先看一下文件'), toolCall('a')])).toBeUndefined();
    expect(pickFinalAssistantEntry([text('我先看一下文件'), toolCall('a'), toolCall('a', 'running')])).toBeUndefined();
  });

  it('多条文本取最后一条', () => {
    expect(pickFinalAssistantEntry([text('草稿'), text('定稿')])?.data.text).toBe('定稿');
  });

  it('只有用户消息时没有最终输出', () => {
    expect(pickFinalAssistantEntry([text('帮我改个 bug', 'user')])).toBeUndefined();
    expect(pickFinalAssistantEntry([])).toBeUndefined();
  });

  it('error / status 等非活动事件不打断最终输出', () => {
    const events = [text('最终结果'), { type: 'status', data: {} }, { type: 'error', data: { message: 'x' } }];
    expect(pickFinalAssistantEntry(events)?.data.text).toBe('最终结果');
  });

  it('保留调用方条目的原始类型', () => {
    const traceEntry = { type: 'text' as const, data: { role: 'assistant', text: 'ok' }, timestamp: '2026-01-01T00:00:00.000Z' };
    expect(pickFinalAssistantEntry([traceEntry])?.timestamp).toBe('2026-01-01T00:00:00.000Z');
  });
});

describe('pickFinalAssistantText', () => {
  it('把连续推送的 chunk 折成一条——这是 ACP 的实际推送方式', () => {
    // 线上实测：一句「平台 AI 已就绪。」被拆成六条事件，只取最后一条拿到的是一个句号。
    const events = [text('平台'), text(' AI'), text(' 已'), text('就'), text('绪'), text('。')];
    expect(pickFinalAssistantText(events)).toBe('平台 AI 已就绪。');
  });

  it('合并后仍保留 Markdown 表格的行换行', () => {
    const chunks = ['结论。\n\n', '| 步骤 | 结果 |\n', '|---|---|\n', '| 1 | 通过 |'];
    expect(pickFinalAssistantText(chunks.map(chunk => text(chunk)))).toBe(chunks.join(''));
  });

  it('只取最后一次活动之后的那一段', () => {
    const events = [text('我先跑个命令'), toolCall('a'), toolResult('a'), text('结果是'), text(' 42')];
    expect(pickFinalAssistantText(events)).toBe('结果是 42');
  });

  it('活动之后再无正文时退化为末条正文；整轮没有正文才返回空串', () => {
    expect(pickFinalAssistantText([text('我先跑个命令'), toolCall('a'), toolResult('a')])).toBe('我先跑个命令');
    expect(pickFinalAssistantText([])).toBe('');
    expect(pickFinalAssistantText([text('帮我改个 bug', 'user')])).toBe('');
    // 整轮只有思考与工具调用，一个字都没说：仍然算没有最终输出。
    expect(pickFinalAssistantText([thinking(), toolCall('a'), toolResult('a')])).toBe('');
  });

  it('Agent 自己吐的告警不算正文，也不并进答案', () => {
    expect(pickFinalAssistantText([warning(), text('答案')])).toBe('答案');
    // 告警落在答案中间也照样丢掉，不能把两段正文粘成一个词。
    expect(pickFinalAssistantText([text('前半'), warning(), text('后半')])).toBe('前半后半');
    // 整轮只有告警等于没有正文。
    expect(pickFinalAssistantText([warning()])).toBe('');
  });

  it('丢掉 cursor-agent 尾部的内部流错误，不并进最终输出', () => {
    const streamError = text('\n\nError: RetriableError: WritableIterable is closed');
    expect(pickFinalAssistantText([text('你好，有什么需要帮忙的？'), streamError])).toBe('你好，有什么需要帮忙的？');
    expect(pickFinalAssistantText([text('hi'), text('\n\nError: T: WritableIterable is closed')])).toBe('hi');
    expect(pickFinalAssistantText([text('答案\n\nError: RetriableError: WritableIterable is closed')])).toBe('答案');
    expect(pickFinalAssistantText([streamError])).toBe('');
  });

  it('状态类事件不打断同一条回答——它们可能落在两个 chunk 之间', () => {
    const events = [text('平台'), { type: 'status', data: { state: 'running' } }, text(' AI 已就绪。')];
    expect(pickFinalAssistantText(events)).toBe('平台 AI 已就绪。');
    const withError = [text('平台'), { type: 'error', data: { message: 'x' } }, text(' AI 已就绪。')];
    expect(pickFinalAssistantText(withError)).toBe('平台 AI 已就绪。');
  });

  it('用户消息仍然分隔两次回答', () => {
    const events = [text('第一轮'), text('补充一句', 'user'), text('第二轮')];
    expect(pickFinalAssistantText(events)).toBe('第二轮');
  });

  it('不改调用方传进来的事件对象', () => {
    const events = [text('平'), text('台')];
    pickFinalAssistantText(events);
    expect(events[0]!.data.text).toBe('平');
    expect(events[1]!.data.text).toBe('台');
  });

  it('折叠保留错误对象之外的其他字段（role / taskId）', () => {
    const events = [{ type: 'text', data: { role: 'assistant', taskId: 'task_1', text: '答' } }, { type: 'text', data: { role: 'assistant', taskId: 'task_1', text: '案' } }];
    const folded = pickFinalAssistantEntry(events);
    expect(folded?.data.taskId).toBe('task_1');
    expect(pickFinalAssistantText(events)).toBe('答案');
  });
});

describe('agent 告警识别', () => {
  it('只认开头（大小写与前后空白不敏感）', () => {
    expect(isAgentWarningText('Warning: 技能描述被裁剪')).toBe(true);
    expect(isAgentWarningText('  warning:  裁剪')).toBe(true);
    expect(isAgentWarningText('WARNING:裁剪')).toBe(true);
    // 正文里提到 Warning: 不算告警。
    expect(isAgentWarningText('日志里出现 Warning: 就忽略')).toBe(false);
    expect(isAgentWarningText('')).toBe(false);
    expect(agentWarningPrefix.test('Warning: x')).toBe(true);
  });
});

describe('cursor-agent 内部流错误识别', () => {
  it('只认整段以 Error: RetriableError: / Error: T: 开头的 chunk', () => {
    expect(isAgentStreamErrorText('\n\nError: RetriableError: WritableIterable is closed')).toBe(true);
    expect(isAgentStreamErrorText('Error: T: [resource_exhausted] Error')).toBe(true);
    expect(isAgentStreamErrorText('Error: RetriableError: [canceled] http/2 stream closed')).toBe(true);
    expect(isAgentStreamErrorText('排查一下 Error: RetriableError: WritableIterable is closed')).toBe(false);
    expect(isAgentStreamErrorText('')).toBe(false);
  });

  it('只剥正文末尾那一行，中间提到的原文不动', () => {
    expect(stripAgentStreamErrorSuffix('你好\n\nError: RetriableError: WritableIterable is closed')).toBe('你好');
    expect(stripAgentStreamErrorSuffix('正文里写了 Error: RetriableError: WritableIterable is closed 但后面还有结论')).toBe('正文里写了 Error: RetriableError: WritableIterable is closed 但后面还有结论');
    expect(stripAgentStreamErrorSuffix('普通回复')).toBe('普通回复');
    expect(stripAgentStreamErrorSuffix('表格标题\n\n')).toBe('表格标题\n\n');
    expect(stripAgentStreamErrorSuffix('\n| 步骤 | 结果 |\n')).toBe('\n| 步骤 | 结果 |\n');
    expect(extractAgentStreamErrorSuffix('你好\n\nError: RetriableError: WritableIterable is closed')).toBe('Error: RetriableError: WritableIterable is closed');
    expect(extractAgentStreamErrorSuffix('普通回复')).toBeUndefined();
  });
});

describe('Agent 401 认证错误识别', () => {
  it('按配置的正则只认开头（可选 ⚠ 前缀），正文里提到不算；未配置或非法正则返回 false', () => {
    expect(isAgentAuthErrorText('\n⚠ UNAUTHENTICATED (code 401): Request had invalid authentication credentials.\n', antigravityAuthErrorPattern)).toBe(true);
    expect(isAgentAuthErrorText('UNAUTHENTICATED (code 401): token expired', antigravityAuthErrorPattern)).toBe(true);
    expect(isAgentAuthErrorText('排查结果：日志里出现了 UNAUTHENTICATED (code 401)', antigravityAuthErrorPattern)).toBe(false);
    expect(isAgentAuthErrorText('UNAUTHENTICATED (code 401)')).toBe(false);
    expect(isAgentAuthErrorText('UNAUTHENTICATED (code 401)', '[invalid')).toBe(false);
  });
});

describe('hasUnresolvedToolCalls', () => {
  it('仍在执行的工具调用算未返回结果', () => {
    expect(hasUnresolvedToolCalls([toolCall('a', 'in_progress')])).toBe(true);
    expect(hasUnresolvedToolCalls([toolCall('a', 'pending')])).toBe(true);
    // tool_call 不带 status 时默认视为已开始执行。
    expect(hasUnresolvedToolCalls([{ type: 'tool_call', data: { id: 'a' } }])).toBe(true);
  });

  it('已完成的工具调用不算未返回结果', () => {
    expect(hasUnresolvedToolCalls([toolCall('a'), toolResult('a')])).toBe(false);
    expect(hasUnresolvedToolCalls([toolCall('a', 'completed')])).toBe(false);
    expect(hasUnresolvedToolCalls([])).toBe(false);
  });

  it('终态一旦出现就不再被迟到的乱序快照推翻', () => {
    // ACP 会对同一个 toolCallId 重复推送 tool_call_update，迟到的 running 只是旧快照。
    expect(hasUnresolvedToolCalls([toolCall('a', 'completed'), toolCall('a', 'running')])).toBe(false);
    expect(hasUnresolvedToolCalls([toolResult('a'), toolCall('a', 'in_progress')])).toBe(false);
    // 但从未出现过终态的调用仍然是未返回结果。
    expect(hasUnresolvedToolCalls([toolCall('a'), toolCall('a', 'running')])).toBe(true);
  });

  it('失败也是终态，不会被后续 running 翻回执行中', () => {
    expect(hasUnresolvedToolCalls([toolCall('a', 'failed'), toolCall('a', 'running')])).toBe(false);
  });

  it('未知状态不计入未解决，避免新增字面量把正常轮次判失败', () => {
    expect(hasUnresolvedToolCalls([toolCall('a', 'awaiting_approval')])).toBe(false);
  });

  it('状态大小写不敏感，缺失 id 的条目忽略', () => {
    expect(hasUnresolvedToolCalls([toolCall('a', 'IN_PROGRESS')])).toBe(true);
    expect(hasUnresolvedToolCalls([{ type: 'tool_call', data: { status: 'running' } }])).toBe(false);
  });

  it('多个工具调用只看各自最终状态', () => {
    expect(hasUnresolvedToolCalls([toolCall('a'), toolResult('a'), toolCall('b', 'in_progress')])).toBe(true);
  });
});

describe('unresolvedToolCallsAfterAnswer', () => {
  it('只有卡在最终输出之后的调用才算这一轮没结束', () => {
    // 线上实测（Trae / Codex 走网关）：偶发丢一次 tool_result，Agent 越过它继续调工具、
    // 继续作答，最后给出完整回答并 end_turn。老规则按「有一个没收口就判失败」，把这种
    // 有完整回答的轮次整轮标红。
    const midTurnLoss = [text('先看看目录'), toolCall('x'), text('继续查'), toolCall('z'), toolResult('z'), text('结论：没问题')];
    expect(unresolvedToolCallsAfterAnswer(midTurnLoss)).toEqual([]);
    // 回答之后才卡住的调用才是失败原因。
    const stuckAfterAnswer = [text('先跑了三条命令'), toolCall('z'), toolResult('z'), text('结论：没问题'), toolCall('y', 'in_progress')];
    expect(unresolvedToolCallsAfterAnswer(stuckAfterAnswer)).toEqual(['y']);
  });

  it('认不出最终输出时，未收口的调用全部算数', () => {
    // 整轮一个字都没说。
    expect(unresolvedToolCallsAfterAnswer([thinking(), toolCall('x'), toolCall('y', 'completed')])).toEqual(['x']);
    // 说完开场白就卡在工具上——那句不算回答，这一轮确实停在工具上。
    expect(unresolvedToolCallsAfterAnswer([text('我先看一下文件'), toolCall('x')])).toEqual(['x']);
  });

  it('调用之后迟到的终态会把它从名单里去掉', () => {
    // 调用在答案之前发出，结果在答案之后才回来：不构成失败原因。
    expect(unresolvedToolCallsAfterAnswer([text('跑一下'), toolCall('x'), toolResult('x')])).toEqual([]);
    // 卡在答案之后的调用，即便此前有过乱序的 running 快照，只要最终收了口就不算。
    expect(unresolvedToolCallsAfterAnswer([text('答完了'), toolCall('x'), toolCall('x', 'running'), toolResult('x')])).toEqual([]);
  });
});

describe('后台进程的进度推送', () => {
  // 线上实测（Codex 起 dev server）：后台进程的 toolCallId 每秒推一条 running，直到进程退出。
  // runtime 喂的是原始事件，这些推送插在回答的 chunk 之间、落在回答之后。
  const heartbeat = (id: string) => ({ type: 'tool_call', data: { id, status: 'running', name: 'tool call' } });

  it('同一调用的后续推送不算新活动：回答完整、不判卡住', () => {
    const events = [
      text('我先把预览服务起起来。'), toolCall('server'), heartbeat('server'),
      toolCall('grep'), heartbeat('server'), toolResult('grep'),
      text('结论：'), heartbeat('server'), text('目前没有做噪声过滤。'), heartbeat('server')
    ];
    // 老规则：答案后面那条推送让严格规则落空，退化又被「答案后有未收口调用」挡住，最终输出为空、整轮判失败。
    expect(pickFinalAssistantText(events)).toBe('结论：目前没有做噪声过滤。');
    expect(unresolvedToolCallsAfterAnswer(events)).toEqual([]);
    // 进程确实还在跑：不分位置的判断仍然看得到它。
    expect(hasUnresolvedToolCalls(events)).toBe(true);
  });

  it('后续推送只更新状态，终态不被迟到的旧快照推翻', () => {
    const events = [text('跑一下'), toolCall('x'), text('答完了'), toolResult('x'), heartbeat('x')];
    expect(pickFinalAssistantText(events)).toBe('答完了');
    expect(unresolvedToolCallsAfterAnswer(events)).toEqual([]);
    // 答案之后才发起、之后又收口的调用，同样不算卡住。
    expect(unresolvedToolCallsAfterAnswer([text('答完了'), toolCall('y'), heartbeat('y'), toolResult('y')])).toEqual([]);
  });

  it('答案之后才发起、一直没收口的调用仍然挡住退化', () => {
    // 「我先看一下文件」+ 调用 + 它自己的进度推送：推送不改变「说到一半去干活」的判断。
    const events = [text('我先看一下文件'), toolCall('a'), heartbeat('a'), heartbeat('a')];
    expect(pickFinalAssistantEntry(events)).toBeUndefined();
    expect(unresolvedToolCallsAfterAnswer(events)).toEqual(['a']);
  });

  it('更早轮次带过来的调用（carriedOver）不属于本轮', () => {
    const carried = (status = 'running') => ({ type: 'tool_call', data: { id: 'server', status, name: 'tool call', carriedOver: true } });
    // 第一条推送落在回答中间、最后一条落在回答之后：既不切断回答，也不算本轮没收口。
    const events = [text('现在的情况：'), carried(), text('只做到了不触发。'), carried()];
    expect(pickFinalAssistantText(events)).toBe('现在的情况：只做到了不触发。');
    expect(unresolvedToolCallsAfterAnswer(events)).toEqual([]);
    expect(hasUnresolvedToolCalls(events)).toBe(false);
    // 本轮自己发起的调用照常计算。
    expect(unresolvedToolCallsAfterAnswer([text('我先跑个命令'), carried(), toolCall('mine')])).toEqual(['mine']);
  });

  it('不改调用方传进来的工具事件', () => {
    const first = toolCall('x');
    pickFinalAssistantText([text('跑一下'), first, toolResult('x'), text('好了')]);
    expect(first.data.status).toBe('running');
  });

  it('识别 ACPX 假收尾（挂起等后台通知），且不误伤正常完结报告与主会话派活', () => {
    expect(isDeferredAsyncWaitText('正在等待 pnpm build 完成，随后进入沙箱验收。')).toBe(true);
    expect(isDeferredAsyncWaitText('GitHub Actions 流水线正在后台运行，等发布完成后我会立刻汇报最终版本号。')).toBe(true);
    expect(isDeferredAsyncWaitText('Tests and build are running in the background; I will wake up as soon as they finish.')).toBe(true);
    expect(isDeferredAsyncWaitText('The build is currently running in the background—waiting for it to finish.')).toBe(true);

    // 正常完结汇报、主会话派活、超长文档都不应误判
    expect(isDeferredAsyncWaitText('已完成所有改动，单测与构建全部通过。你可以在终端运行 agent-dock update。')).toBe(false);
    expect(isDeferredAsyncWaitText('已派活 atask_123 / ses_456：等待构建与验收完成后汇报。')).toBe(false);
    expect(isDeferredAsyncWaitText('x'.repeat(650) + ' 正在后台运行，完成后再汇报')).toBe(false);
    expect(isDeferredAsyncWaitText('')).toBe(false);
    expect(isDeferredAsyncWaitText(undefined)).toBe(false);
  });
});

describe('状态失败事件（agent_stream_error / compaction failed）与恢复态时序判定', () => {
  const streamErr = (detail?: string) => ({ type: 'status', data: { state: 'agent_stream_error', ...(detail ? { detail } : {}) } });
  const compaction = (phase: string, detail?: string) => ({ type: 'status', data: { state: 'compaction', phase, ...(detail ? { detail } : {}) } });

  it('只将 agent_stream_error 与 compaction(phase=failed) 识别为状态失败事件', () => {
    expect(extractTurnStatusFailure(streamErr('Error: RetriableError: WritableIterable is closed'))).toEqual({
      kind: 'agent_stream_error',
      detail: 'Error: RetriableError: WritableIterable is closed'
    });
    expect(extractTurnStatusFailure(compaction('failed', 'context window exceeded'))).toEqual({
      kind: 'compaction_failed',
      detail: 'context window exceeded'
    });
    expect(extractTurnStatusFailure({ type: 'status', data: { state: 'compaction', phase: 'failed', error: 'token limit' } })).toEqual({
      kind: 'compaction_failed',
      detail: 'token limit'
    });
    expect(isTurnStatusFailure(streamErr())).toBe(true);
    expect(isTurnStatusFailure(compaction('failed'))).toBe(true);

    // 正常状态与非失败压缩阶段均不误判。
    for (const entry of [
      compaction('start'),
      compaction('summary'),
      compaction('completed'),
      compaction('cancelled'),
      { type: 'status', data: { state: 'running' } },
      { type: 'status', data: { state: 'usage', used: 1000, size: 200000 } },
      { type: 'text', data: { text: 'agent_stream_error' } }
    ]) {
      expect(extractTurnStatusFailure(entry)).toBeUndefined();
      expect(isTurnStatusFailure(entry)).toBe(false);
    }

    expect(formatTurnStatusFailureMessage({ kind: 'agent_stream_error', detail: 'Error: RetriableError: closed' }))
      .toBe('Agent 输出流异常中断：Error: RetriableError: closed');
    expect(formatTurnStatusFailureMessage({ kind: 'agent_stream_error' }))
      .toBe('Agent 输出流异常中断，本轮任务未正常结束');
    expect(formatTurnStatusFailureMessage({ kind: 'compaction_failed', detail: 'context window exceeded' }))
      .toBe('Agent 上下文压缩失败：context window exceeded');
    expect(formatTurnStatusFailureMessage({ kind: 'compaction_failed' }))
      .toBe('Agent 上下文压缩失败，本轮任务未正常结束');
  });

  it('工具调用后发生未恢复 agent_stream_error / compaction failed 时，绝不退化回退到工具前过渡正文', () => {
    const streamInterrupted = [
      text('我先查一下源码。'),
      toolCall('t1'),
      toolResult('t1'),
      streamErr('Error: RetriableError: WritableIterable is closed')
    ];
    expect(findUnrecoveredStatusFailure(streamInterrupted)).toEqual({
      kind: 'agent_stream_error',
      detail: 'Error: RetriableError: WritableIterable is closed'
    });
    expect(pickFinalAssistantText(streamInterrupted)).toBe('');
    expect(pickFinalAssistantEntry(streamInterrupted)).toBeUndefined();

    const compactionInterrupted = [
      text('好的，我先读取文件。'),
      toolCall('t1'),
      toolResult('t1'),
      compaction('start'),
      compaction('failed', 'context window exceeded')
    ];
    expect(findUnrecoveredStatusFailure(compactionInterrupted)).toEqual({
      kind: 'compaction_failed',
      detail: 'context window exceeded'
    });
    expect(pickFinalAssistantText(compactionInterrupted)).toBe('');
    expect(pickFinalAssistantEntry(compactionInterrupted)).toBeUndefined();
  });

  it('无工具调用时正文后发生未恢复流错误或压缩失败，同样判未恢复且不返回半截旧正文', () => {
    const halfWay = [text('方案如下：1. 首先'), streamErr('Error: RetriableError: http/2 stream closed')];
    expect(findUnrecoveredStatusFailure(halfWay)).toEqual({
      kind: 'agent_stream_error',
      detail: 'Error: RetriableError: http/2 stream closed'
    });
    expect(pickFinalAssistantText(halfWay)).toBe('');
  });

  it('失败之后仅出现空白文本、告警、思考、工具或 usage 状态，不算已恢复', () => {
    const stillBroken = [
      text('我先查一下。'),
      toolCall('t1'),
      toolResult('t1'),
      streamErr('Error: RetriableError: closed'),
      text('   \n\t '),
      warning(),
      thinking(),
      { type: 'status', data: { state: 'usage', used: 2000, size: 200000 } }
    ];
    expect(findUnrecoveredStatusFailure(stillBroken)).toEqual({
      kind: 'agent_stream_error',
      detail: 'Error: RetriableError: closed'
    });
    expect(pickFinalAssistantText(stillBroken)).toBe('');
  });

  it('早期出现流错误或压缩失败、后续恢复产出新有效正文时，判为已恢复且只取恢复后的正文', () => {
    const recoveredDirect = [
      text('半截旧输出'),
      streamErr('Error: RetriableError: transient'),
      text('恢复后的'),
      text('完整答案。')
    ];
    expect(findUnrecoveredStatusFailure(recoveredDirect)).toBeUndefined();
    expect(pickFinalAssistantText(recoveredDirect)).toBe('恢复后的完整答案。');

    const recoveredThenTailTool = [
      text('先查一下'),
      toolCall('t1'),
      toolResult('t1'),
      compaction('start'),
      compaction('failed', 'rate limit'),
      text('已完成排查，根因已修复。'),
      toolCall('send'),
      toolResult('send')
    ];
    expect(findUnrecoveredStatusFailure(recoveredThenTailTool)).toBeUndefined();
    expect(pickFinalAssistantText(recoveredThenTailTool)).toBe('已完成排查，根因已修复。');
  });

  it('同轮先恢复又再次失败时，返回最后一次未恢复失败；新一轮用户消息重置失败上下文', () => {
    const failRecoverFail = [
      streamErr('first transient'),
      text('第一次恢复了'),
      toolCall('t1'),
      toolResult('t1'),
      compaction('failed', 'second fatal')
    ];
    expect(findUnrecoveredStatusFailure(failRecoverFail)).toEqual({
      kind: 'compaction_failed',
      detail: 'second fatal'
    });
    expect(pickFinalAssistantText(failRecoverFail)).toBe('');

    const nextTurn = [
      streamErr('prev turn error'),
      text('下一轮提问', 'user'),
      text('新轮次正常回复')
    ];
    expect(findUnrecoveredStatusFailure(nextTurn)).toBeUndefined();
    expect(pickFinalAssistantText(nextTurn)).toBe('新轮次正常回复');

    // 轮中引导（steered）属于当前轮次，不清除当前未恢复失败。
    const steeredDuringError = [
      streamErr('current turn error'),
      { type: 'text', data: { role: 'user', text: '补充一下', steered: true } }
    ];
    expect(findUnrecoveredStatusFailure(steeredDuringError)).toEqual({
      kind: 'agent_stream_error',
      detail: 'current turn error'
    });
  });

  it('正常完成的 compaction 不会打断连续正文流，也不影响终态', () => {
    const normalCompaction = [
      text('前半段'),
      compaction('start'),
      compaction('summary'),
      compaction('completed'),
      text('后半段')
    ];
    expect(findUnrecoveredStatusFailure(normalCompaction)).toBeUndefined();
    expect(pickFinalAssistantText(normalCompaction)).toBe('前半段后半段');
  });

  it('assistant 文本块末尾附带 agent_stream_error 后缀时识别为未恢复失败，且后续独立正常输出可恢复 (#132)', () => {
    const trailingRetriable = [
      text('我先查一下。'),
      toolCall('t1'),
      toolResult('t1'),
      text('partial response...\n\nError: RetriableError: WritableIterable is closed')
    ];
    expect(findUnrecoveredStatusFailure(trailingRetriable)).toEqual({
      kind: 'agent_stream_error',
      detail: 'Error: RetriableError: WritableIterable is closed'
    });

    const trailingShortT = [
      text('partial response\nError: T: [resource_exhausted] Error')
    ];
    expect(findUnrecoveredStatusFailure(trailingShortT)).toEqual({
      kind: 'agent_stream_error',
      detail: 'Error: T: [resource_exhausted] Error'
    });

    // 历史已落库但未归一化成 status 的整段 stream error 文本同样应被识别。
    const rawStreamErrorText = [
      text('我先查一下。'),
      text('\n\nError: RetriableError: WritableIterable is closed')
    ];
    expect(findUnrecoveredStatusFailure(rawStreamErrorText)).toEqual({
      kind: 'agent_stream_error',
      detail: 'Error: RetriableError: WritableIterable is closed'
    });

    // 前面已有 agent_stream_error status，后续文本块仍带流错误后缀时绝不能误清除 pending。
    const statusThenTrailingSuffix = [
      streamErr('Error: RetriableError: first'),
      text('partial response...\n\nError: RetriableError: second')
    ];
    expect(findUnrecoveredStatusFailure(statusThenTrailingSuffix)).toEqual({
      kind: 'agent_stream_error',
      detail: 'Error: RetriableError: second'
    });

    // 末尾流错误后缀后若仅跟随空白/告警/思考/usage，仍不算恢复；出现独立正常正文则恢复。
    const trailingStillBroken = [
      text('partial response...\n\nError: RetriableError: closed'),
      text('  \n\t '),
      warning(),
      thinking(),
      { type: 'status', data: { state: 'usage', used: 100, size: 2000 } }
    ];
    expect(findUnrecoveredStatusFailure(trailingStillBroken)).toEqual({
      kind: 'agent_stream_error',
      detail: 'Error: RetriableError: closed'
    });

    const trailingThenRecovered = [
      text('partial response...\n\nError: RetriableError: transient'),
      text('独立恢复后的完整答案。')
    ];
    expect(findUnrecoveredStatusFailure(trailingThenRecovered)).toBeUndefined();
  });

  it('普通正文/代码块/引用里提及 RetriableError 或 T: 时绝不误报为 stream failure (#132)', () => {
    const inlineDiscussion = [
      text('当日志里出现 Error: RetriableError: WritableIterable is closed 时，说明底层流已关闭。')
    ];
    expect(findUnrecoveredStatusFailure(inlineDiscussion)).toBeUndefined();

    const fencedCodeBlockSingleChunk = [
      text('常见报错示例：\n```text\nError: RetriableError: WritableIterable is closed\n```')
    ];
    expect(findUnrecoveredStatusFailure(fencedCodeBlockSingleChunk)).toBeUndefined();

    const fencedCodeBlockSplitChunks = [
      text('常见报错示例：\n```text\nError: RetriableError: WritableIterable is closed'),
      text('\n```')
    ];
    expect(findUnrecoveredStatusFailure(fencedCodeBlockSplitChunks)).toBeUndefined();

    const blockquoteAndList = [
      text('排查记录：\n> Error: RetriableError: WritableIterable is closed'),
      text('- Error: T: [resource_exhausted] Error')
    ];
    expect(findUnrecoveredStatusFailure(blockquoteAndList)).toBeUndefined();
  });
});
