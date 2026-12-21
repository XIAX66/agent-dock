import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type DragEvent as ReactDragEvent,
  type KeyboardEvent as ReactKeyboardEvent
} from 'react';
import { createPortal } from 'react-dom';
import { useQuery } from '@tanstack/react-query';
import {
  AlertCircle,
  ArrowDownToLine,
  AtSign,
  Check,
  ChevronRight,
  CornerUpLeft,
  File,
  Folder,
  ImageIcon,
  Paperclip,
  RefreshCw,
  Sparkles,
  Trash2,
  X
} from 'lucide-react';
import type { WorkstreamView } from '@agent-dock/agent-dock-shared';
import { api, type SkillReference } from './api';
import { createCompositionGuard } from './composer-keyboard';
import {
  mentionQuery,
  referenceFromUpload,
  replaceMentionQuery,
  replaceSlashQuery,
  slashQuery,
  uploadSessionFile,
  type ComposerReference
} from './composer-utils';
import { registerFilePasteHandler } from './context-menu/dom-registries';
import { mentionFromWorkstream } from './copilot-hub/workstream-model';
import { HoverTooltip } from './HoverTooltip';
import { useBi } from './i18n';
import type { QuoteDraft, WorkstreamMention } from './multi-quote';
import { computeClampedTextareaHeight } from './plain-composer-utils';

const SUPPORTED_SLASH_COMMANDS = new Set(['goal', 'plan', 'fast']);

type PickerMode = 'slash' | 'mention' | null;

type PickerItem =
  | { kind: 'command'; key: string; name: string; description: string }
  | { kind: 'skill'; key: string; name: string; description: string; path: string }
  | { kind: 'parent-dir'; key: string; dir: string }
  | { kind: 'dir'; key: string; name: string; path: string }
  | { kind: 'file'; key: string; name: string; path: string }
  | { kind: 'workstream'; key: string; ws: WorkstreamView };

export interface InlineAnnotationEditorProps {
  sessionId: string;
  draft: QuoteDraft;
  /** 0-based index in quoteDrafts; UI displays `index + 1`. */
  index: number;
  total: number;
  skills: SkillReference[];
  advertisedCommands: Array<{ name: string; description: string }>;
  builtinCommands?: Array<{ name: string; description: string }>;
  workstreams?: WorkstreamView[];
  /** Desktop inline floating card vs Mobile singleton SheetHost view. */
  variant: 'inline' | 'sheet';
  autoFocus?: boolean;
  onUpdateDraft(patch: Partial<QuoteDraft>): void;
  onAddReference(reference: ComposerReference): void;
  onRemoveReference(referenceId: string): void;
  onAddWorkstreamMention?(mention: WorkstreamMention): void;
  onDone(): void;
  onDelete(): void;
  onJumpToComposer(): void;
  onSubmitAll?(): void;
}

/** 拆分 `@path/to/partial` 中的目录前缀与文件名过滤词，供工作区文件逐层补全使用。 */
export function splitMentionFileQuery(rawQuery: string): { dir: string; filter: string } {
  const cleaned = rawQuery.replace(/^\/+/, '');
  const lastSlash = cleaned.lastIndexOf('/');
  if (lastSlash < 0) return { dir: '', filter: cleaned.toLowerCase() };
  return {
    dir: cleaned.slice(0, lastSlash),
    filter: cleaned.slice(lastSlash + 1).toLowerCase()
  };
}

/**
 * 紧凑富能力原地批注输入器（桌面端内联浮层卡片与移动端单例 SheetHost 共用）：
 * - 实时双向同步 `draft.reply` 与 `draft.references`（单真源，零延迟）；
 * - 复用主输入框基础设施：图片/文件上传与剪贴板粘贴/拖放、`/` 命令与 Skills、`@` 工作区文件与事项引用；
 * - 桌面端 `/` 与 `@` 菜单通过 Portal 智能翻转定位，不被时间线容器裁切；移动端内联展开于同一 Sheet，零叠层。
 */
export function InlineAnnotationEditor({
  sessionId,
  draft,
  index,
  total,
  skills,
  advertisedCommands,
  builtinCommands = [],
  workstreams = [],
  variant,
  autoFocus = true,
  onUpdateDraft,
  onAddReference,
  onRemoveReference,
  onAddWorkstreamMention,
  onDone,
  onDelete,
  onJumpToComposer,
  onSubmitAll
}: InlineAnnotationEditorProps) {
  const L = useBi();
  const isSheet = variant === 'sheet';
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const editorCardRef = useRef<HTMLDivElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const [compositionGuard] = useState(createCompositionGuard);

  const [caretOffset, setCaretOffset] = useState(draft.reply.length);
  const [manualPicker, setManualPicker] = useState<PickerMode>(null);
  const [browseDir, setBrowseDir] = useState('');
  const [activeOptionIdx, setActiveOptionIdx] = useState(0);
  const [uploading, setUploading] = useState<string[]>([]);
  const [uploadError, setUploadError] = useState<string>();
  const [excerptExpanded, setExcerptExpanded] = useState(false);
  const [popoverCoords, setPopoverCoords] = useState<{ left: number; top: number; width: number; maxHeight: number; placement: 'up' | 'down' } | null>(null);

  // 自动聚焦并把光标放到已有批注末尾
  useEffect(() => {
    if (!autoFocus) return;
    const raf = requestAnimationFrame(() => {
      const el = textareaRef.current;
      if (!el) return;
      el.focus();
      const len = el.value.length;
      el.setSelectionRange(len, len);
      setCaretOffset(len);
    });
    return () => cancelAnimationFrame(raf);
  }, [autoFocus, draft.id]);

  // 同步自适应高度（与 PlainComposerEditor 一致）
  useLayoutEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    const maxH = isSheet ? 168 : 132;
    const { heightPx } = computeClampedTextareaHeight(el.scrollHeight, maxH);
    el.style.height = `${Math.max(isSheet ? 48 : 34, heightPx)}px`;
  }, [draft.reply, isSheet]);

  const uploadFiles = useCallback(async (files: File[]) => {
    for (const file of files) {
      const name = file.name || L('（未命名文件）', '(Untitled file)');
      setUploading(current => [...current, name]);
      try {
        const result = await uploadSessionFile(sessionId, file);
        onAddReference(referenceFromUpload(result, file.type.startsWith('image/')));
        setUploadError(undefined);
      } catch (error) {
        setUploadError(
          L(
            `上传失败：${error instanceof Error ? error.message : String(error)}`,
            `Upload failed: ${error instanceof Error ? error.message : String(error)}`
          )
        );
      } finally {
        setUploading(current => current.filter(item => item !== name));
      }
    }
  }, [L, onAddReference, sessionId]);

  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    return registerFilePasteHandler(el, files => { void uploadFiles(files); });
  }, [uploadFiles]);

  const liveSlashQuery = slashQuery(draft.reply, Math.min(caretOffset, draft.reply.length));
  const liveMentionQuery = liveSlashQuery === undefined
    ? mentionQuery(draft.reply, Math.min(caretOffset, draft.reply.length))
    : undefined;

  const activePicker: PickerMode = liveSlashQuery !== undefined
    ? 'slash'
    : liveMentionQuery !== undefined
      ? 'mention'
      : manualPicker;

  const effectiveSlashQuery = liveSlashQuery ?? '';
  const effectiveMentionRaw = liveMentionQuery ?? '';
  const parsedMention = useMemo(() => splitMentionFileQuery(effectiveMentionRaw), [effectiveMentionRaw]);
  const activeDir = liveMentionQuery !== undefined ? parsedMention.dir : browseDir;
  const activeFileFilter = liveMentionQuery !== undefined ? parsedMention.filter : '';

  const commands = useMemo(() => {
    const seen = new Set<string>();
    const list: Array<{ name: string; description: string }> = [];
    for (const cmd of builtinCommands) {
      if (seen.has(cmd.name)) continue;
      seen.add(cmd.name);
      list.push(cmd);
    }
    for (const cmd of advertisedCommands) {
      if (!SUPPORTED_SLASH_COMMANDS.has(cmd.name) || seen.has(cmd.name)) continue;
      seen.add(cmd.name);
      list.push(cmd);
    }
    return list;
  }, [advertisedCommands, builtinCommands]);

  const fsQuery = useQuery({
    queryKey: ['annotation-fs', sessionId, activeDir],
    queryFn: () => api.fsList(sessionId, activeDir),
    enabled: activePicker === 'mention' && Boolean(sessionId),
    staleTime: 30_000,
    retry: false
  });

  const pickerItems = useMemo<PickerItem[]>(() => {
    if (activePicker === 'slash') {
      const q = effectiveSlashQuery.toLowerCase();
      const matchedCmds: PickerItem[] = commands
        .filter(c => !q || c.name.toLowerCase().includes(q) || c.description.toLowerCase().includes(q))
        .map(c => ({ kind: 'command', key: `cmd:${c.name}`, name: c.name, description: c.description }));
      const matchedSkills: PickerItem[] = skills
        .filter(s => !q || s.name.toLowerCase().includes(q) || s.description.toLowerCase().includes(q))
        .slice(0, 24)
        .map(s => ({ kind: 'skill', key: `skill:${s.path}`, name: s.name, description: s.description, path: s.path }));
      return [...matchedCmds, ...matchedSkills];
    }
    if (activePicker === 'mention') {
      const items: PickerItem[] = [];
      if (activeDir && liveMentionQuery === undefined) {
        const parent = activeDir.includes('/') ? activeDir.slice(0, activeDir.lastIndexOf('/')) : '';
        items.push({ kind: 'parent-dir', key: `parent:${parent}`, dir: parent });
      }
      const entries = fsQuery.data?.entries ?? [];
      const sortedEntries = [...entries].sort((a, b) => {
        if (a.type !== b.type) return a.type === 'dir' ? -1 : 1;
        return a.name.localeCompare(b.name);
      });
      for (const entry of sortedEntries) {
        if (activeFileFilter && !entry.name.toLowerCase().includes(activeFileFilter)) continue;
        const relPath = activeDir ? `${activeDir}/${entry.name}` : entry.name;
        if (entry.type === 'dir') {
          items.push({ kind: 'dir', key: `dir:${relPath}`, name: entry.name, path: relPath });
        } else {
          items.push({ kind: 'file', key: `file:${relPath}`, name: entry.name, path: relPath });
        }
        if (items.length >= 24) break;
      }
      if (!activeDir && onAddWorkstreamMention && workstreams.length > 0) {
        const q = activeFileFilter;
        const matchedWs = workstreams
          .filter(ws => !ws.closedAt)
          .filter(ws => !q || ws.title.toLowerCase().includes(q) || (ws.branch ?? '').toLowerCase().includes(q))
          .slice(0, 6);
        for (const ws of matchedWs) {
          items.push({ kind: 'workstream', key: `ws:${ws.id}`, ws });
        }
      }
      return items;
    }
    return [];
  }, [
    activeDir,
    activeFileFilter,
    activePicker,
    commands,
    effectiveSlashQuery,
    fsQuery.data?.entries,
    liveMentionQuery,
    onAddWorkstreamMention,
    skills,
    workstreams
  ]);

  useEffect(() => {
    setActiveOptionIdx(0);
  }, [activePicker, effectiveSlashQuery, effectiveMentionRaw, activeDir]);

  // 桌面端通过 Portal 把 `/` / `@` 补全列表浮出在视口内，防止被时间线容器 overflow 裁切
  useLayoutEffect(() => {
    if (isSheet || !activePicker) {
      setPopoverCoords(null);
      return;
    }
    const update = () => {
      const card = editorCardRef.current;
      if (!card) return;
      const rect = card.getBoundingClientRect();
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      const width = Math.min(Math.max(rect.width, 280), vw - 24);
      const left = Math.round(Math.max(12, Math.min(rect.left, vw - width - 12)));
      const spaceBelow = vh - rect.bottom - 14;
      const spaceAbove = rect.top - 14;
      const openUp = spaceBelow < 180 && spaceAbove > spaceBelow;
      const maxHeight = Math.max(140, Math.min(260, Math.floor(openUp ? spaceAbove : spaceBelow)));
      const top = openUp
        ? Math.max(12, Math.round(rect.top - 6))
        : Math.round(rect.bottom + 6);
      setPopoverCoords({ left, top, width, maxHeight, placement: openUp ? 'up' : 'down' });
    };
    update();
    window.addEventListener('resize', update);
    window.addEventListener('scroll', update, true);
    return () => {
      window.removeEventListener('resize', update);
      window.removeEventListener('scroll', update, true);
    };
  }, [activePicker, isSheet]);

  const applyReplyChange = useCallback((nextReply: string, nextCaret?: number) => {
    onUpdateDraft({ reply: nextReply });
    const targetCaret = nextCaret ?? nextReply.length;
    setCaretOffset(targetCaret);
    requestAnimationFrame(() => {
      const el = textareaRef.current;
      if (!el) return;
      el.focus();
      const clamped = Math.max(0, Math.min(targetCaret, el.value.length));
      el.setSelectionRange(clamped, clamped);
    });
  }, [onUpdateDraft]);

  const selectPickerItem = useCallback((item: PickerItem) => {
    const caret = Math.min(caretOffset, draft.reply.length);
    if (item.kind === 'parent-dir') {
      setBrowseDir(item.dir);
      return;
    }
    if (item.kind === 'dir') {
      if (liveMentionQuery !== undefined) {
        const nextText = replaceMentionQuery(draft.reply, `@${item.path}/`, caret);
        applyReplyChange(nextText);
      } else {
        setBrowseDir(item.path);
      }
      return;
    }
    if (item.kind === 'command') {
      const token = `/${item.name} `;
      const nextText = liveSlashQuery !== undefined
        ? replaceSlashQuery(draft.reply, token, caret)
        : (draft.reply.trim() ? `${token}${draft.reply.trimStart()}` : token);
      setManualPicker(null);
      applyReplyChange(nextText);
      return;
    }
    if (item.kind === 'skill') {
      const nextText = liveSlashQuery !== undefined
        ? replaceSlashQuery(draft.reply, '', caret).replace(/\s+$/, '')
        : draft.reply;
      onAddReference({
        id: `skill-${item.name}`,
        kind: 'skill',
        label: item.name,
        value: item.name
      });
      setManualPicker(null);
      if (nextText !== draft.reply) applyReplyChange(nextText);
      else requestAnimationFrame(() => textareaRef.current?.focus());
      return;
    }
    if (item.kind === 'file') {
      const nextText = liveMentionQuery !== undefined
        ? replaceMentionQuery(draft.reply, '', caret).replace(/\s+$/, '')
        : draft.reply;
      onAddReference({
        id: `file-${item.path}`,
        kind: 'file',
        label: item.name,
        value: item.path
      });
      setManualPicker(null);
      setBrowseDir('');
      if (nextText !== draft.reply) applyReplyChange(nextText);
      else requestAnimationFrame(() => textareaRef.current?.focus());
      return;
    }
    if (item.kind === 'workstream') {
      const nextText = liveMentionQuery !== undefined
        ? replaceMentionQuery(draft.reply, '', caret).replace(/\s+$/, '')
        : draft.reply;
      onAddWorkstreamMention?.(mentionFromWorkstream(item.ws));
      setManualPicker(null);
      if (nextText !== draft.reply) applyReplyChange(nextText);
      else requestAnimationFrame(() => textareaRef.current?.focus());
    }
  }, [
    applyReplyChange,
    caretOffset,
    draft.reply,
    liveMentionQuery,
    liveSlashQuery,
    onAddReference,
    onAddWorkstreamMention
  ]);

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    const ime = compositionGuard.classify(event.nativeEvent);
    if (ime === 'composing') return;
    if (ime === 'composition-enter') {
      event.preventDefault();
      event.stopPropagation();
      return;
    }

    if (activePicker && pickerItems.length > 0) {
      if (event.key === 'ArrowDown') {
        event.preventDefault();
        setActiveOptionIdx(prev => (prev + 1) % pickerItems.length);
        return;
      }
      if (event.key === 'ArrowUp') {
        event.preventDefault();
        setActiveOptionIdx(prev => (prev - 1 + pickerItems.length) % pickerItems.length);
        return;
      }
      if (event.key === 'Enter' && !event.shiftKey && !event.metaKey && !event.ctrlKey) {
        event.preventDefault();
        const chosen = pickerItems[Math.min(activeOptionIdx, pickerItems.length - 1)];
        if (chosen) selectPickerItem(chosen);
        return;
      }
    }

    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      if (activePicker) {
        if (liveSlashQuery !== undefined) {
          applyReplyChange(replaceSlashQuery(draft.reply, '', Math.min(caretOffset, draft.reply.length)));
        } else if (liveMentionQuery !== undefined) {
          applyReplyChange(replaceMentionQuery(draft.reply, '', Math.min(caretOffset, draft.reply.length)));
        }
        setManualPicker(null);
        return;
      }
      onDone();
      return;
    }

    if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
      event.preventDefault();
      onDone();
      onSubmitAll?.();
      return;
    }

    if (!isSheet && event.key === 'Enter' && !event.shiftKey && !event.altKey) {
      event.preventDefault();
      onDone();
    }
  };

  const handleDrop = (event: ReactDragEvent<HTMLDivElement>) => {
    const files = event.dataTransfer?.files;
    if (!files?.length) return;
    event.preventDefault();
    event.stopPropagation();
    void uploadFiles(Array.from(files));
  };

  const handleDragOver = (event: ReactDragEvent<HTMLDivElement>) => {
    if (!event.dataTransfer?.types?.includes('Files')) return;
    event.preventDefault();
    event.stopPropagation();
  };

  const refs = draft.references ?? [];

  const pickerBody = activePicker ? (
    <div
      data-testid={activePicker === 'slash' ? 'annotation-slash-menu' : 'annotation-mention-menu'}
      className="flex min-h-0 flex-1 flex-col"
    >
      <div className="flex shrink-0 items-center justify-between border-b border-zinc-100 px-2.5 py-1.5 text-[11px] font-medium text-zinc-400">
        <span>
          {activePicker === 'slash'
            ? L('命令与 Skills', 'Commands & Skills')
            : activeDir
              ? L(`工作区文件 · ${activeDir}`, `Workspace Files · ${activeDir}`)
              : L('引用工作区文件或事项', 'Reference Workspace File or Workstream')}
        </span>
        {activePicker === 'mention' && fsQuery.isFetching && (
          <RefreshCw size={11} className="animate-spin text-zinc-400"/>
        )}
      </div>
      <div className={`min-h-0 flex-1 overflow-y-auto overscroll-contain p-1 ${isSheet ? 'max-h-[210px]' : ''}`}>
        {pickerItems.map((item, idx) => {
          const highlighted = idx === activeOptionIdx;
          const rowClass = `flex w-full items-center gap-2 rounded-lg px-2 text-left transition-colors ${
            isSheet ? 'min-h-[44px] py-2' : 'py-1.5'
          } ${highlighted ? 'bg-zinc-100 text-zinc-900' : 'text-zinc-700 hover:bg-zinc-50'}`;

          if (item.kind === 'parent-dir') {
            return (
              <button
                key={item.key}
                type="button"
                data-testid="annotation-picker-item"
                onMouseDown={e => e.preventDefault()}
                onClick={() => selectPickerItem(item)}
                className={rowClass}
              >
                <span className="grid h-6 w-6 shrink-0 place-items-center rounded-md bg-zinc-100 text-zinc-500">
                  <CornerUpLeft size={12}/>
                </span>
                <span className="min-w-0 flex-1 truncate text-[12px] font-medium text-zinc-600">
                  {L('返回上一级目录', 'Up one directory')}
                </span>
              </button>
            );
          }

          if (item.kind === 'command') {
            return (
              <button
                key={item.key}
                type="button"
                data-testid="annotation-command-item"
                onMouseDown={e => e.preventDefault()}
                onClick={() => selectPickerItem(item)}
                className={rowClass}
              >
                <span className="grid h-6 w-6 shrink-0 place-items-center rounded-md bg-zinc-100 font-mono text-[12px] font-semibold text-zinc-700">/</span>
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-[12px] font-medium text-zinc-900">/{item.name}</span>
                  {item.description && <span className="block truncate text-[11px] text-zinc-500">{item.description}</span>}
                </span>
              </button>
            );
          }

          if (item.kind === 'skill') {
            return (
              <button
                key={item.key}
                type="button"
                data-testid="annotation-skill-item"
                onMouseDown={e => e.preventDefault()}
                onClick={() => selectPickerItem(item)}
                className={rowClass}
              >
                <span className="grid h-6 w-6 shrink-0 place-items-center rounded-md bg-amber-50 text-amber-700">
                  <Sparkles size={12}/>
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-[12px] font-medium text-zinc-900">{item.name}</span>
                  <span className="block truncate text-[11px] text-zinc-500">{item.description || item.path}</span>
                </span>
              </button>
            );
          }

          if (item.kind === 'dir') {
            return (
              <button
                key={item.key}
                type="button"
                data-testid="annotation-dir-item"
                onMouseDown={e => e.preventDefault()}
                onClick={() => selectPickerItem(item)}
                className={rowClass}
              >
                <span className="grid h-6 w-6 shrink-0 place-items-center rounded-md bg-zinc-100 text-zinc-500">
                  <Folder size={12}/>
                </span>
                <span className="min-w-0 flex-1 truncate font-mono text-[12px] text-zinc-800">{item.name}/</span>
                <ChevronRight size={12} className="shrink-0 text-zinc-400"/>
              </button>
            );
          }

          if (item.kind === 'file') {
            return (
              <button
                key={item.key}
                type="button"
                data-testid="annotation-file-item"
                onMouseDown={e => e.preventDefault()}
                onClick={() => selectPickerItem(item)}
                className={rowClass}
              >
                <span className="grid h-6 w-6 shrink-0 place-items-center rounded-md bg-zinc-100 text-zinc-500">
                  <File size={12}/>
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block truncate font-mono text-[12px] text-zinc-900">{item.name}</span>
                  {item.path !== item.name && <span className="block truncate font-mono text-[10.5px] text-zinc-400">{item.path}</span>}
                </span>
              </button>
            );
          }

          return (
            <button
              key={item.key}
              type="button"
              data-testid="annotation-workstream-item"
              onMouseDown={e => e.preventDefault()}
              onClick={() => selectPickerItem(item)}
              className={rowClass}
            >
              <span className="grid h-6 w-6 shrink-0 place-items-center rounded-md bg-amber-50 text-amber-700">
                <AtSign size={12}/>
              </span>
              <span className="min-w-0 flex-1">
                <span className="block truncate text-[12px] font-medium text-zinc-900">{item.ws.title}</span>
                {item.ws.stage && <span className="block truncate text-[11px] text-zinc-500">{item.ws.stage}</span>}
              </span>
            </button>
          );
        })}
        {pickerItems.length === 0 && (
          <div className="px-3 py-4 text-center text-[12px] text-zinc-400">
            {activePicker === 'mention' && fsQuery.isLoading
              ? L('正在读取工作区文件…', 'Loading workspace files…')
              : L('没有匹配项', 'No matches')}
          </div>
        )}
      </div>
    </div>
  ) : null;

  return (
    <div
      ref={editorCardRef}
      data-annotation-editor=""
      data-mobile-keyboard-trigger={isSheet ? '' : undefined}
      onDrop={handleDrop}
      onDragOver={handleDragOver}
      className={isSheet ? 'flex flex-col gap-2.5' : 'flex flex-col'}
    >
      {/* 头部：序号角标 + 摘录锚点预览 + 快捷动作 */}
      {!isSheet && (
        <div className="flex items-center gap-2 border-b border-zinc-100 px-3 py-2">
          <span
            data-testid="inline-annotation-index"
            className="ui-annotation-badge ui-annotation-badge-active inline-flex h-5 min-w-5 shrink-0 items-center justify-center rounded-full px-1 text-[11px] font-semibold tabular-nums leading-none"
          >
            {index + 1}
          </span>
          <button
            type="button"
            onClick={() => setExcerptExpanded(prev => !prev)}
            className="min-w-0 flex-1 border-l-2 border-amber-400/70 pl-2 text-left text-[12px] leading-[1.45] text-zinc-500 transition-colors hover:text-zinc-800"
          >
            <span className={excerptExpanded ? 'whitespace-pre-wrap break-words' : 'line-clamp-1 whitespace-pre-wrap break-words'}>
              {draft.excerpt}
            </span>
          </button>
          {draft.label && (
            <span className="shrink-0 rounded bg-zinc-100 px-1.5 py-0.5 text-[10.5px] text-zinc-500">
              {draft.label}
            </span>
          )}
          <div className="flex shrink-0 items-center gap-0.5">
            <HoverTooltip content={L('定位到底部输入框对应项', 'Jump to item in bottom composer')} side="top">
              <button
                type="button"
                data-testid="inline-annotation-jump"
                aria-label={L('定位到底部输入框', 'Jump to composer')}
                onClick={onJumpToComposer}
                className="grid h-6 w-6 place-items-center rounded-md text-zinc-400 transition-colors hover:bg-zinc-100 hover:text-zinc-800"
              >
                <ArrowDownToLine size={13}/>
              </button>
            </HoverTooltip>
            <HoverTooltip content={L('删除此批注', 'Delete annotation')} side="top">
              <button
                type="button"
                data-testid="inline-annotation-delete"
                aria-label={L('删除此批注', 'Delete annotation')}
                onClick={onDelete}
                className="grid h-6 w-6 place-items-center rounded-md text-zinc-400 transition-colors hover:bg-red-50 hover:text-red-600"
              >
                <Trash2 size={13}/>
              </button>
            </HoverTooltip>
          </div>
        </div>
      )}

      {/* 移动端 Sheet 内的引用原文条 */}
      {isSheet && (
        <div className="flex items-start gap-2 rounded-xl border border-zinc-200/80 bg-zinc-50/80 px-3 py-2">
          <span
            aria-hidden="true"
            className="mt-0.5 w-[2.5px] shrink-0 self-stretch rounded-full bg-amber-500/80"
          />
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-1.5 text-[11px] font-medium text-zinc-400">
              <span>{L(`第 ${index + 1} / ${total} 条批注`, `Annotation ${index + 1} of ${total}`)}</span>
              {draft.label && <span>· {draft.label}</span>}
            </div>
            <p className="mb-0 mt-0.5 line-clamp-3 whitespace-pre-wrap break-words text-[13px] leading-[1.5] text-zinc-600">
              {draft.excerpt}
            </p>
          </div>
        </div>
      )}

      {/* 上传报错条 */}
      {uploadError && (
        <div className={`flex items-center gap-1.5 rounded-lg border border-red-200/80 bg-red-50 px-2.5 py-1.5 text-[11.5px] text-red-700 ${isSheet ? '' : 'mx-2.5 mt-2'}`}>
          <AlertCircle size={12} className="shrink-0"/>
          <span className="min-w-0 flex-1 truncate">{uploadError}</span>
          <button
            type="button"
            aria-label={L('关闭上传错误', 'Dismiss upload error')}
            onClick={() => setUploadError(undefined)}
            className="shrink-0 text-red-400 hover:text-red-700"
          >
            <X size={11}/>
          </button>
        </div>
      )}

      {/* 附件与技能芯片区（与底部主输入框实时双向同步） */}
      {refs.length > 0 && (
        <div
          data-testid="inline-annotation-refs"
          className={`flex flex-wrap gap-1.5 ${isSheet ? '' : 'px-3 pt-2'}`}
        >
          {refs.map(ref => (
            <span
              key={ref.id}
              data-testid="inline-annotation-ref-chip"
              data-ref-kind={ref.kind}
              className={`inline-flex max-w-full items-center gap-1.5 rounded-lg border px-2 py-0.5 text-[11.5px] ${
                ref.kind === 'skill'
                  ? 'border-amber-200 bg-amber-50/85 text-amber-800'
                  : 'border-zinc-200 bg-zinc-50 text-zinc-700'
              }`}
            >
              {ref.kind === 'image' ? (
                ref.url
                  ? <img src={ref.url} alt={ref.label} className="h-4 w-4 shrink-0 rounded object-cover"/>
                  : <ImageIcon size={11} className="shrink-0 text-zinc-400"/>
              ) : ref.kind === 'skill' ? (
                <Sparkles size={11} className="shrink-0 text-amber-600"/>
              ) : (
                <File size={11} className="shrink-0 text-zinc-400"/>
              )}
              <span className="min-w-0 truncate font-mono">{ref.label}</span>
              <button
                type="button"
                data-testid="inline-annotation-ref-remove"
                aria-label={L(`移除 ${ref.label}`, `Remove ${ref.label}`)}
                onClick={() => onRemoveReference(ref.id)}
                className="grid h-4 w-4 shrink-0 place-items-center rounded text-zinc-400 transition-colors hover:bg-zinc-200/70 hover:text-zinc-900"
              >
                <X size={10}/>
              </button>
            </span>
          ))}
        </div>
      )}

      {uploading.length > 0 && (
        <div className={`flex items-center gap-1.5 text-[11.5px] text-zinc-500 ${isSheet ? '' : 'px-3 pt-1.5'}`}>
          <RefreshCw size={11} className="shrink-0 animate-spin text-zinc-400"/>
          <span className="truncate">
            {L('正在上传', 'Uploading')} {uploading.length > 1 ? L(`${uploading.length} 个文件`, `${uploading.length} files`) : uploading[0]}…
          </span>
        </div>
      )}

      {/* 主编辑输入区 */}
      <div className={isSheet ? 'rounded-2xl border border-zinc-200 bg-[rgb(var(--surface))] px-3 py-2 focus-within:border-zinc-400' : 'px-3 pt-2 pb-1'}>
        <textarea
          ref={textareaRef}
          data-testid="inline-annotation-input"
          rows={isSheet ? 2 : 1}
          value={draft.reply}
          aria-label={L(`第 ${index + 1} 处批注内容`, `Note for annotation ${index + 1}`)}
          placeholder={
            isSheet
              ? L('写下针对这段的批注、修改建议或追问…', 'Write your note, edit suggestion, or follow-up…')
              : L('写批注（Enter 收起为角标，Shift+Enter 换行，/ 选 Skill，@ 引用文件）', 'Add a note (Enter to collapse, Shift+Enter newline, / for Skills, @ for files)')
          }
          onChange={event => {
            const target = event.currentTarget;
            onUpdateDraft({ reply: target.value });
            setCaretOffset(target.selectionStart ?? target.value.length);
            if (manualPicker) setManualPicker(null);
          }}
          onSelect={event => {
            setCaretOffset(event.currentTarget.selectionStart ?? event.currentTarget.value.length);
          }}
          onCompositionStart={() => compositionGuard.start()}
          onCompositionEnd={() => compositionGuard.end()}
          onKeyDown={handleKeyDown}
          onPaste={event => {
            const clipboardData = event.clipboardData;
            if (!clipboardData) return;
            const files: File[] = [];
            for (const item of Array.from(clipboardData.items)) {
              if (item.kind !== 'file') continue;
              const file = item.getAsFile();
              if (file) files.push(file);
            }
            if (!files.length) return;
            event.preventDefault();
            event.stopPropagation();
            void uploadFiles(files);
          }}
          className={`w-full resize-none border-0 bg-transparent text-zinc-900 outline-none placeholder:text-zinc-400 ${
            isSheet ? 'text-[16px] leading-[1.55]' : 'text-[13.5px] leading-[1.55]'
          }`}
        />
      </div>

      {/* 移动端内联 `/` / `@` 面板（位于同一单例 Sheet 内，严禁叠层） */}
      {isSheet && activePicker && (
        <div className="overflow-hidden rounded-xl border border-zinc-200 bg-[rgb(var(--surface))]">
          {pickerBody}
        </div>
      )}

      {/* 底部紧凑富能力工具栏 + 完成按钮 */}
      <div className={`flex items-center gap-1 ${isSheet ? 'pt-0.5' : 'border-t border-zinc-100/90 px-2 py-1.5'}`}>
        <input
          ref={fileInputRef}
          type="file"
          multiple
          className="hidden"
          onChange={event => {
            const files = event.target.files;
            if (files?.length) void uploadFiles(Array.from(files));
            event.target.value = '';
          }}
        />
        <HoverTooltip content={L('命令与 Skills（/）', 'Commands & Skills (/)')} side="top">
          <button
            type="button"
            data-testid="inline-annotation-slash-btn"
            aria-label={L('插入命令或 Skill', 'Insert command or Skill')}
            onMouseDown={e => e.preventDefault()}
            onClick={() => setManualPicker(curr => (curr === 'slash' ? null : 'slash'))}
            className={`ui-press grid place-items-center rounded-lg font-mono font-semibold transition-colors ${
              isSheet ? 'h-10 w-10 text-[15px]' : 'h-7 w-7 text-[13px]'
            } ${activePicker === 'slash' ? 'bg-zinc-100 text-zinc-900' : 'text-zinc-500 hover:bg-zinc-100 hover:text-zinc-800'}`}
          >
            /
          </button>
        </HoverTooltip>
        <HoverTooltip content={L('引用工作区文件或事项（@）', 'Reference file or workstream (@)')} side="top">
          <button
            type="button"
            data-testid="inline-annotation-mention-btn"
            aria-label={L('引用文件或事项', 'Reference file or workstream')}
            onMouseDown={e => e.preventDefault()}
            onClick={() => {
              setBrowseDir('');
              setManualPicker(curr => (curr === 'mention' ? null : 'mention'));
            }}
            className={`ui-press grid place-items-center rounded-lg transition-colors ${
              isSheet ? 'h-10 w-10' : 'h-7 w-7'
            } ${activePicker === 'mention' ? 'bg-zinc-100 text-zinc-900' : 'text-zinc-500 hover:bg-zinc-100 hover:text-zinc-800'}`}
          >
            <AtSign size={isSheet ? 16 : 13.5}/>
          </button>
        </HoverTooltip>
        <HoverTooltip content={L('上传图片或文件（支持粘贴/拖入）', 'Attach image or file (paste/drop supported)')} side="top">
          <button
            type="button"
            data-testid="inline-annotation-attach-btn"
            aria-label={L('上传图片或文件', 'Upload image or file')}
            onMouseDown={e => e.preventDefault()}
            onClick={() => fileInputRef.current?.click()}
            className={`ui-press grid place-items-center rounded-lg text-zinc-500 transition-colors hover:bg-zinc-100 hover:text-zinc-800 ${
              isSheet ? 'h-10 w-10' : 'h-7 w-7'
            }`}
          >
            {uploading.length > 0 ? <RefreshCw size={isSheet ? 15 : 13} className="animate-spin"/> : <Paperclip size={isSheet ? 16 : 13.5}/>}
          </button>
        </HoverTooltip>

        <span className="flex-1"/>

        {isSheet && (
          <button
            type="button"
            data-testid="inline-annotation-sheet-jump"
            onClick={onJumpToComposer}
            className="inline-flex h-10 items-center gap-1 rounded-xl border border-zinc-200 px-3 text-[13px] font-medium text-zinc-700 active:bg-zinc-100"
          >
            <ArrowDownToLine size={14}/>
            <span>{L('去底部', 'Composer')}</span>
          </button>
        )}

        <HoverTooltip content={L('收起为正文序号角标（与底部输入框实时同步）', 'Collapse into numbered badge (live-synced with composer)')} side="top">
          <button
            type="button"
            data-testid="inline-annotation-done"
            onClick={onDone}
            className={`ui-press inline-flex shrink-0 items-center gap-1.5 rounded-lg bg-accent font-medium text-accent-fg shadow-[0_1px_2px_rgba(0,0,0,.12)] transition-opacity hover:opacity-90 ${
              isSheet ? 'h-10 rounded-xl px-4 text-[13.5px]' : 'h-7 px-2.5 text-[12px]'
            }`}
          >
            <Check size={isSheet ? 15 : 12.5} strokeWidth={2.5}/>
            <span>{L('完成', 'Done')}</span>
          </button>
        </HoverTooltip>
      </div>

      {/* 桌面端 Portaled `/` / `@` 补全菜单，彻底规避容器裁切 */}
      {!isSheet && activePicker && popoverCoords && typeof document !== 'undefined' && createPortal(
        <div
          ref={popoverRef}
          data-annotation-popover=""
          style={{
            left: `${popoverCoords.left}px`,
            top: `${popoverCoords.top}px`,
            width: `${popoverCoords.width}px`,
            maxHeight: `${popoverCoords.maxHeight}px`,
            transform: popoverCoords.placement === 'up' ? 'translateY(-100%)' : undefined
          }}
          className="ui-popover fixed z-[75] flex flex-col overflow-hidden rounded-xl border border-zinc-200 bg-[rgb(var(--elevated))] shadow-[0_14px_38px_rgba(0,0,0,.16)]"
        >
          {pickerBody}
        </div>,
        document.body
      )}
    </div>
  );
}
