import { memo, type ReactNode } from 'react';
import { formatModelDisplayId, type Locale } from '@agent-dock/agent-dock-shared';
import type { AgentModel } from './api';
import { formatSendTime, formatSendTimeTitle, formatUserMessageTime } from './send-time';
import { getCurrentLocale, useBi } from './i18n';

export type TurnExecutionMeta = {
  label: string;
  title: string;
};

/** 复用与 Composer 一致的模型友好名规则，去掉末尾的推荐标记。 */
export function formatModelDisplayName(modelId: string, models: readonly AgentModel[] = []): string {
  const trimmed = modelId.trim();
  if (!trimmed) return '';
  const rawName = models.find(item => item.id === trimmed)?.name;
  return rawName?.replace(/\s*(?:\(recommended\)|（推荐）)\s*$/i, '').trim() || rawName || formatModelDisplayId(trimmed);
}

/**
 * 格式化轮次末尾的模型与思考深度元信息；两者都缺失时返回 undefined 以便优雅省略。
 */
export function formatTurnExecutionMeta(input: {
  model?: string | null;
  reasoningEffort?: string | null;
  models?: readonly AgentModel[];
  reasoningEfforts?: readonly AgentModel[];
  locale?: Locale | 'zh' | 'en';
}): TurnExecutionMeta | undefined {
  const modelId = input.model?.trim() ?? '';
  const effortId = input.reasoningEffort?.trim() ?? '';
  if (!modelId && !effortId) return undefined;

  const modelLabel = modelId ? formatModelDisplayName(modelId, input.models) : '';
  const effortLabel = effortId
    ? (input.reasoningEfforts?.find(item => item.id === effortId)?.name || effortId)
    : '';
  const label = [modelLabel, effortLabel].filter(Boolean).join(' · ');
  if (!label) return undefined;

  const zh = String(input.locale ?? getCurrentLocale()).startsWith('zh');
  const titleParts: string[] = [];
  if (modelLabel) {
    const displayModelId = formatModelDisplayId(modelId);
    const modelDetail = modelLabel !== displayModelId ? `${modelLabel} (${displayModelId})` : modelLabel;
    titleParts.push(zh ? `模型：${modelDetail}` : `Model: ${modelDetail}`);
  }
  if (effortLabel) {
    titleParts.push(zh ? `思考深度：${effortLabel}` : `Reasoning: ${effortLabel}`);
  }
  return { label, title: titleParts.join(' · ') };
}

/**
 * 轮次末尾的时间角标。
 *
 * 绝对定位挂在片段下方：不参与布局，所以悬停时出现、移开后隐藏都不会让时间线跳动。
 * 角标高 16px，文字左边缘与本轮内容左边缘重合，往上 12px 离开本轮内容；
 * 轮次容器在带时间时改用 40px 轮间距（mb-10），角标占 16px 后上下各余 12px，
 * 不贴卡片也不挤下一条消息。
 * 桌面端靠悬停或键盘聚焦出现；触摸设备没有 hover，CSS 让它常驻成一行小字（见 index.css）。
 */
export const SendTimeHint = memo(function SendTimeHint({ timestamp, align = 'left', kind }: { timestamp: string; align?: 'left' | 'right'; kind?: string }) {
  const L = useBi();
  const resolvedKind = kind === '完成' || kind === 'Done' ? L("完成", "Done") : (kind === '发送' || kind === 'Sent' || !kind ? L("发送", "Sent") : kind);
  const timeText = formatSendTime(timestamp);
  if (!timeText) return null;
  return <time
    dateTime={timestamp}
    title={L(`${resolvedKind}于 ${formatSendTimeTitle(timestamp)}`, `${resolvedKind} at ${formatSendTimeTitle(timestamp)}`)}
    tabIndex={-1}
    className={`ui-send-time absolute -bottom-7 ${align === 'right' ? 'right-0' : 'left-0'} z-10 select-none whitespace-nowrap py-0.5 text-[11px] leading-3 tabular-nums text-zinc-500 outline-none focus-visible:ring-2 focus-visible:ring-zinc-400/50`}
  >{resolvedKind} {timeText}</time>;
});

/**
 * 用户消息的发送时间。桌面端靠悬停整条消息或键盘聚焦出现；
 * 触摸设备没有 hover，CSS 让它常驻。日期口径见 formatUserMessageTime。
 */
export const UserMessageTime = memo(function UserMessageTime({ timestamp }: { timestamp: string }) {
  const L = useBi();
  const label = formatUserMessageTime(timestamp);
  if (!label) return null;
  return <time
    dateTime={timestamp}
    title={L(`发送于 ${formatSendTimeTitle(timestamp)}`, `Sent at ${formatSendTimeTitle(timestamp)}`)}
    className="ui-user-send-time select-none whitespace-nowrap text-[11px] leading-3 tabular-nums text-zinc-500"
  >{L("发送", "Sent")} {label}</time>;
});

/**
 * 一轮的时间线容器。时间角标与执行元信息本身不进 Tab 序列；已结束的轮次由一个容器承载唯一的
 * 键盘停靠点，桌面端聚焦轮内任意位置或悬停整轮都会同时淡入左侧时间与右侧模型/思考深度元信息
 * （触摸设备没有 hover，CSS 让两者常驻；均绝对定位在预留的底边距内，不引发跳动）。
 */
export const TimelineTurn = memo(function TimelineTurn({
  turnId,
  time,
  executionMeta,
  containOffscreen = false,
  children
}: {
  turnId: string;
  time?: { timestamp: string; align?: 'left' | 'right'; kind?: string };
  executionMeta?: TurnExecutionMeta;
  /** 已收口历史轮次开启 CSS content-visibility: auto，离屏跳过布局与绘制。 */
  containOffscreen?: boolean;
  children: ReactNode;
}) {
  const L = useBi();
  const title = time ? formatSendTimeTitle(time.timestamp) : '';
  const kind = time?.kind === '完成' || time?.kind === 'Done' ? L("完成", "Done") : (time?.kind === '发送' || time?.kind === 'Sent' || !time?.kind ? L("发送", "Sent") : time.kind);
  const hasFooterRow = Boolean(time || executionMeta);
  const metaAlignClass = time?.align === 'right' ? 'left-0' : 'right-0';
  return <div
    className={`relative ${containOffscreen ? 'ui-timeline-turn-virtual' : ''} ${hasFooterRow ? 'ui-send-time-row mb-10' : ''} ${time ? 'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-zinc-400/40 focus-visible:ring-offset-4 focus-visible:ring-offset-canvas' : ''}`}
    data-timeline-turn={turnId}
    {...(time ? { tabIndex: 0, role: 'group', 'aria-label': L(`${kind}于 ${title}`, `${kind} at ${title}`) } : {})}
  >
    {children}
    {time && <SendTimeHint timestamp={time.timestamp} align={time.align} kind={time.kind}/>}
    {executionMeta && (
      <span
        title={executionMeta.title}
        data-testid={`turn-execution-meta-${turnId}`}
        className={`ui-turn-execution-meta absolute -bottom-7 ${metaAlignClass} z-10 max-w-[56%] select-none truncate py-0.5 text-[11px] leading-3 text-zinc-400 sm:max-w-[65%]`}
      >
        {executionMeta.label}
      </span>
    )}
  </div>;
}, (prev, next) => prev.turnId === next.turnId
  && prev.containOffscreen === next.containOffscreen
  && prev.children === next.children
  && prev.time?.timestamp === next.time?.timestamp
  && prev.time?.align === next.time?.align
  && prev.time?.kind === next.time?.kind
  && prev.executionMeta?.label === next.executionMeta?.label
  && prev.executionMeta?.title === next.executionMeta?.title);
