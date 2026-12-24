import { lazy, memo, Suspense, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { QueryClientContext } from '@tanstack/react-query';
import { usePaperReadingAllowed } from './paper-reading/paper-access';
import { useThrottle, useTimeout } from 'ahooks';
import ReactMarkdown, { defaultUrlTransform, type Components, type Options as ReactMarkdownOptions } from 'react-markdown';
import remarkGfm, { type Options as RemarkGfmOptions } from 'remark-gfm';
import remarkBreaks from 'remark-breaks';
import { CALLOUT_KINDS, parseMetricsBlock, parseStepsBlock, type CalloutKind } from '@agent-dock/agent-dock-shared';
import { rehypeTextUnits } from './rehype-text-units';
import { Check, Copy, FileText, ImageOff, WrapText } from 'lucide-react';
import { Highlight, Prism, themes } from 'prism-react-renderer';
import { formatLineRange, isImageFilePath, localFileLink, parseFileLink } from './file-preview-link';
import { isMissingPaperPlaceholder, isPdfFilePath, paperTitleContainedIn, paperTitleExactMatch, pickByPaperTitle, type PaperCandidateItem } from './paper-reading/paper-utils';
import './paper-reading/paper-citation.css';
import { useDockStore } from './store';
import { HoverTooltip } from './HoverTooltip';
import { useResolvedTheme } from './theme';
import { registerImageLightboxTrigger } from './context-menu/dom-registries';
import { useBi } from './i18n';
import { useActiveShellMode } from './mobile/shell-mode';
import { buildSessionApiUrl } from './nodes/node-routing';
import {
  remarkCallouts,
  remarkInlineRichSyntax,
  remarkRichBlockMetadata,
  remarkSafeMath
} from './rich-markdown/remark-plugins';
import { sanitizeSvgMarkup } from './rich-markdown/svg-sanitize';
import { MathRenderer } from './rich-markdown/MathRenderer';
import {
  MermaidDiagramBlock,
  RichCallout,
  RichMetricsBlock,
  RichStepsBlock,
  RichTableBlock,
  StreamingBlockPlaceholder,
  SvgDiagramBlock,
  type DiagramLightboxRequest
} from './rich-markdown/RichBlocks';
import { SectionErrorBoundary } from './error-boundary';

// 图片放大预览只在点开图片时才需要，动态加载以免把 lightbox 及其样式计入首屏。
const ImageLightbox = lazy(() => import('./ImageLightbox'));
// 生成式交互视图（GenUI · OpenUI / A2UI）仅在启用 builtin:gen-ui 且遇到对应围栏块时才按需加载，普通会话 0 KB。
const LazyGenUIBlock = lazy(() => import('./genui/GenUIBlock'));

function resolveGenUiLangFormat(lang: string): 'openui' | 'a2ui' | null {
  if (lang === 'openui' || lang === 'openui-lang') return 'openui';
  if (lang === 'a2ui' || lang === 'a2ui-jsonl' || lang === 'a2ui-express') return 'a2ui';
  return null;
}

export const MAX_AUTO_IMAGE_THUMBNAILS = 4;

export interface LinkedImageItem {
  src: string;
  alt: string;
  filePath: string;
}

// sessionId 为必填：缺失时 .agentdock/uploads 下的图片会被渲染成裸的绝对文件系统路径
// （图片必然损坏，且把宿主机 home 目录写进 DOM）。声明为可选会让漏传的调用点通不过 tsc。
// 确实没有会话上下文时显式传 undefined，表示「已知无 session」而非忘记传。
export function resolveImageSrc(src: string, sessionId: string | undefined): string {
  if (!src) return src;
  if (src.startsWith('http://') || src.startsWith('https://') || src.startsWith('data:') || src.startsWith('blob:') || src.startsWith('/api/')) {
    return src;
  }
  if (!sessionId) return src;
  const filePath = localFileLink(src);
  if (!filePath || !isImageFilePath(filePath)) return src;
  const uploadMatch = /(?:^|[/\\])\.agentdock[/\\]uploads[/\\]([^/\\]+)[/\\]([^/\\]+)$/.exec(filePath);
  if (uploadMatch) {
    // 跨会话引用（例如侧边会话引用主会话上传的截图）时，必须使用路径里实际的 uploadSessionId，
    // 否则请求落到当前 sessionId 的上传目录下会 404，导致缩略图裂开。
    const [, uploadSessionId, filename] = uploadMatch;
    return buildSessionApiUrl(uploadSessionId!, `/uploads/${encodeURIComponent(filename!)}`);
  }
  return buildSessionApiUrl(sessionId, `/fs/read?path=${encodeURIComponent(filePath)}`);
}

const trailingPunctuationPattern = /[.,;:!?)\]}>。，；：！？）】》]+$/;
const bareFileUrlPattern = /file:\/\/\/[^\s<>()[\]"'`]+/gi;

function trimBareFileUrl(raw: string): string {
  return raw.replace(trailingPunctuationPattern, '');
}

/**
 * 轻量 remark 插件：把正文里的裸 `file:///...` 链接自动转为 link 节点，
 * 跳过代码块、行内代码与已有链接，交给 ReactMarkdown 的 `a` 渲染为可点击预览芯片。
 */
function remarkFileAutolink() {
  return (tree: any) => {
    const skipTypes = new Set(['code', 'inlineCode', 'link', 'linkReference', 'definition', 'html']);
    const visit = (node: any) => {
      if (!node || !Array.isArray(node.children) || skipTypes.has(node.type)) return;
      const nextChildren: any[] = [];
      let changed = false;
      for (const child of node.children) {
        if (child?.type === 'text' && typeof child.value === 'string' && /file:\/\/\//i.test(child.value)) {
          const text: string = child.value;
          bareFileUrlPattern.lastIndex = 0;
          let lastIndex = 0;
          let matchedAny = false;
          for (const match of text.matchAll(bareFileUrlPattern)) {
            const start = match.index ?? 0;
            const raw = match[0];
            const url = trimBareFileUrl(raw);
            const parsed = parseFileLink(url);
            if (!parsed) continue;
            matchedAny = true;
            if (start > lastIndex) nextChildren.push({ type: 'text', value: text.slice(lastIndex, start) });
            const base = parsed.path.split('/').at(-1) || parsed.path;
            const lineBadge = formatLineRange(parsed.startLine, parsed.endLine);
            nextChildren.push({
              type: 'link',
              url,
              children: [{ type: 'text', value: lineBadge ? `${base}#${lineBadge}` : base }]
            });
            lastIndex = start + url.length;
          }
          if (matchedAny) {
            changed = true;
            if (lastIndex < text.length) nextChildren.push({ type: 'text', value: text.slice(lastIndex) });
            continue;
          }
        }
        visit(child);
        nextChildren.push(child);
      }
      if (changed) node.children = nextChildren;
    };
    visit(tree);
  };
}

const leadingSlashCommandPattern = /^(\s*)(\/[A-Za-z0-9][A-Za-z0-9_:-]*)/;

/**
 * 轻量 remark 插件：仅把用户消息最开头的单个 `/命令` token（如 `/plan`、`/lark-doc`、`/sc:analyze`）
 * 标记为命令 chip。跳过用户手写反引号包裹的行内代码、多段绝对路径（如 `/Users/...`）以及正文中间出现的
 * 任意 `/...` 片段，避免把路径或路由误染成不折行的蓝色命令 chip。
 */
function remarkLeadingSlashCommand() {
  return (tree: any) => {
    if (!tree || !Array.isArray(tree.children) || tree.children.length === 0) return;
    const firstBlock = tree.children[0];
    if (!firstBlock || firstBlock.type !== 'paragraph' || !Array.isArray(firstBlock.children) || firstBlock.children.length === 0) return;
    const firstChild = firstBlock.children[0];
    if (!firstChild || firstChild.type !== 'text' || typeof firstChild.value !== 'string') return;

    const match = leadingSlashCommandPattern.exec(firstChild.value);
    if (!match) return;
    const [, leadingSpace = '', command = ''] = match;
    const rest = firstChild.value.slice(match[0].length);
    // 紧跟在命令后必须是空白，或该文本节点到此结束且后续为空 / 软换行（remarkBreaks 生成的 break）。
    // 这样 `/Users/codeax/...`（后接 `/`）、`/README.md`（后接 `.`）、`/plan**x**`（后接 strong）都不会误判。
    if (rest.length > 0) {
      if (!/^\s/.test(rest)) return;
    } else if (firstBlock.children.length > 1 && firstBlock.children[1]?.type !== 'break') {
      return;
    }

    const replacement: any[] = [];
    if (leadingSpace) replacement.push({ type: 'text', value: leadingSpace });
    replacement.push({
      type: 'inlineCode',
      value: command,
      data: { hProperties: { className: ['ui-slash-command'] } }
    });
    if (rest) replacement.push({ type: 'text', value: rest });
    firstBlock.children.splice(0, 1, ...replacement);
  };
}

const pageCitationPattern = /(?:(《([^《》\n]{1,120})》\s*(?:的\s*)?))?(?:第\s*(\d{1,5})\s*页|\b(?:Page|P\.)\s*(\d{1,5})\b)(?:\s*(?:「([^「」\n]{2,360})」|“([^“”\n]{2,360})”|"([^"\n]{2,360})"))?/gi;

/**
 * 轻量 remark 插件：把正文里的「第 N 页」「第 N 页「短语」」「《文档》第 N 页「短语」」「Page N」「P.N」引文转为可点击锚点，
 * 仅在会话打开了阅读模式标签（或本轮绑定了论文）时渲染成可跳转徽章，普通编码会话退回纯文本无任何视觉打扰。
 */
function remarkPaperPageCitations() {
  return (tree: any) => {
    const skipTypes = new Set(['code', 'inlineCode', 'link', 'linkReference', 'definition', 'html']);
    let citationCounter = 0;
    const seenCitationKey = new Map<string, number>();
    const visit = (node: any) => {
      if (!node || !Array.isArray(node.children) || skipTypes.has(node.type)) return;
      const nextChildren: any[] = [];
      let changed = false;
      for (const child of node.children) {
        if (child?.type === 'text' && typeof child.value === 'string' && /(?:第\s*\d+\s*页|\b(?:Page|P\.)\s*\d+\b)/i.test(child.value)) {
          const text: string = child.value;
          pageCitationPattern.lastIndex = 0;
          let lastIndex = 0;
          let matchedAny = false;
          for (const match of text.matchAll(pageCitationPattern)) {
            const start = match.index ?? 0;
            const raw = match[0];
            const prefixTitleRaw = match[1] ?? '';
            const citedTitle = match[2]?.trim();
            const pageNum = Number(match[3] ?? match[4]);
            const anchor = (match[5] ?? match[6] ?? match[7])?.trim();
            if (!Number.isFinite(pageNum) || pageNum < 1) continue;
            matchedAny = true;
            const beforeText = text.slice(lastIndex, start) + prefixTitleRaw;
            if (beforeText) nextChildren.push({ type: 'text', value: beforeText });
            const key = `${citedTitle ?? ''}|${pageNum}|${anchor ?? ''}`;
            let idx = seenCitationKey.get(key);
            if (!idx) {
              idx = ++citationCounter;
              seenCitationKey.set(key, idx);
            }
            const fallbackText = raw.slice(prefixTitleRaw.length);
            const params = new URLSearchParams();
            params.set('idx', String(idx));
            if (anchor) params.set('q', anchor);
            if (citedTitle) params.set('paper', citedTitle);
            nextChildren.push({
              type: 'link',
              url: `#paper-page-${pageNum}?${params.toString()}`,
              children: [{ type: 'text', value: fallbackText }]
            });
            lastIndex = start + raw.length;
          }
          if (matchedAny) {
            changed = true;
            if (lastIndex < text.length) nextChildren.push({ type: 'text', value: text.slice(lastIndex) });
            continue;
          }
        }
        visit(child);
        nextChildren.push(child);
      }
      if (changed) node.children = nextChildren;
    };
    visit(tree);
  };
}

// 顺序关键：remarkCallouts 与 remarkSafeMath 必须在 remarkBreaks 之前运行，确保多行 Callout 首行与 $$ 块公式完整解析。
const EMPTY_REHYPE_PLUGINS: never[] = [];
const ANIMATE_REHYPE_PLUGINS = [rehypeTextUnits];
const markdownUrlTransform = (url: string) => (/^file:/i.test(url) ? url : defaultUrlTransform(url));

type RemarkPluginsProp = NonNullable<ReactMarkdownOptions['remarkPlugins']>;
type RemarkPluginEntry = RemarkPluginsProp[number];

// remark-gfm 默认开启 singleTilde: true，会把中文数字区间里的两个单波浪号（如 5,500~7,500 ... 6~8）
// 跨文本误配成 <del> 删除线；显式关闭后仅标准双波浪号 ~~text~~ 解析为删除线。
export const REMARK_GFM_OPTIONS: Readonly<RemarkGfmOptions> = { singleTilde: false };
const remarkGfmPlugin: RemarkPluginEntry = [remarkGfm, REMARK_GFM_OPTIONS];

const baseRemarkPlugins: RemarkPluginsProp = [
  remarkGfmPlugin,
  remarkCallouts,
  remarkSafeMath,
  remarkBreaks,
  remarkInlineRichSyntax,
  remarkFileAutolink,
  remarkPaperPageCitations,
  remarkRichBlockMetadata
];
const userCommandRemarkPlugins: RemarkPluginsProp = [
  remarkGfmPlugin,
  remarkCallouts,
  remarkSafeMath,
  remarkBreaks,
  remarkInlineRichSyntax,
  remarkFileAutolink,
  remarkRichBlockMetadata,
  remarkLeadingSlashCommand
];

/**
 * 提取消息中用 `[label](file:///...png|svg)` 或裸 `file:///...png|svg` 引用的本地图片/SVG，
 * 跳过代码块、行内代码以及已通过 `![](...)` 内联展示过的图片，用于消息下方自动附带紧凑缩略图。
 */
export function extractLinkedImages(markdown: string, sessionId: string | undefined): LinkedImageItem[] {
  if (!sessionId || !markdown) return [];
  // 去掉围栏代码块与行内代码，避免示例代码里的路径触发误抓。
  const stripped = markdown
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/~~~[\s\S]*?~~~/g, ' ')
    .replace(/`[^`\n]+`/g, ' ');

  const inlineSrcs = new Set<string>();
  const inlineImagePattern = /!\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g;
  for (const match of stripped.matchAll(inlineImagePattern)) {
    const rawUrl = match[1]?.trim();
    if (!rawUrl) continue;
    const resolved = resolveImageSrc(rawUrl, sessionId);
    if (resolved) inlineSrcs.add(resolved);
  }

  const results: LinkedImageItem[] = [];
  const seen = new Set<string>();
  const addCandidate = (rawUrl: string, label?: string) => {
    const parsed = parseFileLink(rawUrl);
    if (!parsed || !isImageFilePath(parsed.path)) return;
    const src = resolveImageSrc(rawUrl, sessionId);
    if (!src || inlineSrcs.has(src) || seen.has(src)) return;
    seen.add(src);
    const fallbackName = parsed.path.split('/').at(-1) || parsed.path;
    results.push({ src, alt: label?.trim() || fallbackName, filePath: parsed.path });
  };

  // 1) Markdown 链接：[label](url)（排除 ![alt](url)）
  const mdLinkPattern = /(?<!!)\[([^\]]+)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g;
  for (const match of stripped.matchAll(mdLinkPattern)) {
    addCandidate(match[2]!, match[1]);
  }

  // 2) 裸 file:///... 图片链接
  const withoutMdLinks = stripped.replace(mdLinkPattern, ' ').replace(inlineImagePattern, ' ');
  for (const match of withoutMdLinks.matchAll(bareFileUrlPattern)) {
    const url = trimBareFileUrl(match[0]);
    addCandidate(url);
  }

  return results;
}

const languageAliases: Record<string, string> = {
  csharp: 'csharp', cs: 'csharp', html: 'markup', js: 'javascript', jsx: 'jsx',
  md: 'markdown', py: 'python', rb: 'ruby', rs: 'rust', sh: 'bash', shell: 'bash',
  ts: 'typescript', tsx: 'tsx', xml: 'markup', yml: 'yaml', zsh: 'bash'
};

export function resolveCodeLanguage(className?: string) {
  const requested = /(?:^|\s)language-([\w-]+)/.exec(className ?? '')?.[1]?.toLowerCase() ?? '';
  const normalized = languageAliases[requested] ?? requested;
  return {
    language: normalized && Prism.languages[normalized] ? normalized : 'plain',
    label: requested || 'text'
  };
}

export function isBlockCode(className: string | undefined, children: ReactNode) {
  return Boolean(className?.includes('language-') || String(children).includes('\n'));
}

const CodeBlock = memo(function CodeBlock({
  code,
  className,
  themeMode,
  staticExport = false
}: {
  code: string;
  className?: string;
  themeMode?: 'light' | 'dark';
  staticExport?: boolean;
}) {
  const L = useBi();
  const isPhoneShell = useActiveShellMode() === 'phone';
  const { language, label } = resolveCodeLanguage(className);
  const resolvedTheme = useResolvedTheme();
  const dark = (themeMode ?? resolvedTheme) === 'dark';
  const [copied, setCopied] = useState(false);
  const [wrapLines, setWrapLines] = useState(false);
  // 「已复制」状态 1.5s 后自动回落。delay 传 undefined 即暂停，重复点击会重新计时，
  // 卸载清理由 useTimeout 自己收口，不用手持 timer 句柄。
  useTimeout(() => setCopied(false), copied ? 1_500 : undefined);
  const copy = async () => {
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(code);
      } else {
        const textarea = document.createElement('textarea');
        textarea.value = code;
        textarea.style.position = 'fixed';
        textarea.style.opacity = '0';
        document.body.appendChild(textarea);
        textarea.select();
        document.execCommand('copy');
        document.body.removeChild(textarea);
      }
      setCopied(true);
    } catch { setCopied(false); }
  };
  return <div className={`code-renderer group/code my-4 overflow-hidden rounded-[10px] border border-zinc-200 bg-[rgb(var(--code-bg))] ${staticExport ? '' : '[contain:layout_paint]'}`}>
    <div className={`flex items-center px-3 ${isPhoneShell ? 'h-9 gap-1' : 'h-8'}`}>
      <span className="font-mono text-[12px] text-zinc-500">{label}</span>
      {!staticExport && isPhoneShell && (
        <button
          type="button"
          data-testid="code-wrap-toggle"
          aria-pressed={wrapLines}
          onClick={() => setWrapLines(v => !v)}
          className={`ui-press ml-auto flex h-8 items-center gap-1 rounded-md px-2 text-[12.5px] font-medium active:bg-zinc-200/70 ${wrapLines ? 'text-zinc-900' : 'text-zinc-500'}`}
        >
          <WrapText size={13}/>
          <span>{L("换行", "Wrap")}</span>
        </button>
      )}
      {!staticExport && <button type="button" onClick={() => void copy()} className={`ui-press ${isPhoneShell ? 'flex h-8 items-center gap-1.5 rounded-md px-2 text-[12.5px]' : 'ml-auto flex h-6 items-center gap-1.5 rounded-md px-2 text-[12px]'} font-medium hover:bg-zinc-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-zinc-400/50 ${copied ? 'text-emerald-600' : 'text-zinc-500 hover:text-zinc-900'}`} aria-label={copied ? L("代码已复制", "Code copied") : L("复制代码", "Copy code")}>
        {copied ? <Check key="check" size={12} className="ui-icon-pop"/> : <Copy key="copy" size={12}/>}<span>{copied ? L("已复制", "Copied") : L("复制", "Copy")}</span>
      </button>}
    </div>
    <Highlight theme={dark ? themes.vsDark : themes.vsLight} code={code} language={language}>
      {({ className: prismClassName, style, tokens, getLineProps, getTokenProps }) => <pre className={`${prismClassName} ${staticExport || wrapLines ? 'm-0 overflow-visible whitespace-pre-wrap break-words px-4 pb-3.5 pt-1 text-[12.5px] leading-6' : 'code-renderer-scroll m-0 overflow-x-auto px-4 pb-3.5 pt-1 text-[13px] leading-6'}`} style={{ ...style, backgroundColor: 'transparent' }}><code>{tokens.map((line, lineIndex) => <span key={lineIndex} {...getLineProps({ line })} className={`block min-h-6 ${staticExport || wrapLines ? 'whitespace-pre-wrap [overflow-wrap:anywhere]' : ''}`}>{line.map((token, tokenIndex) => <span key={tokenIndex} {...getTokenProps({ token })}/>)}</span>)}</code></pre>}
    </Highlight>
  </div>;
});

function LightboxImage({ src, alt }: { src: string; alt?: string }) {
  // 只有点开过一次才挂载 lightbox：未交互的图片不触发动态 import。
  const imgRef = useRef<HTMLImageElement>(null);
  const [opened, setOpened] = useState(false);
  const [open, setOpen] = useState(false);
  const openViewer = useCallback(() => {
    setOpened(true);
    setOpen(true);
  }, []);
  useEffect(() => {
    if (!imgRef.current) return;
    return registerImageLightboxTrigger(imgRef.current, openViewer);
  }, [openViewer]);
  return (
    <>
      <img
        ref={imgRef}
        src={src}
        alt={alt ?? ''}
        loading="lazy"
        onClick={openViewer}
        className="my-2 max-h-40 w-auto max-w-full cursor-zoom-in rounded-md border border-zinc-200/80 bg-zinc-50/50 object-contain transition-shadow hover:shadow-md"
      />
      {opened && (
        // fallback 为 null：chunk 通常瞬时加载完，插一个 loading 遮罩反而闪一下。
        // 用 SectionErrorBoundary 包裹：即使升级后旧 hash 分包 404 且自愈刷新已冷却，也不炸穿整页。
        <SectionErrorBoundary modal scope="image-lightbox" resetKey={src} onClose={() => { setOpen(false); setOpened(false); }}>
          <Suspense fallback={null}>
            <ImageLightbox src={src} alt={alt} open={open} onClose={() => setOpen(false)} />
          </Suspense>
        </SectionErrorBoundary>
      )}
    </>
  );
}

function LinkedImageThumbnails({ images }: { images: LinkedImageItem[] }) {
  const L = useBi();
  const [expanded, setExpanded] = useState(false);
  const [opened, setOpened] = useState(false);
  const [activeIndex, setActiveIndex] = useState<number | null>(null);
  const [failedSrcs, setFailedSrcs] = useState<Record<string, true>>({});
  const visible = expanded ? images : images.slice(0, MAX_AUTO_IMAGE_THUMBNAILS);
  const hiddenCount = images.length - visible.length;
  const slides = useMemo(() => images.map(item => ({ src: item.src, alt: item.alt })), [images]);

  return (
    <div className="mt-2.5 flex flex-wrap items-stretch gap-2" data-testid="linked-image-thumbnails">
      {visible.map((item, idx) => {
        const failed = Boolean(failedSrcs[item.src]);
        return (
          <button
            key={item.src}
            type="button"
            disabled={failed}
            data-file-path={item.filePath}
            data-file-kind="file"
            onClick={() => { setOpened(true); setActiveIndex(idx); }}
            title={item.filePath}
            className={`group flex w-[132px] flex-col overflow-hidden rounded-lg border border-zinc-200 bg-zinc-50/70 text-left transition-all ${failed ? 'cursor-default opacity-80' : 'hover:border-zinc-300 hover:shadow-sm'}`}
          >
            <div className="flex h-[78px] w-full items-center justify-center overflow-hidden bg-white/80 p-1">
              {failed ? (
                <div className="flex flex-col items-center justify-center gap-1 text-zinc-400">
                  <ImageOff size={18} className="text-zinc-300" />
                  <span className="text-[11px]">{L("图片无法加载", "Image failed to load")}</span>
                </div>
              ) : (
                <img
                  ref={el => {
                    if (el) registerImageLightboxTrigger(el, () => { setOpened(true); setActiveIndex(idx); });
                  }}
                  src={item.src}
                  alt={item.alt}
                  loading="lazy"
                  onError={() => setFailedSrcs(prev => prev[item.src] ? prev : { ...prev, [item.src]: true })}
                  className="max-h-full max-w-full cursor-zoom-in object-contain transition-transform duration-150 group-hover:scale-[1.03]"
                />
              )}
            </div>
            <span className="truncate border-t border-zinc-100 px-2 py-1 font-mono text-[11px] text-zinc-500 group-hover:text-zinc-800">
              {item.alt}
            </span>
          </button>
        );
      })}
      {hiddenCount > 0 && (
        <button
          type="button"
          onClick={() => setExpanded(true)}
          className="flex h-[104px] min-w-[88px] flex-col items-center justify-center rounded-lg border border-dashed border-zinc-300 bg-zinc-50/60 px-3 text-[12px] font-medium text-zinc-600 transition-colors hover:border-zinc-400 hover:bg-zinc-100 hover:text-zinc-900"
        >
          <span>{L(`+${hiddenCount} 张`, `+${hiddenCount} more`)}</span>
          <span className="mt-0.5 text-[11px] font-normal text-zinc-400">{L("展开全部", "Expand all")}</span>
        </button>
      )}
      {expanded && images.length > MAX_AUTO_IMAGE_THUMBNAILS && (
        <button
          type="button"
          onClick={() => setExpanded(false)}
          className="self-center rounded-md px-2 py-1 text-[12px] text-zinc-500 hover:bg-zinc-100 hover:text-zinc-800"
        >
          
          {L("收起", "Collapse")}
        </button>
      )}
      {opened && activeIndex !== null && (
        <SectionErrorBoundary modal scope="image-lightbox" resetKey={`${activeIndex}:${slides[activeIndex]?.src ?? ''}`} onClose={() => { setActiveIndex(null); setOpened(false); }}>
          <Suspense fallback={null}>
            <ImageLightbox slides={slides} index={activeIndex} open={activeIndex !== null} onClose={() => setActiveIndex(null)} />
          </Suspense>
        </SectionErrorBoundary>
      )}
    </div>
  );
}

const CALLOUT_KIND_SET = new Set<string>(CALLOUT_KINDS);

function extractRawCodeLanguage(className?: string): string {
  return /(?:^|\s)language-([\w-]+)/.exec(className ?? '')?.[1]?.toLowerCase() ?? '';
}

export const MarkdownContent = memo(function MarkdownContent({
  children,
  sessionId,
  paperId,
  paperTitle,
  paperPath,
  throttleMs,
  animateUnits = false,
  isStreaming = false,
  enableRichBlocks = false,
  enableGenUi = false,
  genUiFollowUpDisabled = false,
  genUiFollowUpDisabledReason,
  onGenUiFollowUp,
  highlightSlashCommands = false,
  showLinkedImageThumbnails = true,
  themeMode,
  staticExport = false
}: {
  children: string;
  sessionId: string | undefined;
  /** 本条回复关联的论文 paperId（多篇论文并排阅读时用于精准跳回对应论文标签）。 */
  paperId?: string;
  /** 本条回复关联的论文标题（原文件丢失时用于清晰提示）。 */
  paperTitle?: string;
  /** 本条回复关联的论文路径（聊天直接上传 PDF 时用于精准命中对应阅读标签）。 */
  paperPath?: string;
  throttleMs?: number;
  /** 流式输出时给文字挂词级模糊入场；历史消息保持 false。 */
  animateUnits?: boolean;
  /** 当前消息是否处于流式输出态（未闭合的 mermaid/svg/metrics/steps 显示平稳占位）。 */
  isStreaming?: boolean;
  /** 是否开启富文本排版块（```metrics / ```steps）；默认关闭，未开启时保留原始代码块。 */
  enableRichBlocks?: boolean;
  /** 是否开启生成式交互视图（```openui / ```a2ui）；默认关闭，未开启时 0 KB 加载并保留原始代码块。 */
  enableGenUi?: boolean;
  /** GenUI 明文跟进按钮禁用态（如归档会话）。 */
  genUiFollowUpDisabled?: boolean;
  /** GenUI 明文跟进按钮禁用原因。 */
  genUiFollowUpDisabledReason?: string;
  /** 点击 GenUI 明文跟进按钮时回调，向当前会话发送透明可见的用户消息。 */
  onGenUiFollowUp?: (message: string) => void;
  /** 用户消息：把开头的 /命令 渲染成彩色命令 chip。 */
  highlightSlashCommands?: boolean;
  /** 是否在消息下方自动附带图片/SVG 链接的紧凑缩略图。 */
  showLinkedImageThumbnails?: boolean;
  /** 局部主题覆盖（供导出分享图卡片在独立亮/暗主题下渲染代码高亮与 Mermaid）。 */
  themeMode?: 'light' | 'dark';
  /** 静态导出模式：隐藏复制/全屏悬浮按钮、关闭横向滚动裁切、将链接与图片转为静态呈现。 */
  staticExport?: boolean;
}) {
  // 流式文本（思考过程 / 进行中的回复）每秒可达 40+ 次 token 更新，ReactMarkdown
  // 每次都对整段文本重新 parse、Prism 重新高亮全部代码块，主线程长任务会把
  // spinner 和整页拖成鬼畜闪。节流后 parse 频率降到个位数/秒；trailing 触发
  // 保证流结束后完整内容一定会刷出。
  const shown = useThrottle(children, { wait: throttleMs ?? 0 });
  const markdown = throttleMs ? shown : children;
  const linkedImages = useMemo(
    () => (showLinkedImageThumbnails && !staticExport ? extractLinkedImages(markdown, sessionId) : []),
    [markdown, sessionId, showLinkedImageThumbnails, staticExport]
  );

  // Mermaid / SVG 矢量图统一接入懒加载全屏 Lightbox：只有用户点击放大时才挂载。
  const [diagramLightboxOpened, setDiagramLightboxOpened] = useState(false);
  const [diagramLightbox, setDiagramLightbox] = useState<DiagramLightboxRequest | null>(null);
  const openDiagramLightbox = useCallback((req: DiagramLightboxRequest) => {
    setDiagramLightboxOpened(true);
    setDiagramLightbox(req);
  }, []);

  const L = useBi();
  const qc = useContext(QueryClientContext);
  const paperReadingAllowed = usePaperReadingAllowed();
  const hasPaperTab = useDockStore(state =>
    Boolean(sessionId && state.tabs.some(tab => tab.kind === 'paper' && (tab.ownerSessionId === sessionId || tab.anchorSessionId === sessionId)))
  );

  // 把易变展示/交互 props 收到 ref 中，避免流式结束（isStreaming true->false）或无关状态抖动时
  // 重建 ReactMarkdown 的 components 映射导致内部 CodeBlock / Mermaid / SVG / LightboxImage 卸载重挂。
  const dynamicRef = useRef({
    L,
    paperId,
    paperTitle,
    paperPath,
    hasPaperTab,
    isStreaming,
    genUiFollowUpDisabled,
    genUiFollowUpDisabledReason,
    onGenUiFollowUp
  });
  dynamicRef.current = {
    L,
    paperId,
    paperTitle,
    paperPath,
    hasPaperTab,
    isStreaming,
    genUiFollowUpDisabled,
    genUiFollowUpDisabledReason,
    onGenUiFollowUp
  };

  const components = useMemo<Components>(() => ({
    // 跳链默认新开标签页：Agent 输出的链接若在同页打开会直接踢走当前会话时间线，很迷。
    a({ href, children: linkChildren }) {
      const dyn = dynamicRef.current;
      if (staticExport) {
        return <span className="font-medium text-link underline decoration-link/40 underline-offset-2">{linkChildren}</span>;
      }
      const pageMatch = href ? /^#paper-page-(\d+)(?:\?(.+))?$/.exec(href) : null;
      if (pageMatch) {
        const pageNum = Number(pageMatch[1]);
        let anchorText: string | undefined;
        let citedTitle: string | undefined;
        let citationIdx: string | undefined;
        if (pageMatch[2]) {
          const params = new URLSearchParams(pageMatch[2]);
          anchorText = params.get('q')?.trim() || undefined;
          citedTitle = params.get('paper')?.trim() || undefined;
          citationIdx = params.get('idx')?.trim() || undefined;
        }
        if (paperReadingAllowed && sessionId && (dyn.hasPaperTab || dyn.paperId || dyn.paperPath) && Number.isFinite(pageNum) && pageNum >= 1) {
          const handleJump = () => {
            const latest = dynamicRef.current;
            let targetPaperId = latest.paperId;
            let targetPaperTitle = latest.paperTitle;
            let targetPaperPath = latest.paperPath;
            if (citedTitle) {
              // 引文显式指定了《文档标题》：精确命中本轮标题才复用本轮 paperId/path；
              // 否则先查已打开标签的精确标题（文库可能尚未返回），再文库「精确/唯一包含」，
              // 最后才允许短引文被本轮长标题包含的回退，避免《MapReduce》误落到 Revisited。
              const matchesTurn = paperTitleExactMatch(citedTitle, latest.paperTitle);
              if (!matchesTurn) {
                targetPaperId = undefined;
                targetPaperPath = undefined;
                targetPaperTitle = citedTitle;
                const openExact = useDockStore.getState().tabs.find(tab =>
                  tab.kind === 'paper'
                  && (tab.ownerSessionId === sessionId || tab.anchorSessionId === sessionId)
                  && !isMissingPaperPlaceholder(tab.paperId)
                  && (
                    paperTitleExactMatch(citedTitle, tab.paperTitle)
                    || paperTitleExactMatch(citedTitle, tab.title)
                  )
                );
                if (openExact) {
                  targetPaperId = openExact.paperId;
                  // 有 paperId 时不要带回可能过期的工作区路径；open 接口会优先走 path。
                  targetPaperPath = openExact.paperId ? undefined : openExact.paperPath;
                  targetPaperTitle = openExact.paperTitle || citedTitle;
                } else {
                  const cached = qc?.getQueryData<{ items?: PaperCandidateItem[] }>(['session-papers', sessionId]);
                  const hit = pickByPaperTitle(
                    citedTitle,
                    cached?.items ?? [],
                    item => [item.title, item.name],
                    item => item.paperId
                  );
                  if (hit) {
                    targetPaperId = hit.paperId;
                    targetPaperPath = hit.paperId ? undefined : hit.path;
                    targetPaperTitle = hit.title || citedTitle;
                  } else if (paperTitleContainedIn(citedTitle, latest.paperTitle)) {
                    targetPaperId = latest.paperId;
                    targetPaperPath = latest.paperId ? undefined : latest.paperPath;
                    targetPaperTitle = latest.paperTitle;
                  }
                }
              }
            }
            useDockStore.getState().jumpPaperPage(
              sessionId,
              pageNum,
              anchorText,
              targetPaperId,
              targetPaperTitle,
              targetPaperPath,
              citedTitle
            );
          };
          const displayTitle = citedTitle || dyn.paperTitle;
          const badgeLabel = citationIdx || String(pageNum);
          const btn = <button
            type="button"
            data-testid={`paper-citation-p${pageNum}`}
            aria-label={dyn.L(`引用 [${badgeLabel}]：第 ${pageNum} 页`, `Citation [${badgeLabel}]: p.${pageNum}`)}
            onClick={handleJump}
            className="pr-page-citation"
          ><FileText size={10.5} strokeWidth={2.2} aria-hidden="true" className="pr-page-citation-icon"/><span>{badgeLabel}</span></button>;
          const tooltipContent = (
            <div className="pr-citation-tip">
              <div className="pr-citation-tip-meta">
                {displayTitle ? <span className="pr-citation-tip-title">{displayTitle}</span> : null}
                <span>{dyn.L(`第 ${pageNum} 页`, `p.${pageNum}`)}</span>
              </div>
              {anchorText ? <div className="pr-citation-tip-quote">“{anchorText}”</div> : null}
              <div className="pr-citation-tip-hint">{dyn.L('点击跳转定位', 'Click to jump')}</div>
            </div>
          );
          return <HoverTooltip content={tooltipContent} side="top" hoverOnly>{btn}</HoverTooltip>;
        }
        return <>{linkChildren}</>;
      }
      const parsed = href ? parseFileLink(href) : undefined;
      if (parsed && sessionId) {
        const isPdf = isPdfFilePath(parsed.path);
        const fileDataAttrs = {
          'data-file-path': parsed.path,
          ...(parsed.startLine !== undefined ? { 'data-file-line': String(parsed.startLine) } : {}),
          ...(parsed.column !== undefined ? { 'data-file-col': String(parsed.column) } : {})
        };
        if (isPdf && !paperReadingAllowed) {
          return <span {...fileDataAttrs} title={dyn.L('分享链接不支持打开 PDF', 'Share links cannot open PDFs')} className="inline-flex max-w-full items-baseline gap-1 rounded px-1 py-0.5 text-left align-baseline font-medium text-zinc-500"><FileText size={12} className="relative top-[1px] shrink-0 opacity-70"/><span className="min-w-0 [overflow-wrap:anywhere]">{linkChildren}</span></span>;
        }
        return <button
          type="button"
          title={parsed.path}
          onClick={() => {
            if (isPdf) {
              useDockStore.getState().openPaperReader({
                sessionId,
                filePath: parsed.path
              });
              return;
            }
            useDockStore.getState().openFilePreview({
              sessionId,
              filePath: parsed.path,
              startLine: parsed.startLine,
              endLine: parsed.endLine
            });
          }}
          className="inline-flex max-w-full items-baseline gap-1 rounded px-1 py-0.5 text-left align-baseline font-medium text-link underline decoration-link/40 underline-offset-2 transition-colors hover:bg-blue-50/70 hover:decoration-link"
          {...fileDataAttrs}
        ><FileText size={12} className="relative top-[1px] shrink-0 opacity-70"/><span className="min-w-0 [overflow-wrap:anywhere]">{linkChildren}</span></button>;
      }
      return <a href={href} target="_blank" rel="noopener noreferrer" className="font-medium text-link underline decoration-link/40 underline-offset-2 hover:decoration-link">{linkChildren}</a>;
    },
    blockquote({ node: _node, children: quoteChildren, ...rest }) {
      const attrs = rest as Record<string, unknown>;
      const rawKind = typeof attrs['data-callout'] === 'string' ? attrs['data-callout'].toLowerCase() : '';
      if (CALLOUT_KIND_SET.has(rawKind)) {
        const customTitle = typeof attrs['data-callout-title'] === 'string' ? attrs['data-callout-title'] : undefined;
        return <RichCallout kind={rawKind as CalloutKind} title={customTitle}>{quoteChildren}</RichCallout>;
      }
      return <blockquote>{quoteChildren}</blockquote>;
    },
    div({ node: _node, children: divChildren, ...rest }) {
      const attrs = rest as Record<string, unknown>;
      if (attrs['data-math-block'] && typeof attrs['data-math-expr'] === 'string') {
        return <MathRenderer expr={attrs['data-math-expr']} displayMode />;
      }
      return <div {...rest}>{divChildren}</div>;
    },
    span({ node: _node, children: spanChildren, ...rest }) {
      const attrs = rest as Record<string, unknown>;
      if (attrs['data-math-inline'] && typeof attrs['data-math-expr'] === 'string') {
        return <MathRenderer expr={attrs['data-math-expr']} />;
      }
      if (attrs['data-math-block'] && typeof attrs['data-math-expr'] === 'string') {
        return <MathRenderer expr={attrs['data-math-expr']} displayMode inlineContainer />;
      }
      return <span {...rest}>{spanChildren}</span>;
    },
    input({ node: _node, type, checked, ...rest }) {
      if (type === 'checkbox') {
        return (
          <span
            className="ui-md-checkbox"
            data-checked={checked ? 'true' : 'false'}
            role="checkbox"
            aria-checked={Boolean(checked)}
            aria-readonly="true"
          >
            {checked ? <Check size={11} strokeWidth={2.8} aria-hidden="true" /> : null}
          </span>
        );
      }
      return <input type={type} checked={checked} {...rest} />;
    },
    code({ node: _node, className, children: codeChildren, ...rest }) {
      const attrs = rest as Record<string, unknown>;
      const rawLang = extractRawCodeLanguage(className);
      const rawCode = String(codeChildren).replace(/\n$/, '');
      const unclosed = attrs['data-unclosed'] === 'true';

      const genUiFormat = enableGenUi ? resolveGenUiLangFormat(rawLang) : null;
      if (genUiFormat) {
        const dyn = dynamicRef.current;
        return (
          <Suspense
            fallback={
              <div
                className="my-3 flex min-h-[72px] items-center justify-center rounded-xl border border-zinc-200 bg-[rgb(var(--surface))] px-4 text-[12px] text-zinc-400"
                data-testid="genui-chunk-loading"
                role="status"
              >
                {dyn.L('正在按需加载生成式视图…', 'Loading generative view…')}
              </div>
            }
          >
            <LazyGenUIBlock
              code={rawCode}
              format={genUiFormat}
              sessionId={sessionId}
              isStreaming={unclosed || dyn.isStreaming}
              themeMode={themeMode}
              staticExport={staticExport}
              followUpDisabled={dyn.genUiFollowUpDisabled}
              followUpDisabledReason={dyn.genUiFollowUpDisabledReason}
              onFollowUp={dyn.onGenUiFollowUp}
            />
          </Suspense>
        );
      }

      const isRichBlockLang = enableRichBlocks && (rawLang === 'metrics' || rawLang === 'steps');
      if (rawLang === 'mermaid' || rawLang === 'svg' || isRichBlockLang) {
        // 未闭合围栏（流式输出中或半截中断）一律显示平稳轻量骨架，绝不每帧闪红报错或高度抽搐。
        if (unclosed) {
          return <StreamingBlockPlaceholder kind={rawLang as 'mermaid' | 'svg' | 'metrics' | 'steps'} code={rawCode} />;
        }
        if (rawLang === 'metrics') {
          const items = parseMetricsBlock(rawCode);
          if (items) return <RichMetricsBlock items={items} />;
        } else if (rawLang === 'steps') {
          const items = parseStepsBlock(rawCode);
          if (items) return <RichStepsBlock items={items} />;
        } else if (rawLang === 'svg') {
          if (sanitizeSvgMarkup(rawCode)) {
            return <SvgDiagramBlock code={rawCode} onOpenLightbox={openDiagramLightbox} staticExport={staticExport} />;
          }
        } else if (rawLang === 'mermaid') {
          return <MermaidDiagramBlock code={rawCode} onOpenLightbox={openDiagramLightbox} themeMode={themeMode} staticExport={staticExport} />;
        }
      }

      if (isBlockCode(className, codeChildren)) return <CodeBlock className={className} code={rawCode} themeMode={themeMode} staticExport={staticExport}/>;
      if (className?.split(/\s+/).includes('ui-slash-command')) return <code className="ui-slash-command">{codeChildren}</code>;
      return <code className="ui-inline-code rounded bg-zinc-100 px-[.32rem] py-[.12rem] font-mono text-[.9em] text-zinc-800">{codeChildren}</code>;
    },
    pre({ children: preChildren }) { return <>{preChildren}</>; },
    // 无框紧凑表格：保留外层横向滚动包裹（防止 iOS WebKit 整页横滑），附右上角「钉住 / 全屏 / 复制表格 / MD」轻操作。
    table({ node: _node, children: tableChildren, ...rest }) {
      const attrs = rest as Record<string, unknown>;
      const rawMarkdown = typeof attrs['data-raw-markdown'] === 'string' ? attrs['data-raw-markdown'] : undefined;
      return (
        <RichTableBlock rawMarkdown={rawMarkdown} sessionId={sessionId} staticExport={staticExport}>
          {tableChildren}
        </RichTableBlock>
      );
    },
    img({ src, alt }) {
      const resolved = resolveImageSrc(src ?? '', sessionId);
      // src 为空时不能渲染 <img src="">：浏览器会把它解析成当前页面地址并重新下载整个页面
      // （React 也会就此告警）。Agent 输出里出现 ![alt]() 这类空图片链接是现实情况。
      if (!resolved) return null;
      if (staticExport) {
        return (
          <img
            src={resolved}
            alt={alt ?? ''}
            loading="eager"
            decoding="sync"
            className="my-2 max-h-72 w-auto max-w-full rounded-md border border-zinc-200/80 bg-zinc-50/50 object-contain"
          />
        );
      }
      return <LightboxImage src={resolved} alt={alt ?? ''} />;
    }
  }), [qc, sessionId, paperReadingAllowed, openDiagramLightbox, enableRichBlocks, enableGenUi, themeMode, staticExport]);

  // remark-breaks：单个换行按用户输入保留（输入框已改成 Enter 换行）。否则多行提示词会被
  // CommonMark 折叠成一整段，长命令 / 路径全挤在一起，既难读也难看。
  return <>
    <ReactMarkdown
      remarkPlugins={highlightSlashCommands ? userCommandRemarkPlugins : baseRemarkPlugins}
      rehypePlugins={animateUnits ? ANIMATE_REHYPE_PLUGINS : EMPTY_REHYPE_PLUGINS}
      urlTransform={markdownUrlTransform}
      components={components}
    >
      {markdown}
    </ReactMarkdown>
    {linkedImages.length > 0 && <LinkedImageThumbnails images={linkedImages} />}
    {diagramLightboxOpened && (
      <SectionErrorBoundary modal scope="image-lightbox" resetKey={diagramLightbox?.downloadName ?? 'diagram'} onClose={() => { setDiagramLightbox(null); setDiagramLightboxOpened(false); }}>
        <Suspense fallback={null}>
          <ImageLightbox
            svgMarkup={diagramLightbox?.svgMarkup}
            alt={diagramLightbox?.alt}
            downloadName={diagramLightbox?.downloadName}
            kind={diagramLightbox?.kind}
            open={diagramLightbox !== null}
            onClose={() => setDiagramLightbox(null)}
          />
        </Suspense>
      </SectionErrorBoundary>
    )}
  </>;
});
