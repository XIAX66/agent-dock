/**
 * HTML 沙箱预览安全工具模块（纯函数、零 React 依赖）。
 *
 * 安全基线（红线）：
 * 1. `<iframe sandbox>` 绝对禁止同时出现 `allow-scripts` 与 `allow-same-origin`——实际上根本不授予
 *    `allow-same-origin`，保证 iframe 始终运行在 opaque origin (`null`)，彻底隔绝父窗口 DOM、
 *    Cookie、localStorage、sessionStorage 与同源 `/api/*`；
 * 2. 绝对禁止 `allow-top-navigation`、`allow-top-navigation-by-user-activation`、`allow-modals`、
 *    `allow-popups`、`allow-popups-to-escape-sandbox` 等逃逸/打扰权限；
 * 3. 在 `srcDoc` 头部注入严格 `<meta http-equiv="Content-Security-Policy">` 与 `no-referrer`，
 *    禁绝外连请求（`connect-src 'none'`）、表单提交（`form-action 'none'`）、base 劫持（`base-uri 'none'`）
 *    与子 frame / 插件嵌套；
 * 4. 对大文件做前端二次体积上限保护，并精准识别同目录相对资源与外链资源以给出清晰的降级提示。
 */

/** 与服务端 maxTextPreviewBytes 对齐（1 MiB）。 */
export const HTML_PREVIEW_MAX_BYTES = 1024 * 1024;

/** 严格沙箱权限集：允许内联脚本运行，但绝不给 allow-same-origin / allow-top-navigation / allow-modals。 */
export const HTML_PREVIEW_SANDBOX_SCRIPTS = 'allow-scripts';

/** 纯静态沙箱权限集：空字符串表示启用全部沙箱限制，禁止一切脚本与交互表单。 */
export const HTML_PREVIEW_SANDBOX_STATIC = '';

/** 明确禁止出现在 HTML 预览 iframe sandbox 属性中的危险令牌（用于安全校验与单测守卫）。 */
export const FORBIDDEN_HTML_SANDBOX_TOKENS = [
  'allow-same-origin',
  'allow-top-navigation',
  'allow-top-navigation-by-user-activation',
  'allow-modals',
  'allow-popups',
  'allow-popups-to-escape-sandbox',
  'allow-storage-access-by-user-activation'
] as const;

export interface HtmlSandboxOptions {
  allowScripts: boolean;
}

/** 返回经过最小化授权的 `<iframe sandbox>` 属性值。 */
export function getHtmlPreviewSandboxAttr(options: HtmlSandboxOptions): string {
  return options.allowScripts ? HTML_PREVIEW_SANDBOX_SCRIPTS : HTML_PREVIEW_SANDBOX_STATIC;
}

/**
 * 构造注入到 `srcDoc` 的 `<meta http-equiv="Content-Security-Policy">` 策略内容。
 * 注：`frame-ancestors` 与 `sandbox` 在 `<meta>` 中会被浏览器忽略并产生控制台警告，
 * 其中 `sandbox` 由 `<iframe sandbox>` 属性强制执行，HTTP 直出路由再额外附带完整响应头。
 */
export function buildHtmlPreviewCspMetaContent(options: HtmlSandboxOptions): string {
  const scriptDirective = options.allowScripts ? "script-src 'unsafe-inline'" : "script-src 'none'";
  return [
    "default-src 'none'",
    scriptDirective,
    "style-src 'unsafe-inline'",
    'img-src data: blob:',
    'media-src data: blob:',
    'font-src data:',
    "connect-src 'none'",
    "form-action 'none'",
    "base-uri 'none'",
    "object-src 'none'",
    "frame-src 'none'",
    "child-src 'none'"
  ].join('; ');
}

function escapeHtmlAttr(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/**
 * 在原始 HTML 中注入严格 CSP 与 no-referrer meta 标签，返回可直接喂给 `<iframe srcDoc>` 的文档字符串。
 * 即使原 HTML 自带更宽松的 CSP meta，浏览器也会按所有 CSP 策略的交集执行，前置严格策略无法被放宽。
 */
export function buildSandboxedHtmlDocument(rawHtml: string, options: HtmlSandboxOptions): string {
  const cleaned = rawHtml.replace(/^\uFEFF/, '');
  const cspContent = escapeHtmlAttr(buildHtmlPreviewCspMetaContent(options));
  const injectedTags = `<meta http-equiv="Content-Security-Policy" content="${cspContent}"><meta name="referrer" content="no-referrer">`;

  // 跳过前导空白、<!doctype ...> 和 HTML 注释后再定位真正的 <head> / <html> 开标签，避免命中注释内的假标签。
  let cursor = 0;
  while (cursor < cleaned.length) {
    const rest = cleaned.slice(cursor);
    const ws = /^\s+/.exec(rest);
    if (ws) {
      cursor += ws[0].length;
      continue;
    }
    const comment = /^<!--[\s\S]*?-->/.exec(rest);
    if (comment) {
      cursor += comment[0].length;
      continue;
    }
    const doctype = /^<!doctype\b[^>]*>/i.exec(rest);
    if (doctype) {
      cursor += doctype[0].length;
      continue;
    }
    break;
  }

  // 在首个有效标签区域内寻找非注释中的 <head ...>
  const tail = cleaned.slice(cursor);
  const headMatch = findFirstNonCommentTag(tail, 'head');
  if (headMatch) {
    const insertAt = cursor + headMatch.end;
    return `${cleaned.slice(0, insertAt)}${injectedTags}${cleaned.slice(insertAt)}`;
  }

  const htmlMatch = findFirstNonCommentTag(tail, 'html');
  if (htmlMatch) {
    const insertAt = cursor + htmlMatch.end;
    return `${cleaned.slice(0, insertAt)}<head><meta charset="utf-8">${injectedTags}</head>${cleaned.slice(insertAt)}`;
  }

  // 纯 HTML 片段（无 <html> / <head> 外壳）：补齐最小标准文档结构。
  return `<!DOCTYPE html><html><head><meta charset="utf-8">${injectedTags}</head><body>${cleaned}</body></html>`;
}

function findFirstNonCommentTag(input: string, tagName: 'head' | 'html'): { start: number; end: number } | undefined {
  const tokenRe = new RegExp(`<!--([\\s\\S]*?)-->|<${tagName}(?:\\s[^>]*)?>`, 'gi');
  let match: RegExpExecArray | null;
  while ((match = tokenRe.exec(input)) !== null) {
    if (match[0].startsWith('<!--')) continue;
    return { start: match.index, end: match.index + match[0].length };
  }
  return undefined;
}

export interface HtmlPreviewSizeCheck {
  ok: boolean;
  bytes: number;
  maxBytes: number;
}

/** 校验 HTML 内容体积是否超过安全预览上限（优先采用服务端报告字节数，否则按 UTF-8 计算）。 */
export function checkHtmlPreviewSize(content: string, reportedBytes?: number, maxBytes = HTML_PREVIEW_MAX_BYTES): HtmlPreviewSizeCheck {
  const bytes = typeof reportedBytes === 'number' && Number.isFinite(reportedBytes) && reportedBytes >= 0
    ? reportedBytes
    : new TextEncoder().encode(content).byteLength;
  return { ok: bytes <= maxBytes, bytes, maxBytes };
}

export interface HtmlExternalReferenceSummary {
  /** 同目录或相对路径资源引用（如 ./app.css、assets/logo.png、/static/a.js）。 */
  relativeRefs: string[];
  /** 外部 URL 资源引用（如 https://cdn.example.com/lib.js、//cdn.example.com/font.css）。 */
  remoteRefs: string[];
  totalCount: number;
}

function classifyAssetRef(rawUrl: string): 'relative' | 'remote' | 'inline' {
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.startsWith('#')) return 'inline';
  const lower = trimmed.toLowerCase();
  if (
    lower.startsWith('data:')
    || lower.startsWith('blob:')
    || lower.startsWith('about:')
    || lower.startsWith('javascript:')
    || lower.startsWith('mailto:')
    || lower.startsWith('tel:')
  ) {
    return 'inline';
  }
  if (/^(?:https?:|wss?:|ftp:)?\/\//i.test(trimmed) || /^[a-z][a-z\d+.-]*:/i.test(trimmed)) {
    return 'remote';
  }
  return 'relative';
}

function readHtmlAttribute(tagSource: string, attrName: string): string | undefined {
  const re = new RegExp(`\\b${attrName}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'=<>` + '`' + `]+))`, 'i');
  const match = re.exec(tagSource);
  return match ? (match[1] ?? match[2] ?? match[3] ?? '').trim() : undefined;
}

/**
 * 静态检测 HTML 中引用的外部或同目录相对子资源（CSS / JS / 图片 / 音视频 / 嵌套帧 / CSS url()/@import）。
 * - 自动忽略 HTML 注释与 `<script>...</script>` 内部 JS 代码字符串，避免误报；
 * - 不将普通超链接 `<a href="...">` 计为子资源依赖；
 * - 忽略 `data:`、`blob:` 与 `#fragment`（如 SVG `url(#grad)`）。
 */
export function detectHtmlExternalReferences(rawHtml: string): HtmlExternalReferenceSummary {
  const relativeSet = new Set<string>();
  const remoteSet = new Set<string>();

  const record = (value: string | undefined) => {
    if (!value) return;
    const kind = classifyAssetRef(value);
    if (kind === 'relative') relativeSet.add(value);
    else if (kind === 'remote') remoteSet.add(value);
  };

  // 移除 HTML 注释
  const withoutComments = rawHtml.replace(/<!--[\s\S]*?-->/g, '');

  // 提取 <style> 块内的 @import 与 url(...)，并将 <style> 体清空后扫描普通标签
  const styleBlocks: string[] = [];
  const withoutStyleBodies = withoutComments.replace(/<style\b([^>]*)>([\s\S]*?)<\/style>/gi, (_full, attrs: string, css: string) => {
    styleBlocks.push(css);
    return `<style${attrs}></style>`;
  });

  // 仅保留 <script ...> 开标签本身（检查 src），移除内联 JS 正文以免把字符串误判为 DOM 标签
  const sanitizedForTagScan = withoutStyleBodies.replace(/<script\b([^>]*)>[\s\S]*?<\/script>/gi, (_full, attrs: string) => {
    return `<script${attrs}></script>`;
  });

  const tagRe = /<(link|script|img|source|video|audio|iframe|embed|object)\b[^>]*>/gi;
  let tagMatch: RegExpExecArray | null;
  while ((tagMatch = tagRe.exec(sanitizedForTagScan)) !== null) {
    const tagName = tagMatch[1]!.toLowerCase();
    const tagText = tagMatch[0];
    if (tagName === 'link') {
      const rel = (readHtmlAttribute(tagText, 'rel') ?? '').toLowerCase();
      // 仅对会触发资源加载的 link rel 报告（忽略 canonical / author / alternate 等元链接）
      if (/\b(?:stylesheet|icon|shortcut|preload|prefetch|modulepreload|manifest|apple-touch-icon)\b/.test(rel)) {
        record(readHtmlAttribute(tagText, 'href'));
      }
    } else if (tagName === 'object') {
      record(readHtmlAttribute(tagText, 'data'));
    } else if (tagName === 'video') {
      record(readHtmlAttribute(tagText, 'src'));
      record(readHtmlAttribute(tagText, 'poster'));
    } else {
      record(readHtmlAttribute(tagText, 'src'));
    }
  }

  // 检查行内 style="..." 里的 url(...)
  const inlineStyleRe = /\bstyle\s*=\s*(?:"([^"]*)"|'([^']*)')/gi;
  let inlineMatch: RegExpExecArray | null;
  while ((inlineMatch = inlineStyleRe.exec(sanitizedForTagScan)) !== null) {
    const css = inlineMatch[1] ?? inlineMatch[2] ?? '';
    if (css) styleBlocks.push(css);
  }

  const cssUrlRe = /url\(\s*(?:"([^"]*)"|'([^']*)'|([^)\s"']+))\s*\)/gi;
  const cssImportRe = /@import\s+(?:url\(\s*)?(?:"([^"]*)"|'([^']*)')/gi;
  for (const css of styleBlocks) {
    const cssNoComments = css.replace(/\/\*[\s\S]*?\*\//g, '');
    let m: RegExpExecArray | null;
    while ((m = cssUrlRe.exec(cssNoComments)) !== null) {
      record(m[1] ?? m[2] ?? m[3]);
    }
    while ((m = cssImportRe.exec(cssNoComments)) !== null) {
      record(m[1] ?? m[2]);
    }
  }

  const relativeRefs = [...relativeSet];
  const remoteRefs = [...remoteSet];
  return {
    relativeRefs,
    remoteRefs,
    totalCount: relativeRefs.length + remoteRefs.length
  };
}
