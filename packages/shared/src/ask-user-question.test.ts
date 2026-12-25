import { describe, expect, it } from 'vitest';
import {
  ASK_USER_QUESTION_MODE_ENV_KEY,
  ASK_USER_QUESTION_STRICT_ENV_KEY,
  ASK_USER_QUESTION_XML_TAG,
  buildAskUserQuestionPromptGuidance,
  DEFAULT_ASK_USER_QUESTION_PROMPT_MODE,
  extractAskUserQuestionAnswerSearchText,
  extractTrailingAskUserQuestion,
  formatAskUserQuestionAnswerForAgent,
  isAskUserQuestionPromptMode,
  isAskUserQuestionSkipped,
  maskProtectedMarkdown,
  parseAskUserQuestionAnswer,
  parseAskUserQuestionPromptMode,
  parseAskUserQuestionStrictEnvFlag,
  resolveAskUserQuestionEnabled,
  resolveAskUserQuestionPromptMode,
  resolveAskUserQuestionPromptModeFromEnv,
  serializeAskUserQuestionAnswer,
  splitStreamingAskUserQuestion,
  summarizeAskUserQuestionAnswer
} from './ask-user-question.js';
import { summarizeFirstPromptTitle } from './session-title.js';

describe('ask-user-question XML protocol', () => {
  it('extracts a trailing single-question single-select XML block with recommended option and descriptions', () => {
    const output = `我已经梳理完现有存储结构，下一步需要你拍板数据库方案。

<agentdock-ask-user-question id="db_choice" title="选择存储方案">
  <question id="q_db" multi="false" allow-other="true">
    <prompt>你希望使用哪种持久化后端？</prompt>
    <option value="sqlite" recommended="true" description="内置零运维，适合本地单机">SQLite</option>
    <option value="postgres" description="适合多节点部署">PostgreSQL</option>
  </question>
</agentdock-ask-user-question>
`;
    const extracted = extractTrailingAskUserQuestion(output);
    expect(extracted).not.toBeNull();
    expect(extracted!.proseText).toBe('我已经梳理完现有存储结构，下一步需要你拍板数据库方案。');
    expect(extracted!.spec).toEqual({
      id: 'db_choice',
      title: '选择存储方案',
      questions: [
        {
          id: 'q_db',
          prompt: '你希望使用哪种持久化后端？',
          multi: false,
          allowOther: true,
          options: [
            { value: 'sqlite', label: 'SQLite', description: '内置零运维，适合本地单机', recommended: true },
            { value: 'postgres', label: 'PostgreSQL', description: '适合多节点部署' }
          ]
        }
      ]
    });
  });

  it('tolerates a <prompt> closed with </p> instead of </prompt> (Feishu sync regression)', () => {
    const output = `剩余两件事等你拍板。

<agentdock-ask-user-question id="q_20261203_rest" title="剩余两件">
<question id="site" multi="false" allow-other="true">
<prompt>xieguangping.win 新主页接下来？</p>
<option value="deploy" recommended="true">用 codex 部署上线</option>
<option value="preview">先给本地预览</option>
</question>
<question id="wifi" multi="false" allow-other="true">
<prompt>小米 BE6500 的 Wi-Fi 7 / WPA3 混合加密要改吗？</p>
<option value="apply" recommended="true">按方案改并验证</option>
<option value="close">不改，关掉 TaskSpace 9</option>
</question>
</agentdock-ask-user-question>`;
    const extracted = extractTrailingAskUserQuestion(output);
    expect(extracted).not.toBeNull();
    expect(extracted!.proseText).toBe('剩余两件事等你拍板。');
    expect(extracted!.spec.id).toBe('q_20261203_rest');
    expect(extracted!.spec.questions).toHaveLength(2);
    expect(extracted!.spec.questions[0]).toMatchObject({
      id: 'site',
      prompt: 'xieguangping.win 新主页接下来？',
      options: [
        { value: 'deploy', label: '用 codex 部署上线', recommended: true },
        { value: 'preview', label: '先给本地预览' }
      ]
    });
    expect(extracted!.spec.questions[1]).toMatchObject({
      id: 'wifi',
      prompt: '小米 BE6500 的 Wi-Fi 7 / WPA3 混合加密要改吗？',
      options: [
        { value: 'apply', label: '按方案改并验证', recommended: true },
        { value: 'close', label: '不改，关掉 TaskSpace 9' }
      ]
    });
  });

  it('supports multi-question, multi-select, XML entities, CDATA, and deterministic fallback ids', () => {
    const output = `<agentdock-ask-user-question title="发布确认 &amp; 选项">
  <description>请确认以下 2 项配置</description>
  <question multi="true" allow-other="false">
    <prompt><![CDATA[需要开启哪些模块（A & B）？]]></prompt>
    <option value="auth" recommended="true">鉴权 &amp; 审计</option>
    <option value="metrics">指标监控</option>
  </question>
  <question id="env" multi="false" allow-other="true" other-placeholder="输入自定义环境名">
    <prompt>目标发布环境？</prompt>
    <option value="staging" recommended="true">预发</option>
    <option value="prod" recommended="true">生产</option>
  </question>
</agentdock-ask-user-question>`;
    const extracted = extractTrailingAskUserQuestion(output);
    expect(extracted).not.toBeNull();
    expect(extracted!.proseText).toBe('');
    expect(extracted!.spec.id).toMatch(/^ask_[0-9a-f]{8}$/);
    expect(extracted!.spec.title).toBe('发布确认 & 选项');
    expect(extracted!.spec.description).toBe('请确认以下 2 项配置');
    expect(extracted!.spec.questions).toHaveLength(2);
    expect(extracted!.spec.questions[0]).toMatchObject({
      id: 'q1',
      prompt: '需要开启哪些模块（A & B）？',
      multi: true,
      allowOther: false,
      options: [
        { value: 'auth', label: '鉴权 & 审计', recommended: true },
        { value: 'metrics', label: '指标监控' }
      ]
    });
    // 单选模式最多保留 1 个 recommended
    expect(extracted!.spec.questions[1]!.options).toEqual([
      { value: 'staging', label: '预发', recommended: true },
      { value: 'prod', label: '生产' }
    ]);
    expect(extracted!.spec.questions[1]!.otherPlaceholder).toBe('输入自定义环境名');
  });

  it('strictly ignores XML inside fenced code blocks (``` and ~~~) and inline code', () => {
    const fencedBacktick = `这是一个协议示例：

\`\`\`xml
<agentdock-ask-user-question id="demo">
  <question id="q1">
    <prompt>示例问题</prompt>
    <option value="a">A</option>
  </question>
</agentdock-ask-user-question>
\`\`\``;
    expect(extractTrailingAskUserQuestion(fencedBacktick)).toBeNull();
    expect(splitStreamingAskUserQuestion(fencedBacktick, true)).toEqual({
      kind: 'none',
      proseText: fencedBacktick
    });

    const fencedTilde = `~~~xml
<agentdock-ask-user-question id="demo">
  <question id="q1"><prompt>示例</prompt><option value="a">A</option></question>
</agentdock-ask-user-question>
~~~`;
    expect(extractTrailingAskUserQuestion(fencedTilde)).toBeNull();

    const inlineCode = '你可以在末尾输出 `<agentdock-ask-user-question id="x"><question id="q1"><prompt>P</prompt><option value="a">A</option></question></agentdock-ask-user-question>`';
    expect(extractTrailingAskUserQuestion(inlineCode)).toBeNull();
  });

  it('ignores XML in the middle of output when followed by non-whitespace prose', () => {
    const mid = `<agentdock-ask-user-question id="mid">
  <question id="q1"><prompt>问题</prompt><option value="a">A</option></question>
</agentdock-ask-user-question>

上面只是示例，不是真正要你选。`;
    expect(extractTrailingAskUserQuestion(mid)).toBeNull();
  });

  it('handles code-fence discussion earlier AND a real trailing XML block at the very end', () => {
    const combined = `我们在代码里这样写示例：

\`\`\`xml
<agentdock-ask-user-question id="example_only">
  <question id="q0"><prompt>示例</prompt><option value="x">X</option></question>
</agentdock-ask-user-question>
\`\`\`

现在请确认你的真实偏好：

<agentdock-ask-user-question id="real_one" title="真实询问">
  <question id="q1"><prompt>采用哪套方案？</prompt><option value="v2" recommended="true">方案二</option></question>
</agentdock-ask-user-question>`;

    const extracted = extractTrailingAskUserQuestion(combined);
    expect(extracted).not.toBeNull();
    expect(extracted!.spec.id).toBe('real_one');
    expect(extracted!.proseText).toContain('```xml');
    expect(extracted!.proseText).toContain('现在请确认你的真实偏好：');
  });

  it('hides incomplete trailing XML during streaming without false-triggering on code fences or HTML tags', () => {
    const streamingOpen = '先看下这两个方案的区别。\n\n<agentdock-ask-user-question id="q1" title="部署策略">\n  <question id="a"><prompt>选哪';
    expect(splitStreamingAskUserQuestion(streamingOpen, true)).toEqual({
      kind: 'pending',
      proseText: '先看下这两个方案的区别。',
      partialTitle: '部署策略'
    });
    // 非流式下不隐藏未闭合片段
    expect(splitStreamingAskUserQuestion(streamingOpen, false)).toEqual({
      kind: 'none',
      proseText: streamingOpen
    });

    // 流式刚刚吐到 `<agentdock-ask`
    const partialPrefix = '请选一下：\n<agentdock-ask';
    expect(splitStreamingAskUserQuestion(partialPrefix, true)).toEqual({
      kind: 'pending',
      proseText: '请选一下：'
    });

    // 未闭合的 ```xml 代码块内不触发 pending
    const streamingCodeFence = '看这个示例：\n```xml\n<agentdock-ask-user-question id="demo">\n  <question>';
    expect(splitStreamingAskUserQuestion(streamingCodeFence, true)).toEqual({
      kind: 'none',
      proseText: streamingCodeFence
    });

    // 普通 HTML `<a` 或 `<article` 不触发 pending
    expect(splitStreamingAskUserQuestion('参考 <article', true).kind).toBe('none');
  });

  it('masks fenced blocks while preserving exact string length and newlines', () => {
    const src = 'a\n```xml\n<tag>\n```\nb';
    const masked = maskProtectedMarkdown(src);
    expect(masked.length).toBe(src.length);
    expect(masked.split('\n').length).toBe(src.split('\n').length);
    expect(masked).not.toContain('<tag>');
    expect(masked.startsWith('a\n')).toBe(true);
    expect(masked.endsWith('\nb')).toBe(true);
  });

  it('serializes, parses, and formats structured answer payloads cleanly', () => {
    const payload = {
      version: 1 as const,
      questionId: 'db_choice',
      title: '选择存储方案',
      source: 'lark' as const,
      answeredBy: '暮雪离歌',
      answeredAt: '2026-11-27T05:30:00.000Z',
      answers: [
        {
          questionId: 'q_db',
          prompt: '你希望使用哪种持久化后端？',
          selectedValues: ['sqlite'],
          selectedLabels: ['SQLite'],
          otherText: '开启 WAL 模式'
        }
      ]
    };

    const raw = serializeAskUserQuestionAnswer(payload);
    expect(parseAskUserQuestionAnswer(raw)).toEqual(payload);
    expect(parseAskUserQuestionAnswer('普通消息')).toBeNull();

    const forAgent = formatAskUserQuestionAnswerForAgent(payload);
    expect(forAgent).toContain('选择存储方案');
    expect(forAgent).toContain('飞书 · 暮雪离歌');
    expect(forAgent).toContain('你希望使用哪种持久化后端？');
    expect(forAgent).toContain('SQLite (sqlite)');
    expect(forAgent).toContain('自定义补充：开启 WAL 模式');

    expect(summarizeAskUserQuestionAnswer(payload)).toContain('SQLite');
    expect(extractAskUserQuestionAnswerSearchText(payload)).toContain('飞书');
    const guidance = buildAskUserQuestionPromptGuidance();
    expect(guidance).toContain(`<${ASK_USER_QUESTION_XML_TAG}`);
    expect(guidance).toContain('</prompt>');
    expect(guidance).toContain('不要用 HTML 的 </p>');
  });

  it('supports source="assistant" with responderName and responderSessionId', () => {
    const payload = {
      version: 1 as const,
      questionId: 'db_choice_cat',
      title: '选择存储方案',
      source: 'assistant' as const,
      answeredBy: '小A同学',
      responderName: '小A同学',
      responderSessionId: 'ses_main',
      answeredAt: '2026-11-28T02:10:00.000Z',
      answers: [
        {
          questionId: 'q1',
          prompt: '希望采用哪种持久化方案？',
          selectedValues: ['sqlite'],
          selectedLabels: ['SQLite'],
          otherText: '单机轻量零运维，开启 WAL 即可'
        }
      ]
    };

    const raw = serializeAskUserQuestionAnswer(payload);
    expect(parseAskUserQuestionAnswer(raw)).toEqual(payload);

    const forAgent = formatAskUserQuestionAnswerForAgent(payload);
    expect(forAgent).toContain('主会话小猫（小A同学）已代用户回答你刚才的询问「选择存储方案」');
    expect(forAgent).toContain('小猫代答 · 小A同学');
    expect(forAgent).toContain('SQLite (sqlite)');
    expect(forAgent).toContain('单机轻量零运维');
    expect(forAgent).toContain('请基于以上主会话代答的明确结论继续执行下一步');

    expect(summarizeAskUserQuestionAnswer(payload)).toContain('小猫已代答「选择存储方案」');
    const searchText = extractAskUserQuestionAnswerSearchText(payload);
    expect(searchText).toContain('小猫代答');
    expect(searchText).toContain('小A同学代答');
  });

  it('resolves session-level askUserQuestionEnabled override over global default consistently', () => {
    expect(resolveAskUserQuestionEnabled(undefined, true)).toBe(true);
    expect(resolveAskUserQuestionEnabled(null, true)).toBe(true);
    expect(resolveAskUserQuestionEnabled(undefined, false)).toBe(false);
    expect(resolveAskUserQuestionEnabled(null, false)).toBe(false);
    expect(resolveAskUserQuestionEnabled(false, true)).toBe(false);
    expect(resolveAskUserQuestionEnabled(true, false)).toBe(true);
    expect(resolveAskUserQuestionEnabled(undefined)).toBe(true);
  });

  it('reproduces 2026-11-28 20:05 CST rich_text_upgrade_plan JSON-in-XML payload and other post-compaction JSON/XML variants', () => {
    const richTextReply = `我仔细看了这张参考图，里面的富文本渲染效果确实非常精致！请你拍板两个细节：

<agentdock-ask-user-question>
{
  "id": "rich_text_upgrade_plan",
  "title": "原生富文本渲染升级范围确认",
  "description": "确认一下你想把图里哪些能力做到 AgentDock 里（全部完美适配 20 套亮/暗主题、中英双语、飞书降级可读与 390px 移动端）：",
  "questions": [
    {
      "id": "scope",
      "question": "这次落地范围选哪一档？",
      "options": [
        { "value": "full_rich_text_plus_prompt", "label": "全套原生富文本渲染 + 教 Agent 会主动输出（推荐）", "description": "一次做齐：无框 KPI 指标条、步进时间轴、5 级无框 Callout、荧光高亮/kbd 按键/精致任务清单、紧凑表格（复制/MD切换）、Mermaid 流程图与全屏 Lightbox，并同步接入输出语法提示（飞书同步自动优雅降级）" },
        { "value": "render_only", "label": "只做前端全套富文本渲染器，不改 Agent 提示词", "description": "完整升级 Markdown/富文本前端渲染能力（含上述全部组件与 Lightbox），保持现有 Agent prompt 零 Token 增量" },
        { "value": "rich_text_plus_ipad_chrome", "label": "全套富文本 + 图里的顶部任务胶囊条/底部实时进度条一起评估", "description": "先做全套富文本，同时把图里的顶部运行任务胶囊条与底部实时子任务折叠条纳入后续 UI 规划" }
      ]
    },
    {
      "id": "release_order",
      "question": "跟本地刚验收好的飞书卡片「🕊️ 飞书发起」怎么安排发版？",
      "options": [
        { "value": "ship_0331_first", "label": "先发 0.3.31 上线飞书卡片来源 Tag，再干净基线开工富文本（推荐）", "description": "把已经 246/246 全绿验收完的飞书全来源 Tag 先切 0.3.31 上线，避免大改动堆叠在一个版本里" },
        { "value": "bundle_together", "label": "不急发 0.3.31，直接接着做完富文本再合并发一版", "description": "在当前工作区直接启动富文本任务，做完验收后和飞书卡片来源 Tag 一起发版" }
      ]
    }
  ]
}
</agentdock-ask-user-question>`;

    const extracted = extractTrailingAskUserQuestion(richTextReply);
    expect(extracted).not.toBeNull();
    expect(extracted!.proseText).toBe('我仔细看了这张参考图，里面的富文本渲染效果确实非常精致！请你拍板两个细节：');
    expect(extracted!.spec.id).toBe('rich_text_upgrade_plan');
    expect(extracted!.spec.title).toBe('原生富文本渲染升级范围确认');
    expect(extracted!.spec.description).toContain('20 套亮/暗主题');
    expect(extracted!.spec.questions).toHaveLength(2);
    expect(extracted!.spec.questions[0]).toMatchObject({
      id: 'scope',
      prompt: '这次落地范围选哪一档？',
      multi: false,
      allowOther: true
    });
    expect(extracted!.spec.questions[0]!.options).toHaveLength(3);
    expect(extracted!.spec.questions[0]!.options[0]).toMatchObject({
      value: 'full_rich_text_plus_prompt',
      label: '全套原生富文本渲染 + 教 Agent 会主动输出（推荐）'
    });
    expect(extracted!.spec.questions[1]).toMatchObject({
      id: 'release_order',
      prompt: '跟本地刚验收好的飞书卡片「🕊️ 飞书发起」怎么安排发版？',
      multi: false,
      allowOther: true
    });
    expect(extracted!.spec.questions[1]!.options).toHaveLength(2);

    // 流式输出 JSON-in-XML 时能提前提取 partialTitle 并隐藏原始 JSON
    const streamingJson = `请拍板：\n\n<agentdock-ask-user-question>\n{\n  "id": "rich_text_upgrade_plan",\n  "title": "原生富文本渲染升级范围确认",\n  "questions": [`;
    expect(splitStreamingAskUserQuestion(streamingJson, true)).toEqual({
      kind: 'pending',
      proseText: '请拍板：',
      partialTitle: '原生富文本渲染升级范围确认'
    });

    // 支持外包 ```json 围栏或 CDATA、多选与单题平铺 JSON、字符串选项以及自闭合 <option label="..."/>
    const fencedJsonInsideTag = `请确认：\n<agentdock-ask-user-question id="outer_id">\n\`\`\`json\n{\n  "title": "能力选择",\n  "questions": [\n    {\n      "id": "mods",\n      "question": "需要哪些模块？",\n      "multiSelect": true,\n      "allow_other": false,\n      "options": ["Mermaid", { "key": "katex", "text": "LaTeX 公式", "recommended": true }]\n    }\n  ]\n}\n\`\`\`\n</agentdock-ask-user-question>`;
    const parsedFenced = extractTrailingAskUserQuestion(fencedJsonInsideTag);
    expect(parsedFenced?.spec).toMatchObject({
      id: 'outer_id',
      title: '能力选择',
      questions: [{
        id: 'mods',
        prompt: '需要哪些模块？',
        multi: true,
        allowOther: false,
        options: [
          { value: 'Mermaid', label: 'Mermaid' },
          { value: 'katex', label: 'LaTeX 公式', recommended: true }
        ]
      }]
    });

    const selfClosingOptXml = `<agentdock-ask-user-question id="sc_1" title="快捷选">\n  <question id="q1" prompt="选一个？">\n    <option value="a" label="选项 A" recommended="true" />\n    <option value="b" label="选项 B" />\n  </question>\n</agentdock-ask-user-question>`;
    expect(extractTrailingAskUserQuestion(selfClosingOptXml)?.spec.questions[0]?.options).toEqual([
      { value: 'a', label: '选项 A', recommended: true },
      { value: 'b', label: '选项 B' }
    ]);

    // 代码块内或正文中间的 JSON-in-XML 仍严格忽略，绝不误触
    const fencedCodeExample = `示例：\n\`\`\`xml\n<agentdock-ask-user-question>\n{"id":"fake","questions":[{"id":"q1","question":"Q","options":["A"]}]}\n</agentdock-ask-user-question>\n\`\`\``;
    expect(extractTrailingAskUserQuestion(fencedCodeExample)).toBeNull();
    const midProseJson = `<agentdock-ask-user-question>\n{"id":"mid","questions":[{"id":"q1","question":"Q","options":["A"]}]}\n</agentdock-ask-user-question>\n\n后续说明`;
    expect(extractTrailingAskUserQuestion(midProseJson)).toBeNull();
  });

  it('validates, serializes, and summarizes skipped AskUserQuestion payloads while still rejecting empty non-skipped answers', () => {
    const skippedPayload = {
      version: 1 as const,
      questionId: 'skip_q1',
      title: '发布策略确认',
      status: 'skipped' as const,
      skipped: true,
      source: 'web' as const,
      answeredAt: '2026-12-01T07:00:00.000Z',
      answers: []
    };
    const serialized = serializeAskUserQuestionAnswer(skippedPayload);
    const parsed = parseAskUserQuestionAnswer(serialized);
    expect(parsed).toEqual(skippedPayload);
    expect(isAskUserQuestionSkipped(parsed)).toBe(true);
    expect(summarizeAskUserQuestionAnswer(skippedPayload)).toBe('已跳过「发布策略确认」');
    expect(extractAskUserQuestionAnswerSearchText(skippedPayload)).toContain('已跳过');
    expect(extractAskUserQuestionAnswerSearchText(skippedPayload)).toContain('Skipped');

    // 非跳过记录依然严格要求至少 1 条答案
    const invalidEmpty = JSON.stringify({
      version: 1,
      questionId: 'empty_q',
      source: 'web',
      answeredAt: '2026-12-01T07:00:00.000Z',
      answers: []
    });
    expect(parseAskUserQuestionAnswer(invalidEmpty)).toBeNull();

    // 矛盾状态（status=answered 且 skipped=true）被拒绝
    const contradictory = JSON.stringify({
      version: 1,
      questionId: 'bad_q',
      status: 'answered',
      skipped: true,
      source: 'web',
      answeredAt: '2026-12-01T07:00:00.000Z',
      answers: []
    });
    expect(parseAskUserQuestionAnswer(contradictory)).toBeNull();
  });

  it('tolerates trailing leaked model control tokens (e.g. <ctrl46>, <|...|>) and zero-width chars without swallowing prose', () => {
    const issue110Repro = `请确认本轮测试目标：

<agentdock-ask-user-question id="full_tom_qa_mac_target" title="确认完整 tom-qa 实测目标"> <question id="target_choice" multi="false" allow-other="true"> <prompt>准备好后，希望用哪种方式跑这轮完整的 \`tom-qa\` Mac mini 实测？</prompt> <option value="new_tom_ai_full_qa" recommended="true" description="标准 tom-qa 任务">新建 tom-ai 任务跑完整 tom-qa 流程</option> <option value="other_kb_project" description="其他 KB 项目">换另一个有 KB 的项目来测</option> <option value="hold_for_now" description="先不建新任务">先不跑，我准备好了再叫你</option> </question> </agentdock-ask-user-question><ctrl46>`;

    const extracted = extractTrailingAskUserQuestion(issue110Repro);
    expect(extracted).not.toBeNull();
    expect(extracted!.proseText).toBe('请确认本轮测试目标：');
    expect(extracted!.spec.id).toBe('full_tom_qa_mac_target');
    expect(extracted!.spec.questions[0]?.options).toHaveLength(3);
    expect(extracted!.rawXml.endsWith('</agentdock-ask-user-question>')).toBe(true);
    expect(extracted!.rawXml).not.toContain('<ctrl46>');

    for (const streaming of [true, false]) {
      const split = splitStreamingAskUserQuestion(issue110Repro, streaming);
      expect(split.kind).toBe('complete');
      if (split.kind === 'complete') {
        expect(split.proseText).toBe('请确认本轮测试目标：');
        expect(split.spec.id).toBe('full_tom_qa_mac_target');
        expect(split.rawXml).not.toContain('<ctrl46>');
      }
    }

    // 多个控制 token、pipe 分隔特殊 token、零宽字符与混合空白
    const mixedSuffixes = [
      '<ctrl46><ctrl0>',
      '  \u200B<ctrl46>\uFEFF\n\u200D ',
      '<|endoftext|>',
      '\u200C<|im_end|> <｜end▁of▁sentence｜>\n'
    ];
    for (const suffix of mixedSuffixes) {
      const sample = `<agentdock-ask-user-question id="q_ctrl"><question id="q1"><prompt>选一个</prompt><option value="a">A</option></question></agentdock-ask-user-question>${suffix}`;
      const parsed = extractTrailingAskUserQuestion(sample);
      expect(parsed?.spec.id).toBe('q_ctrl');
      expect(parsed?.rawXml.endsWith('</agentdock-ask-user-question>')).toBe(true);
    }

    // 边界：闭合标签后若仍有正文或常规 HTML 标签，仍严格拒绝（不误吞正文）
    const withTrailingProse = `<agentdock-ask-user-question id="mid"><question id="q1"><prompt>P</prompt><option value="a">A</option></question></agentdock-ask-user-question><ctrl46>\n补充说明文本`;
    expect(extractTrailingAskUserQuestion(withTrailingProse)).toBeNull();
    expect(splitStreamingAskUserQuestion(withTrailingProse, false).kind).toBe('none');

    const withTrailingHtml = `<agentdock-ask-user-question id="mid"><question id="q1"><prompt>P</prompt><option value="a">A</option></question></agentdock-ask-user-question></div>`;
    expect(extractTrailingAskUserQuestion(withTrailingHtml)).toBeNull();

    const withNonNumericCtrl = `<agentdock-ask-user-question id="mid"><question id="q1"><prompt>P</prompt><option value="a">A</option></question></agentdock-ask-user-question><ctrl>`;
    expect(extractTrailingAskUserQuestion(withNonNumericCtrl)).toBeNull();

    // 边界：围栏代码块内的示例 XML 后紧跟控制 token 仍严格忽略
    const fencedWithCtrl = `\`\`\`xml\n<agentdock-ask-user-question id="demo"><question id="q1"><prompt>P</prompt><option value="a">A</option></question></agentdock-ask-user-question>\n\`\`\`<ctrl46>`;
    expect(extractTrailingAskUserQuestion(fencedWithCtrl)).toBeNull();

    // 边界：畸形 XML（缺少 prompt 或 allow-other="false" 且无选项）即使带 <ctrl46> 仍返回 null
    const missingPromptWithCtrl = `<agentdock-ask-user-question id="bad"><question id="q1"><option value="a">A</option></question></agentdock-ask-user-question><ctrl46>`;
    expect(extractTrailingAskUserQuestion(missingPromptWithCtrl)).toBeNull();
    const noOptionsNoOtherWithCtrl = `<agentdock-ask-user-question id="bad"><question id="q1" allow-other="false"><prompt>只有问题没选项</prompt></question></agentdock-ask-user-question><ctrl46>`;
    expect(extractTrailingAskUserQuestion(noOptionsNoOtherWithCtrl)).toBeNull();
  });

  it('enhances default guidance while preserving restraint, supports opt-in strict mode, and keeps blocks blank-line-free for title stripping', () => {
    const defaultGuidance = buildAskUserQuestionPromptGuidance();
    expect(defaultGuidance).toBe(buildAskUserQuestionPromptGuidance({ mode: 'default' }));
    expect(defaultGuidance).toContain('[AgentDock 用户询问卡片协议]');
    expect(defaultGuidance).toContain('仅在真正需要用户拍板、多选一、或确认关键偏好/参数才能继续时');
    expect(defaultGuidance).toContain('不在正文中用纯文本重复罗列同一批问题');
    expect(defaultGuidance).toContain('纯闲聊、确定性单句问答、纯只读结论、纯通知或无需用户回复即可继续执行时绝不使用');
    expect(defaultGuidance).toContain('建议每题不超过 8 个 <option>');
    expect(defaultGuidance).toContain('输出该块后必须立即结束当前回合，不要再调用工具或追加正文');
    expect(defaultGuidance).toContain('不要用 HTML 的 </p> 代替 </prompt>');
    expect(defaultGuidance).not.toContain('【强制规则】');
    expect(defaultGuidance).not.toContain('\n\n');

    const strictGuidance = buildAskUserQuestionPromptGuidance({ mode: 'strict' });
    expect(strictGuidance).toContain('[AgentDock 用户询问卡片协议]');
    expect(strictGuidance).toContain('【强制规则】只要本轮需要向用户提问、澄清需求或确认决策，必须在本轮回答的**最末尾**输出一个 `<agentdock-ask-user-question>` XML 块');
    expect(strictGuidance).toContain('需求澄清与信息收集（含用户主动要求「问我几个问题 / 帮我梳理」）');
    expect(strictGuidance).toContain('事项分流与推进范围/深度选择');
    expect(strictGuidance).toContain('方案多选一/技术拍板/关键参数与偏好确认');
    expect(strictGuidance).toContain('推荐每题配 2~5 个快捷选项并开启 allow-other="true" 兼顾自由输入');
    expect(strictGuidance).toContain('正文仅用 1~2 句简短交代已锁定的背景或阶段性结论');
    expect(strictGuidance).toContain('不在正文中用纯文本重复罗列同一批问题');
    expect(strictGuidance).toContain('仅在纯闲聊、确定性单句问答、纯只读结论、纯通知或无需用户回复即可继续执行时不出卡');
    expect(strictGuidance).toContain('建议每题不超过 8 个 <option>');
    expect(strictGuidance).toContain('输出该块后必须立即结束当前回合，不要再调用工具或追加正文');
    expect(strictGuidance).not.toContain('\n\n');

    // 显式 mode 优先于 env 开关；无参调用保持纯函数默认模式不受 process.env 干扰
    expect(buildAskUserQuestionPromptGuidance({
      mode: 'default',
      env: { [ASK_USER_QUESTION_STRICT_ENV_KEY]: 'true' }
    })).toBe(defaultGuidance);
    expect(buildAskUserQuestionPromptGuidance({
      env: { [ASK_USER_QUESTION_STRICT_ENV_KEY]: 'true' }
    })).toBe(strictGuidance);
    expect(buildAskUserQuestionPromptGuidance({
      env: { [ASK_USER_QUESTION_MODE_ENV_KEY]: 'strict' }
    })).toBe(strictGuidance);

    // 确认 default / strict 两版协议头均能被 session-title 干净剥离，不污染会话标题
    expect(summarizeFirstPromptTitle(`${defaultGuidance}\n\n帮我排查新加坡节点延迟`)).toBe('帮我排查新加坡节点延迟');
    expect(summarizeFirstPromptTitle(`${strictGuidance}\n\n帮我梳理这次重构方案`)).toBe('帮我梳理这次重构方案');
  });

  it('resolves AskUserQuestion prompt mode environment switches consistently with explicit precedence and safe defaults', () => {
    expect(DEFAULT_ASK_USER_QUESTION_PROMPT_MODE).toBe('default');
    expect(isAskUserQuestionPromptMode('default')).toBe(true);
    expect(isAskUserQuestionPromptMode('strict')).toBe(true);
    expect(isAskUserQuestionPromptMode('aggressive')).toBe(false);

    expect(parseAskUserQuestionPromptMode('strict')).toBe('strict');
    expect(parseAskUserQuestionPromptMode('  DEFAULT  ')).toBe('default');
    expect(parseAskUserQuestionPromptMode('unknown')).toBeUndefined();
    expect(parseAskUserQuestionPromptMode('')).toBeUndefined();

    for (const truthy of ['true', 'TRUE', '1', 'yes', 'on', '  True ']) {
      expect(parseAskUserQuestionStrictEnvFlag(truthy)).toBe(true);
    }
    for (const falsy of ['false', 'FALSE', '0', 'no', 'off', ' Off ']) {
      expect(parseAskUserQuestionStrictEnvFlag(falsy)).toBe(false);
    }
    expect(parseAskUserQuestionStrictEnvFlag('')).toBeUndefined();
    expect(parseAskUserQuestionStrictEnvFlag('maybe')).toBeUndefined();

    // 默认关闭强引导
    expect(resolveAskUserQuestionPromptModeFromEnv({})).toEqual({
      mode: 'default',
      source: 'default'
    });
    expect(resolveAskUserQuestionPromptMode({})).toBe('default');

    // 主环境变量 AGENTDOCK_ASK_USER_QUESTION_MODE
    expect(resolveAskUserQuestionPromptModeFromEnv({
      [ASK_USER_QUESTION_MODE_ENV_KEY]: 'strict'
    })).toEqual({
      mode: 'strict',
      source: 'env',
      envKey: ASK_USER_QUESTION_MODE_ENV_KEY
    });
    expect(resolveAskUserQuestionPromptModeFromEnv({
      [ASK_USER_QUESTION_MODE_ENV_KEY]: '  DEFAULT '
    })).toEqual({
      mode: 'default',
      source: 'env',
      envKey: ASK_USER_QUESTION_MODE_ENV_KEY
    });

    // 布尔开关别名 AGENTDOCK_ASK_USER_QUESTION_STRICT
    expect(resolveAskUserQuestionPromptModeFromEnv({
      [ASK_USER_QUESTION_STRICT_ENV_KEY]: 'true'
    })).toEqual({
      mode: 'strict',
      source: 'env',
      envKey: ASK_USER_QUESTION_STRICT_ENV_KEY
    });
    expect(resolveAskUserQuestionPromptModeFromEnv({
      [ASK_USER_QUESTION_STRICT_ENV_KEY]: '1'
    })).toEqual({
      mode: 'strict',
      source: 'env',
      envKey: ASK_USER_QUESTION_STRICT_ENV_KEY
    });
    expect(resolveAskUserQuestionPromptModeFromEnv({
      [ASK_USER_QUESTION_STRICT_ENV_KEY]: 'false'
    })).toEqual({
      mode: 'default',
      source: 'env',
      envKey: ASK_USER_QUESTION_STRICT_ENV_KEY
    });

    // 优先级：显式合法 MODE 覆盖 STRICT；MODE 为空或非法时回落到 STRICT；全部非法时安全回落 default
    expect(resolveAskUserQuestionPromptModeFromEnv({
      [ASK_USER_QUESTION_MODE_ENV_KEY]: 'default',
      [ASK_USER_QUESTION_STRICT_ENV_KEY]: 'true'
    })).toEqual({
      mode: 'default',
      source: 'env',
      envKey: ASK_USER_QUESTION_MODE_ENV_KEY
    });
    expect(resolveAskUserQuestionPromptModeFromEnv({
      [ASK_USER_QUESTION_MODE_ENV_KEY]: 'strict',
      [ASK_USER_QUESTION_STRICT_ENV_KEY]: 'false'
    })).toEqual({
      mode: 'strict',
      source: 'env',
      envKey: ASK_USER_QUESTION_MODE_ENV_KEY
    });
    expect(resolveAskUserQuestionPromptModeFromEnv({
      [ASK_USER_QUESTION_MODE_ENV_KEY]: '   ',
      [ASK_USER_QUESTION_STRICT_ENV_KEY]: 'yes'
    })).toEqual({
      mode: 'strict',
      source: 'env',
      envKey: ASK_USER_QUESTION_STRICT_ENV_KEY
    });
    expect(resolveAskUserQuestionPromptModeFromEnv({
      [ASK_USER_QUESTION_MODE_ENV_KEY]: 'invalid',
      [ASK_USER_QUESTION_STRICT_ENV_KEY]: 'invalid'
    })).toEqual({
      mode: 'default',
      source: 'default'
    });

    // 无参读取当前进程 process.env，传入显式 {} 不受进程 env 污染
    const prevMode = process.env[ASK_USER_QUESTION_MODE_ENV_KEY];
    const prevStrict = process.env[ASK_USER_QUESTION_STRICT_ENV_KEY];
    try {
      delete process.env[ASK_USER_QUESTION_MODE_ENV_KEY];
      process.env[ASK_USER_QUESTION_STRICT_ENV_KEY] = 'true';
      expect(resolveAskUserQuestionPromptMode()).toBe('strict');
      expect(resolveAskUserQuestionPromptMode({})).toBe('default');
      // buildAskUserQuestionPromptGuidance() 无参仍保持纯函数返回 default
      expect(buildAskUserQuestionPromptGuidance()).not.toContain('【强制规则】');
    } finally {
      if (prevMode === undefined) delete process.env[ASK_USER_QUESTION_MODE_ENV_KEY];
      else process.env[ASK_USER_QUESTION_MODE_ENV_KEY] = prevMode;
      if (prevStrict === undefined) delete process.env[ASK_USER_QUESTION_STRICT_ENV_KEY];
      else process.env[ASK_USER_QUESTION_STRICT_ENV_KEY] = prevStrict;
    }
  });

  it('keeps parser lenient when a question exceeds the 8-option soft guidance limit', () => {
    const tenOptionsXml = Array.from({ length: 10 }, (_, idx) => (
      `    <option value="opt_${idx + 1}">选项 ${idx + 1}</option>`
    )).join('\n');
    const reply = `请从以下候选中选一个：\n\n<agentdock-ask-user-question id="many_opts" title="多候选选择">\n  <question id="q1" multi="false" allow-other="true">\n    <prompt>选择目标区域</prompt>\n${tenOptionsXml}\n  </question>\n</agentdock-ask-user-question>`;
    const extracted = extractTrailingAskUserQuestion(reply);
    expect(extracted).not.toBeNull();
    expect(extracted!.spec.questions[0]!.options).toHaveLength(10);
    expect(extracted!.spec.questions[0]!.options[9]).toEqual({ value: 'opt_10', label: '选项 10' });
  });
});
