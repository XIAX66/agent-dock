import { describe, expect, it } from 'vitest';
import {
  buildGenUiDisabledNotice,
  buildGenUiL1Prompt,
  buildGenUiL2Guide,
  buildGenUiLarkUnsupportedNotice,
  createAgentDockA2UIClient,
  degradeGenUiBlocksInMarkdown,
  degradeGenUiSourceToLark,
  GENUI_MAX_DEPTH,
  GENUI_MAX_NODES,
  GENUI_MAX_TABLE_ROWS,
  isSafeGenUiHref,
  parseA2UI,
  parseGenUI,
  parseOpenUILang
} from './index.js';
import {
  BUILTIN_GEN_UI_PLUGIN_ID,
  createDefaultOutputPluginRegistry,
  defaultGlobalOutputPluginsConfig,
  genUiOutputPlugin,
  getSessionOutputPluginOverride,
  normalizeOutputPluginId,
  resolveOutputPluginEnabled
} from '../output-plugins/index.js';

const SAMPLE_OPENUI_DASHBOARD = `
qps = $state(2000)
root = Stack([hdr, ctrl, kpis, tabs, act], "column", "md")
hdr = Header("新加坡节点部署方案对比", "基于 2026 Q4 云资源报价估算", "SG")
ctrl = Slider("预估峰值 QPS", qps, 500, 10000, 500, "req/s")
kpis = MetricGrid([
  Metric("方案 A 月估", "$" + round(qps * 0.18), "ECS 独享", "neutral"),
  Metric("方案 B 月估", "$" + round(qps * 0.11), "-39% 成本", "positive"),
  Metric("P99 延迟", "18ms", "SG 本地机房", "info")
])
tabs = Tabs([
  Tab("架构对比", cmp_tbl),
  Tab("成本曲线", cost_chart)
])
cmp_tbl = DataTable(["维度", "方案 A", "方案 B"], [
  ["冷启动", "0ms", "~120ms"],
  ["弹性扩容", "分钟级", "秒级"]
])
cost_chart = LineChart(["1k", "3k", "5k", "10k"], [
  Series("方案 A", [180, 540, 900, 1800]),
  Series("方案 B", [110, 330, 550, 1100])
], "月度成本曲线", true)
act = ActionButton("深入分析方案 B", @ToAssistant("请深入分析方案 B 的冷启动优化方案"), "primary")
`;

describe('GenUI OpenUI Lang (@openuidev/lang-core) adapter', () => {
  it('parses full dashboard with $state preprocessing, reactive metrics, tables, charts, and follow-up action', () => {
    const ir = parseOpenUILang(SAMPLE_OPENUI_DASHBOARD);
    expect(ir.protocol).toBe('openui');
    expect(ir.root?.type).toBe('Stack');
    expect(ir.stateDefaults.$qps).toBe(2000);
    expect(ir.stateValues.$qps).toBe(2000);
    expect(ir.truncated).toBe(false);

    const children = ir.root?.children ?? [];
    expect(children.map(c => c.type)).toEqual(['Header', 'Slider', 'MetricGrid', 'Tabs', 'ActionButton']);

    // Verify computed reactive metrics at default $qps = 2000
    const metricItems = children[2]?.children ?? [];
    expect(metricItems[0]?.props.value).toBe('$360');
    expect(metricItems[1]?.props.value).toBe('$220');

    // Verify Slider preserves reactive $qps stateKey binding
    expect(children[1]?.props.stateKey).toBe('$qps');
    expect(children[1]?.props.value).toBe(2000);

    // Verify ActionButton resolves transparent follow-up message
    expect(children[4]?.props.actions).toEqual([
      { kind: 'follow_up', message: '请深入分析方案 B 的冷启动优化方案' }
    ]);

    // Verify live reactive re-evaluation when user moves Slider to 5000
    const updated = parseOpenUILang(SAMPLE_OPENUI_DASHBOARD, { state: { $qps: 5000 } });
    const updatedMetrics = updated.root?.children?.[2]?.children ?? [];
    expect(updatedMetrics[0]?.props.value).toBe('$900');
    expect(updatedMetrics[1]?.props.value).toBe('$550');
  });

  it('supports incremental streaming with incomplete lines and forward references without crashing', () => {
    const partial = [
      '$qps = 2000',
      'root = Stack([hdr, ctrl, kpis], "column", "md")',
      'hdr = Header("新加坡节点部署", "流式生成中")',
      'ctrl = Slider("峰值 QPS", $qps, 500, 10000, 500'
    ].join('\n');

    const ir = parseOpenUILang(partial, { isStreaming: true });
    expect(ir.partial).toBe(true);
    expect(ir.root?.type).toBe('Stack');
    expect(ir.unresolved).toContain('kpis');
    expect(ir.root?.children?.some(c => c.type === 'Header')).toBe(true);
    expect(ir.root?.children?.some(c => c.placeholder && c.placeholderRef === 'kpis')).toBe(true);
  });

  it('supports OpenUI columnar Table([Col(...)]) syntax and Bar/Pie/Combo/Sparkline/Toggle/Segmented/Accordion', () => {
    const src = `
$region = "SG"
$autoScale = true
root = Stack([seg, tog, tbl, pie, combo, spark, acc], "column", "md")
seg = SegmentedControl("区域", $region, ["SG", "US", "EU"])
tog = Toggle("自动扩缩容", $autoScale, "按 QPS 弹性伸缩")
tbl = Table([Col("地区", ["SG", "US"]), Col("成本", [220, 310], "currency")])
pie = PieChart(["计算", "存储", "网络"], [60, 25, 15], "费用占比", true, "%")
combo = ComboChart(["Q1", "Q2"], [Series("成本", [100, 140], "bar"), Series("增速", [12, 24], "line")], "复合趋势")
spark = Sparkline([12, 18, 15, 22, 28], "延迟趋势", "positive", "ms")
acc = Accordion([AccordionItem("高级说明", Text("所有价格按狮城区域标准计算"))])
`;
    const ir = parseOpenUILang(src);
    expect(ir.root?.type).toBe('Stack');
    const children = ir.root?.children ?? [];
    expect(children.map(c => c.type)).toEqual([
      'SegmentedControl',
      'Toggle',
      'DataTable',
      'PieChart',
      'ComboChart',
      'Sparkline',
      'Accordion'
    ]);
    expect(children[2]?.props.headers).toEqual(['地区', '成本']);
    expect(children[2]?.props.rows).toEqual([
      ['SG', 220],
      ['US', 310]
    ]);
    expect(children[3]?.props.donut).toBe(true);
  });
});

describe('GenUI A2UI (@openuidev/a2ui + Google A2UI v1.0 + A2UI Express) adapter', () => {
  it('parses @openuidev/a2ui v1.0 OpenUI-Lang profile envelopes and RFC 6901 JSON Pointer dataModel patches', () => {
    const jsonl = [
      JSON.stringify({
        version: 'v1.0',
        createSurface: {
          surfaceId: 'sg_cost',
          catalogId: 'agentdock:genui-v2',
          dataModel: { env: { name: 'staging', replicas: 3 } },
          components: [
            'root = Stack([hdr, txt])',
            'hdr = Header("A2UI OpenUI Profile")',
            'txt = Text("Env: " + $env.name + " x" + $env.replicas)'
          ]
        }
      }),
      JSON.stringify({
        version: 'v1.0',
        updateDataModel: {
          surfaceId: 'sg_cost',
          path: '/env/replicas',
          value: 6
        }
      })
    ].join('\n');

    const ir = parseA2UI(jsonl);
    expect(ir.protocol).toBe('a2ui-openui');
    expect(ir.surfaceId).toBe('sg_cost');
    expect(ir.root?.type).toBe('Stack');
    expect(ir.root?.children?.[1]?.props.content).toBe('Env: staging x6');
  });

  it('exercises real createAgentDockA2UIClient() from @openuidev/a2ui cleanly', async () => {
    const client = createAgentDockA2UIClient();
    const res1 = await client.process({
      version: 'v1.0',
      createSurface: {
        surfaceId: 'main',
        catalogId: 'agentdock:genui-v2',
        dataModel: { region: 'Singapore' },
        components: ['root = Stack([title])', 'title = Header("Region: " + $region)']
      }
    });
    expect(res1.ok).toBe(true);
    const snap = client.getSurface('main');
    expect(snap?.surfaceId).toBe('main');
    expect(snap?.dataModel).toEqual({ region: 'Singapore' });
    expect(snap?.parseResult?.root?.typeName).toBe('Stack');
    client.dispose();
  });

  it('parses standard Google A2UI v1.0 JSONL adjacency list with @path bindings & streaming tolerance', () => {
    const jsonl = [
      JSON.stringify({
        version: '1.0',
        createSurface: {
          surfaceId: 'deploy_cmp',
          catalogId: 'https://a2ui.org/specification/v1_0/catalogs/basic/catalog.json',
          dataModel: { env: { selected: 'staging' } },
          components: [
            { id: 'root', component: 'Column', children: { explicitList: ['title', 'envText', 'btn'] } },
            { id: 'title', component: 'Header', text: '灰度方案概览' },
            { id: 'envText', component: 'Text', text: { '@path': '/env/selected' } },
            {
              id: 'btn',
              component: 'Button',
              text: '分析灰度方案',
              action: { name: 'analyze_plan', context: [{ key: 'env', value: { '@path': '/env/selected' } }] }
            }
          ]
        }
      }),
      JSON.stringify({
        version: '1.0',
        updateDataModel: {
          surfaceId: 'deploy_cmp',
          path: '/env/selected',
          value: 'prod-sg'
        }
      }),
      '{"version":"1.0","updateDataModel":' // incomplete streaming tail
    ].join('\n');

    const ir = parseGenUI(jsonl, 'a2ui', { isStreaming: true });
    expect(ir.protocol).toBe('a2ui-v1');
    expect(ir.partial).toBe(true);
    expect(ir.root?.type).toBe('Stack');
    expect(ir.root?.children?.[0]?.props.title).toBe('灰度方案概览');
    expect(ir.root?.children?.[1]?.props.content).toBe('prod-sg');
    expect(ir.root?.children?.[2]?.props.actions).toEqual([
      { kind: 'follow_up', message: '分析灰度方案 (env=prod-sg)', label: '分析灰度方案' }
    ]);
  });

  it('parses Google A2UI Express <a2ui>...</a2ui> compact syntax', () => {
    const express = `<a2ui>
surface("deploy_sg")
$/env/selected = "canary"
root = Column([title, env_text, btn])
title = Header("A2UI Express 视图")
env_text = Text($/env/selected)
btn = Button("生成灰度检查表", action("请为当前环境生成灰度检查表"))
</a2ui>`;
    const ir = parseGenUI(express, 'a2ui');
    expect(ir.protocol).toBe('a2ui-express');
    expect(ir.surfaceId).toBe('deploy_sg');
    expect(ir.root?.type).toBe('Stack');
    expect(ir.root?.children?.[1]?.props.content).toBe('canary');
    expect(ir.root?.children?.[2]?.props.actions).toEqual([
      { kind: 'follow_up', message: '请为当前环境生成灰度检查表' }
    ]);
  });
});

describe('GenUI security, safety limits, and sandbox isolation', () => {
  it('blocks prototype chain traversal (__proto__ / constructor / dynamic index)', () => {
    const attack1 = `
$obj = { safe: "ok" }
root = Stack([t1, t2])
t1 = Text($obj.__proto__)
t2 = Text($obj["con" + "structor"])
`;
    const ir = parseOpenUILang(attack1);
    expect(ir.errors.some(e => /Blocked unsafe property/i.test(e))).toBe(true);
    // Neither node exposes Object.prototype or Function constructor
    expect(String(ir.root?.children?.[0]?.props.content ?? '')).not.toContain('function');
    expect(String(ir.root?.children?.[1]?.props.content ?? '')).not.toContain('function');
  });

  it('blocks forbidden components (RawHtml, Script, Iframe, ConfirmActionCard) and unsafe URLs', () => {
    expect(isSafeGenUiHref('https://example.com/a')).toBe(true);
    expect(isSafeGenUiHref('/api/docs')).toBe(true);
    expect(isSafeGenUiHref('javascript:alert(1)')).toBe(false);
    expect(isSafeGenUiHref('data:text/html,<script>alert(1)</script>')).toBe(false);
    expect(isSafeGenUiHref('//evil.com/x')).toBe(false);

    const malicious = `
root = Stack([bad1, bad2, badBtn])
bad1 = RawHtml("<script>alert(1)</script>")
bad2 = ConfirmActionCard("删除生产库")
badBtn = ActionButton("Click", @OpenUrl("javascript:alert(1)"))
`;
    const ir = parseOpenUILang(malicious);
    const renderedTypes = (ir.root?.children ?? []).map(c => c.type);
    expect(renderedTypes).not.toContain('RawHtml' as never);
    expect(renderedTypes).not.toContain('ConfirmActionCard' as never);
    const btn = ir.root?.children?.find(c => c.type === 'ActionButton');
    expect(btn?.props.actions).toEqual([]);
    expect(ir.errors.length).toBeGreaterThan(0);
  });

  it('enforces max depth, max node count, and table row cap cleanly without crashing', () => {
    // Deep nesting > GENUI_MAX_DEPTH
    const depthLines: string[] = ['root = n0'];
    for (let i = 0; i <= GENUI_MAX_DEPTH + 3; i += 1) {
      depthLines.push(i < GENUI_MAX_DEPTH + 3 ? `n${i} = Stack([n${i + 1}])` : `n${i} = Text("leaf")`);
    }
    const deepIr = parseOpenUILang(depthLines.join('\n'));
    expect(deepIr.truncated).toBe(true);

    // Wide node count > GENUI_MAX_NODES
    const ids = Array.from({ length: GENUI_MAX_NODES + 20 }, (_, i) => `t${i}`);
    const wideLines = [
      `root = Stack([${ids.join(', ')}])`,
      ...ids.map(id => `${id} = Text("${id}")`)
    ];
    const wideIr = parseOpenUILang(wideLines.join('\n'));
    expect(wideIr.truncated).toBe(true);
    expect(wideIr.nodeCount).toBeLessThanOrEqual(GENUI_MAX_NODES);

    // Table > GENUI_MAX_TABLE_ROWS
    const rows = Array.from({ length: GENUI_MAX_TABLE_ROWS + 15 }, (_, i) => `["r${i}", ${i}]`);
    const tblIr = parseOpenUILang(`root = DataTable(["Row", "Val"], [${rows.join(', ')}])`);
    expect(tblIr.truncated).toBe(true);
    expect((tblIr.root?.props.rows as unknown[]).length).toBe(GENUI_MAX_TABLE_ROWS);
  });
});

describe('GenUI Lark graceful degradation', () => {
  it('converts OpenUI & A2UI blocks into readable Lark Markdown without leaking raw DSL and stays idempotent', () => {
    const md = [
      '以下是评估结论：',
      '',
      '```openui',
      SAMPLE_OPENUI_DASHBOARD.trim(),
      '```',
      '',
      '```ts',
      'const keep = "normal code fence";',
      '```'
    ].join('\n');

    const degradedZh = degradeGenUiBlocksInMarkdown(md, 'zh-CN');
    expect(degradedZh).toContain('**新加坡节点部署方案对比**');
    expect(degradedZh).toContain('**方案 B 月估**');
    expect(degradedZh).toContain('$220');
    expect(degradedZh).toContain('📊 **月度成本曲线**');
    expect(degradedZh).toContain('飞书通道暂不支持 GenUI 交互渲染，已降级为文本摘要，可在 Web / 桌面端查看完整交互');
    expect(degradedZh).toContain('const keep = "normal code fence";');
    expect(degradedZh).not.toContain('```openui');
    expect(degradedZh).not.toContain('MetricGrid(');
    expect(degradedZh).not.toContain('$state(');

    // Strictly idempotent
    expect(degradeGenUiBlocksInMarkdown(degradedZh, 'zh-CN')).toBe(degradedZh);

    // Broken DSL never dumps raw syntax to Lark and includes clear en-US notice with zero CJK
    const broken = degradeGenUiSourceToLark('!!! invalid openui {{{', 'openui', 'en-US');
    expect(broken).toContain('Generative UI Summary');
    expect(broken).toContain('not supported in Feishu/Lark');
    expect(broken).not.toContain('{{{');
    expect(/[\u4e00-\u9fff]/.test(broken)).toBe(false);
  });
});

describe('builtin:gen-ui OutputPlugin registration & progressive L1/L2 prompt', () => {
  it('registers builtin:gen-ui disabled by default with Web/Desktop-only channel scope and lean L1/L2 guide', () => {
    const registry = createDefaultOutputPluginRegistry();
    expect(registry.get(BUILTIN_GEN_UI_PLUGIN_ID)).toBe(genUiOutputPlugin);
    expect(genUiOutputPlugin.defaultEnabled).toBe(false);
    expect(genUiOutputPlugin.syntaxKind).toBe('markdown-blocks');
    expect(genUiOutputPlugin.capabilities.web).toBe(true);
    expect(genUiOutputPlugin.capabilities.lark).toBe(false);
    expect(genUiOutputPlugin.supportedChannels).toEqual(['web', 'desktop']);
    expect(genUiOutputPlugin.unsupportedChannels).toEqual(['lark']);
    expect(normalizeOutputPluginId('gen-ui')).toBe(BUILTIN_GEN_UI_PLUGIN_ID);
    expect(defaultGlobalOutputPluginsConfig().plugins[BUILTIN_GEN_UI_PLUGIN_ID]).toBe(false);
    expect(resolveOutputPluginEnabled(BUILTIN_GEN_UI_PLUGIN_ID)).toBe(false);
    expect(resolveOutputPluginEnabled('gen-ui', { sessionOverrides: { 'gen-ui': true } })).toBe(true);
    expect(getSessionOutputPluginOverride(BUILTIN_GEN_UI_PLUGIN_ID, { 'gen-ui': true })).toBe(true);

    const l1 = buildGenUiL1Prompt();
    expect(l1.length).toBeLessThan(700);
    expect(l1).toContain('agent-dock genui guide');
    expect(l1).toContain('飞书通道不支持');
    expect(l1).toContain('<agentdock-confirm-action>');
    expect(l1).toContain('<agentdock-ask-user-question>');

    const l2Full = buildGenUiL2Guide();
    expect(l2Full).toContain('BarChart');
    expect(l2Full).toContain('ActionButton');
    expect(l2Full).toContain('not supported in Feishu/Lark');
    const l2Compact = buildGenUiL2Guide({ compact: true });
    expect(l2Compact.length).toBeLessThan(l2Full.length);
    expect(buildGenUiDisabledNotice()).toContain('builtin:gen-ui');
    expect(buildGenUiLarkUnsupportedNotice()).toContain('飞书端不支持生成式交互视图');
  });
});
