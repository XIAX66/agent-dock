import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Check, Copy } from 'lucide-react';
import { HoverTooltip } from '../HoverTooltip';
import { useBi } from '../i18n';

type KatexModule = typeof import('katex').default;

let cachedKatex: KatexModule | null = null;
let katexLoadPromise: Promise<KatexModule> | null = null;

function loadKatex(): Promise<KatexModule> {
  if (cachedKatex) return Promise.resolve(cachedKatex);
  if (!katexLoadPromise) {
    // 严格按需懒加载 KaTeX JS 与样式表（独立 chunk），纯文本对话零额外开销。
    katexLoadPromise = import('./katex-loader').then(mod => {
      cachedKatex = mod.default;
      return cachedKatex;
    });
  }
  return katexLoadPromise;
}

export function renderLatexSync(katex: KatexModule, expr: string, displayMode: boolean): string {
  return katex.renderToString(expr, {
    displayMode,
    throwOnError: false,
    strict: 'ignore',
    trust: false,
    output: 'htmlAndMathml'
  });
}

export const MathRenderer = memo(function MathRenderer({
  expr,
  displayMode = false,
  inlineContainer = false
}: {
  expr: string;
  displayMode?: boolean;
  /** 嵌在 <p> 内的 $$...$$ 块公式使用 span 容器（CSS block 展示），防止非法 <p><div> DOM 嵌套。 */
  inlineContainer?: boolean;
}) {
  const L = useBi();
  const [katex, setKatex] = useState<KatexModule | null>(() => cachedKatex);
  const [copied, setCopied] = useState(false);
  const copyTimerRef = useRef<number | undefined>(undefined);

  useEffect(() => () => {
    if (copyTimerRef.current !== undefined) window.clearTimeout(copyTimerRef.current);
  }, []);

  const handleCopyLatex = useCallback(async () => {
    const raw = expr.trim();
    if (!raw) return;
    try {
      await navigator.clipboard.writeText(raw);
    } catch {
      try {
        const ta = document.createElement('textarea');
        ta.value = raw;
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        const copiedOk = document.execCommand('copy');
        document.body.removeChild(ta);
        if (!copiedOk) return;
      } catch {
        return;
      }
    }
    setCopied(true);
    if (copyTimerRef.current !== undefined) window.clearTimeout(copyTimerRef.current);
    copyTimerRef.current = window.setTimeout(() => setCopied(false), 1600);
  }, [expr]);

  const handleBlockClick = useCallback(() => {
    const selection = typeof window !== 'undefined' ? window.getSelection() : null;
    if (selection && !selection.isCollapsed && selection.toString().trim().length > 0) {
      return;
    }
    void handleCopyLatex();
  }, [handleCopyLatex]);

  useEffect(() => {
    if (katex) return;
    let active = true;
    void loadKatex()
      .then(mod => {
        if (active) setKatex(() => mod);
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [katex]);

  const html = useMemo(() => {
    if (!katex) return null;
    try {
      return renderLatexSync(katex, expr, displayMode);
    } catch {
      return null;
    }
  }, [katex, expr, displayMode]);

  const inlineRef = useRef<HTMLSpanElement | null>(null);
  const [inlineScroll, setInlineScroll] = useState(false);

  useEffect(() => {
    if (displayMode || !html) {
      setInlineScroll(false);
      return;
    }
    const el = inlineRef.current;
    if (!el || typeof window === 'undefined') return;
    const container = el.closest<HTMLElement>('p, li, td, th, blockquote, .ui-user-bubble, .markdown') ?? el.parentElement;
    if (!container) return;

    const measure = () => {
      const cs = window.getComputedStyle(container);
      const padX = (parseFloat(cs.paddingLeft) || 0) + (parseFloat(cs.paddingRight) || 0);
      const available = container.clientWidth - padX;
      if (available <= 0) return;
      const atoms = el.querySelectorAll<HTMLElement>('.katex-base, .base');
      let maxAtomWidth = 0;
      if (atoms.length > 0) {
        atoms.forEach(atom => {
          const w = atom.scrollWidth || atom.getBoundingClientRect().width;
          if (w > maxAtomWidth) maxAtomWidth = w;
        });
      } else {
        maxAtomWidth = el.scrollWidth || el.getBoundingClientRect().width;
      }
      const next = maxAtomWidth > available + 1;
      setInlineScroll(prev => (prev === next ? prev : next));
    };

    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(measure);
    ro.observe(container);
    return () => ro.disconnect();
  }, [displayMode, html]);

  if (displayMode) {
    const className = inlineContainer ? 'ui-rich-math-block ui-rich-math-block--in-p' : 'ui-rich-math-block';
    const Wrapper = inlineContainer ? 'span' : 'div';
    const Content = inlineContainer ? 'span' : 'div';
    const copyLabel = copied ? L('已复制 LaTeX', 'Copied LaTeX') : L('复制 LaTeX', 'Copy LaTeX');
    return (
      <Wrapper
        className={className}
        data-rich-math="block"
        onClick={handleBlockClick}
      >
        {html ? (
          <Content
            className="ui-rich-math-scroll"
            dangerouslySetInnerHTML={{ __html: html }}
          />
        ) : (
          <Content className="ui-rich-math-scroll">
            <code className="ui-rich-math-fallback">{expr}</code>
          </Content>
        )}
        <HoverTooltip content={copyLabel} side="top">
          <button
            type="button"
            data-testid="math-copy-latex"
            aria-label={copyLabel}
            data-copied={copied ? 'true' : undefined}
            onClick={e => {
              e.stopPropagation();
              void handleCopyLatex();
            }}
            className="ui-rich-math-copy"
          >
            {copied ? <Check size={12} /> : <Copy size={12} />}
            <span>{copied ? L('已复制', 'Copied') : 'LaTeX'}</span>
          </button>
        </HoverTooltip>
      </Wrapper>
    );
  }

  if (html) {
    return (
      <span
        ref={inlineRef}
        className="ui-rich-math-inline"
        data-rich-math="inline"
        data-math-scroll={inlineScroll ? 'true' : undefined}
        dangerouslySetInnerHTML={{ __html: html }}
      />
    );
  }

  return (
    <span className="ui-rich-math-inline" data-rich-math="inline">
      <code className="ui-rich-math-fallback">{expr}</code>
    </span>
  );
});
