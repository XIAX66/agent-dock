import { callDaemon, requireDaemon } from '../../session-cli.js';
import { formatAgeDurationZh, type WatchRuleWithStats } from './rules.js';
import type { WatchRuleTestResult } from './service.js';

export interface LarkWatchListCliOptions {
  json?: boolean;
  daemonDir?: string;
}

export interface LarkWatchTestCliOptions {
  limit?: string | number;
  withLlm?: boolean;
  json?: boolean;
  daemonDir?: string;
}

export function formatWatchWindowPolicy(contextMessages: number, contextMaxAgeMinutes?: number | null): string {
  const ageText = contextMaxAgeMinutes !== undefined && contextMaxAgeMinutes !== null
    ? `近 ${contextMaxAgeMinutes} 分钟（安静群不足不回退，引用原消息豁免）`
    : '不限时间（旧规则兼容）';
  return `最多 ${contextMessages} 条 / ${ageText}`;
}

export function formatWatchListOutput(rules: readonly WatchRuleWithStats[], llmConfigured?: boolean): string {
  if (!rules.length) {
    return '暂无飞书智能值守规则。可在 Web 设置中心「群消息自动触发 → 智能值守向导」中 3 步创建并试跑启用。\n';
  }
  const lines: string[] = [
    `飞书智能值守规则（共 ${rules.length} 条${llmConfigured === false ? '，平台 LLM 端点未配置' : ''}）：`
  ];
  for (const rule of rules) {
    const status = rule.enabled ? '[已启用]' : '[已暂停]';
    const windowLabel = rule.contextMaxAgeMinutes !== undefined
      ? `${rule.contextMessages}条/近${rule.contextMaxAgeMinutes}分`
      : `${rule.contextMessages}条/不限时间`;
    lines.push(
      `  ${status} ${rule.id}  ${rule.name}  群=${rule.chatName || rule.chatId}  回复=${rule.reply}  上下文=${windowLabel}  命中=${rule.hitCount}`
    );
  }
  return `${lines.join('\n')}\n`;
}

export function formatWatchTestOutput(result: WatchRuleTestResult): string {
  const { evaluation, contextWindowPolicy, injectedWindowSummary, items } = result;
  const hitPct = `${(evaluation.hitRate * 100).toFixed(1)}%`;
  const lines: string[] = [
    `飞书智能值守试跑结果：${result.ruleName}${result.ruleId ? ` (${result.ruleId})` : ''}`,
    `  评估样本（dry-run 扫描范围）：扫描 ${evaluation.scannedCount} 条（上限 ${evaluation.sampleLimit} 条） · 廉价过滤通过 ${evaluation.cheapMatchedCount} 条 · 最终命中 ${evaluation.matchedCount} 条（命中率 ${hitPct}）`,
    `  注入上下文窗口策略：${formatWatchWindowPolicy(contextWindowPolicy.contextMessages, contextWindowPolicy.contextMaxAgeMinutes)}`,
    `  命中实际注入窗口统计：平均带入 ${injectedWindowSummary.avgInjectedCount} 条 · 最高 ${injectedWindowSummary.maxInjectedCount} 条 · 0 条历史命中 ${injectedWindowSummary.zeroContextMatchedCount} 次 · 最早一条距触发 ${formatAgeDurationZh(injectedWindowSummary.maxOldestAgeSeconds)}${injectedWindowSummary.quotedParentExemptCount > 0 ? ` · 引用原消息豁免 ${injectedWindowSummary.quotedParentExemptCount} 次` : ''}`
  ];

  if (evaluation.highHitRateWarning) {
    lines.push('  [警告] 命中率超过 30%，规则可能过宽，建议收紧关键词/正则或提高 LLM 判定阈值后再启用。');
  }

  const matchedItems = items.filter(item => item.matched);
  if (!matchedItems.length) {
    lines.push('\n  本次扫描样本中没有命中消息。');
    return `${lines.join('\n')}\n`;
  }

  lines.push('\n  命中样例预览：');
  for (const item of matchedItems.slice(0, 10)) {
    const snippet = item.text.replace(/\s+/g, ' ').trim().slice(0, 72) || '[非文本消息]';
    const llmPart = item.llmVerdict
      ? ` | LLM ${Math.round(item.llmVerdict.confidence * 100)}%: ${item.llmVerdict.reason}`
      : '';
    const win = item.contextWindow;
    const winSummary = win
      ? win.injectedCount === 0
        ? '实际注入 0 条（安静群窗口内无历史，不回退）'
        : `实际注入 ${win.injectedCount} 条（旁路 ${win.ambientInjectedCount} 条，最早 ${formatAgeDurationZh(win.oldestInjectedAgeSeconds)}${win.quotedParentExempt ? '，含引用原消息豁免' : ''}）`
      : '无上下文窗口';
    lines.push(`  - [${item.messageId}] ${item.senderName}: ${snippet}`);
    lines.push(`    命中依据：${item.cheapReasons.join('；') || '规则匹配'}${llmPart}`);
    lines.push(`    上下文窗口：${winSummary}`);
  }
  if (matchedItems.length > 10) {
    lines.push(`  … 其余 ${matchedItems.length - 10} 条命中已省略，可加 --json 查看完整结果。`);
  }
  return `${lines.join('\n')}\n`;
}

export async function runLarkWatchList(options: LarkWatchListCliOptions = {}): Promise<string> {
  const daemon = requireDaemon(options.daemonDir);
  const data = await callDaemon<{ rules: WatchRuleWithStats[]; llmConfigured?: boolean }>(
    daemon,
    '/api/lark/watch/rules',
    'GET'
  );
  if (options.json) {
    return `${JSON.stringify(data, null, 2)}\n`;
  }
  return formatWatchListOutput(data.rules ?? [], data.llmConfigured);
}

export async function runLarkWatchTest(
  ruleId: string,
  options: LarkWatchTestCliOptions = {}
): Promise<string> {
  const trimmedId = ruleId?.trim();
  if (!trimmedId) {
    throw new Error('请指定要试跑的规则 ID（可先运行 agent-dock lark watch list 查看）。');
  }
  const limitRaw = options.limit !== undefined ? Number(options.limit) : 50;
  if (!Number.isInteger(limitRaw) || limitRaw < 1 || limitRaw > 200) {
    throw new Error('--limit 必须是 1–200 之间的整数。');
  }
  const daemon = requireDaemon(options.daemonDir);
  const data = await callDaemon<WatchRuleTestResult>(
    daemon,
    '/api/lark/watch/test',
    'POST',
    {
      ruleId: trimmedId,
      limit: limitRaw,
      ...(options.withLlm !== undefined ? { withLlm: options.withLlm } : {})
    }
  );
  if (options.json) {
    return `${JSON.stringify(data, null, 2)}\n`;
  }
  return formatWatchTestOutput(data);
}
