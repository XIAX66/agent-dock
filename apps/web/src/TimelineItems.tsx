import { AlertTriangle, ArrowUpCircle, AtSign, BookOpen, BrainCircuit, Check, ChevronRight, CircleStop, CircleX, Clock, Compass, Database, FilePenLine, FlaskConical, FolderOpen, GitBranch, Globe2, Image, ListTodo, MessageCircleQuestion, MessageSquare, Plug, Search, ShieldCheck, Sparkles, Square, StickyNote, Terminal, Users, Workflow, Wrench, X, Zap } from 'lucide-react';
import { memo, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { QueryClientContext } from '@tanstack/react-query';
import {
  BUILTIN_ASK_USER_QUESTION_PLUGIN_ID,
  BUILTIN_GEN_UI_PLUGIN_ID,
  BUILTIN_RICH_BLOCKS_PLUGIN_ID,
  defaultOutputPluginRegistry,
  isAssistantReplyOrigin,
  outputPluginInstanceKey,
  parseAssistantReplyOrigin,
  summarizeHerderBlockedPrompt,
  TASK_RECOVERY_ORIGIN,
  type AskUserQuestionAnswerItem,
  type AskUserQuestionAnswerPayload,
  type AskUserQuestionSpec,
  type OutputPluginMetadata,
  type OutputPluginRegistry,
  type TaskRecoveryRecord
} from '@agent-dock/agent-dock-shared';
import { Spinner } from './Loaders';
import { buildActivitySteps, isTerminalToolStatus, thinkingTitle, EMOJI_TRIGGER_ORIGIN, eventRenderSignature, groupRenderSignature, sanitizeTerminalPreviewText, type ActivityStep, type TimelineActivityGroup, type TimelineEvent } from './timeline';
import { extractBubbleInjection, type BubbleInjection } from './bubble-injection';
import { useApproxTokens } from './token-count';
import { MarkdownContent } from './MarkdownContent';
import { AssistantMarkdown, ThinkingMarkdown } from './TypewriterText';
import { defaultWebOutputPluginRendererRegistry } from './output-plugins/registry';
import { elapsedMilliseconds, formatElapsed, summarizeTools, toolActionLabel, toolPresentation, type ToolKind } from './tool-presentation';
import { toolDetailView, type ToolDetailView } from './tool-detail';
import { extractPrimaryToolPath, parseTimelineCandidatePath } from './timeline-path-context';
import { SupervisionNotice } from './companion/SupervisionNotice';
import { SystemRoundNotice } from './companion/LifecycleNotices';
import { isSystemRoundOrigin } from './companion/lifecycle-model';
import { TaskRecoveryNotice } from './TaskRecoveryTimeline';
import { UserMessageTime } from './SendTimeHint';
import { Disclosure } from './Disclosure';
import { resolveActivityPendingLabel } from './new-session-handoff';
import { usePaperReadingAllowed } from './paper-reading/paper-access';
import { extractPdfReferencePaths, extractTurnPaperRef, parsePaperReadingMessageHeader, stripLegacyPaperCitationRule, stripPdfReferenceLines } from './paper-reading/paper-utils';
import { parseLeadingWorkstreamMentions } from './multi-quote';
import { HoverTooltip } from './HoverTooltip';
import { useDockStore } from './store';
import { useBi, useLocale, useT } from './i18n';

/**
 * 时间线的渲染单元。原先这些组件都藏在 SessionPane 内部，只有它能用；「实际请求」轨迹面板
 * 要做到「某一轮的最终输出」和「展开看这一轮的过程」跟主时间线长得一样、判定一致，就得共用
 * 同一批组件，于是搬到这里。只导出 TimelineItem 与 ActivityPanel 两个入口。
 */

function ToolKindIcon({ kind, size = 16 }: { kind: ToolKind; size?: number }) {
  if (kind === 'read') return <BookOpen size={size}/>;
  if (kind === 'edit') return <FilePenLine size={size}/>;
  if (kind === 'list') return <FolderOpen size={size}/>;
  if (kind === 'search') return <Search size={size}/>;
  if (kind === 'web') return <Globe2 size={size}/>;
  if (kind === 'browser') return <Compass size={size}/>;
  if (kind === 'git') return <GitBranch size={size}/>;
  if (kind === 'test') return <FlaskConical size={size}/>;
  if (kind === 'database') return <Database size={size}/>;
  if (kind === 'agent') return <Users size={size}/>;
  if (kind === 'workflow') return <Workflow size={size}/>;
  if (kind === 'question') return <MessageCircleQuestion size={size}/>;
  if (kind === 'plan') return <ListTodo size={size}/>;
  if (kind === 'task') return <Clock size={size}/>;
  if (kind === 'skill') return <Sparkles size={size}/>;
  if (kind === 'image') return <Image size={size}/>;
  if (kind === 'mcp') return <Plug size={size}/>;
  if (kind === 'note') return <StickyNote size={size}/>;
  if (kind === 'terminal') return <Terminal size={size}/>;
  return <Wrench size={size}/>;
}

const isToolTerminal = (event: TimelineEvent) => isTerminalToolStatus(event.data.status) || event.type === 'tool_result';
const isToolFailed = (event: TimelineEvent) => {
  const status = typeof event.data.status === 'string' ? event.data.status.trim().toLowerCase() : '';
  return status === 'failed' || status === 'error' || status === 'cancelled' || status === 'canceled' || status === 'rejected' || status === 'aborted';
};

/** 命令输出默认只露最后 40 行，避免一次工具调用把整条时间线撑开。 */
function CommandOutput({ text }: { text: string }) {
  const L = useBi();
  const [showAll, setShowAll] = useState(false);
  const lines = text.split('\n');
  const truncated = !showAll && lines.length > 40;
  return <div>
    <pre className="m-0 max-h-60 overflow-auto whitespace-pre-wrap break-words rounded-md bg-zinc-50 p-2.5 font-mono text-[12px] leading-5 text-zinc-600">{truncated ? lines.slice(-40).join('\n') : text}</pre>
    {truncated && <button type="button" onClick={() => setShowAll(true)} className="mt-1 rounded px-1 py-0.5 text-[12px] text-zinc-500 transition-colors hover:bg-zinc-100 hover:text-zinc-900">{L("显示全部（", "Show all (")}{lines.length}  {L("行）", " lines)")}</button>}
  </div>;
}

function CollapsibleOutput({ text }: { text: string }) {
  const L = useBi();
  const [open, setOpen] = useState(false);
  const lines = text.split('\n');
  return <div>
    <button type="button" aria-expanded={open} onClick={() => setOpen(value => !value)} className="flex items-center gap-1 rounded px-1 py-0.5 text-[12px] text-zinc-500 transition-colors hover:bg-zinc-100 hover:text-zinc-900"><ChevronRight size={12} className={`transition-transform duration-[220ms] ease-[cubic-bezier(.16,1,.3,1)] ${open ? 'rotate-90' : ''}`}/>{L("输出", "Output")}{lines.length > 0 ? L(`（${lines.length} 行）`, ` (${lines.length} lines)`) : ''}</button>
    <Disclosure open={open}><CommandOutput text={text}/></Disclosure>
  </div>;
}

function ToolDetail({ view }: { view: ToolDetailView }) {
  if (view.kind === 'command') return <div className="space-y-1.5 py-1">
    <div className="flex items-start gap-2">
      <span aria-hidden="true" className="shrink-0 font-mono text-[12px] leading-5 text-zinc-400">$</span>
      <code className="min-w-0 flex-1 whitespace-pre-wrap break-all font-mono text-[12px] leading-5 text-zinc-700">{view.command}</code>
      {view.exitCode !== undefined && <span className={`shrink-0 rounded px-1.5 py-0.5 font-mono text-[12px] leading-4 ${view.exitCode === 0 ? 'bg-emerald-50 text-emerald-700' : 'bg-red-50 text-red-700'}`}>exit {view.exitCode}</span>}
    </div>
    {view.output ? <CommandOutput text={view.output}/> : null}
  </div>;

  if (view.kind === 'diff') return <div className="space-y-1.5 py-1">
    {view.path && <div data-file-path={view.path} data-file-kind="file" className="truncate font-mono text-[12px] text-zinc-500">{view.path}</div>}
    {view.note ? <div className="text-[12px] text-zinc-500">{view.note}</div> : <div className="max-h-60 overflow-auto rounded-md border border-zinc-200 bg-zinc-50 py-1 font-mono text-[12px] leading-5">
      {view.lines.map((line, index) => <div key={index} className={`whitespace-pre-wrap break-words px-2.5 ${line.kind === 'add' ? 'bg-emerald-500/10 text-emerald-800' : line.kind === 'remove' ? 'bg-red-500/10 text-red-700' : line.kind === 'meta' ? 'text-zinc-400' : 'text-zinc-600'}`}>{line.kind === 'add' ? '+' : line.kind === 'remove' ? '-' : ' '}{line.text}</div>)}
    </div>}
  </div>;

  if (view.kind === 'paths') return <div className="space-y-1.5 py-1">
    {view.items.length > 0 && <div className="flex flex-wrap gap-1.5">{view.items.map(item => {
      const candidatePath = view.mode === 'read'
        ? parseTimelineCandidatePath(item, { allowSingleSegment: true, source: 'explicit' })
        : view.mode === 'search'
          ? parseTimelineCandidatePath(item, { allowSingleSegment: false, source: 'text' })
          : undefined;
      return <code
        key={item}
        title={item}
        data-file-path={candidatePath?.path}
        data-file-kind={candidatePath ? (candidatePath.isDirectory ? 'directory' : 'file') : undefined}
        className="max-w-full truncate rounded bg-zinc-100 px-1.5 py-0.5 font-mono text-[12px] text-zinc-600"
      >{item}</code>;
    })}</div>}
    {view.output ? <CollapsibleOutput text={view.output}/> : null}
  </div>;

  return <pre className="m-0 my-1 max-h-60 overflow-auto whitespace-pre-wrap break-words rounded-md border border-zinc-200 bg-zinc-50 p-2.5 font-mono text-[12px] leading-5 text-zinc-600">{JSON.stringify({ ...(view.input !== undefined ? { input: view.input } : {}), ...(view.output !== undefined ? { output: view.output } : {}) }, null, 2)}</pre>;
}

const ToolCard = memo(function ToolCard({ event, ongoing = true }: { event: TimelineEvent; ongoing?: boolean }) {
  const L = useBi();
  const [open, setOpen] = useState(false);
  const terminal = isToolTerminal(event);
  const running = ongoing && !terminal;
  const unresolved = !ongoing && !terminal;
  const failed = isToolFailed(event);
  const hasDetails = event.data.input !== undefined || event.data.output !== undefined;
  const presentation = toolPresentation(event.data);
  const primaryToolPath = (presentation.kind === 'read' || presentation.kind === 'edit' || presentation.kind === 'list' || presentation.kind === 'image' || presentation.kind === 'search')
    ? extractPrimaryToolPath(event.data)
    : undefined;
  const toolPathKind = primaryToolPath
    ? (presentation.kind === 'list' ? 'directory' : primaryToolPath.kind)
    : undefined;
  // 轮次已结束但工具从未收到终态时，不得按 Date.now() 继续累积耗时，也不得伪造为成功。
  const elapsed = unresolved
    ? undefined
    : formatElapsed(elapsedMilliseconds(event.data.startedAt ?? event.timestamp, terminal ? event.data.completedAt ?? event.timestamp : undefined));
  return <div className="ui-timeline-item">
    <button
      type="button"
      data-timeline-disclosure
      data-file-path={primaryToolPath?.path}
      data-file-kind={toolPathKind}
      aria-expanded={open}
      disabled={!hasDetails}
      onClick={() => setOpen(value => !value)}
      className="group/tool flex min-h-8 w-full items-center gap-2 rounded-md px-1 py-1 text-left text-[12px] text-zinc-500 transition-colors hover:bg-zinc-50 disabled:cursor-default disabled:hover:bg-transparent"
    >
      <ToolKindIcon kind={presentation.kind} size={13}/><span className="min-w-0 flex-1 truncate">{presentation.label}{presentation.detail && presentation.detail !== presentation.label && <span title={presentation.detail} className="ml-1.5 font-mono text-zinc-400">{presentation.detail}</span>}</span>
      <span className={`flex shrink-0 items-center gap-1.5 whitespace-nowrap tabular-nums ${failed ? 'text-red-500' : 'text-zinc-400'}`}>{elapsed && <span>{elapsed}</span>}{running && <Spinner size={12}/>}{unresolved && <span data-tool-unresolved="" className="text-amber-600">{L("状态未回传", "No final status")}</span>}{failed && <span>{L("失败", "Failed")}</span>}{hasDetails && <ChevronRight size={12} className={`transition-transform duration-[220ms] ease-[cubic-bezier(.16,1,.3,1)] ${open ? 'rotate-90' : ''}`}/>}</span>
    </button>
    <Disclosure open={open}>{hasDetails && <div className="mb-1 pl-2.5"><div className="border-l border-zinc-200 pl-3"><ToolDetail view={toolDetailView(event.data)}/></div></div>}</Disclosure>
  </div>;
}, (prev, next) => prev.ongoing === next.ongoing && eventRenderSignature(prev.event) === eventRenderSignature(next.event));

/** 一行可展开的步骤：只露一句话描述 + 状态，点开才看细节。展开状态完全由用户决定，不随流式输出自动开合。 */
function StepDisclosure({ icon, title, subtitle, subtitleFilePath, subtitleFileKind, meta, running, failed, warning, forceOpen = false, stepId, children }: { icon: ReactNode; title: ReactNode; subtitle?: ReactNode; subtitleFilePath?: string; subtitleFileKind?: 'file' | 'directory'; meta?: ReactNode; running: boolean; failed?: boolean; warning?: boolean; forceOpen?: boolean; stepId?: string; children?: ReactNode }) {
  const [open, setOpen] = useState(forceOpen);
  useEffect(() => {
    if (forceOpen) setOpen(true);
  }, [forceOpen]);
  const hasBody = children !== undefined && children !== null && children !== false;
  return <div data-search-step-id={stepId} className="ui-timeline-item relative">
    <button type="button" data-timeline-disclosure aria-expanded={open} disabled={!hasBody} onClick={() => setOpen(value => !value)} className="group/step flex min-h-8 w-full items-start gap-2 py-1 text-left text-[13px] text-zinc-500 transition-colors hover:text-zinc-900 disabled:cursor-default disabled:hover:text-zinc-500">
      <span className={`relative z-10 mt-0.5 grid h-4 w-4 shrink-0 place-items-center bg-canvas ${failed ? 'text-red-500' : warning ? 'text-amber-500' : running ? 'text-zinc-800' : 'text-zinc-400'}`}>{icon}</span>
      <span className="min-w-0 flex-1">
        <span className="flex min-w-0 items-center gap-2">
          <span className={`min-w-0 truncate ${running ? 'ui-shimmer-text font-medium' : ''}`}>{title}</span>
          {meta && <span className="ml-auto shrink-0 whitespace-nowrap text-[12px] tabular-nums text-zinc-400">{meta}</span>}
          {hasBody && <ChevronRight size={12} className={`shrink-0 text-zinc-400 transition-transform duration-[220ms] ease-[cubic-bezier(.16,1,.3,1)] ${open ? 'rotate-90' : ''}`}/>}
        </span>
        {subtitle && <span data-file-path={subtitleFilePath} data-file-kind={subtitleFileKind} className="mt-0.5 block truncate font-mono text-[12px] leading-4 text-zinc-400">{subtitle}</span>}
      </span>
    </button>
    <Disclosure open={open}>{hasBody && <div className="mb-0.5 pl-6"><div className="border-l border-zinc-200 pl-3">{children}</div></div>}</Disclosure>
  </div>;
}

/** 进行中的行每秒刷新一次「已耗时」：没有新事件到达时组件不会重渲染，耗时就会卡在第一次渲染的值上。 */
function useNow(active: boolean) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [active]);
  return now;
}

/**
 * 单个步骤的耗时：从组件第一次以 live 状态挂载开始计时，live 结束时定格。
 * 历史回放的步骤没有可靠的起点，不显示耗时（整轮耗时由折叠行给出）。
 */
function useStepElapsed(live: boolean) {
  const start = useRef<number | undefined>(undefined);
  const [end, setEnd] = useState<number>();
  if (live && start.current === undefined) start.current = Date.now();
  useEffect(() => {
    if (!live && start.current !== undefined) setEnd(current => current ?? Date.now());
  }, [live]);
  const now = useNow(live);
  if (start.current === undefined) return undefined;
  return (end ?? now) - start.current;
}

const ToolsStep = memo(function ToolsStep({ events, ongoing = true, forceOpen = false, stepId }: { events: TimelineEvent[]; ongoing?: boolean; forceOpen?: boolean; stepId?: string }) {
  const L = useBi();
  const unresolvedEvents = events.filter(event => !isToolTerminal(event));
  const runningEvent = ongoing ? unresolvedEvents[0] : undefined;
  const running = Boolean(runningEvent);
  const unresolvedCount = !ongoing ? unresolvedEvents.length : 0;
  const doneEvents = events.filter(isToolTerminal);
  const doneCount = doneEvents.length;
  const failedCount = events.filter(isToolFailed).length;
  const summary = summarizeTools(events) || L(`${events.length} 次工具调用`, `${events.length} tool call(s)`);
  const first = toolPresentation(events[0]!.data);
  const last = events.at(-1)!;
  const focusEvent = runningEvent ?? (unresolvedCount > 0 ? unresolvedEvents[0]! : last);
  const current = toolPresentation(focusEvent.data);
  const now = useNow(running);
  // 已结束轮次里存在未回传终态的工具时停止计时，绝不按 Date.now() 持续累积小时级耗时。
  const elapsed = unresolvedCount > 0
    ? undefined
    : formatElapsed(elapsedMilliseconds(events[0]!.data.startedAt ?? events[0]!.timestamp, running ? undefined : last.data.completedAt ?? last.timestamp, now));
  // 进行中用进行时（「正在执行命令」），已经跑完的项补一句计数；
  // 轮次已结束但仍有未回传终态的工具时，绝不再显示「正在…」，也不把未回传项伪造成已完成；
  // 全部终态后才用完整汇总（「执行了 3 条命令」）。
  const runningLabel = L(`${toolActionLabel(current, false)}${doneCount ? ` · 已完成 ${doneCount} 项` : ''}`, `${toolActionLabel(current, false)}${doneCount ? ` · ${doneCount} done` : ''}`);
  const unresolvedTitle = doneCount > 0
    ? (summarizeTools(doneEvents) || L(`已完成 ${doneCount} 项`, `${doneCount} completed`))
    : (events.length > 1 ? L(`${current.label}（${events.length} 项）`, `${current.label} (${events.length})`) : current.label);
  const title = running ? runningLabel : unresolvedCount > 0 ? unresolvedTitle : summary;
  const subtitle = current.detail;
  const focusPrimaryPath = (current.kind === 'read' || current.kind === 'edit' || current.kind === 'list' || current.kind === 'image' || current.kind === 'search')
    ? extractPrimaryToolPath(focusEvent.data)
    : undefined;
  const focusPathKind = focusPrimaryPath
    ? (current.kind === 'list' ? 'directory' : focusPrimaryPath.kind)
    : undefined;
  const metaParts: ReactNode[] = [];
  if (failedCount > 0) metaParts.push(<span key="failed" className="text-red-500">{failedCount}  {L("次失败", " failed")}</span>);
  if (unresolvedCount > 0) {
    metaParts.push(
      <span key="unresolved" data-tool-unresolved="" className="text-amber-600">
        {doneCount > 0
          ? L(`${unresolvedCount} 项状态未回传`, `${unresolvedCount} · No final status`)
          : L("状态未回传", "No final status")}
      </span>
    );
  }
  if (events.length > 1) metaParts.push(<span key="count">{events.length}  {L("次", " calls")}</span>);
  if (elapsed) metaParts.push(<span key="elapsed">{elapsed}</span>);
  const meta = metaParts.length > 0 ? <>{metaParts.map((part, index) => <span key={index} className="inline-flex items-center">{index > 0 && <span className="mx-1 text-zinc-300">·</span>}{part}</span>)}</> : undefined;
  return <StepDisclosure icon={<ToolKindIcon kind={(running || unresolvedCount > 0 ? current : first).kind}/>} running={running} failed={!running && failedCount > 0} warning={!running && failedCount === 0 && unresolvedCount > 0}
    forceOpen={forceOpen}
    stepId={stepId}
    title={title}
    subtitle={subtitle}
    subtitleFilePath={focusPrimaryPath?.path}
    subtitleFileKind={focusPathKind}
    meta={meta}>
    <div className="space-y-0.5 py-0.5">{events.map(event => <ToolCard key={event.id} event={event} ongoing={ongoing}/>)}</div>
  </StepDisclosure>;
}, (prev, next) => prev.ongoing === next.ongoing && prev.forceOpen === next.forceOpen && prev.stepId === next.stepId && prev.events.length === next.events.length
  && prev.events.every((event, index) => eventRenderSignature(event) === eventRenderSignature(next.events[index]!)));

const ThinkingStep = memo(function ThinkingStep({ event, live, replay, sessionId, forceOpen = false, stepId }: { event: TimelineEvent; live: boolean; replay: boolean; sessionId: string | undefined; forceOpen?: boolean; stepId?: string }) {
  const L = useBi();
  const elapsedValue = formatElapsed(useStepElapsed(live));
  const title = thinkingTitle(event.data.text, live);
  // 结束后没有标题时把耗时并进标题（「已思考 8 秒」）；有标题时耗时放右侧。
  const main = live ? (title ?? L("思考中", "Thinking")) : (title ?? (elapsedValue ? L(`已思考 ${elapsedValue}`, `Thought for ${elapsedValue}`) : L("已思考", "Thought")));
  const meta = title && elapsedValue ? elapsedValue : undefined;
  return <StepDisclosure icon={<BrainCircuit size={16}/>} running={live} forceOpen={forceOpen} stepId={stepId} title={main} meta={meta}>
    <div className="max-h-80 overflow-y-auto"><ThinkingMarkdown text={event.data.text ?? ''} active={live} replay={replay || !live} sessionId={sessionId}/></div>
  </StepDisclosure>;
}, (prev, next) => prev.live === next.live && prev.replay === next.replay && prev.sessionId === next.sessionId
  && prev.forceOpen === next.forceOpen && prev.stepId === next.stepId
  && eventRenderSignature(prev.event) === eventRenderSignature(next.event));

const ANSI_ESCAPE_RE = /(?:\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\u001b[@-Z\\-_])/g;

function stripAnsiForPreview(text: string): string {
  return text.replace(ANSI_ESCAPE_RE, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
}

const RawTerminalStep = memo(function RawTerminalStep({
  event,
  live,
  forceOpen = false,
  stepId,
  onOpenLiveTerminal
}: {
  event: TimelineEvent;
  live: boolean;
  forceOpen?: boolean;
  stepId?: string;
  onOpenLiveTerminal?(): void;
}) {
  const L = useBi();
  const cleanText = useMemo(() => {
    const raw = typeof event.data.text === 'string' ? event.data.text : '';
    const sanitized = sanitizeTerminalPreviewText(raw);
    return sanitized || stripAnsiForPreview(raw).trim();
  }, [event.data.text]);
  const lines = useMemo(() => cleanText.split('\n').filter(line => line.trim().length > 0), [cleanText]);
  const lastLine = lines.at(-1)?.trim();
  const meta = <>
    <span>{L(`${lines.length} 行`, `${lines.length} lines`)}</span>
    {event.data.source === 'herder' && <><span className="mx-1 text-zinc-300">·</span><span>Herdr PTY</span></>}
  </>;
  return <StepDisclosure
    icon={<Terminal size={15}/>}
    running={live}
    forceOpen={forceOpen}
    stepId={stepId}
    title={live ? L("实时终端输出", "Live Terminal Output") : L("终端输出", "Terminal Output")}
    subtitle={lastLine}
    meta={meta}
  >
    <div className="space-y-1.5 py-1" data-herder-terminal-step="">
      <CommandOutput text={cleanText}/>
      {onOpenLiveTerminal && (
        <div className="flex items-center justify-between gap-2 pt-0.5">
          <span className="text-[11px] text-zinc-400">
            {L("展示已降级为终端文本；如需完整 TUI 交互请附着实时终端。", "Degraded terminal preview; attach to live terminal for full TUI interaction.")}
          </span>
          <button
            type="button"
            onClick={onOpenLiveTerminal}
            className="inline-flex shrink-0 items-center gap-1 rounded-md border border-zinc-200 bg-white px-2 py-1 text-[11.5px] font-medium text-zinc-700 transition-colors hover:border-zinc-300 hover:bg-zinc-50 hover:text-zinc-900"
          >
            <Terminal size={12}/>
            <span>{L("打开实时终端", "Open Live Terminal")}</span>
          </button>
        </div>
      )}
    </div>
  </StepDisclosure>;
}, (prev, next) => prev.live === next.live && prev.forceOpen === next.forceOpen && prev.stepId === next.stepId
  && prev.onOpenLiveTerminal === next.onOpenLiveTerminal
  && eventRenderSignature(prev.event) === eventRenderSignature(next.event));

function resolveEffectivePluginIds(
  enabledOutputPluginIds: ReadonlySet<string> | undefined,
  askUserQuestionXmlEnabled: boolean
): ReadonlySet<string> {
  if (enabledOutputPluginIds !== undefined) return enabledOutputPluginIds;
  return askUserQuestionXmlEnabled
    ? new Set([BUILTIN_ASK_USER_QUESTION_PLUGIN_ID])
    : new Set<string>();
}

function sameStringSet(a?: ReadonlySet<string>, b?: ReadonlySet<string>): boolean {
  if (a === b) return true;
  if (!a || !b || a.size !== b.size) return false;
  for (const item of a) if (!b.has(item)) return false;
  return true;
}

function ActivitySteps({ steps, ongoing, replay, sessionId, activeStepId, askUserQuestionXmlEnabled = true, outputPluginRegistry = defaultOutputPluginRegistry, enabledOutputPluginIds, reservePending = false, pending = false, pendingLabel, onOpenLiveTerminal, genUiFollowUpDisabled = false, genUiFollowUpDisabledReason, onGenUiFollowUp }: { steps: ActivityStep[]; ongoing: boolean; replay: boolean; sessionId: string | undefined; activeStepId?: string; askUserQuestionXmlEnabled?: boolean; outputPluginRegistry?: OutputPluginRegistry; enabledOutputPluginIds?: ReadonlySet<string>; /** 留出「处理中」这一行的位置，即便此刻不显示。 */ reservePending?: boolean; pending?: boolean; pendingLabel?: string; onOpenLiveTerminal?(): void; genUiFollowUpDisabled?: boolean; genUiFollowUpDisabledReason?: string; onGenUiFollowUp?(message: string): void }) {
  const last = steps.at(-1);
  const slot = reservePending || pending;
  const effectiveEnabledIds = resolveEffectivePluginIds(enabledOutputPluginIds, askUserQuestionXmlEnabled);
  const enableRichBlocks = effectiveEnabledIds.has(BUILTIN_RICH_BLOCKS_PLUGIN_ID);
  const enableGenUi = effectiveEnabledIds.has(BUILTIN_GEN_UI_PLUGIN_ID);
  return <div className="relative">
    {/* 留空的「处理中」行不画竖线，竖线照旧止于最后一步。 */}
    <span aria-hidden="true" className={`absolute left-2 top-2 w-px bg-zinc-200 ${slot && !pending ? 'bottom-11' : 'bottom-3'}`}/>
    {steps.map(step => {
      const isLast = step === last;
      if (step.kind === 'thinking') return <ThinkingStep key={step.id} stepId={step.id} forceOpen={activeStepId === step.id} event={step.event} live={ongoing && isLast} replay={replay} sessionId={sessionId}/>;
      if (step.kind === 'tools') return <ToolsStep key={step.id} stepId={step.id} forceOpen={activeStepId === step.id} events={step.events} ongoing={ongoing}/>;
      if (step.kind === 'terminal') return <RawTerminalStep key={step.id} stepId={step.id} forceOpen={activeStepId === step.id} event={step.event} live={ongoing && isLast} onOpenLiveTerminal={onOpenLiveTerminal}/>;
      const streaming = ongoing && isLast;
      const rawText = step.event.data.text ?? '';
      if (effectiveEnabledIds.size > 0 && streaming) {
        const split = outputPluginRegistry.splitStreamingOutput(rawText, true, effectiveEnabledIds);
        if (split.kind === 'pending' || split.kind === 'complete') {
          const plugin = outputPluginRegistry.get(split.pluginId);
          const placeholderTitle = split.kind === 'pending' ? split.partialTitle : plugin?.getTitle?.(split.spec);
          return <div key={step.id} data-search-step-id={step.id} className="relative pl-6">
            {split.proseText && <AssistantMarkdown text={split.proseText} active={false} replay={replay} sessionId={sessionId} enableRichBlocks={enableRichBlocks} enableGenUi={enableGenUi} genUiFollowUpDisabled={genUiFollowUpDisabled} genUiFollowUpDisabledReason={genUiFollowUpDisabledReason} onGenUiFollowUp={onGenUiFollowUp}/>}
            {plugin && defaultWebOutputPluginRendererRegistry.renderStreamingPlaceholder(plugin, placeholderTitle)}
          </div>;
        }
      }
      return <div key={step.id} data-search-step-id={step.id} className="relative pl-6"><AssistantMarkdown text={rawText} active={streaming} replay={replay || !streaming} sessionId={sessionId} enableRichBlocks={enableRichBlocks} enableGenUi={enableGenUi} genUiFollowUpDisabled={genUiFollowUpDisabled} genUiFollowUpDisabledReason={genUiFollowUpDisabledReason} onGenUiFollowUp={onGenUiFollowUp}/></div>;
    })}
    {slot && <div aria-hidden={pending ? undefined : true} className="relative min-h-8 py-1 text-[13px] text-zinc-400">
      {pending && <div className="ui-timeline-item flex min-h-6 items-center pl-6">
        <span className="absolute left-0 top-1/2 grid h-4 w-4 -translate-y-1/2 place-items-center bg-canvas"><span className="h-1.5 w-1.5 rounded-full bg-zinc-400"/></span>
        <span className="ui-shimmer-text">{pendingLabel}</span>
      </div>}
    </div>}
  </div>;
}

export const ActivityPanel = memo(function ActivityPanel({ groups, ongoing, replay = false, sessionId, hasAnswer = false, taskStatus = 'running', sessionState, modelLabel, startedAt, completedAt, forceOpen = false, activeStepId, askUserQuestionXmlEnabled = true, outputPluginRegistry = defaultOutputPluginRegistry, enabledOutputPluginIds, onOpenLiveTerminal, genUiFollowUpDisabled = false, genUiFollowUpDisabledReason, onGenUiFollowUp }: { groups: TimelineActivityGroup[]; ongoing: boolean; /** 首屏 payload 渲染出来的行：其中的流式文本不做重播动画。 */ replay?: boolean; sessionId: string | undefined; hasAnswer?: boolean; taskStatus?: string; sessionState?: string; modelLabel: string; startedAt?: string; completedAt?: string; forceOpen?: boolean; activeStepId?: string; askUserQuestionXmlEnabled?: boolean; outputPluginRegistry?: OutputPluginRegistry; enabledOutputPluginIds?: ReadonlySet<string>; onOpenLiveTerminal?(): void; genUiFollowUpDisabled?: boolean; genUiFollowUpDisabledReason?: string; onGenUiFollowUp?(message: string): void }) {
  const L = useBi();
  const locale = useLocale();
  const steps = useMemo(() => buildActivitySteps(groups), [groups]);
  const [open, setOpen] = useState(forceOpen);
  useEffect(() => {
    if (forceOpen) setOpen(true);
  }, [forceOpen]);
  const now = useNow(ongoing);
  // 已结束但缺少完成时间（例如仅含未回传终态工具的独立穿插过程块）时，绝不回退到 Date.now() 算出小时级耗时。
  const endAt = ongoing ? undefined : (completedAt ?? groups.at(-1)?.completedAt);
  const elapsed = (!ongoing && !endAt)
    ? undefined
    : formatElapsed(elapsedMilliseconds(startedAt ?? groups[0]?.startedAt, endAt, now));
  const interrupted = taskStatus === 'interrupted' || taskStatus === 'cancelled';
  const failed = taskStatus === 'failed';
  const incomplete = taskStatus === 'incomplete';
  const missingFinal = !ongoing && !hasAnswer && taskStatus !== 'running';
  const missingFinalText = interrupted ? L("任务已中断，未产生最终输出。", "Task interrupted before producing final output.") : failed ? L("任务执行失败，未产生最终输出。", "Task failed before producing final output.") : L("Agent 未返回最终输出。", "Agent did not return a final output.");
  const last = steps.at(-1);
  // 最后一步不是还在转的思考 / 工具 / 流式正文时（刚发出、或工具刚返回等下一步），给一行加载提示，免得界面像卡住。
  const idle = ongoing && (!last || (last.kind === 'tools' && last.events.every(isToolTerminal)));
  // 「处理中」那一行的位置在「还没有步骤」或「最后一步是工具」期间一直留着，只切换文字显隐：
  // 连续的工具调用会并进同一行，这一行若随每次工具起落增删，整条时间线就跟着上下跳 32px。
  // 最后一步换成思考 / 正文时，新的一行正好顶替它的位置，高度只增不减。
  const reservePending = ongoing && (!last || last.kind === 'tools');

  // 进行中：不套外壳，每一步按输出顺序平铺，正文正常展示。
  if (ongoing) return <section aria-live="polite" aria-label={L(`${modelLabel} 执行过程`, `${modelLabel} trace`)} className="my-3">
    {/* 当前有思考/工具/正文在跑时，「处理中」占位行不显示；耗时挪到过程区右上角，仍然每秒刷新。 */}
    {!idle && elapsed && <div className="mb-1 flex justify-end pr-1 text-[11px] tabular-nums text-zinc-400">{L("已用时", "Elapsed")} {elapsed}</div>}
    <ActivitySteps steps={steps} ongoing replay={replay} sessionId={sessionId} activeStepId={activeStepId} askUserQuestionXmlEnabled={askUserQuestionXmlEnabled} outputPluginRegistry={outputPluginRegistry} enabledOutputPluginIds={enabledOutputPluginIds} reservePending={reservePending} pending={idle} pendingLabel={resolveActivityPendingLabel(steps.length === 0 ? sessionState : undefined, elapsed, locale)} onOpenLiveTerminal={onOpenLiveTerminal} genUiFollowUpDisabled={genUiFollowUpDisabled} genUiFollowUpDisabledReason={genUiFollowUpDisabledReason} onGenUiFollowUp={onGenUiFollowUp}/>
  </section>;

  // 结束后：中间过程全部收进一行，只留最终输出；点开才看完整过程。
  // 中断 / 失败 / 未完成态使用明确不冲突的标题（避免「已处理 38 秒 · 已取消」或「Completed in 38s · Cancelled」自相矛盾）。
  const StatusIcon = interrupted ? Square : failed ? CircleX : incomplete ? AlertTriangle : Check;
  const statusTone = interrupted ? 'text-zinc-400' : failed ? 'text-red-500' : incomplete ? 'text-amber-500' : 'text-emerald-600';
  const summaryLabel = interrupted
    ? (elapsed ? L(`已停止 · 用时 ${elapsed}`, `Stopped after ${elapsed}`) : L("已停止 · 查看执行过程", "Stopped · View trace"))
    : failed
      ? (elapsed ? L(`执行失败 · 用时 ${elapsed}`, `Failed after ${elapsed}`) : L("执行失败 · 查看执行过程", "Failed · View trace"))
      : incomplete
        ? (elapsed ? L(`未完成 · 用时 ${elapsed}`, `Incomplete after ${elapsed}`) : L("未完成 · 查看执行过程", "Incomplete · View trace"))
        : (elapsed ? L(`已处理 ${elapsed}`, `Completed in ${elapsed}`) : L("查看执行过程", "View execution trace"));
  const stepCountLabel = steps.length === 1 ? L("1 步", "1 step") : L(`${steps.length} 步`, `${steps.length} steps`);
  const emptyStepsLabel = interrupted
    ? L(`已停止 · 用时 ${elapsed}`, `Stopped after ${elapsed}`)
    : failed
      ? L(`执行失败 · 用时 ${elapsed}`, `Failed after ${elapsed}`)
      : incomplete
        ? L(`未完成 · 用时 ${elapsed}`, `Incomplete after ${elapsed}`)
        : L(`已处理 ${elapsed}`, `Done in ${elapsed}`);
  return <>
    {steps.length > 0 && <div className="ui-timeline-item my-3">
      <button type="button" data-timeline-disclosure aria-expanded={open} onClick={() => setOpen(value => !value)} className="flex min-h-8 w-full items-center gap-2 py-1 text-left text-[13px] text-zinc-500 transition-colors hover:text-zinc-900">
        <StatusIcon size={14} className={`shrink-0 ${statusTone}`}/>
        <span className="whitespace-nowrap">{summaryLabel}</span>
        <span className="text-zinc-300">·</span>
        <span className="whitespace-nowrap">{stepCountLabel}</span>
        <ChevronRight size={13} className={`ml-auto shrink-0 text-zinc-400 transition-transform duration-[220ms] ease-[cubic-bezier(.16,1,.3,1)] ${open ? 'rotate-90' : ''}`}/>
      </button>
      <Disclosure open={open}><div className="pb-1 pt-1"><ActivitySteps steps={steps} ongoing={false} replay sessionId={sessionId} activeStepId={activeStepId} outputPluginRegistry={outputPluginRegistry} enabledOutputPluginIds={enabledOutputPluginIds} onOpenLiveTerminal={onOpenLiveTerminal} genUiFollowUpDisabled={genUiFollowUpDisabled} genUiFollowUpDisabledReason={genUiFollowUpDisabledReason} onGenUiFollowUp={onGenUiFollowUp}/></div></Disclosure>
    </div>}
    {steps.length === 0 && elapsed && <div className="ui-timeline-item my-3 flex min-h-8 items-center gap-2 text-[13px] text-zinc-500"><StatusIcon size={14} className={`shrink-0 ${statusTone}`}/><span className="whitespace-nowrap">{emptyStepsLabel}</span></div>}
    {missingFinal && <div role="status" className="ui-timeline-item my-4 flex items-center gap-2 text-[13px] text-zinc-500">{failed ? <CircleX size={14} className="text-red-500"/> : interrupted ? <CircleStop size={14} className="text-zinc-400"/> : <MessageSquare size={14} className={incomplete ? 'text-amber-500' : 'text-zinc-400'}/>}<span>{missingFinalText}</span></div>}
  </>;
}, (prev, next) => prev.ongoing === next.ongoing && prev.sessionId === next.sessionId && prev.hasAnswer === next.hasAnswer
  && prev.taskStatus === next.taskStatus && prev.sessionState === next.sessionState && prev.modelLabel === next.modelLabel
  && prev.startedAt === next.startedAt && prev.completedAt === next.completedAt
  && prev.forceOpen === next.forceOpen && prev.activeStepId === next.activeStepId
  && prev.askUserQuestionXmlEnabled === next.askUserQuestionXmlEnabled
  && prev.outputPluginRegistry === next.outputPluginRegistry
  && prev.onOpenLiveTerminal === next.onOpenLiveTerminal
  && prev.genUiFollowUpDisabled === next.genUiFollowUpDisabled
  && prev.genUiFollowUpDisabledReason === next.genUiFollowUpDisabledReason
  && prev.onGenUiFollowUp === next.onGenUiFollowUp
  && sameStringSet(prev.enabledOutputPluginIds, next.enabledOutputPluginIds)
  && prev.groups.length === next.groups.length
  && prev.groups.every((group, index) => group.id === next.groups[index]!.id && groupRenderSignature(group) === groupRenderSignature(next.groups[index]!)));

const PermissionCard = memo(function PermissionCard({
  event,
  sessionCwd,
  onOpenLiveTerminal,
  onResolveHerderPermission,
  resolvingHerderPermissionId,
  liveTerminalActive = false
}: {
  event: TimelineEvent;
  sessionCwd?: string;
  onOpenLiveTerminal?(): void;
  onResolveHerderPermission?(permissionId: string, approved: boolean): void | Promise<void>;
  resolvingHerderPermissionId?: string;
  liveTerminalActive?: boolean;
}) {
  const L = useBi();
  const t = useT();
  const isHerderBlocked = event.data.source === 'herder_blocked';
  const isPending = event.data.status === 'pending';

  if (isHerderBlocked) {
    const isResolved = event.data.status === 'approved';
    const isCancelled = event.data.status === 'rejected';
    const permissionId = typeof event.data.id === 'string' ? event.data.id : undefined;
    const isResolving = Boolean(permissionId && resolvingHerderPermissionId === permissionId);
    const resolvedVia = typeof event.data.resolvedVia === 'string' ? event.data.resolvedVia : undefined;
    const summary = summarizeHerderBlockedPrompt({
      title: typeof event.data.title === 'string' ? event.data.title : undefined,
      preview: typeof event.data.preview === 'string' ? event.data.preview : undefined,
      cwd: sessionCwd,
      maxPreviewLines: 4
    });
    const heading = t(`herder.blocked.title.${summary.kind}`);

    // 1. Resolved / Cancelled state: ultra-compact single-line status row (matches collapsed tool step weight)
    if (!isPending) {
      const viaTerminal = resolvedVia === 'terminal' || summary.tier === 'terminal';
      const resolvedLabel = isResolved
        ? viaTerminal
          ? t('herder.blocked.resolved.terminal')
          : summary.kind === 'trust_folder'
            ? t('herder.blocked.resolved.trust_folder')
            : summary.kind === 'cli_update'
              ? t('herder.blocked.resolved.cli_update')
              : t('herder.blocked.resolved.confirm')
        : isCancelled
          ? resolvedVia === 'interrupted'
            ? t('herder.blocked.rejected.interrupted')
            : summary.kind === 'trust_folder'
              ? t('herder.blocked.rejected.trust_folder')
              : summary.kind === 'cli_update'
                ? t('herder.blocked.rejected.cli_update')
                : summary.kind === 'confirm'
                  ? t('herder.blocked.rejected.confirm')
                  : t('herder.blocked.rejected.terminal')
          : t('herder.blocked.status.resolved');
      const compactDetail = summary.kind === 'trust_folder'
        ? summary.folderPath
        : summary.kind === 'cli_update'
          ? summary.versionHint
          : undefined;
      return (
        <div
          role="status"
          data-herder-blocked-card=""
          data-herder-blocked-tier={summary.tier}
          data-herder-blocked-kind={summary.kind}
          data-herder-blocked-status={isResolved ? 'resolved' : isCancelled ? 'cancelled' : String(event.data.status)}
          data-herder-blocked-compact="true"
          className="ui-timeline-item my-2.5 flex min-h-7 items-center gap-2 py-0.5 text-[12.5px] text-zinc-500"
        >
          <span
            className={`grid h-4 w-4 shrink-0 place-items-center rounded-full ${
              isResolved
                ? 'bg-emerald-50 text-emerald-600'
                : 'bg-zinc-100 text-zinc-400'
            }`}
          >
            {isResolved ? <Check size={11} className="ui-icon-pop"/> : <X size={11} className="ui-icon-pop"/>}
          </span>
          <span className={isResolved ? 'shrink-0 font-medium text-zinc-600' : 'shrink-0 text-zinc-500'}>
            {resolvedLabel}
          </span>
          {compactDetail && (
            <>
              <span aria-hidden="true" className="shrink-0 text-zinc-300">·</span>
              <span className="min-w-0 truncate font-mono text-[11.5px] text-zinc-400">
                {compactDetail}
              </span>
            </>
          )}
        </div>
      );
    }

    // 2. Tier A (semantic): native clean confirmation card with semantic buttons, ZERO raw terminal dump!
    if (summary.tier === 'semantic') {
      const canResolve = Boolean(permissionId && onResolveHerderPermission);
      const primaryLabel = summary.kind === 'trust_folder'
        ? t('herder.blocked.action.trust')
        : summary.kind === 'cli_update'
          ? t('herder.blocked.action.skipUpdate')
          : t('herder.blocked.action.allow');
      const secondaryLabel = summary.kind === 'trust_folder'
        ? t('herder.blocked.action.decline')
        : summary.kind === 'confirm'
          ? t('herder.blocked.action.cancel')
          : undefined;
      const SemanticIcon = summary.kind === 'trust_folder'
        ? FolderOpen
        : summary.kind === 'cli_update'
          ? ArrowUpCircle
          : ShieldCheck;
      const subtitle = summary.kind === 'confirm'
        ? (summary.confirmDetail ?? t('herder.blocked.subtitle.confirm'))
        : summary.kind === 'cli_update'
          ? t('herder.blocked.subtitle.cli_update')
          : (!summary.folderPath ? t('herder.blocked.subtitle.trust_folder') : undefined);

      return (
        <div
          role="status"
          data-herder-blocked-card=""
          data-herder-blocked-tier="semantic"
          data-herder-blocked-kind={summary.kind}
          data-herder-blocked-status="pending"
          className="ui-timeline-item my-3.5 overflow-hidden rounded-2xl border border-zinc-200/90 bg-white px-4 py-3.5 shadow-[0_1px_3px_rgba(24,24,27,.04)]"
        >
          <div className="flex items-start gap-3">
            <span className="mt-0.5 grid h-7 w-7 shrink-0 place-items-center rounded-lg border border-amber-200/80 bg-amber-50/70 text-amber-700">
              <SemanticIcon size={14}/>
            </span>
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-[13.5px] font-semibold leading-5 text-zinc-900">{heading}</span>
                {summary.kind === 'cli_update' && summary.versionHint && (
                  <span
                    data-herder-version-hint=""
                    className="rounded-md border border-zinc-200/85 bg-zinc-50 px-2 py-0.5 font-mono text-[11.5px] font-medium text-zinc-600"
                  >
                    {summary.versionHint}
                  </span>
                )}
              </div>
              {summary.kind === 'trust_folder' && summary.folderPath && (
                <div className="mt-1.5 flex items-center">
                  <code
                    data-herder-folder-path=""
                    className="max-w-full truncate rounded-lg border border-zinc-200/85 bg-zinc-50 px-2.5 py-1 font-mono text-[12px] text-zinc-700"
                  >
                    {summary.folderPath}
                  </code>
                </div>
              )}
              {subtitle && (
                <p className="mt-1 whitespace-pre-wrap break-words text-[12.5px] leading-5 text-zinc-500">
                  {subtitle}
                </p>
              )}
              <div className="mt-3 flex flex-wrap items-center gap-2">
                {canResolve && (
                  <button
                    type="button"
                    disabled={isResolving}
                    data-herder-semantic-action="approve"
                    onClick={() => void onResolveHerderPermission!(permissionId!, true)}
                    className="ui-press inline-flex h-8 shrink-0 items-center gap-1.5 rounded-lg bg-accent px-3 text-[12.5px] font-medium text-accent-fg shadow-[0_1px_2px_rgba(0,0,0,.12)] transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-60"
                  >
                    {isResolving ? <Spinner size={12}/> : <Check size={13}/>}
                    <span>{isResolving ? t('herder.blocked.action.submitting') : primaryLabel}</span>
                  </button>
                )}
                {canResolve && secondaryLabel && (
                  <button
                    type="button"
                    disabled={isResolving}
                    data-herder-semantic-action="decline"
                    onClick={() => void onResolveHerderPermission!(permissionId!, false)}
                    className="ui-press inline-flex h-8 shrink-0 items-center gap-1.5 rounded-lg border border-zinc-200 bg-white px-3 text-[12.5px] font-medium text-zinc-700 transition-colors hover:border-zinc-300 hover:bg-zinc-50 hover:text-zinc-900 disabled:cursor-not-allowed disabled:opacity-60"
                  >
                    <span>{secondaryLabel}</span>
                  </button>
                )}
                {onOpenLiveTerminal && (
                  <button
                    type="button"
                    data-herder-open-terminal-btn=""
                    data-live-terminal-active={liveTerminalActive ? 'true' : 'false'}
                    onClick={onOpenLiveTerminal}
                    className="ml-auto inline-flex h-7 shrink-0 items-center gap-1 rounded-md px-2 text-[12px] font-medium text-zinc-500 transition-colors hover:bg-zinc-100 hover:text-zinc-800"
                  >
                    <Terminal size={12}/>
                    <span>
                      {liveTerminalActive
                        ? t('herder.blocked.action.focusTerminalShort')
                        : t('herder.blocked.action.viewTerminal')}
                    </span>
                  </button>
                )}
              </div>
            </div>
          </div>
        </div>
      );
    }

    // 3. Tier B (terminal) while right Agent PTY is open & connected: single-line lightweight strip (ZERO duplicated preview!)
    if (liveTerminalActive) {
      return (
        <div
          role="status"
          data-herder-blocked-card=""
          data-herder-blocked-tier="terminal"
          data-herder-blocked-kind={summary.kind}
          data-herder-blocked-status="pending"
          data-herder-terminal-synced="true"
          className="ui-timeline-item my-3 flex flex-wrap items-center justify-between gap-2.5 rounded-xl border border-amber-200/80 bg-amber-50/45 px-3.5 py-2.5"
        >
          <div className="flex min-w-0 items-center gap-2 text-[12.5px] font-medium text-zinc-800">
            <span aria-hidden="true" className="h-2 w-2 shrink-0 rounded-full bg-amber-500 ui-live-ring"/>
            <span className="truncate">
              {summary.kind === 'login'
                ? t('herder.blocked.activeStrip.login')
                : t('herder.blocked.activeStrip.unknown')}
            </span>
          </div>
          {onOpenLiveTerminal && (
            <button
              type="button"
              data-herder-open-terminal-btn=""
              data-live-terminal-active="true"
              onClick={onOpenLiveTerminal}
              className="ui-press inline-flex h-7 shrink-0 items-center gap-1.5 rounded-lg border border-amber-200/90 bg-white/90 px-2.5 text-[12px] font-medium text-amber-900 transition-colors hover:bg-amber-100/60"
            >
              <Terminal size={12}/>
              <span>{t('herder.blocked.action.focus')}</span>
            </button>
          )}
        </div>
      );
    }

    // 4. Tier B (terminal) when right terminal is closed or on mobile: concise amber card + 2~4 line preview + single CTA
    const previewText = summary.previewLines.length
      ? summary.previewLines.join('\n')
      : summary.specificTitle;
    const subtitleText = summary.previewLines.length && summary.specificTitle
      ? summary.specificTitle
      : undefined;

    return (
      <div
        role="status"
        data-herder-blocked-card=""
        data-herder-blocked-tier="terminal"
        data-herder-blocked-kind={summary.kind}
        data-herder-blocked-status="pending"
        className="ui-timeline-item my-3.5 overflow-hidden rounded-2xl border border-amber-200/90 bg-amber-50/50 px-4 py-3.5"
      >
        <div className="flex items-start gap-3">
          <span className="mt-0.5 grid h-7 w-7 shrink-0 place-items-center rounded-lg border border-amber-200/90 bg-white/85 text-amber-700">
            <Terminal size={14}/>
          </span>
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-[13.5px] font-semibold leading-5 text-zinc-900">{heading}</span>
              <span className="rounded-full border border-amber-200 bg-white/85 px-2 py-0.5 text-[11px] font-medium text-amber-800">
                {t('herder.blocked.status.pending')}
              </span>
            </div>
            {subtitleText && (
              <p className="mt-1 whitespace-pre-wrap break-words text-[12.5px] leading-5 text-zinc-700">
                {subtitleText}
              </p>
            )}
            {previewText && (
              <pre
                data-herder-blocked-preview=""
                className="mt-2.5 overflow-x-auto rounded-xl border border-zinc-200/85 bg-[rgb(var(--code-bg))] px-3 py-2 font-mono text-[11.5px] leading-[1.55] text-zinc-700 whitespace-pre-wrap break-words"
              >
                {previewText}
              </pre>
            )}
            <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2">
              <p className="min-w-0 text-[12px] leading-5 text-zinc-500">
                {t('herder.blocked.hint.open')}
              </p>
              {onOpenLiveTerminal && (
                <button
                  type="button"
                  data-herder-open-terminal-btn=""
                  data-live-terminal-active="false"
                  onClick={onOpenLiveTerminal}
                  className="ui-press inline-flex h-8 shrink-0 items-center gap-1.5 rounded-lg bg-accent px-3 text-[12.5px] font-medium text-accent-fg shadow-[0_1px_2px_rgba(0,0,0,.12)] transition-opacity hover:opacity-90"
                >
                  <Terminal size={13}/>
                  <span>{t('herder.blocked.action.open')}</span>
                </button>
              )}
            </div>
          </div>
        </div>
      </div>
    );
  }

  return <div className="ui-timeline-item my-4 rounded-xl border border-orange-200 bg-orange-50 px-4 py-3.5">
    <div className="flex items-start gap-3"><span className="mt-0.5 shrink-0 text-orange-700"><Square size={14}/></span><div className="min-w-0 flex-1"><div className="text-sm font-semibold text-zinc-900">{L("操作已拦截", "Action Blocked")}</div><p className="mt-1 text-sm leading-6 text-zinc-600 [overflow-wrap:anywhere]">{event.data.title}</p>
      <div className="mt-2 text-xs font-medium text-zinc-500">{event.data.status === 'pending' ? L("历史授权请求已失效；当前版本固定使用完全访问", "Legacy permission request expired; full access is enabled") : event.data.status}</div>
    </div></div>
  </div>;
});

/** 嵌在用户气泡顶部的隐式注入块：默认折叠成一行摘要（标出注入类别与估算 token 数），点开即可查看完整原文。
 *  通过 Disclosure 的 unmountOnClose 兼顾 200ms 展开/收起动画与收起后卸载 <pre>，避免隐藏内容撑住气泡宽度。 */
function BubbleInjectionBlock({ injection, labelOverride }: { injection: BubbleInjection; labelOverride?: string }) {
  const L = useBi();
  const locale = useLocale();
  const [open, setOpen] = useState(false);
  const approxTokens = useApproxTokens(injection.text, locale, { loadTokenizer: open });
  const label = labelOverride ?? (injection.kind === 'prefix' ? L("注入", "Injected") : L("实际发送", "Actual prompt"));
  const summary = injection.tags.length ? injection.tags.join(' · ') : L("系统注入", "System Injection");
  return <div className="mb-2 overflow-hidden rounded-xl border border-zinc-200/90 bg-white/75 text-left">
    <button type="button" data-timeline-disclosure aria-expanded={open} onClick={() => setOpen(value => !value)} className="flex w-full items-center gap-1.5 px-2.5 py-1.5 text-left text-[12px] text-zinc-600 transition-colors hover:bg-zinc-100/80 hover:text-zinc-900">
      <Sparkles size={12} className="shrink-0 text-zinc-400"/>
      <span className="shrink-0 font-medium text-zinc-700">{label}</span>
      <span className="min-w-0 flex-1 truncate text-zinc-500">{summary}</span>
      <span className="shrink-0 tabular-nums text-[11px] text-zinc-400" title={approxTokens.title}>{approxTokens.label}</span>
      <ChevronRight size={12} className={`shrink-0 text-zinc-400 transition-transform duration-[220ms] ease-[cubic-bezier(.16,1,.3,1)] ${open ? 'rotate-90' : ''}`}/>
    </button>
    <Disclosure open={open} unmountOnClose>
      <pre className="m-0 max-h-64 overflow-y-auto whitespace-pre-wrap break-words border-t border-zinc-200/70 bg-zinc-50/80 px-2.5 py-2 font-mono text-[12px] leading-5 text-zinc-600">{injection.text}</pre>
    </Disclosure>
  </div>;
}

/** 安全读取当前认领小猫名：无 QueryClientProvider 的单测/独立渲染场景静默回落 undefined。 */
function useOptionalCompanionName(): string | undefined {
  const queryClient = useContext(QueryClientContext);
  if (!queryClient) return undefined;
  const cached = queryClient.getQueryData<{ companion?: { name?: string | null } | null; mainSession?: { customTitle?: string | null } | null }>(['assistant-state']);
  const name = cached?.companion?.name?.trim() || cached?.mainSession?.customTitle?.trim();
  return name || undefined;
}

/**
 * 侧边会话中由主会话小猫下发的自然语言回复/指示/返工轮次（`origin === 'assistant_reply'` 等）：
 * 用带「🐾 小猫回复」徽标的柔紫/暖琥珀专属回复卡片呈现，与人类亲自打字气泡一眼可辨。
 */
const AssistantReplyBubble = memo(function AssistantReplyBubble({
  origin,
  text,
  sentPrompt,
  timestamp,
  sessionId,
  explicitResponderName
}: {
  origin: string;
  text: string;
  sentPrompt?: string | null;
  timestamp: string;
  sessionId?: string;
  explicitResponderName?: string;
}) {
  const L = useBi();
  const meta = parseAssistantReplyOrigin(origin);
  const companionName = useOptionalCompanionName();
  const responderName = explicitResponderName?.trim() || meta?.responderName || companionName;
  const suffix = meta?.kind === 'answer' ? L("代答", " Reply") : L("回复", " Reply");
  const badgeLabel = responderName ? `${responderName}${suffix}` : L(`小猫${suffix}`, `Kitten${suffix}`);
  const cleanText = stripImageReferenceLines(text);
  const injection = extractBubbleInjection(text, sentPrompt);

  return (
    <div
      data-assistant-reply-bubble=""
      data-assistant-reply-origin={origin}
      className="ui-user-send-time-row group/msg ui-timeline-item relative my-6 flex flex-col items-end"
    >
      <div className="ui-kitten-reply-bubble relative min-w-0 w-fit max-w-[min(100%,88%)] overflow-hidden rounded-[18px] border text-left sm:max-w-[min(82%,580px)]">
        <div className="ui-kitten-reply-header flex flex-wrap items-center gap-2 border-b px-3.5 py-2">
          <span
            data-assistant-reply-badge=""
            className="ui-kitten-badge inline-flex max-w-full shrink-0 items-center gap-1.5 rounded-full border px-2 py-0.5 text-[11px] font-medium leading-4"
          >
            <span aria-hidden="true" className="shrink-0 text-[11px] leading-none">🐾</span>
            <span className="truncate">{badgeLabel}</span>
          </span>
          <span className="ml-auto shrink-0 text-[11px] text-zinc-500">
            {responderName ? L("小猫回复 · 来自主会话", "Kitten Reply · Main Session") : L("来自主会话", "From Main Session")}
          </span>
        </div>
        <div className="ui-user-bubble px-4 py-2.5 text-[14.5px] leading-[1.65] text-zinc-900">
          {injection && <BubbleInjectionBlock injection={injection} labelOverride={L("主会话下发指令", "Main Session Instruction")}/>}
          <MarkdownContent sessionId={sessionId} highlightSlashCommands>{cleanText}</MarkdownContent>
        </div>
      </div>
      <div className="ui-user-send-time-slot mt-1 flex max-w-[min(100%,88%)] items-center justify-end gap-2 sm:max-w-[min(82%,580px)]">
        <UserMessageTime timestamp={timestamp}/>
      </div>
    </div>
  );
});

/** 会话创建时写入 ACP 的 System Prompt：放在时间线最顶部，默认折叠，方便一眼看到本会话的底层注入。 */
export const SystemPromptBubble = memo(function SystemPromptBubble({ prompt, forceOpen = false }: { prompt: string; forceOpen?: boolean }) {
  const L = useBi();
  const locale = useLocale();
  const [open, setOpen] = useState(forceOpen);
  const approxTokens = useApproxTokens(prompt, locale, { loadTokenizer: open });
  useEffect(() => {
    if (forceOpen) setOpen(true);
  }, [forceOpen]);
  return <div className="ui-timeline-item mb-5 flex justify-end">
    <div className="min-w-0 max-w-[80%] overflow-hidden rounded-[16px] border border-zinc-200/90 bg-zinc-50/90 text-left">
      <button type="button" data-timeline-disclosure aria-expanded={open} onClick={() => setOpen(value => !value)} className="flex w-full items-center gap-1.5 px-3 py-2 text-left text-[12px] text-zinc-600 transition-colors hover:bg-zinc-100/80 hover:text-zinc-900">
        <Sparkles size={12} className="shrink-0 text-zinc-400"/>
        <span className="shrink-0 font-medium text-zinc-700">{L("会话 System Prompt", "Session System Prompt")}</span>
        <span className="shrink-0 tabular-nums text-[11px] text-zinc-400" title={approxTokens.title}>{approxTokens.label}</span>
        <ChevronRight size={12} className={`ml-auto shrink-0 text-zinc-400 transition-transform duration-[220ms] ease-[cubic-bezier(.16,1,.3,1)] ${open ? 'rotate-90' : ''}`}/>
      </button>
      <Disclosure open={open} unmountOnClose>
        <pre className="m-0 max-h-72 overflow-y-auto whitespace-pre-wrap break-words border-t border-zinc-200/70 bg-white/90 px-3 py-2.5 font-mono text-[12px] leading-5 text-zinc-600">{prompt}</pre>
      </Disclosure>
    </div>
  </div>;
});

export const TimelineItem = memo(function TimelineItem({
  event,
  final = false,
  streaming = false,
  replay = false,
  assistantLabel = 'Agent',
  sessionId,
  sentPrompt,
  turnPaperId: turnPaperIdProp,
  turnPaperTitle: turnPaperTitleProp,
  turnPaperPath: turnPaperPathProp,
  recoveryRecord,
  askUserQuestionXmlEnabled = true,
  outputPluginRegistry = defaultOutputPluginRegistry,
  enabledOutputPluginIds,
  askAnswersByQuestionId,
  pluginInteractionsByKey,
  submittingAskId,
  submittingPluginKey,
  askSubmitErrors,
  pluginSubmitErrors,
  askDisabled = false,
  askDisabledReason,
  onSubmitAskAnswer,
  onSkipAskQuestion,
  onInteractOutputPlugin,
  onGenUiFollowUp,
  sessionCwd,
  onOpenLiveTerminal,
  onResolveHerderPermission,
  resolvingHerderPermissionId,
  liveTerminalActive = false
}: {
  event: TimelineEvent;
  final?: boolean;
  streaming?: boolean;
  /** 首屏 payload 渲染出来的行：其中的流式文本不做重播动画。 */
  replay?: boolean;
  assistantLabel?: string;
  sessionId?: string;
  /** 该轮实际提交给 Agent 的完整文本，用于拆出隐式注入前缀并展示在气泡内。 */
  sentPrompt?: string | null;
  /** 本轮绑定的论文 paperId（由父轮次用户消息提取，多文件并排阅读时确保助理回复精准跳回对应文件）。 */
  turnPaperId?: string;
  /** 本轮绑定的论文标题（原文件已关闭且丢失时用于清晰提示）。 */
  turnPaperTitle?: string;
  /** 本轮绑定的论文路径（通过聊天上传 PDF 时用于按路径命中已打开标签）。 */
  turnPaperPath?: string;
  /** 若该轮为断点续跑轮次，附带对应的恢复记录（展示触发来源与操作人）。 */
  recoveryRecord?: TaskRecoveryRecord;
  askUserQuestionXmlEnabled?: boolean;
  outputPluginRegistry?: OutputPluginRegistry;
  enabledOutputPluginIds?: ReadonlySet<string>;
  askAnswersByQuestionId?: ReadonlyMap<string, AskUserQuestionAnswerPayload>;
  pluginInteractionsByKey?: ReadonlyMap<string, unknown>;
  submittingAskId?: string;
  submittingPluginKey?: string;
  askSubmitErrors?: Readonly<Record<string, string>>;
  pluginSubmitErrors?: Readonly<Record<string, string>>;
  askDisabled?: boolean;
  askDisabledReason?: string;
  onSubmitAskAnswer?(spec: AskUserQuestionSpec, answers: AskUserQuestionAnswerItem[]): void | Promise<void>;
  onSkipAskQuestion?(spec: AskUserQuestionSpec): void | Promise<void>;
  onInteractOutputPlugin?(plugin: OutputPluginMetadata, spec: unknown, input: unknown): void | Promise<void>;
  onGenUiFollowUp?(message: string): void;
  sessionCwd?: string;
  onOpenLiveTerminal?(): void;
  onResolveHerderPermission?(permissionId: string, approved: boolean): void | Promise<void>;
  resolvingHerderPermissionId?: string;
  liveTerminalActive?: boolean;
}) {
  const L = useBi();
  const paperReadingAllowed = usePaperReadingAllowed();
  if (event.type === 'tool_call' || event.type === 'tool_result') return <ToolCard event={event}/>;
  if (event.type === 'raw_terminal') return <RawTerminalStep event={event} live={streaming} onOpenLiveTerminal={onOpenLiveTerminal}/>;
  if (event.type === 'permission_request') return (
    <PermissionCard
      event={event}
      sessionCwd={sessionCwd}
      onOpenLiveTerminal={onOpenLiveTerminal}
      onResolveHerderPermission={onResolveHerderPermission}
      resolvingHerderPermissionId={resolvingHerderPermissionId}
      liveTerminalActive={liveTerminalActive}
    />
  );
  if (event.type === 'warning') {
    const isToolLoop = event.data.warningKind === 'tool_loop';
    const warningTitle = isToolLoop
      ? L("连续工具调用失败告警", "Repeated Tool Failures Detected")
      : event.data.warningKind === 'skill'
        ? L("Skill 提示", "Skill Prompt")
        : L("Agent 警告", "Agent Warning");
    const warningBody = isToolLoop
      ? (() => {
          const count = typeof event.data.consecutiveCount === 'number' ? event.data.consecutiveCount : 0;
          const sample = typeof event.data.sampleError === 'string' && event.data.sampleError.trim() ? event.data.sampleError.trim() : undefined;
          if (event.data.failureKind === 'tool_not_found') {
            return sample
              ? L(
                  `本轮已连续 ${count} 次工具调用失败，疑似模型/网关工具名不匹配（${sample}）。Agent 可能已陷入死循环，建议停止任务并切换模型或网关。`,
                  `${count} consecutive tool call failures detected — likely a model/gateway tool-name mismatch (${sample}). The agent may be stuck in a loop; consider stopping and switching model or gateway.`
                )
              : L(
                  `本轮已连续 ${count} 次工具调用失败，疑似模型/网关工具名不匹配。Agent 可能已陷入死循环，建议停止任务并切换模型或网关。`,
                  `${count} consecutive tool call failures detected — likely a model/gateway tool-name mismatch. The agent may be stuck in a loop; consider stopping and switching model or gateway.`
                );
          }
          return sample
            ? L(
                `本轮已连续 ${count} 次工具调用失败（最近报错：${sample}）。请留意是否陷入重复重试循环，必要时可手动停止。`,
                `${count} consecutive tool call failures (latest error: ${sample}). Check whether the agent is stuck retrying and stop if needed.`
              )
            : L(
                `本轮已连续 ${count} 次工具调用失败。请留意是否陷入重复重试循环，必要时可手动停止。`,
                `${count} consecutive tool call failures. Check whether the agent is stuck retrying and stop if needed.`
              );
        })()
      : (event.data.text ?? '');
    return <aside role="status" data-warning-kind={typeof event.data.warningKind === 'string' ? event.data.warningKind : undefined} className="ui-timeline-item my-4 overflow-hidden rounded-xl border border-amber-200 bg-amber-50/60">
      <div className="flex items-start gap-2.5 px-4 py-3"><AlertTriangle size={15} className="mt-0.5 shrink-0 text-amber-700"/><div className="min-w-0 flex-1 [overflow-wrap:anywhere]"><div className="text-[13px] font-semibold text-amber-950">{warningTitle}</div><div className="mt-1 text-[13px] leading-5 text-amber-800"><MarkdownContent sessionId={sessionId}>{warningBody}</MarkdownContent></div></div></div>
    </aside>;
  }
  if (event.type === 'error') return <aside role="alert" className="ui-timeline-item my-4 overflow-hidden rounded-xl border border-red-200 bg-red-50/60">
    <div className="flex items-start gap-2.5 px-4 py-3"><CircleX size={15} className="mt-0.5 shrink-0 text-red-600"/><div className="min-w-0 flex-1 [overflow-wrap:anywhere]"><div className="text-[13px] font-semibold text-red-950">{L("Agent 错误", "Agent Error")}</div><div className="mt-1 text-[13px] leading-5 text-red-800"><MarkdownContent sessionId={sessionId}>{event.data.message ?? L("Agent 运行失败", "Agent Run Failed")}</MarkdownContent></div></div></div>
  </aside>;
  if (event.type === 'thinking') return null;
  // 纯 XML 交互插件回传轮次（含 AskUserQuestion 及全部声明式交互插件）：统一按 origin 路由到专属回显卡片。
  const pluginInteraction = outputPluginRegistry.parseInteractionEvent(event.data.origin, event.data.text);
  if (pluginInteraction) {
    const renderedTurn = defaultWebOutputPluginRendererRegistry.renderInteractionTurn(
      pluginInteraction.plugin,
      pluginInteraction.payload,
      event.timestamp
    );
    if (renderedTurn) return renderedTurn;
  }
  // 表情触发轮次：展示成带折叠注入块的特殊气泡，方便直观看到触发来源与完整注入正文。
  if (event.data.origin === EMOJI_TRIGGER_ORIGIN) {
    const injection = extractBubbleInjection(event.data.text ?? '', sentPrompt);
    return <div className="ui-user-send-time-row group/msg ui-timeline-item relative my-6 flex flex-col items-end">
      <div className="relative min-w-0 ui-user-bubble max-w-[80%] rounded-[18px] border border-zinc-200/80 bg-[rgb(var(--bubble))] px-4 py-2.5 text-[14px] leading-[1.6] text-zinc-800">
        {injection && <BubbleInjectionBlock injection={injection} labelOverride={L("表情触发注入", "Reaction Trigger")}/>}
        <div className="text-zinc-700">{event.data.text ?? L("飞书表情触发", "Lark Reaction Trigger")}</div>
      </div>
      <div className="ui-user-send-time-slot mt-1 flex max-w-[80%] items-center justify-end gap-2"><UserMessageTime timestamp={event.timestamp}/></div>
    </div>;
  }
  // daemon 注入的督办/提醒：不是用户气泡。每条信号画成一张迷你便签，点了在抽屉里定位；全文可展开。
  if (event.data.origin === 'injected') {
    const baseDetail = typeof event.data.detail === 'string' ? event.data.detail : '';
    const detail = sentPrompt && sentPrompt.length > baseDetail.length ? sentPrompt : baseDetail;
    return <SupervisionNotice text={event.data.text} detail={detail} timestamp={event.timestamp} sessionId={sessionId}/>;
  }
  // 整理轮次 / 交接说明：系统发起的轮次，同样不是用户气泡。
  if (isSystemRoundOrigin(event.data.origin)) {
    const baseDetail = typeof event.data.detail === 'string' ? event.data.detail : '';
    const detail = sentPrompt && sentPrompt.length > baseDetail.length ? sentPrompt : baseDetail;
    return <SystemRoundNotice origin={event.data.origin} text={event.data.text} detail={detail} timestamp={event.timestamp} taskId={typeof event.data.taskId === 'string' ? event.data.taskId : undefined} sessionId={sessionId}/>;
  }
  // 普通会话任务断点续跑轮次：展示清晰的「断点续跑」来源徽标与可展开自检指令，不画成普通用户气泡。
  if (event.data.origin === TASK_RECOVERY_ORIGIN) {
    const baseDetail = typeof event.data.detail === 'string' ? event.data.detail : '';
    const detail = sentPrompt && sentPrompt.length > baseDetail.length ? sentPrompt : baseDetail;
    return <TaskRecoveryNotice text={event.data.text} detail={detail} timestamp={event.timestamp} recoveryRecord={recoveryRecord}/>;
  }
  // 侧边会话中由主会话小猫下发的自然语言回复/代答/返工轮次：渲染专属「🐾 小猫回复」气泡而非伪装成人类打字。
  if (isAssistantReplyOrigin(event.data.origin)) {
    const explicitResponderName = typeof event.data.responderName === 'string' ? event.data.responderName : undefined;
    return (
      <AssistantReplyBubble
        origin={event.data.origin!}
        text={event.data.text ?? ''}
        sentPrompt={sentPrompt}
        timestamp={event.timestamp}
        sessionId={sessionId}
        explicitResponderName={explicitResponderName}
      />
    );
  }
  const user = event.data.role === 'user';
  if (user) {
    const rawUserText = event.data.text ?? '';
    const pdfAttachments = sessionId ? extractPdfReferencePaths(rawUserText) : [];
    const cleanedUserText = stripPdfReferenceLines(stripImageReferenceLines(rawUserText));
    const readingRef = sessionId ? parsePaperReadingMessageHeader(cleanedUserText) : null;
    const rawBodyText = readingRef ? readingRef.body : cleanedUserText;
    const strippedRule = stripLegacyPaperCitationRule(rawBodyText);
    const parsedWorkstreamMentions = parseLeadingWorkstreamMentions(strippedRule.text);
    const workstreamMentions = parsedWorkstreamMentions.mentions;
    const text = parsedWorkstreamMentions.body;
    const baseInjection = extractBubbleInjection(rawUserText, sentPrompt);
    const injection: BubbleInjection | null = strippedRule.citationRule
      ? baseInjection
        ? {
            ...baseInjection,
            text: `${baseInjection.text}\n${strippedRule.citationRule}`,
            charCount: baseInjection.charCount + strippedRule.citationRule.length + 1,
            tags: baseInjection.tags.includes(L('阅读引用规范', 'Reading Citation Rules'))
              ? baseInjection.tags
              : [...baseInjection.tags, L('阅读引用规范', 'Reading Citation Rules')]
          }
        : {
            kind: 'prefix',
            text: strippedRule.citationRule,
            tags: [L('阅读引用规范', 'Reading Citation Rules')],
            charCount: strippedRule.citationRule.length
          }
      : baseInjection;
    // 「发送中」是气泡左侧的绝对定位圆环，对齐最后一行文字：不占位，确认后消失也不会让气泡跳动。
    // 用 bottom 而不是 translate 定位，避免和 animate-spin 的 transform 冲突。
    // 时间放在气泡下方独立行：桌面端绝对定位、悬停整条消息出现，不挤正文也不触发跳动；
    // 触摸屏没有 hover，CSS 让它常驻。
    const interrupting = Boolean(event.data.optimistic && event.data.interrupting);
    return <div className="ui-user-send-time-row group/msg ui-timeline-item relative my-6 flex flex-col items-end">
      <div className={`relative min-w-0 ui-user-bubble max-w-[80%] rounded-[18px] bg-[rgb(var(--bubble))] px-4 py-2.5 text-[15px] leading-[1.7] text-zinc-900 ${interrupting ? 'ring-1 ring-orange-200/90' : ''}`}>
        {injection && <BubbleInjectionBlock injection={injection}/>}
        {pdfAttachments.length > 0 && (
          <div className={`flex flex-wrap gap-2 ${text.trim() ? 'mb-2' : ''}`}>
            {pdfAttachments.map(pdf => {
              const card = (
                <>
                  <span className="grid h-7 w-7 shrink-0 place-items-center rounded-lg border border-red-200/80 bg-red-50 text-red-600">
                    <BookOpen size={14}/>
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className={`block truncate font-medium text-zinc-800 ${paperReadingAllowed ? 'group-hover/pdf:text-blue-700' : ''}`}>{pdf.label}</span>
                    <span className={`block text-[10.5px] text-zinc-400 ${paperReadingAllowed ? 'group-hover/pdf:text-blue-600' : ''}`}>
                      {paperReadingAllowed
                        ? L('点击在副屏阅读模式中打开', 'Click to open in Reading Mode')
                        : L('分享链接不支持打开 PDF', 'Share links cannot open PDFs')}
                    </span>
                  </span>
                </>
              );
              return paperReadingAllowed ? (
                <button
                  key={pdf.path}
                  type="button"
                  data-testid="user-pdf-attachment"
                  data-file-path={pdf.path}
                  data-file-kind="file"
                  onClick={() => useDockStore.getState().openPaperReader({
                    sessionId: sessionId!,
                    filePath: pdf.path,
                    title: /^\d{10,}-[a-f0-9]{8,}\.pdf$/i.test(pdf.label) ? undefined : pdf.label.replace(/\.pdf$/i, '')
                  })}
                  className="group/pdf inline-flex max-w-full items-center gap-2 rounded-xl border border-zinc-200/90 bg-white/90 px-3 py-2 text-left text-[12.5px] shadow-sm transition-all hover:border-blue-300 hover:bg-blue-50/70"
                >
                  {card}
                </button>
              ) : (
                <div
                  key={pdf.path}
                  data-testid="user-pdf-attachment-disabled"
                  data-file-path={pdf.path}
                  data-file-kind="file"
                  className="inline-flex max-w-full items-center gap-2 rounded-xl border border-zinc-200/90 bg-white/90 px-3 py-2 text-left text-[12.5px] shadow-sm opacity-80"
                >
                  {card}
                </div>
              );
            })}
          </div>
        )}
        {readingRef && (
          <div className={text.trim() ? 'mb-2' : ''}>
            {paperReadingAllowed ? (
              <button
                type="button"
                data-testid="user-paper-reading-link"
                onClick={() => useDockStore.getState().openPaperReader({
                  sessionId: sessionId!,
                  paperId: readingRef.paperId,
                  filePath: readingRef.paperId ? undefined : readingRef.legacyPath,
                  title: readingRef.title,
                  page: readingRef.page,
                  anchorText: readingRef.anchorText
                })}
                className="group/pr inline-flex max-w-full items-center gap-1.5 text-left text-[13px] font-medium text-blue-600 hover:text-blue-700"
              >
                <BookOpen size={13} className="shrink-0" />
                <span className="truncate underline decoration-blue-400/70 underline-offset-4 group-hover/pr:decoration-blue-600">
                  {readingRef.title}
                </span>
                {readingRef.page !== undefined && (
                  <span className="shrink-0 rounded bg-blue-50 px-1.5 py-0.5 text-[11px] font-normal tabular-nums text-blue-600">
                    {L(`第 ${readingRef.page} 页`, `p.${readingRef.page}`)}
                  </span>
                )}
              </button>
            ) : (
              <div
                data-testid="user-paper-reading-link-disabled"
                className="inline-flex max-w-full items-center gap-1.5 text-left text-[13px] font-medium text-zinc-500"
                title={L('分享链接不支持打开 PDF', 'Share links cannot open PDFs')}
              >
                <BookOpen size={13} className="shrink-0" />
                <span className="truncate">{readingRef.title}</span>
                {readingRef.page !== undefined && (
                  <span className="shrink-0 rounded bg-zinc-100 px-1.5 py-0.5 text-[11px] font-normal tabular-nums text-zinc-500">
                    {L(`第 ${readingRef.page} 页`, `p.${readingRef.page}`)}
                  </span>
                )}
              </div>
            )}
          </div>
        )}
        {workstreamMentions.length > 0 && (
          <div data-testid="user-workstream-mentions" className={`flex flex-wrap gap-1.5 ${text.trim() ? 'mb-2' : ''}`}>
            {workstreamMentions.map(mention => (
              <HoverTooltip key={mention.id} content={mention.raw}>
                <span className="inline-flex max-w-full items-center gap-1 rounded-md border border-zinc-200/90 bg-white/80 px-2 py-0.5 text-[12px] text-zinc-700 dark:border-zinc-300/70 dark:bg-canvas/75">
                  <AtSign size={11} className="shrink-0 text-zinc-400"/>
                  <span className="min-w-0 truncate font-medium text-zinc-900">{mention.title}</span>
                  {mention.stage && <span className="shrink-0 text-zinc-500">· {mention.stage}</span>}
                </span>
              </HoverTooltip>
            ))}
          </div>
        )}
        {text.trim() && <MarkdownContent sessionId={sessionId} highlightSlashCommands>{text}</MarkdownContent>}
        {event.data.optimistic && <Spinner size={14} label={interrupting ? L("正在打断并发送", "Interrupting & Sending") : L("发送中", "Sending")} className={`absolute bottom-4 right-full mr-2 ${interrupting ? 'text-orange-700' : 'text-zinc-400'}`}/>}
      </div>
      <div className="ui-user-send-time-slot mt-1 flex max-w-[80%] items-center justify-end gap-2">
        {interrupting
          ? <span role="status" data-interrupting-notice="" className="inline-flex items-center gap-1 text-[11px] font-medium text-orange-700"><Zap size={11} className="shrink-0"/><span className="ui-shimmer-text">{L("正在打断当前回复，即将发送…", "Interrupting current reply, sending next…")}</span></span>
          : <UserMessageTime timestamp={event.timestamp}/>}
      </div>
    </div>;
  }
  // 挂载时已不在流式输出的正文直接给全文。轮次结束时最终回答会从执行面板搬成独立的 final 行（重新挂载），
  // tasks 刷新的空档也可能让它短暂搬回去再搬出来；否则这些早就返回过的内容会从 0 重新打一遍。
  const settled = replay || !streaming;
  const rawAssistantText = event.data.text ?? '';
  const fallbackPaperRef = (!turnPaperIdProp && !turnPaperPathProp && !turnPaperTitleProp)
    ? extractTurnPaperRef(sentPrompt)
    : undefined;
  const turnPaperId = turnPaperIdProp ?? fallbackPaperRef?.paperId;
  const turnPaperTitle = turnPaperTitleProp ?? fallbackPaperRef?.paperTitle;
  const turnPaperPath = turnPaperPathProp ?? fallbackPaperRef?.paperPath;
  const effectiveEnabledIds = resolveEffectivePluginIds(enabledOutputPluginIds, askUserQuestionXmlEnabled);
  const enableRichBlocks = effectiveEnabledIds.has(BUILTIN_RICH_BLOCKS_PLUGIN_ID);
  const enableGenUi = effectiveEnabledIds.has(BUILTIN_GEN_UI_PLUGIN_ID);
  if (effectiveEnabledIds.size > 0 && (final || streaming)) {
    const split = outputPluginRegistry.splitStreamingOutput(rawAssistantText, streaming, effectiveEnabledIds);
    if (split.kind === 'pending') {
      const plugin = outputPluginRegistry.get(split.pluginId);
      if (plugin) {
        return <>
          {split.proseText && <AssistantMarkdown text={split.proseText} active={false} replay={settled} final={final} animateEnter={replay} assistantLabel={assistantLabel} sessionId={sessionId} paperId={turnPaperId} paperTitle={turnPaperTitle} paperPath={turnPaperPath} enableRichBlocks={enableRichBlocks} enableGenUi={enableGenUi} genUiFollowUpDisabled={askDisabled} genUiFollowUpDisabledReason={askDisabledReason} onGenUiFollowUp={onGenUiFollowUp}/>}
          {defaultWebOutputPluginRendererRegistry.renderStreamingPlaceholder(plugin, split.partialTitle)}
        </>;
      }
    }
    if (split.kind === 'complete') {
      const plugin = outputPluginRegistry.get(split.pluginId);
      if (plugin) {
        const instanceId = plugin.getInstanceId(split.spec);
        const instanceKey = outputPluginInstanceKey(plugin.id, instanceId);
        const answered = pluginInteractionsByKey?.get(instanceKey)
          ?? (plugin.id === BUILTIN_ASK_USER_QUESTION_PLUGIN_ID ? askAnswersByQuestionId?.get(instanceId) : undefined);
        const isSubmitting = submittingPluginKey === instanceKey
          || (plugin.id === BUILTIN_ASK_USER_QUESTION_PLUGIN_ID && submittingAskId === instanceId);
        const submitError = pluginSubmitErrors?.[instanceKey]
          ?? (plugin.id === BUILTIN_ASK_USER_QUESTION_PLUGIN_ID ? askSubmitErrors?.[instanceId] : undefined);
        const onInteract = onInteractOutputPlugin
          ? (input: unknown) => onInteractOutputPlugin(plugin, split.spec, input)
          : (plugin.id === BUILTIN_ASK_USER_QUESTION_PLUGIN_ID && (onSubmitAskAnswer || onSkipAskQuestion))
            ? (input: unknown) => {
                const payload = input as { answers?: AskUserQuestionAnswerItem[]; skip?: boolean } | undefined;
                if (payload?.skip && onSkipAskQuestion) return onSkipAskQuestion(split.spec as AskUserQuestionSpec);
                if (payload?.answers && onSubmitAskAnswer) return onSubmitAskAnswer(split.spec as AskUserQuestionSpec, payload.answers);
              }
            : undefined;
        return <>
          {split.proseText && <AssistantMarkdown text={split.proseText} active={false} replay={settled} final={final} animateEnter={replay} assistantLabel={assistantLabel} sessionId={sessionId} paperId={turnPaperId} paperTitle={turnPaperTitle} paperPath={turnPaperPath} enableRichBlocks={enableRichBlocks} enableGenUi={enableGenUi} genUiFollowUpDisabled={askDisabled} genUiFollowUpDisabledReason={askDisabledReason} onGenUiFollowUp={onGenUiFollowUp}/>}
          {streaming && !final
            ? defaultWebOutputPluginRendererRegistry.renderStreamingPlaceholder(plugin, plugin.getTitle?.(split.spec))
            : defaultWebOutputPluginRendererRegistry.renderCard({
                plugin,
                spec: split.spec,
                answered,
                disabled: askDisabled,
                disabledReason: askDisabledReason,
                submitting: isSubmitting,
                error: submitError,
                onInteract
              })}
        </>;
      }
    }
  }
  // 轮次结束时搬出来的 final 行，内容刚才已经在执行面板里显示过：不重播入场动画，否则回答会先消失再淡入。
  // 首屏历史（replay）照常和其它行一起淡入。
  const assistant = final
    ? <AssistantMarkdown text={rawAssistantText} active={streaming} replay={settled} final animateEnter={replay} assistantLabel={assistantLabel} sessionId={sessionId} paperId={turnPaperId} paperTitle={turnPaperTitle} paperPath={turnPaperPath} enableRichBlocks={enableRichBlocks} enableGenUi={enableGenUi} genUiFollowUpDisabled={askDisabled} genUiFollowUpDisabledReason={askDisabledReason} onGenUiFollowUp={onGenUiFollowUp}/>
    : <AssistantMarkdown text={rawAssistantText} active={streaming} replay={settled} assistantLabel={assistantLabel} sessionId={sessionId} paperId={turnPaperId} paperTitle={turnPaperTitle} paperPath={turnPaperPath} enableRichBlocks={enableRichBlocks} enableGenUi={enableGenUi} genUiFollowUpDisabled={askDisabled} genUiFollowUpDisabledReason={askDisabledReason} onGenUiFollowUp={onGenUiFollowUp}/>;
  return assistant;
}, (prev, next) => prev.final === next.final && prev.streaming === next.streaming && prev.assistantLabel === next.assistantLabel && prev.sessionId === next.sessionId
  && prev.sentPrompt === next.sentPrompt
  && prev.turnPaperId === next.turnPaperId
  && prev.turnPaperTitle === next.turnPaperTitle
  && prev.turnPaperPath === next.turnPaperPath
  && prev.recoveryRecord === next.recoveryRecord
  && prev.askUserQuestionXmlEnabled === next.askUserQuestionXmlEnabled
  && prev.outputPluginRegistry === next.outputPluginRegistry
  && sameStringSet(prev.enabledOutputPluginIds, next.enabledOutputPluginIds)
  && prev.askAnswersByQuestionId === next.askAnswersByQuestionId
  && prev.pluginInteractionsByKey === next.pluginInteractionsByKey
  && prev.submittingAskId === next.submittingAskId
  && prev.submittingPluginKey === next.submittingPluginKey
  && prev.askSubmitErrors === next.askSubmitErrors
  && prev.pluginSubmitErrors === next.pluginSubmitErrors
  && prev.askDisabled === next.askDisabled
  && prev.askDisabledReason === next.askDisabledReason
  && prev.onSubmitAskAnswer === next.onSubmitAskAnswer
  && prev.onSkipAskQuestion === next.onSkipAskQuestion
  && prev.onInteractOutputPlugin === next.onInteractOutputPlugin
  && prev.onGenUiFollowUp === next.onGenUiFollowUp
  && prev.sessionCwd === next.sessionCwd
  && prev.onOpenLiveTerminal === next.onOpenLiveTerminal
  && prev.onResolveHerderPermission === next.onResolveHerderPermission
  && prev.resolvingHerderPermissionId === next.resolvingHerderPermissionId
  && Boolean(prev.liveTerminalActive) === Boolean(next.liveTerminalActive)
  && prev.event.timestamp === next.event.timestamp
  && eventRenderSignature(prev.event) === eventRenderSignature(next.event)
  // error/warning/permission 卡片的 payload 变化也要刷新；text 长度已在签名内。
  && (prev.event.data.origin ?? '') === (next.event.data.origin ?? '')
  && sameEventStatus(prev.event.data.status, next.event.data.status)
  && (prev.event.data.message ?? '') === (next.event.data.message ?? '')
  && (prev.event.data.title ?? '') === (next.event.data.title ?? '')
  && (prev.event.data.preview ?? '') === (next.event.data.preview ?? '')
  && (prev.event.data.resolvedVia ?? '') === (next.event.data.resolvedVia ?? ''));

function sameEventStatus(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if ((a ?? '') === (b ?? '')) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) {
      if (a[i] !== b[i]) return false;
    }
    return true;
  }
  const aRec = a as Record<string, unknown>;
  const bRec = b as Record<string, unknown>;
  const aKeys = Object.keys(aRec);
  const bKeys = Object.keys(bRec);
  if (aKeys.length !== bKeys.length) return false;
  for (const key of aKeys) {
    if (aRec[key] !== bRec[key]) return false;
  }
  return true;
}

const imageExtensions = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.svg']);
function stripImageReferenceLines(text: string): string {
  return text.split('\n').filter(line => {
    const match = line.match(/^(?:\/file|\[文件\]|\[图片\])\s+(.+)$/);
    if (!match) return true;
    const path = match[1]!.trim();
    const ext = path.split('.').pop()?.toLowerCase();
    if (!ext || !imageExtensions.has(`.${ext}`)) return true;
    return !path.includes('.agentdock/uploads');
  }).join('\n');
}
