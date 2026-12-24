import { forwardRef, memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { QRCodeSVG } from 'qrcode.react';
import type { Locale } from '@agent-dock/agent-dock-shared';
import {
  AlertTriangle,
  BookOpen,
  Bot,
  BrainCircuit,
  Check,
  CircleX,
  Clock,
  Compass,
  Database,
  EyeOff,
  FilePenLine,
  FlaskConical,
  FolderOpen,
  GitBranch,
  Globe2,
  Hash,
  Image,
  ListTodo,
  MessageCircleQuestion,
  MessageSquare,
  Plug,
  Search,
  Sparkles,
  Square,
  StickyNote,
  Terminal,
  User,
  Users,
  Workflow,
  Wrench
} from 'lucide-react';
import { AgentIcon } from './AgentIcon';
import { KittenMark } from './BrandLogo';
import { applyBalancedTableColumnWidths } from './context-menu/table-export';
import { useBi, useLocale } from './i18n';
import { MarkdownContent } from './MarkdownContent';
import { formatSendTime } from './send-time';
import {
  clampShareImageWidth,
  resolveShareImageWidthTier,
  SHARE_IMAGE_DEFAULT_WIDTH
} from './share-image-width';
import type { ToolKind } from './tool-presentation';
import {
  formatCardEyebrowMeta,
  groupMaskedKeysByEntry,
  makeActivityStepRedactionKey,
  makeBlockRedactionKey,
  parseEntryMaskedSignature,
  type MarkdownBlockUnit,
  type ShareCardActivityStep,
  type ShareCardActivitySummary,
  type TraceShareCardEntry,
  type TraceShareCardTheme
} from './trace-image-export-model';
import './TraceShareCard.css';

export const AGENT_DOCK_REPO_URL = 'https://github.com/coding-ax/agent-dock';
export const AGENT_DOCK_REPO_DISPLAY = 'github.com/coding-ax/agent-dock';

const useIsomorphicLayoutEffect = typeof window !== 'undefined' ? useLayoutEffect : useEffect;

export interface TraceShareCardProps {
  sessionId?: string;
  sessionTitle: string;
  agentId?: string;
  agentName?: string;
  modelLabel?: string;
  entries: readonly TraceShareCardEntry[];
  cardTheme: TraceShareCardTheme;
  cardWidthPx?: number;
  showTopicEyebrow: boolean;
  hideSenderAndTime: boolean;
  showFooterAndQr: boolean;
  enableRichBlocks?: boolean;
  maskedBlockKeys: ReadonlySet<string>;
  onToggleMaskBlock?: (blockKey: string) => void;
  interactive?: boolean;
}

function ShareToolKindIcon({ kind, size = 13 }: { kind: ToolKind; size?: number }) {
  if (kind === 'read') return <BookOpen size={size} className="shrink-0"/>;
  if (kind === 'edit') return <FilePenLine size={size} className="shrink-0"/>;
  if (kind === 'list') return <FolderOpen size={size} className="shrink-0"/>;
  if (kind === 'search') return <Search size={size} className="shrink-0"/>;
  if (kind === 'web') return <Globe2 size={size} className="shrink-0"/>;
  if (kind === 'browser') return <Compass size={size} className="shrink-0"/>;
  if (kind === 'git') return <GitBranch size={size} className="shrink-0"/>;
  if (kind === 'test') return <FlaskConical size={size} className="shrink-0"/>;
  if (kind === 'database') return <Database size={size} className="shrink-0"/>;
  if (kind === 'agent') return <Users size={size} className="shrink-0"/>;
  if (kind === 'workflow') return <Workflow size={size} className="shrink-0"/>;
  if (kind === 'question') return <MessageCircleQuestion size={size} className="shrink-0"/>;
  if (kind === 'plan') return <ListTodo size={size} className="shrink-0"/>;
  if (kind === 'task') return <Clock size={size} className="shrink-0"/>;
  if (kind === 'skill') return <Sparkles size={size} className="shrink-0"/>;
  if (kind === 'image') return <Image size={size} className="shrink-0"/>;
  if (kind === 'mcp') return <Plug size={size} className="shrink-0"/>;
  if (kind === 'note') return <StickyNote size={size} className="shrink-0"/>;
  if (kind === 'terminal') return <Terminal size={size} className="shrink-0"/>;
  return <Wrench size={size} className="shrink-0"/>;
}

const RedactableBlock = memo(function RedactableBlock({
  blockKey,
  masked,
  interactive,
  onToggle,
  compact = false,
  className = '',
  children
}: {
  blockKey: string;
  masked: boolean;
  interactive: boolean;
  onToggle?: (key: string) => void;
  compact?: boolean;
  className?: string;
  children: ReactNode;
}) {
  const L = useBi();

  const handleActivate = () => {
    if (!interactive || !onToggle) return;
    onToggle(blockKey);
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (!interactive || !onToggle) return;
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      onToggle(blockKey);
    }
  };

  if (masked) {
    return (
      <button
        type="button"
        data-testid={`share-redacted-block-${blockKey}`}
        data-redacted-block="true"
        data-block-key={blockKey}
        onClick={handleActivate}
        aria-label={L('已遮蔽内容，点击恢复显示', 'Redacted block, click to restore')}
        className={`ui-share-redacted-bar ${compact ? 'min-h-[30px] px-3 py-1 text-[11.5px]' : ''} ${className}`}
      >
        <EyeOff size={compact ? 12 : 13} className="shrink-0 opacity-75"/>
        <span>{L('已遮蔽', 'Redacted')}</span>
        <span className="ui-share-redacted-restore-hint opacity-75" data-export-ignore="true">
          · {L('点击恢复', 'Click to restore')}
        </span>
      </button>
    );
  }

  if (!interactive) {
    return <div className={className} data-block-key={blockKey}>{children}</div>;
  }

  return (
    <div
      role="button"
      tabIndex={0}
      data-testid={`share-block-${blockKey}`}
      data-block-key={blockKey}
      aria-label={L('点击遮蔽此内容块', 'Click to redact this block')}
      onClick={handleActivate}
      onKeyDown={handleKeyDown}
      className={`ui-share-redactable ${compact ? 'px-1.5 py-0.5 -mx-1.5' : 'px-2 py-1 -mx-2'} ${className}`}
    >
      <span className="ui-share-redactable-badge" data-export-ignore="true" aria-hidden="true">
        <EyeOff size={10.5}/>
        <span>{L('遮蔽', 'Redact')}</span>
      </span>
      <div className="pointer-events-none select-none">{children}</div>
    </div>
  );
});

export const ShareMarkdownListItemRow = memo(function ShareMarkdownListItemRow({
  blockKey,
  markdown,
  taskChecked,
  masked,
  sessionId,
  cardTheme,
  enableRichBlocks,
  interactive,
  onToggleMaskBlock
}: {
  blockKey: string;
  markdown: string;
  taskChecked?: boolean;
  masked: boolean;
  sessionId?: string;
  cardTheme: TraceShareCardTheme;
  enableRichBlocks: boolean;
  interactive: boolean;
  onToggleMaskBlock?: (key: string) => void;
}) {
  const itemTask = taskChecked !== undefined;
  return (
    <li className={`ui-share-list-item ${itemTask ? 'ui-share-list-item--task' : ''}`}>
      {itemTask && !masked && (
        <span
          className="ui-md-checkbox"
          data-checked={taskChecked ? 'true' : 'false'}
          aria-hidden="true"
        >
          {taskChecked ? <Check size={11} strokeWidth={2.8}/> : null}
        </span>
      )}
      <RedactableBlock
        blockKey={blockKey}
        masked={masked}
        interactive={interactive}
        onToggle={onToggleMaskBlock}
        compact
      >
        <div className="markdown text-[14px] leading-[1.68] text-zinc-800">
          <MarkdownContent
            sessionId={sessionId}
            enableRichBlocks={enableRichBlocks}
            themeMode={cardTheme}
            staticExport
            showLinkedImageThumbnails={false}
          >
            {markdown}
          </MarkdownContent>
        </div>
      </RedactableBlock>
    </li>
  );
});

export const ShareMarkdownBlockRow = memo(function ShareMarkdownBlockRow({
  blockKey,
  markdown,
  masked,
  sessionId,
  cardTheme,
  enableRichBlocks,
  highlightSlashCommands,
  interactive,
  onToggleMaskBlock
}: {
  blockKey: string;
  markdown: string;
  masked: boolean;
  sessionId?: string;
  cardTheme: TraceShareCardTheme;
  enableRichBlocks: boolean;
  highlightSlashCommands: boolean;
  interactive: boolean;
  onToggleMaskBlock?: (key: string) => void;
}) {
  return (
    <RedactableBlock
      blockKey={blockKey}
      masked={masked}
      interactive={interactive}
      onToggle={onToggleMaskBlock}
    >
      <div className="markdown text-[14.5px] leading-[1.7] text-zinc-800">
        <MarkdownContent
          sessionId={sessionId}
          enableRichBlocks={enableRichBlocks}
          highlightSlashCommands={highlightSlashCommands}
          themeMode={cardTheme}
          staticExport
          showLinkedImageThumbnails={false}
        >
          {markdown}
        </MarkdownContent>
      </div>
    </RedactableBlock>
  );
});

export const ShareMarkdownBlocks = memo(function ShareMarkdownBlocks({
  itemId,
  blocks,
  sessionId,
  cardTheme,
  enableRichBlocks,
  highlightSlashCommands = false,
  maskedSignature,
  onToggleMaskBlock,
  interactive
}: {
  itemId: string;
  blocks: readonly MarkdownBlockUnit[];
  sessionId?: string;
  cardTheme: TraceShareCardTheme;
  enableRichBlocks: boolean;
  highlightSlashCommands?: boolean;
  maskedSignature: string;
  onToggleMaskBlock?: (key: string) => void;
  interactive: boolean;
}) {
  const maskedBlockKeys = useMemo(() => parseEntryMaskedSignature(maskedSignature), [maskedSignature]);

  return (
    <div className="space-y-2">
      {blocks.map(unit => {
        if (unit.kind === 'list') {
          const isTaskList = unit.items.some(item => item.taskChecked !== undefined);
          const ListTag = unit.ordered ? 'ol' : 'ul';
          const listClass = isTaskList
            ? 'ui-share-list ui-share-list--task'
            : unit.ordered
              ? 'ui-share-list ui-share-list--ordered'
              : 'ui-share-list ui-share-list--unordered';
          return (
            <ListTag
              key={`${itemId}:list:${unit.blockIndex}`}
              start={unit.ordered && unit.start !== 1 ? unit.start : undefined}
              className={listClass}
            >
              {unit.items.map(listItem => {
                const blockKey = makeBlockRedactionKey(itemId, unit.blockIndex, listItem.itemIndex);
                return (
                  <ShareMarkdownListItemRow
                    key={blockKey}
                    blockKey={blockKey}
                    markdown={listItem.markdown}
                    taskChecked={listItem.taskChecked}
                    masked={maskedBlockKeys.has(blockKey)}
                    sessionId={sessionId}
                    cardTheme={cardTheme}
                    enableRichBlocks={enableRichBlocks}
                    interactive={interactive}
                    onToggleMaskBlock={onToggleMaskBlock}
                  />
                );
              })}
            </ListTag>
          );
        }

        const blockKey = makeBlockRedactionKey(itemId, unit.blockIndex);
        return (
          <ShareMarkdownBlockRow
            key={blockKey}
            blockKey={blockKey}
            markdown={unit.markdown}
            masked={maskedBlockKeys.has(blockKey)}
            sessionId={sessionId}
            cardTheme={cardTheme}
            enableRichBlocks={enableRichBlocks}
            highlightSlashCommands={highlightSlashCommands && unit.blockIndex === 0}
            interactive={interactive}
            onToggleMaskBlock={onToggleMaskBlock}
          />
        );
      })}
    </div>
  );
});

export const ShareActivityCard = memo(function ShareActivityCard({
  itemId,
  activity,
  sessionId,
  cardTheme,
  enableRichBlocks,
  maskedSignature,
  onToggleMaskBlock,
  interactive
}: {
  itemId: string;
  activity: ShareCardActivitySummary;
  sessionId?: string;
  cardTheme: TraceShareCardTheme;
  enableRichBlocks: boolean;
  maskedSignature: string;
  onToggleMaskBlock?: (key: string) => void;
  interactive: boolean;
}) {
  const L = useBi();
  const maskedBlockKeys = useMemo(() => parseEntryMaskedSignature(maskedSignature), [maskedSignature]);
  const StatusIcon =
    activity.status === 'failed'
      ? CircleX
      : activity.status === 'interrupted'
        ? Square
        : activity.status === 'incomplete'
          ? AlertTriangle
          : Check;
  const statusTone =
    activity.status === 'failed'
      ? 'text-red-500'
      : activity.status === 'interrupted'
        ? 'text-zinc-400'
        : activity.status === 'incomplete'
          ? 'text-amber-500'
          : 'text-emerald-600';

  const renderStep = (step: ShareCardActivityStep) => {
    const stepKey = makeActivityStepRedactionKey(itemId, step.id);
    const masked = maskedBlockKeys.has(stepKey);

    if (step.kind === 'tools' && step.tools && step.tools.length > 0) {
      return (
        <div key={step.id} className="space-y-1.5">
          <RedactableBlock
            blockKey={stepKey}
            masked={masked}
            interactive={interactive}
            onToggle={onToggleMaskBlock}
            compact
          >
            <div className="flex items-start gap-2 text-[12.5px] leading-5 text-zinc-600">
              <span className={`mt-0.5 shrink-0 ${step.failed ? 'text-red-500' : 'text-zinc-400'}`}>
                <ShareToolKindIcon kind={step.toolKind ?? 'tool'} size={13}/>
              </span>
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-baseline justify-between gap-2">
                  <span className="font-medium text-zinc-700 [overflow-wrap:anywhere]">{step.title}</span>
                  {step.meta && (
                    <span className="shrink-0 whitespace-nowrap text-[11px] tabular-nums text-zinc-400">
                      {step.meta}
                    </span>
                  )}
                </div>
                {step.subtitle && step.tools.length === 1 && !step.tools[0]!.expandedLines && (
                  <div className="mt-0.5 font-mono text-[11.5px] leading-4 text-zinc-500 [overflow-wrap:anywhere]">
                    {step.subtitle}
                  </div>
                )}
              </div>
            </div>
          </RedactableBlock>

          {!masked && step.tools.some(tool => tool.expandedLines && tool.expandedLines.length > 0) && (
            <div className="ml-5 space-y-1.5 border-l border-zinc-200 pl-3">
              {step.tools.map((tool, toolIdx) => {
                const toolKey = makeActivityStepRedactionKey(itemId, step.id, toolIdx);
                const toolMasked = maskedBlockKeys.has(toolKey);
                return (
                  <RedactableBlock
                    key={tool.id}
                    blockKey={toolKey}
                    masked={toolMasked}
                    interactive={interactive}
                    onToggle={onToggleMaskBlock}
                    compact
                  >
                    <div className="space-y-1">
                      <div className="flex items-center gap-1.5 text-[11.5px] text-zinc-600">
                        <ShareToolKindIcon kind={tool.kind} size={11.5}/>
                        <span className="font-medium text-zinc-700">{tool.label}</span>
                        {tool.detail && (
                          <span className="font-mono text-[11px] text-zinc-400 [overflow-wrap:anywhere]">
                            {tool.detail}
                          </span>
                        )}
                        {tool.elapsed && (
                          <span className="ml-auto shrink-0 tabular-nums text-[10.5px] text-zinc-400">
                            {tool.elapsed}
                          </span>
                        )}
                      </div>
                      {tool.expandedLines && tool.expandedLines.length > 0 && (
                        <pre className="m-0 whitespace-pre-wrap break-words rounded-lg border border-zinc-200/80 bg-[rgb(var(--code-bg))] px-2.5 py-2 font-mono text-[11px] leading-[1.55] text-zinc-600">
                          {tool.expandedLines.join('\n')}
                          {tool.omittedLineCount
                            ? `\n… ${L(`其余 ${tool.omittedLineCount} 行已省略`, `${tool.omittedLineCount} more lines omitted`)}`
                            : ''}
                        </pre>
                      )}
                    </div>
                  </RedactableBlock>
                );
              })}
            </div>
          )}
        </div>
      );
    }

    const StepIcon =
      step.kind === 'thinking'
        ? BrainCircuit
        : step.kind === 'terminal'
          ? Terminal
          : MessageSquare;

    return (
      <RedactableBlock
        key={step.id}
        blockKey={stepKey}
        masked={masked}
        interactive={interactive}
        onToggle={onToggleMaskBlock}
        compact
      >
        <div className="flex items-start gap-2 text-[12.5px] leading-5 text-zinc-600">
          <StepIcon size={13} className="mt-1 shrink-0 text-zinc-400"/>
          <div className="min-w-0 flex-1 space-y-1">
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <span className="font-medium text-zinc-700 [overflow-wrap:anywhere]">{step.title}</span>
              {step.meta && (
                <span className="shrink-0 whitespace-nowrap text-[11px] tabular-nums text-zinc-400">
                  {step.meta}
                </span>
              )}
            </div>
            {step.bodyMarkdown && (
              <div className="markdown text-[12.5px] leading-[1.6] text-zinc-600">
                <MarkdownContent
                  sessionId={sessionId}
                  enableRichBlocks={enableRichBlocks}
                  themeMode={cardTheme}
                  staticExport
                  showLinkedImageThumbnails={false}
                >
                  {step.bodyMarkdown}
                </MarkdownContent>
              </div>
            )}
            {step.codeLines && step.codeLines.length > 0 && (
              <pre className="m-0 whitespace-pre-wrap break-words rounded-lg border border-zinc-200/80 bg-[rgb(var(--code-bg))] px-2.5 py-2 font-mono text-[11px] leading-[1.55] text-zinc-600">
                {step.codeLines.join('\n')}
                {step.omittedLineCount
                  ? `\n… ${L(`其余 ${step.omittedLineCount} 行已省略`, `${step.omittedLineCount} more lines omitted`)}`
                  : ''}
              </pre>
            )}
          </div>
        </div>
      </RedactableBlock>
    );
  };

  return (
    <div
      data-testid="share-card-activity"
      className="rounded-xl border border-zinc-200/90 bg-zinc-50/75 px-3.5 py-3"
    >
      <div className="flex items-center gap-2 text-[12px] font-medium text-zinc-500">
        <StatusIcon size={13} className={`shrink-0 ${statusTone}`}/>
        <span>
          {activity.elapsed
            ? L(`执行过程 · ${activity.elapsed}`, `Execution Trace · ${activity.elapsed}`)
            : L('执行过程', 'Execution Trace')}
        </span>
        <span className="text-zinc-300">·</span>
        <span className="tabular-nums">
          {L(`${activity.stepCount} 步`, `${activity.stepCount} ${activity.stepCount === 1 ? 'step' : 'steps'}`)}
        </span>
      </div>
      <div className="mt-2 space-y-2 border-t border-zinc-200/75 pt-2.5">
        {activity.steps.map(renderStep)}
      </div>
    </div>
  );
});

export interface ShareCardEntryItemProps {
  entry: TraceShareCardEntry;
  maskedSignature: string;
  hasTopGap: boolean;
  hasTopDivider: boolean;
  sessionId?: string;
  agentId?: string;
  agentName?: string;
  cardTheme: TraceShareCardTheme;
  hideSenderAndTime: boolean;
  enableRichBlocks: boolean;
  interactive: boolean;
  onToggleMaskBlock?: (key: string) => void;
  referenceNowMs: number;
  locale: Locale;
}

export const ShareCardEntryItem = memo(function ShareCardEntryItem({
  entry,
  maskedSignature,
  hasTopGap,
  hasTopDivider,
  sessionId,
  agentId,
  agentName,
  cardTheme,
  hideSenderAndTime,
  enableRichBlocks,
  interactive,
  onToggleMaskBlock,
  referenceNowMs,
  locale
}: ShareCardEntryItemProps) {
  const displaySpeaker = hideSenderAndTime ? entry.anonymizedSpeakerLabel : entry.speakerLabel;
  const displayTime = useMemo(
    () => (!hideSenderAndTime && entry.timestamp ? formatSendTime(entry.timestamp, new Date(referenceNowMs), locale) : ''),
    [hideSenderAndTime, entry.timestamp, referenceNowMs, locale]
  );

  if (entry.role === 'activity' && entry.activity) {
    return (
      <ShareActivityCard
        itemId={entry.id}
        activity={entry.activity}
        sessionId={sessionId}
        cardTheme={cardTheme}
        enableRichBlocks={enableRichBlocks}
        maskedSignature={maskedSignature}
        onToggleMaskBlock={onToggleMaskBlock}
        interactive={interactive}
      />
    );
  }

  if (entry.role === 'user') {
    return (
      <section
        data-testid="share-card-user-entry"
        className={`rounded-2xl border border-zinc-200/80 bg-[rgb(var(--bubble))] px-4 py-3.5 ${hasTopGap ? 'mt-1' : ''}`}
      >
        <div className="mb-2 flex items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2">
            <span className="grid h-5 w-5 shrink-0 place-items-center rounded-full bg-zinc-200/90 text-zinc-700">
              {entry.kind === 'assistant_reply' && !hideSenderAndTime ? (
                <span aria-hidden="true" className="text-[11px] leading-none">🐾</span>
              ) : (
                <User size={11.5}/>
              )}
            </span>
            <span className="truncate text-[12px] font-semibold text-zinc-700">
              {displaySpeaker}
            </span>
          </div>
          {displayTime && (
            <span className="shrink-0 whitespace-nowrap text-[11px] tabular-nums text-zinc-400">
              {displayTime}
            </span>
          )}
        </div>
        {entry.blocks && entry.blocks.length > 0 && (
          <ShareMarkdownBlocks
            itemId={entry.id}
            blocks={entry.blocks}
            sessionId={sessionId}
            cardTheme={cardTheme}
            enableRichBlocks={enableRichBlocks}
            highlightSlashCommands
            maskedSignature={maskedSignature}
            onToggleMaskBlock={onToggleMaskBlock}
            interactive={interactive}
          />
        )}
      </section>
    );
  }

  if (entry.role === 'system') {
    const isError = entry.kind === 'error';
    const isWarning = entry.kind === 'warning';
    const boxClass = isError
      ? 'border-red-200 bg-red-50/70'
      : isWarning
        ? 'border-amber-200 bg-amber-50/70'
        : 'border-zinc-200 bg-zinc-50/70';
    const headingTone = isError
      ? 'text-red-800'
      : isWarning
        ? 'text-amber-800'
        : 'text-zinc-700';
    return (
      <section
        data-testid={`share-card-${entry.kind}-entry`}
        className={`rounded-xl border px-4 py-3 ${boxClass}`}
      >
        <div className={`mb-2 flex items-center justify-between gap-2 text-[12px] font-semibold ${headingTone}`}>
          <span className="inline-flex items-center gap-1.5">
            {isError ? <CircleX size={13}/> : isWarning ? <AlertTriangle size={13}/> : <Terminal size={13}/>}
            <span>{displaySpeaker}</span>
          </span>
          {displayTime && (
            <span className="font-normal tabular-nums text-zinc-400">{displayTime}</span>
          )}
        </div>
        {entry.blocks && entry.blocks.length > 0 && (
          <ShareMarkdownBlocks
            itemId={entry.id}
            blocks={entry.blocks}
            sessionId={sessionId}
            cardTheme={cardTheme}
            enableRichBlocks={enableRichBlocks}
            maskedSignature={maskedSignature}
            onToggleMaskBlock={onToggleMaskBlock}
            interactive={interactive}
          />
        )}
      </section>
    );
  }

  return (
    <article
      data-testid="share-card-assistant-entry"
      className={hasTopDivider ? 'border-t border-zinc-100 pt-5' : ''}
    >
      <div className="mb-3 flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <span className="grid h-6 w-6 shrink-0 place-items-center rounded-lg border border-zinc-200 bg-zinc-50 text-zinc-700">
            {hideSenderAndTime ? (
              <Bot size={13.5}/>
            ) : (
              <AgentIcon
                agentId={agentId}
                agentName={agentName}
                size={14}
                onDark={cardTheme === 'dark'}
              />
            )}
          </span>
          <span className="truncate text-[13px] font-semibold text-zinc-900">
            {displaySpeaker}
          </span>
        </div>
        {displayTime && (
          <span className="shrink-0 whitespace-nowrap text-[11.5px] tabular-nums text-zinc-400">
            {displayTime}
          </span>
        )}
      </div>
      {entry.blocks && entry.blocks.length > 0 && (
        <ShareMarkdownBlocks
          itemId={entry.id}
          blocks={entry.blocks}
          sessionId={sessionId}
          cardTheme={cardTheme}
          enableRichBlocks={enableRichBlocks}
          maskedSignature={maskedSignature}
          onToggleMaskBlock={onToggleMaskBlock}
          interactive={interactive}
        />
      )}
    </article>
  );
});

export const TraceShareCard = forwardRef<HTMLDivElement, TraceShareCardProps>(function TraceShareCard(
  {
    sessionId,
    sessionTitle,
    agentId,
    agentName,
    modelLabel,
    entries,
    cardTheme,
    cardWidthPx = SHARE_IMAGE_DEFAULT_WIDTH,
    showTopicEyebrow,
    hideSenderAndTime,
    showFooterAndQr,
    enableRichBlocks = true,
    maskedBlockKeys,
    onToggleMaskBlock,
    interactive = true
  },
  forwardedRef
) {
  const L = useBi();
  const locale = useLocale();
  const localCardRef = useRef<HTMLDivElement | null>(null);
  const setCardNode = useCallback((node: HTMLDivElement | null) => {
    localCardRef.current = node;
    if (typeof forwardedRef === 'function') forwardedRef(node);
    else if (forwardedRef) forwardedRef.current = node;
  }, [forwardedRef]);

  const resolvedWidthPx = clampShareImageWidth(cardWidthPx);
  const widthTier = resolveShareImageWidthTier(resolvedWidthPx);
  const [referenceNowMs] = useState(() => Date.now());
  const maskedSignatureByEntry = useMemo(
    () => groupMaskedKeysByEntry(maskedBlockKeys),
    [maskedBlockKeys]
  );

  useIsomorphicLayoutEffect(() => {
    const innerWidth = Math.max(240, resolvedWidthPx - 106);
    applyBalancedTableColumnWidths(localCardRef.current, innerWidth);
  }, [resolvedWidthPx, entries, maskedBlockKeys]);

  const firstTimestamp = entries.find(entry => entry.timestamp)?.timestamp;
  const eyebrowMeta = formatCardEyebrowMeta({
    entryCount: entries.length,
    timestamp: firstTimestamp,
    hideSenderAndTime,
    locale,
    now: new Date(referenceNowMs)
  });

  const wordmarkSrc = cardTheme === 'dark' ? '/brand/wordmark-dark.svg' : '/brand/wordmark-light.svg';

  return (
    <div
      ref={setCardNode}
      data-testid="trace-share-card"
      data-card-theme={cardTheme}
      data-card-width={resolvedWidthPx}
      data-card-width-tier={widthTier}
      style={{ width: `${resolvedWidthPx}px` }}
      className="ui-share-card-scope ui-share-card-frame shrink-0"
    >
      <div className="ui-share-card-surface">
        {/* Topic Eyebrow */}
        {showTopicEyebrow && (
          <header
            data-testid="share-card-eyebrow"
            className="flex items-center justify-between gap-4 border-b border-zinc-200/80 px-7 py-4"
          >
            <div className="flex min-w-0 items-center gap-2">
              <span className="grid h-5 w-5 shrink-0 place-items-center rounded-md bg-zinc-100 text-zinc-500">
                <Hash size={12} strokeWidth={2.4}/>
              </span>
              <span className="truncate text-[14.5px] font-semibold tracking-[-.015em] text-zinc-900">
                {sessionTitle}
              </span>
            </div>
            <div className="flex shrink-0 items-center gap-2 text-[11.5px] tabular-nums text-zinc-500">
              {!hideSenderAndTime && modelLabel && (
                <span className="rounded-full border border-zinc-200 bg-zinc-50 px-2 py-0.5 font-mono text-[10.5px] text-zinc-600">
                  {modelLabel}
                </span>
              )}
              <span className="whitespace-nowrap">{eyebrowMeta}</span>
            </div>
          </header>
        )}

        {/* Main Excerpt Body */}
        <div className="space-y-5 px-7 py-6">
          {entries.length === 0 ? (
            <div className="rounded-xl border border-dashed border-zinc-200 px-5 py-10 text-center text-[13px] text-zinc-500">
              {L('请至少选择一条对话或过程块以预览图片', 'Select at least one message or trace block to preview.')}
            </div>
          ) : (
            entries.map((entry, idx) => (
              <ShareCardEntryItem
                key={entry.id}
                entry={entry}
                maskedSignature={maskedSignatureByEntry.get(entry.id) ?? ''}
                hasTopGap={idx > 0}
                hasTopDivider={idx > 0 && entries[idx - 1]?.role === 'assistant'}
                sessionId={sessionId}
                agentId={agentId}
                agentName={agentName}
                cardTheme={cardTheme}
                hideSenderAndTime={hideSenderAndTime}
                enableRichBlocks={enableRichBlocks}
                interactive={interactive}
                onToggleMaskBlock={onToggleMaskBlock}
                referenceNowMs={referenceNowMs}
                locale={locale}
              />
            ))
          )}
        </div>

        {/* Source Attribution Footer & QR Code */}
        {showFooterAndQr && (
          <footer
            data-testid="share-card-footer"
            className="flex items-center justify-between gap-4 border-t border-zinc-200/80 bg-zinc-50/55 px-7 py-4"
          >
            <div className="flex min-w-0 items-center gap-3">
              <KittenMark size={26}/>
              <div className="min-w-0">
                <img
                  src={wordmarkSrc}
                  alt="AgentDock"
                  height={13}
                  width={95}
                  draggable={false}
                  className="ui-pixelated block h-[13px] w-auto object-contain object-left select-none"
                />
                <div className="mt-1 truncate text-[11px] leading-4 text-zinc-500">
                  {L('本地优先 AI Agent 工作台', 'Local-first Agent Workspace')}
                </div>
              </div>
            </div>

            <div className="flex shrink-0 items-center gap-3">
              <div className="text-right">
                <div className="font-mono text-[11px] font-medium leading-4 text-zinc-700">
                  {AGENT_DOCK_REPO_DISPLAY}
                </div>
                <div className="mt-0.5 text-[10.5px] leading-4 text-zinc-400">
                  {L('扫码访问项目主页', 'Scan to view repo')}
                </div>
              </div>
              <div
                data-testid="share-card-qr"
                className="shrink-0 rounded-lg border border-zinc-200 bg-[#ffffff] p-1.5 shadow-[0_1px_2px_rgba(0,0,0,.05)]"
              >
                <QRCodeSVG
                  value={AGENT_DOCK_REPO_URL}
                  size={44}
                  marginSize={0}
                  bgColor="#ffffff"
                  fgColor="#111113"
                />
              </div>
            </div>
          </footer>
        )}
      </div>
    </div>
  );
});
