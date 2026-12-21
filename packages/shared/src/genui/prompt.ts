export const GENUI_PROTOCOL_EXAMPLE = [
  '```openui',
  '$qps = 2000',
  'root = Stack([hdr, ctrl, kpis, tabs], "column", "md")',
  'hdr = Header("新加坡节点部署方案对比", "拖动 QPS 滑块实时估算月费")',
  'ctrl = Slider("预估峰值 QPS", $qps, 500, 10000, 500, "req/s")',
  'kpis = MetricGrid([',
  '  Metric("方案 A 月估", "$" + @Round($qps * 0.18), "ECS 独享", "neutral"),',
  '  Metric("方案 B 月估", "$" + @Round($qps * 0.11), "-39% 成本", "positive"),',
  '  Metric("P99 延迟", "18ms", "SG 本地机房", "info")',
  '])',
  'tabs = Tabs([Tab("架构对比", cmp_tbl), Tab("成本曲线", cost_chart)])',
  'cmp_tbl = DataTable(["维度", "方案 A", "方案 B"], [["冷启动", "0ms", "~120ms"], ["弹性扩容", "分钟级", "秒级"]])',
  'cost_chart = LineChart(["1k", "3k", "5k", "10k"], [Series("方案 A", [180, 540, 900, 1800]), Series("方案 B", [110, 330, 550, 1100])], "月度成本估算", true)',
  '```'
].join('\n');

/**
 * L1 ultra-lean progressive disclosure index (~140 tokens).
 * Injected ONLY when `builtin:gen-ui` is enabled (0 tokens when disabled).
 */
export function buildGenUiL1Prompt(): string {
  return `[AgentDock 生成式交互视图（GenUI）索引]
当前会话已开启 \`\`\`openui（亦兼容 \`\`\`a2ui），**仅支持 Web / 桌面端交互渲染，飞书通道不支持**。仅在多方案对比、交互图表、参数模拟估算、多 Tab/过滤看板等纯文字难以表达的场景下克制使用；日常问答或面向飞书回复请保持标准 Markdown，勿复述本指引。
- 语法：每行 \`id = Component(args...)\`，以 \`root = Stack([...])\` 为入口；本地交互状态用 \`$var = 初始值\` + \`Slider\`/\`Toggle\`/\`SegmentedControl\`（0 轮次本地计算）；\`ActionButton\` 仅用于本地重置或发送透明明文跟进问题。
- 完整 22 组件签名与范例：按需运行 \`agent-dock genui guide\`（轻量模型用 \`--compact\`）。
- 安全红线：高风险操作确认与多选拍板**必须继续使用** \`<agentdock-confirm-action>\` / \`<agentdock-ask-user-question>\`，严禁在 GenUI 中仿造审批卡。`;
}

export function buildGenUiDisabledNotice(): string {
  return '[AgentDock] 生成式交互视图插件（builtin:gen-ui）已关闭，请不要再输出 ```openui 或 ```a2ui 围栏块，使用常规 Markdown 即可。';
}

export function buildGenUiLarkUnsupportedNotice(): string {
  return '[AgentDock 通道提示] 当前回复通道为飞书，飞书端不支持生成式交互视图（GenUI · ```openui / ```a2ui），请直接用标准 Markdown 文本、列表或表格回复，不要输出 ```openui 或 ```a2ui 代码块。';
}

/**
 * L2 concise component cheat sheet served on-demand via `agent-dock genui guide [--compact]`.
 */
export function buildGenUiL2Guide(options: { compact?: boolean } = {}): string {
  if (options.compact) {
    return `# AgentDock GenUI Compact Guide (8 Core Components)

Use a fenced \`\`\`openui block only when structured charts or tables beat plain Markdown.
Rules:
1. One statement per line: \`id = Component(arg1, arg2, ...)\`. Entry statement MUST be \`root = ...\`.
2. Forward references are allowed: declare \`root\` first, then child nodes.
3. Keep views concise (<= 300 nodes, <= 12 depth). Never fake confirmation/approval cards.

Core 8 Components:
- Stack(children, direction?: "column"|"row", gap?: "sm"|"md"|"lg")
- Header(title, subtitle?, badge?)
- Text(content, variant?: "body"|"muted"|"caption"|"code")
- MetricGrid([Metric(label, value, sub?, tone?: "neutral"|"positive"|"negative"|"warning"|"info")])
- DataTable(headers: string[], rows: any[][], title?)  // or DataTable([Col(label, values, type?)])
- Tabs([Tab(label, contentNode)])
- BarChart(categories: string[], [Series(name, values: number[])], title?, stacked?, horizontal?, unit?)
- Callout(title, body?, tone?: "note"|"tip"|"warning"|"caution")

Example:
\`\`\`openui
root = Stack([hdr, kpis, chart], "column", "md")
hdr = Header("Q4 区域吞吐概览", "新加坡集群")
kpis = MetricGrid([Metric("峰值 QPS", "6,400", "+18%", "positive"), Metric("P99 延迟", "19ms", "达标", "info")])
chart = BarChart(["SG-1", "SG-2", "SG-3"], [Series("QPS", [2400, 2100, 1900])], "节点分布", false, false, "req/s")
\`\`\`
`;
  }

  return `# AgentDock GenUI Guide (OpenUI Lang + A2UI v1.0)

Wrap interactive views in \`\`\`openui (preferred, 55%+ fewer tokens) or \`\`\`a2ui (A2UI v1.0 JSONL / Express).
Channel scope: Web & Desktop only — **not supported in Feishu/Lark** (use standard Markdown when replying in Feishu/Lark).

## 4 Syntax Rules
1. Line-oriented assignment: \`id = Component(positionalArgs...)\` with \`root = Stack([...])\` as root.
2. Forward references work naturally during streaming: write \`root\` at the top so the layout streams progressively.
3. Local reactive state (0 LLM turns): declare \`$var = defaultVal\` (or \`var = $state(defaultVal)\`), bind to \`Slider\` / \`Toggle\` / \`SegmentedControl\`, and compute live values with \`+ - * / ? :\` or pure functions (\`@Round\`, \`@Sum\`, \`@Avg\`, \`@Min\`, \`@Max\`, \`@Count\`, \`@Abs\`, \`@Floor\`, \`@Ceil\`, \`@Clamp\`, \`@FormatNumber\`, \`@Percent\`, \`@Sort\`, \`@Filter\`).
4. Actions: \`ActionButton(label, @ToAssistant("plain follow-up prompt"))\` sends a transparent user message only when clicked; \`@Set($var, val)\` and \`@Reset($var)\` run locally. NEVER mimic \`<agentdock-confirm-action>\` or \`<agentdock-ask-user-question>\`.

## Whitelisted Component Catalog (22 Components)
Layout:
- Stack(children, direction?: "column"|"row", gap?: "xs"|"sm"|"md"|"lg", align?)
- Grid(children, columns?: 1|2|3|4, gap?: "sm"|"md"|"lg")
- Card(children, title?, subtitle?, variant?: "flat"|"subtle"|"outlined")
- Tabs([Tab(label, contentNode, badge?)], defaultIndex?)
- Accordion([AccordionItem(title, contentNode, defaultOpen?, summary?)], allowMultiple?)
- Divider(label?)

Info & Comparison:
- Header(title, subtitle?, badge?)
- Text(content, variant?: "body"|"muted"|"caption"|"code"|"lead")
- Badge(label, tone?: "neutral"|"positive"|"negative"|"warning"|"info")
- MetricGrid([Metric(label, value, sub?, tone?)], columns?)
- KeyValueList([KeyValue(key, value, hint?)], title?)
- Callout(title, body?, tone?: "note"|"tip"|"important"|"warning"|"caution")

Data & Lazy Charts (0 KB when unused):
- DataTable(headers: string[], rows: any[][], title?, searchable?: boolean) // also supports [Col(label, values, type?)]
- BarChart(categories, [Series(name, values)], title?, stacked?, horizontal?, unit?)
- LineChart(categories, [Series(name, values)], title?, area?, smooth?, unit?)
- PieChart(labels, values, title?, donut?, unit?)
- ComboChart(categories, [Series(name, values, "bar"|"line")], title?, unit?)
- Sparkline(values, label?, tone?, unit?)

Local Interactive Controls & Follow-up:
- Slider(label, $stateVar, min?, max?, step?, unit?)
- Toggle(label, $stateVar, description?)
- SegmentedControl(label, $stateVar, options: string[])
- ActionButton(label, @ToAssistant("...") | @Set($var, val) | @Reset($var), variant?: "default"|"primary"|"subtle", hint?)

## Worked Example
${GENUI_PROTOCOL_EXAMPLE}
`;
}
