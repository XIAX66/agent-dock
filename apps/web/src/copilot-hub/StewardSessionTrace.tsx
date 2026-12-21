import { useEffect, useMemo, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { AlertCircle, AlertTriangle, Brain, ChevronRight, Loader2, Play, Square, Wrench } from 'lucide-react';
import { STEWARD_PROPOSAL_PLUGIN_ID, type StewardActionProposal, type StewardApplyProposalInput, type StewardState } from '@agent-dock/agent-dock-shared';
import { api, type DockEvent, type Task } from '../api';
import { useBi } from '../i18n';
import { MarkdownContent } from '../MarkdownContent';
import { useBufferedEventStream } from '../useBufferedEventStream';
import { StewardProposalCard } from './StewardProposalCard';
import { formatCompactTokens } from './workstream-model';

interface TraceToolItem {
  id: string;
  name: string;
  status: string;
  inputPreview?: string;
  outputPreview?: string;
}

export interface TraceTurn {
  id: string;
  prompt: string;
  createdAt: string;
  status: string;
  thinking: string;
  tools: TraceToolItem[];
  answer: string;
  directiveRaw?: string;
  directiveStreaming?: boolean;
  error?: string;
  tokens?: number;
}

function clock(iso: string) {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  const today = new Date();
  const sameDay = date.toDateString() === today.toDateString();
  const hm = `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
  return sameDay ? hm : `${date.getMonth() + 1}/${date.getDate()} ${hm}`;
}

const DIRECTIVE_KEYS = new Set(['workstreams', 'proposals', 'preferences']);

function isStewardDirectiveJson(raw: string): boolean {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false;
    const keys = Object.keys(parsed as Record<string, unknown>);
    if (keys.length === 0) return false;
    return keys.every(key => DIRECTIVE_KEYS.has(key));
  } catch {
    return false;
  }
}

function prettyJson(raw: string): string {
  try {
    return JSON.stringify(JSON.parse(raw), null, 2);
  } catch {
    return raw;
  }
}

const INTERNAL_TAG_RE = /<(agentdock-[a-z0-9_-]+|system-reminder|system_reminder|system-instruction|system_instruction|internal-note|steward-internal)(?:\s[^>]*)?>[\s\S]*?<\/\1>|<agentdock-[a-z0-9_-]+(?:\s[^>]*)?\/>/gi;
const HTML_COMMENT_RE = /<!--[\s\S]*?-->/g;

/**
 * 按 CommonMark 行内代码语法（支持单/多反引号精确配对）将文本拆分为普通片段与行内代码片段，
 * 避免正则对多反引号或孤立反引号误切。
 */
function mapOutsideInlineCode(text: string, transform: (plain: string) => string): string {
  if (!text.includes('`')) return transform(text);
  let out = '';
  let plainStart = 0;
  let i = 0;
  const len = text.length;
  while (i < len) {
    if (text[i] !== '`') {
      i += 1;
      continue;
    }
    let tickEnd = i;
    while (tickEnd < len && text[tickEnd] === '`') tickEnd += 1;
    const tickCount = tickEnd - i;
    // 在同一行或后文中寻找等长闭合反引号（不跨空行）
    let closeStart = -1;
    let j = tickEnd;
    while (j < len) {
      if (text[j] === '\n' && text[j + 1] === '\n') break;
      if (text[j] === '`') {
        let end = j;
        while (end < len && text[end] === '`') end += 1;
        if (end - j === tickCount) {
          closeStart = end;
          break;
        }
        j = end;
        continue;
      }
      j += 1;
    }
    if (closeStart !== -1) {
      if (i > plainStart) out += transform(text.slice(plainStart, i));
      out += text.slice(i, closeStart);
      i = closeStart;
      plainStart = i;
    } else {
      i = tickEnd;
    }
  }
  if (plainStart < len) out += transform(text.slice(plainStart));
  return out;
}

/**
 * 剥离普通正文段中的 HTML 注释（如 `<!-- GOAL_COMPLETE -->`）与系统/协议内部 XML 标签，
 * 同时保护反引号包裹的行内代码片段不被误删。
 */
export function stripStewardInternalMarkers(segment: string): string {
  if (!segment) return '';
  return mapOutsideInlineCode(segment, part => part
    .replace(INTERNAL_TAG_RE, '')
    .replace(HTML_COMMENT_RE, ''));
}

const FENCE_OPEN_RE = /^([ \t]{0,3})(`{3,}|~{3,})([^\n]*)$/;

function isDirectiveFenceInfo(info: string): boolean {
  return info === 'steward-update'
    || info === 'json steward-update'
    || info.startsWith('steward-update ')
    || info.startsWith('json steward-update ');
}

/**
 * 从管家原始回复中提取面向用户的干净 Markdown 正文与折叠区结构化更新指令（Issue #135）：
 * - 使用 CommonMark 风格逐行围栏扫描器：精确支持 3+ 反引号/波浪线、嵌套围栏与空块；
 * - 剥离全部 `steward-update` 指令围栏块（及仅含 workstreams/proposals/preferences 的协议 JSON 块）并折叠至 `directiveRaw`；
 * - 剥离正文中的 HTML 注释（如 `<!-- GOAL_COMPLETE -->`）与 AgentDock/系统内部 XML 协议块，绝不误删合法代码块/行内代码；
 * - 流式输出未闭合 `steward-update` 围栏时抑制原始 JSON 外露并标记 `directiveStreaming`。
 */
export function extractStewardTraceText(text: string): {
  prose: string;
  directiveRaw?: string;
  directiveStreaming?: boolean;
} {
  if (!text?.trim()) return { prose: '' };
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  const directives: string[] = [];
  const proseParts: string[] = [];
  let plainLines: string[] = [];
  let directiveStreaming = false;

  const flushPlain = () => {
    if (plainLines.length === 0) return;
    proseParts.push(stripStewardInternalMarkers(plainLines.join('\n')));
    plainLines = [];
  };

  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    const openMatch = FENCE_OPEN_RE.exec(line);
    if (!openMatch) {
      plainLines.push(line);
      i += 1;
      continue;
    }

    const fenceMarker = openMatch[2]!;
    const fenceChar = fenceMarker[0]!;
    const fenceLen = fenceMarker.length;
    const rawInfo = (openMatch[3] ?? '').trim();
    const info = rawInfo.toLowerCase();
    // CommonMark：反引号围栏的 info string 不能包含反引号（否则属于行内代码而非代码块）
    if (fenceChar === '`' && rawInfo.includes('`')) {
      plainLines.push(line);
      i += 1;
      continue;
    }

    // 查找匹配的闭合围栏行（至多 3 空格缩进，同字符且长度不少于开围栏）
    let closeIdx = -1;
    for (let j = i + 1; j < lines.length; j += 1) {
      const closeMatch = /^[ \t]{0,3}(`{3,}|~{3,})[ \t]*$/.exec(lines[j]!);
      if (closeMatch && closeMatch[1]![0] === fenceChar && closeMatch[1]!.length >= fenceLen) {
        closeIdx = j;
        break;
      }
    }

    const explicitDirective = isDirectiveFenceInfo(info);
    if (closeIdx === -1) {
      if (explicitDirective) {
        flushPlain();
        directiveStreaming = true;
        break;
      }
      // 未闭合的普通代码块（例如流式输出中的代码示例），原样保留交由 MarkdownContent 流式渲染
      flushPlain();
      proseParts.push(lines.slice(i).join('\n'));
      break;
    }

    flushPlain();
    const body = lines.slice(i + 1, closeIdx).join('\n').trim();
    const implicitDirective = (info === 'json' || info === '') && isStewardDirectiveJson(body);
    if (explicitDirective || implicitDirective) {
      if (body) directives.push(prettyJson(body));
    } else {
      proseParts.push(lines.slice(i, closeIdx + 1).join('\n'));
    }
    i = closeIdx + 1;
  }

  flushPlain();

  const prose = proseParts
    .join('\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  const directiveRaw = directives.length > 0 ? directives.join('\n\n') : undefined;
  return {
    prose,
    ...(directiveRaw ? { directiveRaw } : {}),
    ...(directiveStreaming ? { directiveStreaming: true } : {})
  };
}

const PROTOCOL_PREAMBLE_RE = /^\[AgentDock[^\]]*协议\][\s\S]*?(?=\n\n(?!\[AgentDock)|$)/i;

/** 清理用户指令展示文本，剔除意外透出的系统/协议前缀或内部标签。 */
export function sanitizeStewardPrompt(prompt: string): string {
  if (!prompt?.trim()) return '';
  return stripStewardInternalMarkers(prompt.replace(/\r\n/g, '\n').replace(PROTOCOL_PREAMBLE_RE, ''))
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function stringifyPreview(value: unknown, max = 260): string | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  const raw = typeof value === 'string' ? value : (() => { try { return JSON.stringify(value, null, 2); } catch { return String(value); } })();
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  return trimmed.length > max ? `${trimmed.slice(0, max)}…` : trimmed;
}

export function buildStewardTurns(
  events: readonly DockEvent[],
  tasks: readonly Task[],
  tokensByTaskId: ReadonlyMap<string, number>
): TraceTurn[] {
  const sortedEvents = [...events].sort((a, b) => a.sequence - b.sequence);
  const taskById = new Map(tasks.map(t => [t.id, t]));
  const turns: TraceTurn[] = [];
  let current: TraceTurn | undefined;

  const ensureTurn = (taskId: string | undefined, createdAt: string, fallbackPrompt: string) => {
    if (taskId) {
      const existing = turns.find(item => item.id === taskId);
      if (existing) { current = existing; return existing; }
    }
    if (!current || (taskId && current.id !== taskId)) {
      const task = taskId ? taskById.get(taskId) : undefined;
      const id = taskId ?? `turn_${turns.length + 1}`;
      const next: TraceTurn = {
        id,
        prompt: task?.prompt ?? fallbackPrompt,
        createdAt: task?.createdAt ?? createdAt,
        status: task?.status ?? 'running',
        thinking: '',
        tools: [],
        answer: '',
        ...(taskId && tokensByTaskId.has(taskId) ? { tokens: tokensByTaskId.get(taskId) } : {})
      };
      turns.push(next);
      current = next;
    }
    return current;
  };

  for (const event of sortedEvents) {
    const data = (event.data ?? {}) as Record<string, unknown>;
    const taskId = typeof data.taskId === 'string' ? data.taskId : undefined;

    if (event.type === 'task' && data.task && typeof data.task === 'object') {
      const taskObj = data.task as { id?: unknown; prompt?: unknown; status?: unknown; createdAt?: unknown };
      if (typeof taskObj.id === 'string') {
        const turn = ensureTurn(
          taskObj.id,
          typeof taskObj.createdAt === 'string' ? taskObj.createdAt : event.timestamp,
          typeof taskObj.prompt === 'string' ? taskObj.prompt : ''
        );
        if (typeof taskObj.status === 'string') turn.status = taskObj.status;
        if (typeof taskObj.prompt === 'string' && taskObj.prompt && !turn.prompt) turn.prompt = taskObj.prompt;
      }
      continue;
    }

    if (event.type === 'text' && data.role === 'user') {
      const text = typeof data.text === 'string' ? data.text : '';
      const turn = ensureTurn(taskId, event.timestamp, text);
      if (text && !turn.prompt) turn.prompt = text;
      continue;
    }
    if (event.type === 'thinking') {
      const text = typeof data.text === 'string' ? data.text : '';
      if (!text) continue;
      const turn = ensureTurn(taskId, event.timestamp, '');
      turn.thinking += text;
      continue;
    }
    if (event.type === 'tool_call') {
      const turn = ensureTurn(taskId, event.timestamp, '');
      const toolId = String(data.toolCallId ?? data.callId ?? data.id ?? `tool_${turn.tools.length + 1}`);
      const name = String(data.name ?? data.title ?? data.tool ?? 'tool');
      const status = String(data.status ?? 'running');
      const inputPreview = stringifyPreview(data.input ?? data.arguments ?? data.rawInput);
      const outputPreview = stringifyPreview(data.output ?? data.result ?? data.rawOutput);
      const existing = turn.tools.find(item => item.id === toolId);
      if (existing) {
        existing.status = status;
        if (inputPreview) existing.inputPreview = inputPreview;
        if (outputPreview) existing.outputPreview = outputPreview;
      } else {
        turn.tools.push({ id: toolId, name, status, ...(inputPreview ? { inputPreview } : {}), ...(outputPreview ? { outputPreview } : {}) });
      }
      continue;
    }
    if (event.type === 'tool_result') {
      const turn = ensureTurn(taskId, event.timestamp, '');
      const toolId = String(data.toolCallId ?? data.callId ?? data.id ?? '');
      const outputPreview = stringifyPreview(data.output ?? data.result ?? data.text ?? data.content);
      const existing = toolId ? turn.tools.find(item => item.id === toolId) : turn.tools[turn.tools.length - 1];
      if (existing) {
        existing.status = data.isError ? 'failed' : 'completed';
        if (outputPreview) existing.outputPreview = outputPreview;
      }
      continue;
    }
    if (event.type === 'text') {
      const text = typeof data.text === 'string' ? data.text : '';
      if (!text) continue;
      const turn = ensureTurn(taskId, event.timestamp, '');
      turn.answer += text;
      continue;
    }
    if (event.type === 'error') {
      const msg = typeof data.message === 'string' ? data.message : typeof data.error === 'string' ? data.error : '';
      if (!msg) continue;
      const turn = ensureTurn(taskId, event.timestamp, '');
      turn.error = msg;
      turn.status = 'failed';
      continue;
    }
    if (event.type === 'completed') {
      const turn = ensureTurn(taskId, event.timestamp, '');
      if (turn.status === 'running') turn.status = 'completed';
    }
  }

  // 兜底：尚无事件流但已有 task 记录（例如刚发出的运行中轮次）
  for (const task of tasks) {
    if (turns.some(item => item.id === task.id)) {
      const found = turns.find(item => item.id === task.id)!;
      found.status = task.status;
      if (task.finalText && !found.answer) found.answer = task.finalText;
      continue;
    }
    turns.push({
      id: task.id,
      prompt: task.prompt,
      createdAt: task.createdAt,
      status: task.status,
      thinking: '',
      tools: [],
      answer: task.finalText ?? '',
      ...(tokensByTaskId.has(task.id) ? { tokens: tokensByTaskId.get(task.id) } : {})
    });
  }

  return turns
    .map(turn => {
      const extracted = extractStewardTraceText(turn.answer);
      const cleanedThinking = extractStewardTraceText(turn.thinking).prose;
      const cleanedPrompt = sanitizeStewardPrompt(turn.prompt);
      return {
        ...turn,
        prompt: cleanedPrompt,
        thinking: cleanedThinking,
        answer: extracted.prose,
        ...(extracted.directiveRaw ? { directiveRaw: extracted.directiveRaw } : {}),
        ...(extracted.directiveStreaming ? { directiveStreaming: true } : {})
      };
    })
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

/** 渲染单条管家 Trace 轮次（抽离纯展示组件，便于桌面/移动复用与 SSR/组件单测）。 */
export function StewardTraceTurnItem({
  turn,
  index,
  sessionId,
  running
}: {
  turn: TraceTurn;
  index: number;
  sessionId: string | undefined;
  running: boolean;
}) {
  const L = useBi();
  const displayPrompt = turn.prompt || L('管家梳理轮次', 'Steward sync turn');
  return (
    <li data-testid="steward-trace-turn" className={index === 0 ? '' : 'border-t border-zinc-200 pt-3.5'}>
      <div className="flex items-start gap-2 rounded-xl bg-zinc-100/75 px-3 py-2">
        <div data-testid="steward-trace-prompt" className="markdown ui-steward-markdown ui-steward-prompt-md min-w-0 flex-1 font-medium">
          <MarkdownContent sessionId={sessionId} highlightSlashCommands>{displayPrompt}</MarkdownContent>
        </div>
        <div className="mt-0.5 flex shrink-0 items-center gap-1.5 text-[11px] tabular-nums text-zinc-400">
          {turn.tokens !== undefined && turn.tokens > 0 && (
            <span className="text-zinc-500">{formatCompactTokens(turn.tokens)} tok</span>
          )}
          <span>{clock(turn.createdAt)}</span>
        </div>
      </div>

      {running && (
        <div className="mt-2 flex items-center gap-1.5 text-[12px] text-zinc-500">
          <Loader2 size={12} className="animate-spin"/>
          <span className="ui-hub-shimmer">{L('管家思考与分析中…', 'Steward thinking and analyzing…')}</span>
        </div>
      )}

      {turn.thinking && (
        <details open={running} className="group/think mt-2 rounded-lg border border-zinc-200/80 bg-zinc-50/70 px-2.5 py-1.5 text-[12px] text-zinc-600">
          <summary className="flex cursor-pointer list-none items-center gap-1.5 select-none text-[11.5px] font-medium text-zinc-500 [&::-webkit-details-marker]:hidden">
            <ChevronRight size={11} className="transition-transform group-open/think:rotate-90"/>
            <Brain size={12} className="text-zinc-400"/>
            {L('思考过程', 'Thinking')}
          </summary>
          <div data-testid="steward-trace-thinking" className="markdown ui-steward-markdown ui-steward-thinking-md mt-1.5 min-w-0">
            <MarkdownContent sessionId={sessionId} isStreaming={running}>{turn.thinking}</MarkdownContent>
          </div>
        </details>
      )}

      {turn.tools.length > 0 && (
        <div className="mt-2 space-y-1">
          {turn.tools.map(tool => (
            <details key={tool.id} className="group/tool rounded-lg border border-zinc-200/80 px-2.5 py-1.5 text-[12px]">
              <summary className="flex cursor-pointer list-none items-center gap-1.5 select-none text-zinc-600 [&::-webkit-details-marker]:hidden">
                <ChevronRight size={11} className="shrink-0 text-zinc-400 transition-transform group-open/tool:rotate-90"/>
                <Wrench size={11} className="shrink-0 text-zinc-400"/>
                <span className="min-w-0 flex-1 truncate font-mono text-[11.5px] text-zinc-800">{tool.name}</span>
                <span className={`shrink-0 text-[11px] ${tool.status === 'failed' ? 'text-red-600' : 'text-zinc-400'}`}>{tool.status}</span>
              </summary>
              {tool.inputPreview && (
                <pre className="mt-1.5 overflow-x-auto whitespace-pre-wrap break-all rounded bg-zinc-50 px-2 py-1 font-mono text-[11px] text-zinc-600">{tool.inputPreview}</pre>
              )}
              {tool.outputPreview && (
                <pre className="mt-1 overflow-x-auto whitespace-pre-wrap break-all rounded bg-zinc-50 px-2 py-1 font-mono text-[11px] text-zinc-500">{tool.outputPreview}</pre>
              )}
            </details>
          ))}
        </div>
      )}

      {turn.answer && (
        <div
          data-testid="steward-trace-answer"
          className="markdown ui-steward-markdown mt-2.5 min-w-0 break-words text-[13px] leading-[1.65] text-zinc-800"
        >
          <MarkdownContent sessionId={sessionId} isStreaming={running}>{turn.answer}</MarkdownContent>
        </div>
      )}

      {turn.directiveStreaming && (
        <div className="mt-1.5 flex items-center gap-1.5 text-[11.5px] text-zinc-400">
          <Loader2 size={11} className="animate-spin"/>
          <span>{L('正在生成结构化更新指令…', 'Composing structured directive…')}</span>
        </div>
      )}

      {turn.directiveRaw && (
        <details data-testid="steward-trace-directive" className="group/dir mt-2 text-[11.5px] text-zinc-400">
          <summary className="flex cursor-pointer list-none items-center gap-1 select-none hover:text-zinc-700 [&::-webkit-details-marker]:hidden">
            <ChevronRight size={11} className="transition-transform group-open/dir:rotate-90"/>
            {L('查看结构化更新指令', 'View structured directive')}
          </summary>
          <pre className="mt-1.5 max-w-full overflow-x-auto whitespace-pre-wrap break-words rounded-lg border border-zinc-200 bg-zinc-50 p-2 font-mono text-[11px] text-zinc-600">{turn.directiveRaw}</pre>
        </details>
      )}

      {turn.error && (
        <div className="mt-1.5 text-[12px] text-red-600">{turn.error}</div>
      )}
    </li>
  );
}

/**
 * 实时看板管家 ACP 会话 Trace 视图：
 * 订阅真实托管管家会话（source="steward"）的实时事件流，复用全站标准 MarkdownContent 呈现
 * 思考过程、只读工具调用、结构化排版回复、真实 Token 用量与待确认批量操作建议卡，并自动收敛内部协议标记。
 */
export function StewardSessionTrace({
  steward,
  proposals,
  mobileHold = false,
  focusProposal,
  onRequestEnable,
  onSyncNow,
  onStopRun,
  onApplyProposal,
  onDismissProposal,
  onOpenInbox,
  applyingProposalId
}: {
  steward: StewardState;
  proposals: readonly StewardActionProposal[];
  mobileHold?: boolean;
  focusProposal?: { id: string; nonce: number };
  onRequestEnable(): void;
  onSyncNow(): void;
  onStopRun(): void;
  onApplyProposal(proposal: StewardActionProposal, input: StewardApplyProposalInput): void;
  onDismissProposal(proposal: StewardActionProposal): void;
  onOpenInbox?(cardKey?: string): void;
  applyingProposalId?: string;
}) {
  const L = useBi();
  const qc = useQueryClient();
  const rootRef = useRef<HTMLDivElement>(null);
  const [highlightedProposalId, setHighlightedProposalId] = useState<string>();
  const sessionId = steward.sessionId;

  useEffect(() => {
    if (!focusProposal?.id) return;
    setHighlightedProposalId(focusProposal.id);
    const frame = requestAnimationFrame(() => {
      const escaped = typeof CSS !== 'undefined' && CSS.escape ? CSS.escape(focusProposal.id) : focusProposal.id.replace(/"/g, '\\"');
      rootRef.current?.querySelector<HTMLElement>(`[data-proposal-id="${escaped}"]`)?.scrollIntoView({
        block: 'nearest',
        behavior: window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth'
      });
    });
    const timer = setTimeout(() => setHighlightedProposalId(current => (current === focusProposal.id ? undefined : current)), 1_500);
    return () => {
      cancelAnimationFrame(frame);
      clearTimeout(timer);
    };
  }, [focusProposal]);

  const eventsQuery = useQuery({
    queryKey: ['events', sessionId],
    queryFn: () => api.events(sessionId!),
    enabled: Boolean(sessionId),
    staleTime: 2_000,
    refetchInterval: steward.syncing ? 2_500 : false
  });
  const tasksQuery = useQuery({
    queryKey: ['tasks', sessionId],
    queryFn: () => api.tasks(sessionId!),
    enabled: Boolean(sessionId),
    staleTime: 2_000,
    refetchInterval: steward.syncing ? 2_500 : false
  });
  const usageQuery = useQuery({
    queryKey: ['session-usage', sessionId],
    queryFn: () => api.sessionUsage(sessionId!),
    enabled: Boolean(sessionId),
    staleTime: 4_000,
    refetchInterval: steward.syncing ? 4_000 : false
  });

  useBufferedEventStream({
    sessionId,
    enabled: Boolean(sessionId),
    runId: sessionId,
    queryClient: qc,
    onSidecarEvent: event => {
      if (event.type === 'task' || event.type === 'completed' || event.type === 'status') {
        if (sessionId) {
          void qc.invalidateQueries({ queryKey: ['tasks', sessionId] });
          void qc.invalidateQueries({ queryKey: ['session-usage', sessionId] });
        }
      }
    },
    onReconnect: () => {
      if (sessionId) {
        void qc.invalidateQueries({ queryKey: ['events', sessionId] });
        void qc.invalidateQueries({ queryKey: ['tasks', sessionId] });
      }
    }
  });

  const tokensByTaskId = useMemo(() => {
    const map = new Map<string, number>();
    for (const turn of usageQuery.data?.turns ?? []) {
      if (turn.taskId && turn.totalTokens > 0) {
        map.set(turn.taskId, (map.get(turn.taskId) ?? 0) + turn.totalTokens);
      }
    }
    return map;
  }, [usageQuery.data]);

  const turns = useMemo(
    () => buildStewardTurns(eventsQuery.data ?? [], tasksQuery.data ?? [], tokensByTaskId),
    [eventsQuery.data, tasksQuery.data, tokensByTaskId]
  );

  const pendingProposals = useMemo(
    () => proposals.filter(item => item.status === 'pending'),
    [proposals]
  );

  return (
    <div ref={rootRef} data-testid="steward-session-trace" className="space-y-4">
      {!steward.enabled && sessionId && (
        <div data-testid="steward-off-preserved-banner" className="rounded-lg border border-zinc-200 bg-zinc-50 px-3 py-2 text-[12px] leading-[1.55] text-zinc-600">
          {L('看板管家当前已关闭（0 后台 Token 消耗）。以下历史执行 Trace 已无损保留，随时可重新开启。', 'Steward is currently off (0 background tokens). Historical execution traces are preserved losslessly.')}
        </div>
      )}

      {steward.lastError && (
        <div className="flex items-start gap-2 rounded-lg border border-red-200 bg-red-50/70 px-3 py-2 text-[12.5px] leading-[1.5] text-red-700 dark:border-red-500/30 dark:bg-red-950/30 dark:text-red-300">
          <AlertCircle size={14} className="mt-0.5 shrink-0"/>
          <span className="min-w-0 flex-1 break-words">{steward.lastError}</span>
        </div>
      )}

      {steward.lastDirectiveWarning && (
        <div
          data-testid="steward-directive-warning"
          className="ui-attn-soft flex items-start gap-2 rounded-lg border border-amber-300/60 px-3 py-2 text-[12px] leading-[1.55] text-zinc-800 dark:border-amber-500/30"
        >
          <AlertTriangle size={14} className="ui-attn-text mt-0.5 shrink-0"/>
          <div className="min-w-0 flex-1 break-words">
            <div className="ui-attn-text font-medium">
              {L('指令解析提醒（部分字段异常或已跳过）', 'Directive parse notice (some items skipped or malformed)')}
            </div>
            <div className="mt-0.5 text-zinc-700">{steward.lastDirectiveWarning}</div>
          </div>
        </div>
      )}

      {pendingProposals.length > 0 && (
        <section data-testid="steward-proposals" className="space-y-2.5">
          <div className="flex items-center gap-1.5 text-[11.5px] font-medium tracking-wide text-zinc-400">
            <span>{L('待确认 Agentic 提案', 'Pending agentic proposals')}</span>
            <span className="tabular-nums">{pendingProposals.length}</span>
          </div>
          {pendingProposals.map(proposal => (
            <StewardProposalCard
              key={proposal.id}
              proposal={proposal}
              busy={applyingProposalId === proposal.id}
              compact={!mobileHold}
              mobileHold={mobileHold}
              highlighted={highlightedProposalId === proposal.id}
              onApply={onApplyProposal}
              onDismiss={onDismissProposal}
              {...(onOpenInbox ? { onOpenInbox: () => onOpenInbox(`${STEWARD_PROPOSAL_PLUGIN_ID}:${proposal.id}`) } : {})}
            />
          ))}
        </section>
      )}

      {!sessionId ? (
        <div data-testid="steward-trace-empty" className="py-10 text-center">
          <div className="text-[13.5px] font-medium text-zinc-800">
            {steward.enabled
              ? L('管家已就绪，尚未产生执行轮次', 'Steward ready — no runs yet')
              : L('看板管家默认关闭，0 后台 Token 消耗', 'Board steward is off (0 background tokens)')}
          </div>
          <p className="mx-auto mt-1.5 max-w-[290px] text-[12.5px] leading-[1.6] text-zinc-400">
            {steward.enabled
              ? L('点击「立即梳理」或在下方发一句指令，真实 ACP 管家会话的思考、只读工具与 Token 消耗会在此全程可见。', 'Click Sync now or send an instruction below. Thinking, read-only tools and real token usage stream here live.')
              : L('开启后才会按需创建独立托管的 ACP 管家会话（不污染左侧会话列表），并随时可无损关闭。', 'Once confirmed, a managed ACP steward session runs on demand (hidden from your sidebar) and can be turned off losslessly anytime.')}
          </p>
          <div className="mt-4 flex justify-center">
            {steward.enabled ? (
              steward.syncing ? (
                <button
                  type="button"
                  onClick={onStopRun}
                  className="inline-flex h-8 items-center gap-1.5 rounded-[9px] border border-red-300 px-3 text-[12.5px] font-medium text-red-600 transition-colors hover:bg-red-50 dark:border-red-500/40 dark:text-red-400 dark:hover:bg-red-950/30"
                >
                  <Square size={11} className="fill-current"/>{L('停止运行', 'Stop run')}
                </button>
              ) : (
                <button
                  type="button"
                  onClick={onSyncNow}
                  className="inline-flex h-8 items-center gap-1.5 rounded-[9px] border border-zinc-200 px-3 text-[12.5px] font-medium text-zinc-800 transition-colors hover:bg-zinc-50"
                >
                  <Play size={12}/>{L('立即梳理一次', 'Run sync once')}
                </button>
              )
            ) : (
              <button
                type="button"
                data-testid="steward-trace-enable-cta"
                onClick={onRequestEnable}
                className="inline-flex h-8 items-center gap-1.5 rounded-[9px] bg-accent px-3.5 text-[12.5px] font-medium text-accent-fg transition-opacity hover:opacity-90"
              >
                {L('确认开启看板管家…', 'Enable board steward…')}
              </button>
            )}
          </div>
        </div>
      ) : turns.length === 0 ? (
        <div className="py-8 text-center text-[12.5px] text-zinc-400">
          {steward.syncing
            ? <span className="inline-flex items-center gap-1.5"><Loader2 size={13} className="animate-spin"/>{L('正在等待管家会话首条事件…', 'Waiting for steward trace events…')}</span>
            : L('托管管家会话已建立，暂无历史轮次。', 'Managed steward session created — no turns yet.')}
        </div>
      ) : (
        <ol className="space-y-4">
          {turns.map((turn, index) => {
            const sessionBusy = steward.syncing || steward.sessionState === 'thinking' || steward.sessionState === 'running_tool' || steward.sessionState === 'starting';
            const running = index === 0 && sessionBusy && turn.status === 'running';
            return (
              <StewardTraceTurnItem
                key={turn.id}
                turn={turn}
                index={index}
                sessionId={sessionId}
                running={running}
              />
            );
          })}
        </ol>
      )}
    </div>
  );
}
