import { memo } from 'react';
import { MarkdownContent } from './MarkdownContent';
import { useAdaptiveTypewriter } from './typewriter-reveal';
import { useBi } from './i18n';

/**
 * 流式输出的 Markdown 容器。
 *
 * 只有「正在流式输出的那一条消息」和它收尾 drain 的那一小段走动画；历史消息在
 * useAdaptiveTypewriter 里直接返回全文，不重播。光标 `ui-typewriter-caret` 挂在承载
 * markdown 块级元素的这一层，CSS 用 :last-child::after 定位到当前末尾。
 */
/**
 * 词级模糊入场的启用上限（字符数）。
 *
 * 每个字/词会变成一个 <span>，所以 DOM 节点数随文本线性增长。实测 1200 字 ≈ 1200 节点时
 * 每帧重组仍然流畅；超过这个量级后模糊入场带来的观感收益已经盖不过主线程开销，直接退回
 * 纯逐字。光标不受影响。
 */
const UNIT_ANIMATION_MAX_CHARS = 4000;

function useAnimatedText(text: string, active: boolean, replay: boolean) {
  const revealed = useAdaptiveTypewriter(text, active, undefined, replay);
  // 流结束后尾巴还要 drain 一小段，动画继续播完；光标却只跟 active。drain 期间下一段往往
  // 已经开始输出，两边都挂光标就会同时闪好几个。
  const animating = active || revealed.length < text.length;
  return { revealed, caret: active, animating, animateUnits: animating && revealed.length <= UNIT_ANIMATION_MAX_CHARS };
}

/** 助手正文。只有正在流式输出时挂光标，历史/最终态与收尾 drain 都不挂。 */
export const AssistantMarkdown = memo(function AssistantMarkdown({ text, active, replay = false, final = false, animateEnter = true, assistantLabel = 'Agent', sessionId, paperId, paperTitle, paperPath, enableRichBlocks = false, enableGenUi = false, genUiFollowUpDisabled = false, genUiFollowUpDisabledReason, onGenUiFollowUp }: {
  text: string;
  active: boolean;
  /** 首屏 payload 渲染出来的行：已经显示过的文本不重播。 */
  replay?: boolean;
  final?: boolean;
  /** 挂载时播放入场淡入。内容只是换了个位置（执行面板 → final 行）时关掉，免得闪一下。 */
  animateEnter?: boolean;
  assistantLabel?: string;
  sessionId: string | undefined;
  paperId?: string;
  paperTitle?: string;
  paperPath?: string;
  /** 是否开启 ```metrics / ```steps 结构化渲染（由 `builtin:rich-blocks` 插件开关控制，默认关闭）。 */
  enableRichBlocks?: boolean;
  /** 是否开启 ```openui / ```a2ui 生成式交互视图（由 `builtin:gen-ui` 插件开关控制，默认关闭）。 */
  enableGenUi?: boolean;
  genUiFollowUpDisabled?: boolean;
  genUiFollowUpDisabledReason?: string;
  onGenUiFollowUp?: (message: string) => void;
}) {
  const L = useBi();
  const { revealed, caret, animating, animateUnits } = useAnimatedText(text, active, replay);
  // 流式输出时至少占一行：打字机从 0 字起播，空的 article 上下外边距会叠成一个，
  // 它顶替「处理中」那一行时时间线先缩 44px、等第一个字出来再撑开 50px——就是首段回复时那一下「弹」。
  return <article
    data-assistant-output=""
    aria-label={final ? L(`${assistantLabel} 最终输出`, `${assistantLabel} final output`) : undefined}
    className={`assistant-output markdown ${animateEnter ? 'ui-timeline-item' : ''} ${final ? 'mb-6 mt-2' : 'mb-4 mt-2'} ${active ? 'min-h-[1.7em]' : ''} max-w-[78ch] text-[15px] leading-[1.7] text-zinc-800 ${caret ? 'ui-typewriter-caret' : ''}`}
  >
    <MarkdownContent sessionId={sessionId} paperId={paperId} paperTitle={paperTitle} paperPath={paperPath} animateUnits={animateUnits} isStreaming={animating} enableRichBlocks={enableRichBlocks} enableGenUi={enableGenUi} genUiFollowUpDisabled={genUiFollowUpDisabled} genUiFollowUpDisabledReason={genUiFollowUpDisabledReason} onGenUiFollowUp={onGenUiFollowUp}>{revealed}</MarkdownContent>
  </article>;
}, (prev, next) => prev.text === next.text && prev.active === next.active && prev.replay === next.replay && prev.final === next.final && prev.animateEnter === next.animateEnter && prev.assistantLabel === next.assistantLabel && prev.sessionId === next.sessionId && prev.paperId === next.paperId && prev.paperTitle === next.paperTitle && prev.paperPath === next.paperPath && prev.enableRichBlocks === next.enableRichBlocks && prev.enableGenUi === next.enableGenUi && prev.genUiFollowUpDisabled === next.genUiFollowUpDisabled && prev.genUiFollowUpDisabledReason === next.genUiFollowUpDisabledReason && prev.onGenUiFollowUp === next.onGenUiFollowUp);

/** 思考过程。折叠体里同样走逐字，只在 live 时挂光标。 */
export const ThinkingMarkdown = memo(function ThinkingMarkdown({ text, active, replay = false, sessionId }: { text: string; active: boolean; replay?: boolean; sessionId: string | undefined }) {
  const { revealed, caret, animating, animateUnits } = useAnimatedText(text, active, replay);
  return <div className={`markdown pl-5 pt-1 text-[13px] leading-[1.7] text-zinc-500 ${caret ? 'ui-typewriter-caret' : ''}`}>
    <MarkdownContent sessionId={sessionId} animateUnits={animateUnits} isStreaming={animating}>{revealed}</MarkdownContent>
  </div>;
}, (prev, next) => prev.text === next.text && prev.active === next.active && prev.replay === next.replay && prev.sessionId === next.sessionId);
