import type { DockEvent } from './api';

const CJK_RE = /[\u3000-\u303f\u3040-\u309f\u30a0-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uff00-\uffef]/g;

/**
 * 分语言字符→Token 粗估（用于实时 TPS 预览与 `o200k_base` 分词器懒加载前的首帧兜底，轮次结束后由上游真实 usage 校准）：
 * - CJK 字符（中文/日文/全角标点）：约 1.5 字符 / token（~0.67 tok/char）
 * - ASCII / 英文 / 代码：约 4 字符 / token（0.25 tok/char）
 */
export function estimateTokensFromText(text: string): number {
  if (!text) return 0;
  const cjkMatches = text.match(CJK_RE);
  const cjkCount = cjkMatches ? cjkMatches.length : 0;
  const otherCount = Math.max(0, text.length - cjkCount);
  return cjkCount / 1.5 + otherCount / 4;
}

/**
 * 直接从 SSE 推来的 status(state='turn_usage') 事件计算本轮校准后的 TPS，
 * 用于前端 0ms 乐观更新，不必等 /api/sessions/:id/usage 的 HTTP 往返。
 */
export function latestTurnUsageEventTps(events: DockEvent[] | undefined): number | null {
  if (!events?.length) return null;
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const item = events[i]!;
    if (item.type !== 'status' || item.data?.state !== 'turn_usage') continue;
    const outputTokens = Number(item.data.outputTokens ?? 0);
    const generationMs = Number(item.data.generationMs ?? 0);
    if (!Number.isFinite(outputTokens) || outputTokens <= 0) return null;
    if (!Number.isFinite(generationMs) || generationMs <= 0) return null;
    return Math.round((outputTokens / (generationMs / 1000)) * 10) / 10;
  }
  return null;
}

export type LiveStreamTpsPhase = 'idle' | 'waiting' | 'streaming' | 'holding';

export interface LiveStreamTpsResult {
  /** 流式估算的实时 TPS（tokens/sec）；无有效输出或已结算时为 null。 */
  tps: number | null;
  /** 当前是否有正在执行的工具调用（此时保留进入工具前的生成速率，不归零）。 */
  activeTool: boolean;
  /**
   * 本轮实时估算阶段：
   * - idle：非活跃轮次或本轮已收到 completed / turn_usage 结算
   * - waiting：活跃轮次进行中但尚未累计到足够样本（UI 可稳定占位，避免首帧突现跳动）
   * - streaming：最近窗口内有持续流式输出
   * - holding：工具执行中或模型停顿/等待下一段输出，保持最近有效速率避免闪烁归零
   */
  phase?: LiveStreamTpsPhase;
}

const LIVE_WINDOW_MS = 3_000;
const MIN_SPAN_MS = 500;
const MIN_ESTIMATED_TOKENS = 4;

/**
 * 基于当前运行轮次的流式输出事件，用 3 秒滑动窗口估算实时 TPS。
 *
 * 为什么用 3 秒滑动窗口并锚定在最近有效样本上：
 * - 后端 StreamEventCoalescer 按 2KB / 250ms 合批推送，3 秒窗口可平滑合批锯齿；
 * - 锚定最近有效输出窗口而非随 nowMs 滑进静默期，彻底消除工具结束（tool_result）或
 *   模型思考停顿（>3s）时速率跌落为 null 导致弹层/顶栏反复闪现跳动的问题；
 * - 一旦收到本轮 completed / turn_usage 或会话退出忙碌态，立刻回到 idle 交由真实校准值接管。
 */
export function computeLiveStreamTps(
  events: DockEvent[] | undefined,
  nowMs: number,
  isBusy: boolean
): LiveStreamTpsResult {
  if (!isBusy) return { tps: null, activeTool: false, phase: 'idle' };
  if (!events?.length) return { tps: null, activeTool: false, phase: 'waiting' };

  // 找到当前活跃轮次的起点（最后一条 user 提问或上一轮 completed 之后）。
  let startIndex = 0;
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const item = events[i]!;
    if (item.type === 'completed' || (item.type === 'status' && item.data?.state === 'turn_usage')) {
      return { tps: null, activeTool: false, phase: 'idle' };
    }
    if (item.type === 'text' && item.data?.role === 'user') {
      startIndex = i + 1;
      break;
    }
  }

  const samples: Array<{ at: number; tokens: number }> = [];
  const activeToolIds = new Set<string>();
  const seenToolInputTokens = new Map<string, number>();

  for (let i = startIndex; i < events.length; i -= -1) {
    const item = events[i]!;
    const at = Date.parse(item.timestamp);
    if (!Number.isFinite(at)) continue;

    if (item.type === 'tool_call') {
      const id = typeof item.data?.id === 'string' ? item.data.id : undefined;
      if (id) activeToolIds.add(id);
      if (item.data?.input !== undefined) {
        const serialized = typeof item.data.input === 'string' ? item.data.input : JSON.stringify(item.data.input);
        const totalEst = estimateTokensFromText(serialized);
        const prevEst = id ? (seenToolInputTokens.get(id) ?? 0) : 0;
        const delta = totalEst - prevEst;
        if (delta > 0) {
          if (id) seenToolInputTokens.set(id, totalEst);
          samples.push({ at, tokens: delta });
        }
      }
      continue;
    }

    if (item.type === 'tool_result') {
      const id = typeof item.data?.id === 'string' ? item.data.id : undefined;
      if (id) activeToolIds.delete(id);
      else activeToolIds.clear();
      continue;
    }

    if ((item.type === 'text' && item.data?.role !== 'user') || item.type === 'thinking') {
      const text = typeof item.data?.text === 'string' ? item.data.text : '';
      const est = estimateTokensFromText(text);
      if (est > 0) samples.push({ at, tokens: est });
    }
  }

  const activeTool = activeToolIds.size > 0;
  if (!samples.length) return { tps: null, activeTool, phase: 'waiting' };

  // 单趟双指针向前回溯最近一个满足 MIN_ESTIMATED_TOKENS 的 3 秒输出窗口：
  // 若工具结束后首个恢复切片很小（<4 tok），仍保持上一有效窗口速率，直到新突发攒够再平滑接管。
  let right = samples.length - 1;
  let left = right;
  let windowTokens = samples[right]!.tokens;
  let tps: number | null = null;

  while (right >= 0) {
    const anchorAt = samples[right]!.at;
    const windowStart = anchorAt - LIVE_WINDOW_MS;
    while (left > 0 && samples[left - 1]!.at >= windowStart) {
      left -= 1;
      windowTokens += samples[left]!.tokens;
    }
    if (windowTokens >= MIN_ESTIMATED_TOKENS) {
      const earliestInWindow = samples[left]!.at;
      const prevBeforeWindow = left > 0 ? samples[left - 1]! : undefined;
      // 刚起步或刚从 >3s 工具/停顿恢复的新一轮突发输出，按本次突发实际跨度（至少 500ms）计，避免把静默期计入分母。
      const isContinuousStream = Boolean(prevBeforeWindow && earliestInWindow - prevBeforeWindow.at <= LIVE_WINDOW_MS);
      const effectiveSpanMs = isContinuousStream
        ? LIVE_WINDOW_MS
        : Math.max(MIN_SPAN_MS, anchorAt - earliestInWindow);
      const candidate = Math.round((windowTokens / (effectiveSpanMs / 1000)) * 10) / 10;
      if (Number.isFinite(candidate) && candidate > 0) {
        tps = candidate;
        break;
      }
    }
    windowTokens -= samples[right]!.tokens;
    right -= 1;
    if (left > right && right >= 0) {
      left = right;
      windowTokens = samples[right]!.tokens;
    }
  }

  if (tps === null) return { tps: null, activeTool, phase: 'waiting' };

  const lastSampleAt = samples[samples.length - 1]!.at;
  const isHolding = activeTool || nowMs - lastSampleAt > LIVE_WINDOW_MS;
  return { tps, activeTool, phase: isHolding ? 'holding' : 'streaming' };
}
