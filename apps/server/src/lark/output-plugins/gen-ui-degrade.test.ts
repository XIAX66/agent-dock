import { describe, expect, it } from 'vitest';
import { BUILTIN_GEN_UI_PLUGIN_ID } from '@agent-dock/agent-dock-shared';
import { OutputPluginService } from '../../output-plugins/service.js';
import { degradeMarkdownForLark } from './gen-ui-degrade.js';

function createMemoryConfig() {
  const store = new Map<string, string>();
  return {
    async get(key: string) { return store.get(key); },
    async set(key: string, value: string) { store.set(key, value); }
  };
}

describe('Lark GenUI degradation & OutputPluginService integration', () => {
  it('gracefully degrades mixed openui, a2ui, metrics, and normal code blocks for Lark with idempotency', () => {
    const markdown = [
      '这是部署评估报告：',
      '',
      '```openui',
      '$qps = 3000',
      'root = Stack([hdr, kpis, tbl, chart])',
      'hdr = Header("狮城节点容量评估", "Q4 压测结论")',
      'kpis = MetricGrid([Metric("月估成本", "$" + @Round($qps * 0.1), "-25%", "positive")])',
      'tbl = DataTable(["集群", "延迟"], [["SG-1", "14ms"], ["SG-2", "18ms"]])',
      'chart = BarChart(["SG-1", "SG-2"], [Series("QPS", [1600, 1400])], "吞吐分布", false, false, "req/s")',
      '```',
      '',
      '```a2ui',
      '{"version":"1.0","createSurface":{"surfaceId":"s1","dataModel":{"status":"ready"},"components":[{"id":"root","component":"Column","children":{"explicitList":["t1"]}},{"id":"t1","component":"Text","text":{"@path":"/status"}}]}}',
      '```',
      '',
      '```metrics',
      '覆盖率: 98% | +3%',
      '```',
      '',
      '```bash',
      'echo "keep bash verbatim"',
      '```'
    ].join('\n');

    const degraded = degradeMarkdownForLark(markdown, 'zh-CN');
    expect(degraded).toContain('**狮城节点容量评估**');
    expect(degraded).toContain('$300');
    expect(degraded).toContain('| 集群 | 延迟 |');
    expect(degraded).toContain('📊 **吞吐分布**');
    expect(degraded).toContain('飞书通道暂不支持 GenUI 交互渲染，已降级为文本摘要，可在 Web / 桌面端查看完整交互');
    expect(degraded).toContain('ready');
    expect(degraded).toContain('- **覆盖率**：**98%**（+3%）');
    expect(degraded).toContain('echo "keep bash verbatim"');
    expect(degraded).not.toContain('```openui');
    expect(degraded).not.toContain('```a2ui');
    expect(degraded).not.toContain('createSurface');
    expect(degraded).not.toContain('MetricGrid(');

    // Strictly idempotent
    expect(degradeMarkdownForLark(degraded, 'zh-CN')).toBe(degraded);

    // English locale emits clean English notice with zero CJK leakage
    const enMarkdown = [
      'Capacity report:',
      '',
      '```openui',
      'root = Stack([hdr])',
      'hdr = Header("SG Cluster Overview", "Q4 Load Test")',
      '```'
    ].join('\n');
    const degradedEn = degradeMarkdownForLark(enMarkdown, 'en-US');
    expect(degradedEn).toContain('**SG Cluster Overview**');
    expect(degradedEn).toContain('GenUI interactive views are not supported in Feishu/Lark');
    expect(/[\u4e00-\u9fff]/.test(degradedEn)).toBe(false);
    expect(degradeMarkdownForLark(degradedEn, 'en-US')).toBe(degradedEn);
  });

  it('keeps builtin:gen-ui at 0 tokens by default, injects lean L1 prompt when enabled, and sends disabledNotice when turned off', async () => {
    const config = createMemoryConfig();
    const service = new OutputPluginService({ config, disableLocalPlugins: true });

    const baseSession = {
      id: 'sess-genui-1',
      source: 'web',
      askUserQuestionEnabled: false,
      outputPlugins: {
        'builtin:ask-user-question': false,
        'builtin:confirm-action': false
      }
    };

    // 1. Off by default -> zero tokens injected
    const offPrompt = await service.promptForSession(baseSession, '你好');
    expect(offPrompt).toBe('你好');

    // 2. Enabled on session -> injects lean L1 index once
    const enabledSession = {
      ...baseSession,
      outputPlugins: {
        ...baseSession.outputPlugins,
        [BUILTIN_GEN_UI_PLUGIN_ID]: true
      }
    };
    const firstEnabled = await service.promptForSession(enabledSession, '对比新加坡节点方案');
    expect(firstEnabled).toContain('agent-dock genui guide');
    expect(firstEnabled).toContain('<agentdock-confirm-action>');
    expect(firstEnabled.endsWith('对比新加坡节点方案')).toBe(true);

    // Second turn does NOT re-inject L1 prompt
    const secondEnabled = await service.promptForSession(enabledSession, '继续分析');
    expect(secondEnabled).toBe('继续分析');

    // 3. Turned off mid-session -> one-time disabledNotice
    const turnedOff = await service.promptForSession(baseSession, '回到普通模式');
    expect(turnedOff).toContain('builtin:gen-ui');
    expect(turnedOff).toContain('已关闭');
  });

  it('never injects GenUI syntax on pure Lark sessions and emits a one-time channel guardrail when a cross-channel Web session switches to Lark', async () => {
    const config = createMemoryConfig();
    let activeChannel: 'web' | 'lark' | undefined;
    const service = new OutputPluginService({
      config,
      disableLocalPlugins: true,
      resolveTurnChannel: () => activeChannel
    });

    // 1) Pure Lark session (`source: 'lark'`) with GenUI explicitly enabled -> 0 GenUI syntax tokens in initialSystemPrompt & promptForSession
    const larkSession = {
      id: 'sess-lark-only',
      source: 'lark',
      askUserQuestionEnabled: false,
      outputPlugins: {
        'builtin:ask-user-question': false,
        'builtin:confirm-action': false,
        [BUILTIN_GEN_UI_PLUGIN_ID]: true
      }
    };
    expect(await service.initialSystemPromptForSession(larkSession)).toBeUndefined();
    expect(await service.promptForSession(larkSession, '帮我看看飞书群里的配置')).toBe('帮我看看飞书群里的配置');

    // 2) Cross-channel Web+Lark session with GenUI enabled:
    //    Web turn injects L1 guide -> Lark turn emits one-time channel guardrail (no GenUI syntax!) ->
    //    subsequent Lark turn stays silent -> returning to Web seamlessly re-injects L1 guide.
    const crossSession = {
      id: 'sess-cross-channel',
      source: 'web',
      askUserQuestionEnabled: false,
      outputPlugins: {
        'builtin:ask-user-question': false,
        'builtin:confirm-action': false,
        [BUILTIN_GEN_UI_PLUGIN_ID]: true
      }
    };

    activeChannel = 'web';
    const webTurn1 = await service.promptForSession(crossSession, '在网页端画个新加坡节点对比图');
    expect(webTurn1).toContain('[AgentDock 生成式交互视图（GenUI）索引]');
    expect(webTurn1).toContain('飞书通道不支持');

    activeChannel = 'lark';
    const larkTurn2 = await service.promptForSession(crossSession, '飞书群里追问一下结果');
    expect(larkTurn2).toContain('[AgentDock 通道提示]');
    expect(larkTurn2).toContain('飞书端不支持生成式交互视图');
    expect(larkTurn2).not.toContain('agent-dock genui guide');
    expect(larkTurn2.endsWith('飞书群里追问一下结果')).toBe(true);

    // Second consecutive Lark turn does NOT repeat the guardrail
    const larkTurn3 = await service.promptForSession(crossSession, '继续在飞书聊');
    expect(larkTurn3).toBe('继续在飞书聊');

    // Returning to Web re-injects the L1 GenUI index
    activeChannel = 'web';
    const webTurn4 = await service.promptForSession(crossSession, '回到网页端看图');
    expect(webTurn4).toContain('[AgentDock 生成式交互视图（GenUI）索引]');
  });
});
