import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import {
  buildHtmlPreviewCspMetaContent,
  buildSandboxedHtmlDocument,
  checkHtmlPreviewSize,
  detectHtmlExternalReferences,
  FORBIDDEN_HTML_SANDBOX_TOKENS,
  getHtmlPreviewSandboxAttr,
  HTML_PREVIEW_MAX_BYTES,
  HTML_PREVIEW_SANDBOX_SCRIPTS,
  HTML_PREVIEW_SANDBOX_STATIC
} from './html-preview-sandbox';
import { HtmlFilePreview } from './HtmlFilePreview';
import { TooltipProvider } from './HoverTooltip';
import { I18nProvider } from './i18n';

const CJK_RE = /[\u4e00-\u9fff]/;

describe('html-preview-sandbox security baseline', () => {
  it('never grants allow-same-origin, allow-top-navigation, or other escape tokens in sandbox attribute', () => {
    const scriptsAttr = getHtmlPreviewSandboxAttr({ allowScripts: true });
    const staticAttr = getHtmlPreviewSandboxAttr({ allowScripts: false });

    expect(scriptsAttr).toBe(HTML_PREVIEW_SANDBOX_SCRIPTS);
    expect(scriptsAttr).toBe('allow-scripts');
    expect(staticAttr).toBe(HTML_PREVIEW_SANDBOX_STATIC);
    expect(staticAttr).toBe('');

    for (const attr of [scriptsAttr, staticAttr]) {
      const tokens = attr.split(/\s+/).filter(Boolean);
      // 严禁 allow-scripts 与 allow-same-origin 共存（实际完全禁止 allow-same-origin）
      expect(tokens.includes('allow-scripts') && tokens.includes('allow-same-origin')).toBe(false);
      for (const forbidden of FORBIDDEN_HTML_SANDBOX_TOKENS) {
        expect(tokens, `sandbox attr must not include "${forbidden}"`).not.toContain(forbidden);
      }
    }
  });

  it('builds strict CSP meta directives for scripted and static modes', () => {
    const scriptsCsp = buildHtmlPreviewCspMetaContent({ allowScripts: true });
    expect(scriptsCsp).toContain("default-src 'none'");
    expect(scriptsCsp).toContain("script-src 'unsafe-inline'");
    expect(scriptsCsp).toContain("style-src 'unsafe-inline'");
    expect(scriptsCsp).toContain('img-src data: blob:');
    expect(scriptsCsp).toContain("connect-src 'none'");
    expect(scriptsCsp).toContain("form-action 'none'");
    expect(scriptsCsp).toContain("base-uri 'none'");
    expect(scriptsCsp).toContain("object-src 'none'");
    expect(scriptsCsp).toContain("frame-src 'none'");
    expect(scriptsCsp).toContain("child-src 'none'");
    // <meta> 中不包含浏览器会报警告忽略的 frame-ancestors
    expect(scriptsCsp).not.toContain('frame-ancestors');

    const staticCsp = buildHtmlPreviewCspMetaContent({ allowScripts: false });
    expect(staticCsp).toContain("script-src 'none'");
    expect(staticCsp).not.toContain("script-src 'unsafe-inline'");
  });

  it('injects CSP and no-referrer meta right inside real <head>, skipping comment decoys and wrapping fragments', () => {
    const standard = '<!DOCTYPE html><html lang="zh"><head><title>Demo</title></head><body><h1>Hi</h1></body></html>';
    const wrapped = buildSandboxedHtmlDocument(standard, { allowScripts: true });
    expect(wrapped).toMatch(
      /<head><meta http-equiv="Content-Security-Policy" content="[^"]*connect-src &#39;none&#39;|<head><meta http-equiv="Content-Security-Policy" content="[^"]*connect-src 'none'/
    );
    expect(wrapped).toContain('<meta name="referrer" content="no-referrer">');
    expect(wrapped.indexOf('Content-Security-Policy')).toBeLessThan(wrapped.indexOf('<title>Demo</title>'));

    // 注释中的 <head> 诱饵不会被误注入，真正注入到后续真实 <HEAD> 中
    const withCommentDecoy = '\uFEFF<!-- <head>fake</head> --><!doctype html><html><HEAD data-x="1"><title>Real</title></HEAD><body>ok</body></html>';
    const decoyResult = buildSandboxedHtmlDocument(withCommentDecoy, { allowScripts: false });
    expect(decoyResult).toContain('<HEAD data-x="1"><meta http-equiv="Content-Security-Policy"');
    expect(decoyResult).toContain("script-src 'none'");

    // 无 <head> 但有 <html> 时自动补齐 <head>
    const htmlOnly = '<html><body><p>Body only</p></body></html>';
    const htmlOnlyResult = buildSandboxedHtmlDocument(htmlOnly, { allowScripts: true });
    expect(htmlOnlyResult).toContain('<html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy"');
    expect(htmlOnlyResult).toContain('</head><body><p>Body only</p></body></html>');

    // 纯片段自动包裹完整 HTML 文档
    const fragment = '<section><h1>Card</h1></section>';
    const fragmentResult = buildSandboxedHtmlDocument(fragment, { allowScripts: true });
    expect(fragmentResult).toMatch(/^<!DOCTYPE html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy"/);
    expect(fragmentResult).toContain('<body><section><h1>Card</h1></section></body></html>');
  });

  it('detects relative and external asset references without false positives on inline HTML/SVG/JS', () => {
    const inlineOnly = `<!DOCTYPE html>
      <html>
        <head>
          <style>
            .card { background: url(#grad); }
            .icon { background-image: url("data:image/svg+xml,<svg/>"); }
          </style>
        </head>
        <body>
          <!-- <img src="./commented-out.png"> -->
          <a href="https://example.com/docs">Docs</a>
          <a href="./other.html">Local link</a>
          <img src="data:image/png;base64,AAAA" />
          <svg><defs><linearGradient id="grad"/></defs></svg>
          <script>
            const sample = '<img src="./not-a-real-tag.png">';
            fetch('/api/sessions').catch(() => {});
          </script>
        </body>
      </html>`;
    expect(detectHtmlExternalReferences(inlineOnly)).toEqual({
      relativeRefs: [],
      remoteRefs: [],
      totalCount: 0
    });

    const multiFile = `<!DOCTYPE html>
      <html>
        <head>
          <link rel="stylesheet" href="./styles.css">
          <link rel="canonical" href="https://example.com/page">
          <script src="https://cdn.example.com/chart.min.js"></script>
          <style>
            @import "https://fonts.example.com/font.css";
            body { background: url("./bg.png"); }
          </style>
        </head>
        <body>
          <img src="assets/logo.png">
          <script src="app.js"></script>
        </body>
      </html>`;
    const refs = detectHtmlExternalReferences(multiFile);
    expect(refs.relativeRefs).toEqual(['./styles.css', 'assets/logo.png', 'app.js', './bg.png']);
    expect(refs.remoteRefs).toEqual(['https://cdn.example.com/chart.min.js', 'https://fonts.example.com/font.css']);
    expect(refs.totalCount).toBe(6);
  });

  it('enforces the 1MB preview size limit', () => {
    expect(checkHtmlPreviewSize('<p>ok</p>', 9).ok).toBe(true);
    expect(checkHtmlPreviewSize('<p>ok</p>', HTML_PREVIEW_MAX_BYTES).ok).toBe(true);
    const over = checkHtmlPreviewSize('<p>ok</p>', HTML_PREVIEW_MAX_BYTES + 1);
    expect(over.ok).toBe(false);
    expect(over.bytes).toBe(HTML_PREVIEW_MAX_BYTES + 1);
    expect(over.maxBytes).toBe(HTML_PREVIEW_MAX_BYTES);
  });
});

describe('HtmlFilePreview component rendering & guards', () => {
  function renderPreview(
    props: Partial<Parameters<typeof HtmlFilePreview>[0]>,
    locale: 'zh-CN' | 'en-US' = 'zh-CN'
  ) {
    return renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale },
        createElement(
          TooltipProvider,
          null,
          createElement(HtmlFilePreview, {
            content: '<!DOCTYPE html><html><head><title>T</title></head><body><h1>Hello</h1></body></html>',
            byteSize: 83,
            filename: 'demo.html',
            filePath: 'demo.html',
            isolatedTabUrl: '/api/sessions/ses_1/fs/preview-html?path=demo.html',
            isolatedStaticTabUrl: '/api/sessions/ses_1/fs/preview-html?path=demo.html&scripts=0',
            onSwitchToSource: () => undefined,
            ...props
          })
        )
      )
    );
  }

  it('renders strict sandboxed iframe with explicit white paper canvas and safe attributes', () => {
    const html = renderPreview({});
    expect(html).toContain('data-testid="html-file-preview"');
    expect(html).toContain('data-testid="html-preview-iframe"');
    expect(html).toContain('sandbox="allow-scripts"');
    expect(html).not.toContain('allow-same-origin');
    expect(html).not.toContain('allow-top-navigation');
    expect(html).toContain('referrerPolicy="no-referrer"');
    expect(html).toContain('background-color:#ffffff');
    expect(html).toContain('严格沙箱');
    expect(html).toContain('href="/api/sessions/ses_1/fs/preview-html?path=demo.html"');
    expect(html).toContain('rel="noopener noreferrer"');
    expect(html).not.toContain('data-testid="html-preview-external-notice"');
  });

  it('renders external/relative asset downgrade notice when non-inline assets are referenced', () => {
    const html = renderPreview({
      content: '<html><head><link rel="stylesheet" href="./app.css"></head><body><img src="https://cdn.example.com/a.png"></body></html>'
    });
    expect(html).toContain('data-testid="html-preview-external-notice"');
    expect(html).toContain('./app.css');
  });

  it('renders empty-file and oversized-file guard states without mounting iframe', () => {
    const emptyHtml = renderPreview({ content: '   \n  ', byteSize: 5 });
    expect(emptyHtml).toContain('data-testid="html-preview-empty"');
    expect(emptyHtml).not.toContain('data-testid="html-preview-iframe"');

    const largeHtml = renderPreview({ content: '<p>big</p>', byteSize: HTML_PREVIEW_MAX_BYTES + 256 });
    expect(largeHtml).toContain('data-testid="html-preview-too-large"');
    expect(largeHtml).not.toContain('data-testid="html-preview-iframe"');
  });

  it('renders completely localized English UI with zero CJK leakage in en-US mode', () => {
    const states = [
      renderPreview({}, 'en-US'),
      renderPreview({ content: '<link rel="stylesheet" href="./a.css">' }, 'en-US'),
      renderPreview({ content: '', byteSize: 0 }, 'en-US'),
      renderPreview({ content: '<p>big</p>', byteSize: HTML_PREVIEW_MAX_BYTES + 10 }, 'en-US')
    ];
    for (const rendered of states) {
      expect(CJK_RE.test(rendered), `HtmlFilePreview en-US leaked CJK: ${rendered}`).toBe(false);
    }
    expect(states[0]).toContain('Sandboxed');
    expect(states[0]).toContain('JS On');
  });
});
