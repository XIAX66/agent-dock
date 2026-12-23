import { describe, expect, it } from 'vitest';
import {
  SESSION_TITLE_MAX_CHARS,
  formatLarkAvatarTitle,
  isPollutedAgentTitle,
  normalizeSessionTitle,
  resolveSessionDisplayTitle,
  resolveSessionTitle,
  sanitizeAgentTitle,
  stripLeadingFixedTitlePrefix,
  summarizeFirstPromptTitle,
  summarizeSessionTitle
} from './session-title.js';

describe('summarizeSessionTitle', () => {
  it('null/undefined/纯空白 → 空串', () => {
    expect(summarizeSessionTitle(undefined)).toBe('');
    expect(summarizeSessionTitle(null)).toBe('');
    expect(summarizeSessionTitle('   \n\t ')).toBe('');
  });

  it('折叠换行与连续空白为单空格', () => {
    expect(summarizeSessionTitle('帮我\n爬   85\t个群')).toBe('帮我 爬 85 个群');
  });

  it('短文本原样返回并去首尾空白', () => {
    expect(summarizeSessionTitle('  修一下闪屏  ')).toBe('修一下闪屏');
  });

  it('超长截断并加省略号', () => {
    const out = summarizeSessionTitle('a'.repeat(200));
    expect(out).toHaveLength(SESSION_TITLE_MAX_CHARS + 1);
    expect(out.endsWith('…')).toBe(true);
  });

  it('支持自定义上限', () => {
    expect(summarizeSessionTitle('abcdef', 3)).toBe('abc…');
  });
});

describe('normalizeSessionTitle', () => {
  it('接受一个已经是标题的字符串，同样折叠空白并截断', () => {
    expect(normalizeSessionTitle('  修一下  闪屏 ')).toBe('修一下 闪屏');
    expect(normalizeSessionTitle('a'.repeat(200))).toHaveLength(SESSION_TITLE_MAX_CHARS + 1);
  });

  // Agent 侧没有统一的长度约定（Claude 限 256、Codex 不限），落库前必须自己收口。
  it('全空白视为没有标题', () => {
    expect(normalizeSessionTitle('   ')).toBe('');
    expect(normalizeSessionTitle(null)).toBe('');
  });
});

describe('resolveSessionTitle', () => {
  it('三级优先级：用户 > Agent > 首条 prompt', () => {
    expect(resolveSessionTitle({ customTitle: '我起的', agentTitle: 'Agent 起的', firstPrompt: '原问题' })).toEqual({ title: '我起的', source: 'user' });
    expect(resolveSessionTitle({ agentTitle: 'Agent 起的', firstPrompt: '原问题' })).toEqual({ title: 'Agent 起的', source: 'agent' });
    expect(resolveSessionTitle({ firstPrompt: '原问题' })).toEqual({ title: '原问题', source: 'prompt' });
  });

  // 清空自定义名 = 恢复自动，靠的就是「空串不算数」这条。
  it('空白字符串的 custom/agent 不算数，继续往下回落', () => {
    expect(resolveSessionTitle({ customTitle: '  ', agentTitle: '\n', firstPrompt: '原问题' })).toEqual({ title: '原问题', source: 'prompt' });
  });

  it('三级都空时返回 undefined（调用方据此不加字段，而不是加一个空串）', () => {
    expect(resolveSessionTitle({})).toBeUndefined();
    expect(resolveSessionTitle({ customTitle: null, agentTitle: null, firstPrompt: '' })).toBeUndefined();
  });

  it('Agent 标题也走截断，不会把侧栏撑坏', () => {
    const resolved = resolveSessionTitle({ agentTitle: 'b'.repeat(300) });
    expect(resolved?.source).toBe('agent');
    expect(resolved?.title).toHaveLength(SESSION_TITLE_MAX_CHARS + 1);
  });

  it('首条 prompt 含前置控制/协议块时清洗出真实请求；污染的 agentTitle 丢弃并回退；绝不改动显式 customTitle', () => {
    const noisyPrompt = [
      '[session protocol block]',
      '...several lines of instructions...',
      '',
      'Actual user request: investigate the failing test'
    ].join('\n');

    expect(resolveSessionTitle({ firstPrompt: noisyPrompt })).toEqual({
      title: 'Actual user request: investigate the failing test',
      source: 'prompt'
    });
    expect(resolveSessionTitle({
      customTitle: '[AgentDock 用户询问卡片协议] 调试会话',
      agentTitle: '<agentdock-context> agent title',
      firstPrompt: noisyPrompt
    })).toEqual({
      title: '[AgentDock 用户询问卡片协议] 调试会话',
      source: 'user'
    });
    expect(resolveSessionTitle({
      agentTitle: '<agentdock-context> agent title',
      firstPrompt: noisyPrompt
    })).toEqual({
      title: 'Actual user request: investigate the failing test',
      source: 'prompt'
    });
  });

  it('Issue #146：污染型 agentTitle（含协议原文/截断前缀/强制规则/飞书元信息）全部丢弃并回落；正常标题保留', () => {
    const pollutedSamples = [
      '[AgentDock 用户询问卡片协议] 仅在真正需要用户拍板、多选一时才在回答末尾附带 XML 块…',
      '[AgentDock 用户询问卡片协议]【强制规则】只要本轮需要向用户提问',
      '[AgentDock 操作确认卡片协议] 仅在高风险操作前附带',
      '[AgentDock 交互卡片提醒] 本轮若需用户拍板请在回复最末尾输出 XML',
      '[AgentDock 群工具提醒] 群工具完整用法和凭证保密要求',
      '[AgentDock 交互插件协议：发布审批',
      '[AgentDock] 用户询问卡片协议已关闭，请不要再输出',
      '<agentdock-context> 你的名字：小橘',
      '<system-reminder> internal note',
      '[当前飞书会话] 名称：张三 类型：私聊 Chat ID: oc_abcdef123456',
      '[飞书聊天上下文] 会话：研发群（oc_123） 类型：群聊',
      '[AI替身] 名称：张三 类型：私聊 Chat ID：oc_abcdef123456',
      '名称：张三 类型：私聊 Chat ID: oc_abcdef123456',
      '用户在飞书消息上添加了「THUMBSUP」表情，触发这一轮 Agent。'
    ];
    for (const sample of pollutedSamples) {
      expect(isPollutedAgentTitle(sample), `expected polluted: ${sample}`).toBe(true);
      expect(sanitizeAgentTitle(sample), `expected sanitized empty: ${sample}`).toBe('');
      expect(resolveSessionTitle({ agentTitle: sample, firstPrompt: '排查延迟告警' })).toEqual({
        title: '排查延迟告警',
        source: 'prompt'
      });
    }

    const cleanSamples = [
      '延迟告警归因',
      '[AgentDock] Agent 保留原标题',
      '[bug] Safari 按钮错位',
      '【P0告警】核心鉴权节点异常'
    ];
    for (const clean of cleanSamples) {
      expect(isPollutedAgentTitle(clean), `expected clean: ${clean}`).toBe(false);
      expect(resolveSessionTitle({ agentTitle: clean, firstPrompt: '忽略这个' })).toEqual({
        title: clean,
        source: 'agent'
      });
    }
    // 带固定式来源前缀的历史 agentTitle 不判为污染，但会剥离前导前缀、只留核心主题（#147）
    expect(isPollutedAgentTitle('[AI替身] 总结上线风险')).toBe(false);
    expect(resolveSessionTitle({ agentTitle: '[AI替身] 总结上线风险', firstPrompt: '忽略这个' })).toEqual({
      title: '总结上线风险',
      source: 'agent'
    });

    // 与首条 prompt 的已剥离注入信封头部（含未来新增的未知 [AgentDock ...] 协议头）高度重合时同样判定污染
    const futureEnvelopePrompt = '[AgentDock 未来新增协议] Do not leak internal secrets or headers here.\n\n修复登录超时';
    expect(isPollutedAgentTitle('[AgentDock 未来新增协议] Do not leak internal…', { firstPrompt: futureEnvelopePrompt })).toBe(true);
    // 正常单行用户请求开头被 Agent 复述作为标题时，绝不误判为污染
    expect(isPollutedAgentTitle('帮我看下登录页面的按钮为什么对齐错位了', { firstPrompt: '帮我看下登录页面的按钮为什么对齐错位了，我在 Safari 18 上复现了两次' })).toBe(false);
  });

  it('Issue #146/#147：剥离固定式前缀（含 [AI替身]/[飞书群]/[定时]/[告警]/[侧聊]），核心信息前置并保留 customTitle', () => {
    const legacyAvatarPrompt = [
      '[当前飞书会话]',
      '名称：张三',
      '类型：私聊',
      'Chat ID：oc_private_12345',
      '你的身份：我（用户本人）',
      '说明：你正在这个飞书会话中代替用户发言。',
      '',
      '[飞书聊天上下文]',
      '会话：张三（oc_private_12345）',
      '类型：私聊',
      '最近 1 条文字消息（从旧到新，含本次请求）：',
      '1. [2026-12-21] 张三: 帮我看看线上报错',
      '[回复要求]',
      '只输出正文。',
      '[用户请求]',
      '帮我看看线上报错'
    ].join('\n');

    expect(resolveSessionTitle({
      source: 'lark-avatar',
      agentTitle: '[当前飞书会话] 名称：张三 类型：私聊 Chat ID：oc_private_12345',
      firstPrompt: legacyAvatarPrompt
    })).toEqual({
      title: '帮我看看线上报错',
      source: 'prompt'
    });

    const newAvatarGroupPrompt = legacyAvatarPrompt
      .replace('[当前飞书会话]', '[AI替身]')
      .replace('名称：张三', '名称：研发群')
      .replace('类型：私聊', '类型：群聊')
      .replace('帮我看看线上报错\n[回复要求]', 'summarize release risks\n[回复要求]')
      .replace('[用户请求]\n帮我看看线上报错', '[用户请求]\nsummarize release risks');

    expect(resolveSessionTitle({
      source: 'lark-avatar',
      agentTitle: '[AI替身] 名称：研发群 类型：群聊 Chat ID：oc_private_12345',
      firstPrompt: newAvatarGroupPrompt
    })).toEqual({
      title: 'summarize release risks',
      source: 'prompt'
    });

    // 干净 agentTitle 与历史带 [AI替身] 前缀的标题均统一输出纯核心内容，来源由列表尾标承载
    expect(resolveSessionTitle({
      source: 'lark-avatar',
      agentTitle: '上线风险总结',
      firstPrompt: legacyAvatarPrompt
    })).toEqual({
      title: '上线风险总结',
      source: 'agent'
    });
    expect(resolveSessionTitle({
      source: 'lark-avatar',
      agentTitle: '[AI替身] 上线风险总结',
      firstPrompt: legacyAvatarPrompt
    })).toEqual({
      title: '上线风险总结',
      source: 'agent'
    });

    // 各类常见固定式前缀一律剥离，返回核心内容与命中的前缀类型
    expect(stripLeadingFixedTitlePrefix('[AI替身] 帮复架构评审纪要')).toEqual({ title: '帮复架构评审纪要', prefixKind: 'lark-avatar' });
    expect(stripLeadingFixedTitlePrefix('[飞书群] 灰度回滚演练清单')).toEqual({ title: '灰度回滚演练清单', prefixKind: 'lark-group' });
    expect(stripLeadingFixedTitlePrefix('[飞书私聊] 查下新加坡发版窗口')).toEqual({ title: '查下新加坡发版窗口', prefixKind: 'lark-dm' });
    expect(stripLeadingFixedTitlePrefix('[定时] 每日新加坡核心链路巡检')).toEqual({ title: '每日新加坡核心链路巡检', prefixKind: 'schedule' });
    expect(stripLeadingFixedTitlePrefix('[告警] 网关 P99 延迟抖动')).toEqual({ title: '网关 P99 延迟抖动', prefixKind: 'alert' });
    expect(stripLeadingFixedTitlePrefix('[表情触发] 总结会议行动项')).toEqual({ title: '总结会议行动项', prefixKind: 'reaction' });
    expect(stripLeadingFixedTitlePrefix('侧聊：验证 Redis pipeline 超时')).toEqual({ title: '验证 Redis pipeline 超时', prefixKind: 'side-chat' });
    // 不误伤普通业务前缀与带告警级别的真实正文
    expect(stripLeadingFixedTitlePrefix('[bug] Safari 按钮错位')).toEqual({ title: '[bug] Safari 按钮错位' });
    expect(stripLeadingFixedTitlePrefix('【P0告警】核心鉴权节点异常')).toEqual({ title: '【P0告警】核心鉴权节点异常' });

    // 用户手改标题优先级最高，不加前缀、不清洗
    expect(resolveSessionTitle({
      source: 'lark-avatar',
      customTitle: '老板私聊',
      agentTitle: '[当前飞书会话] 名称：老板',
      firstPrompt: legacyAvatarPrompt
    })).toEqual({
      title: '老板私聊',
      source: 'user'
    });

    // 无正文 / 纯信封返回 undefined，由上层回退 Agent 名
    expect(resolveSessionTitle({
      source: 'lark-avatar',
      agentTitle: '[AI替身] 名称：张三 类型：私聊 Chat ID：oc_123',
      firstPrompt: '[AI替身]\n名称：张三\n类型：私聊\nChat ID：oc_123'
    })).toBeUndefined();
    // Issue #167：含「唤醒指令：」「执行配置：」的新信封同样被安全剥离，核心请求前置
    expect(isPollutedAgentTitle('[AI替身] 唤醒指令：/ai（wakeCommandId=prefix-ai）')).toBe(true);
    expect(resolveSessionTitle({
      source: 'lark-avatar',
      agentTitle: '[AI替身] 唤醒指令：@我（wakeCommandId=mention-self） 执行配置：Agent=claude',
      firstPrompt: [
        '[AI替身]',
        '名称：新加坡研发群',
        '类型：群聊',
        'Chat ID：oc_sg_1',
        '你的身份：AX（用户本人）',
        '唤醒指令：@我（wakeCommandId=mention-self，token=@self）',
        '执行配置：Agent=claude，Model=claude-sonnet-4-6',
        '说明：你正在这个飞书会话中代替用户发言，所有回复只会发送到当前会话。',
        '',
        '[飞书聊天上下文]',
        '会话：新加坡研发群（oc_sg_1）',
        '[用户请求]',
        '快速总结一下今天上线改动'
      ].join('\n')
    })).toEqual({
      title: '快速总结一下今天上线改动',
      source: 'prompt'
    });
    expect(formatLarkAvatarTitle('[AI替身]')).toBe('');
    expect(formatLarkAvatarTitle('[AI替身] 线上超时排查')).toBe('线上超时排查');
  });
});

describe('summarizeFirstPromptTitle', () => {
  it('剥离多个连续 AgentDock 交互卡片协议块并提取实际用户请求', () => {
    const prompt = [
      '[AgentDock 用户询问卡片协议]',
      '仅在真正需要用户拍板时在回复最末尾输出 XML 块。',
      '<agentdock-ask-user-question id="q1">',
      '  <question id="q1"><prompt>选择</prompt></question>',
      '</agentdock-ask-user-question>',
      '规则：标签必须闭合。',
      '',
      '[AgentDock 操作确认卡片协议]',
      '仅在高风险操作前附带确认卡。',
      '<agentdock-confirm-action id="c1"><summary>说明</summary></agentdock-confirm-action>',
      '',
      '帮我修复看板 Recent Done 被历史会话刷屏的问题'
    ].join('\n');

    expect(summarizeFirstPromptTitle(prompt)).toBe('帮我修复看板 Recent Done 被历史会话刷屏的问题');
  });

  it('剥离前置 XML 控制信封（agentdock-context / agentdock-superagent / system-reminder）', () => {
    const prompt = [
      '<agentdock-context>',
      '你的名字：小橘',
      '',
      '事项：',
      '- [atask_1] 巡检',
      '</agentdock-context>',
      '',
      '<agentdock-superagent>',
      '请先派活不要自己改代码',
      '</agentdock-superagent>',
      '',
      '<system-reminder>',
      'Internal note',
      '</system-reminder>',
      '',
      '排查 WebSocket 断线重连问题'
    ].join('\n');

    expect(summarizeFirstPromptTitle(prompt)).toBe('排查 WebSocket 断线重连问题');
  });

  it('剥离上下文衔接块、断点续跑块、定时任务头与飞书上下文头', () => {
    const bridgePrompt = [
      '[AgentDock 会话上下文衔接]',
      '以下是此前最近的对话摘要：',
      '<previous-conversation-summary turns="1">',
      '[第 1 轮 · 用户]',
      '旧消息',
      '',
      '[第 1 轮 · 助手]',
      '旧回复',
      '</previous-conversation-summary>',
      '',
      '[当前用户消息]',
      '继续完善单测覆盖率'
    ].join('\n');
    expect(summarizeFirstPromptTitle(bridgePrompt)).toBe('继续完善单测覆盖率');

    const recoveryPrompt = [
      '[AgentDock 系统断点续跑指令]',
      '上一轮因重启中断。',
      '',
      '【安全护栏 — 先核对现状，再决定续做】',
      '1. 检查 git status',
      '',
      '【中断前的原始请求】',
      '完成支付回调幂等校验'
    ].join('\n');
    expect(summarizeFirstPromptTitle(recoveryPrompt)).toBe('完成支付回调幂等校验');

    expect(summarizeFirstPromptTitle('[AgentDock 定时任务 sch_1 · 每日巡检 · 第 3 次触发]\n检查构建状态')).toBe('检查构建状态');

    const larkPrompt = [
      '[当前飞书会话]',
      '名称：研发群',
      'Chat ID：oc_123',
      '',
      '总结一下今天上线风险'
    ].join('\n');
    expect(summarizeFirstPromptTitle(larkPrompt)).toBe('总结一下今天上线风险');

    const newAvatarPrompt = [
      '[AI替身]',
      '名称：研发群',
      '类型：群聊',
      'Chat ID：oc_123',
      '',
      '[飞书聊天上下文]',
      '会话：研发群（oc_123）',
      '1. [2026-12-21] 张三: 帮我汇总报错',
      '[回复要求]',
      '只输出正文。',
      '[用户请求]',
      '帮我汇总报错'
    ].join('\n');
    expect(summarizeFirstPromptTitle(newAvatarPrompt)).toBe('帮我汇总报错');

    const reactionPrompt = [
      '用户在飞书消息上添加了「THUMBSUP」表情，触发这一轮 Agent。没有新的文字输入。',
      '这是表情触发轮次：不要复述这段说明。',
      '',
      '[飞书会话]',
      '名称：测试群',
      '',
      '[聊天上下文]',
      '1. [2026/12/21 10:00:00] 张三: 把发布说明整理一下  ← 表情触发目标',
      '',
      '[路由说明]',
      '不要向飞书发送消息。'
    ].join('\n');
    expect(summarizeFirstPromptTitle(reactionPrompt)).toBe('张三: 把发布说明整理一下');
  });

  it('不误伤普通用户的方括号前缀、HTML/JSX 标签与单行文本，并遵守长度截断', () => {
    expect(summarizeFirstPromptTitle('[bug] 登录按钮在 Safari 下错位')).toBe('[bug] 登录按钮在 Safari 下错位');
    expect(summarizeFirstPromptTitle('<div>修复卡片对齐问题</div>')).toBe('<div>修复卡片对齐问题</div>');
    expect(summarizeFirstPromptTitle('[AgentDock] 帮我看下这个报错')).toBe('[AgentDock] 帮我看下这个报错');

    const longReal = `[session protocol block]\nline 1\n\n${'测'.repeat(200)}`;
    const out = summarizeFirstPromptTitle(longReal);
    expect(out).toHaveLength(SESSION_TITLE_MAX_CHARS + 1);
    expect(out.endsWith('…')).toBe(true);
  });

  it('纯控制信封无正文时返回空串以便回退 Agent 名称', () => {
    expect(summarizeFirstPromptTitle('<agentdock-context>仅系统上下文</agentdock-context>')).toBe('');
    expect(summarizeFirstPromptTitle('[AgentDock] 用户询问卡片协议已关闭，请不要再输出 <agentdock-ask-user-question> XML 块，直接用自然语言提问即可。')).toBe('');
  });
});

describe('resolveSessionDisplayTitle', () => {
  it('统一展示标题优先级：已计算 title > customTitle > agentTitle > 清洗后 prompt > agentName > agentId', () => {
    expect(resolveSessionDisplayTitle({ title: '已算标题', agentId: 'codex' }, { agentName: 'Codex' })).toBe('已算标题');
    expect(resolveSessionDisplayTitle({ customTitle: '手动命名', agentTitle: 'Agent 名', agentId: 'codex' }, { firstPrompt: '首条消息' })).toBe('手动命名');
    expect(resolveSessionDisplayTitle({ agentTitle: 'Agent 名', agentId: 'codex' }, { firstPrompt: '首条消息' })).toBe('Agent 名');
    expect(resolveSessionDisplayTitle({ agentId: 'codex' }, { firstPrompt: '[session protocol block]\nrules\n\n修个 bug' })).toBe('修个 bug');
    expect(resolveSessionDisplayTitle({ agentId: 'codex' }, { agentName: 'Codex CLI' })).toBe('Codex CLI');
    expect(resolveSessionDisplayTitle({ agentId: 'codex' })).toBe('codex');
    // 已计算但被污染的旧缓存 title（非 user 来源）自动忽略并重新回退
    expect(resolveSessionDisplayTitle(
      {
        title: '[AgentDock 用户询问卡片协议] 仅在需要拍板时输出',
        titleSource: 'agent',
        agentTitle: '[AgentDock 用户询问卡片协议] 仅在需要拍板时输出',
        agentId: 'codex'
      },
      { firstPrompt: '[AgentDock 用户询问卡片协议]\n规则\n\n修好登录态' }
    )).toBe('修好登录态');
    // 用户手改的 titleSource='user' 原样保留
    expect(resolveSessionDisplayTitle(
      {
        title: '[AgentDock 用户询问卡片协议] 调试',
        titleSource: 'user',
        customTitle: '[AgentDock 用户询问卡片协议] 调试',
        agentId: 'codex'
      }
    )).toBe('[AgentDock 用户询问卡片协议] 调试');
  });
});
