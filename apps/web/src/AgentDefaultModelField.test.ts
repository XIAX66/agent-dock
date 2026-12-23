import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { AgentDefaultModelField } from './AgentDefaultModelField';
import { evaluateAgentModelAvailability } from './agent-config-form';
import { I18nProvider } from './i18n';

const CJK_RE = /[\u4e00-\u9fff]/;

describe('AgentDefaultModelField', () => {
  it('展示失效默认模型警告与一键清空/切换按钮，不使用原生 select，且英文界面零中文泄漏 (Issue #150)', () => {
    const availability = evaluateAgentModelAvailability({
      configuredModel: 'ep-20261105140024-gtp8b',
      discovered: {
        models: [{ id: 'DeepSeek-V4.1-Flash-1214', name: 'DeepSeek-V4.1-Flash-1214' }],
        defaultModel: 'DeepSeek-V4.1-Flash-1214',
        source: 'acp'
      }
    });

    const zhHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'zh-CN' },
        createElement(AgentDefaultModelField, {
          value: 'ep-20261105140024-gtp8b',
          availability,
          onChange: () => undefined
        })
      )
    );
    expect(zhHtml).toContain('data-testid="agent-default-model-field"');
    expect(zhHtml).toContain('data-testid="agent-model-unavailable-badge"');
    expect(zhHtml).toContain('data-testid="agent-model-unavailable-banner"');
    expect(zhHtml).toContain('data-testid="agent-model-clear-btn"');
    expect(zhHtml).toContain('data-testid="agent-model-clear-stale-btn"');
    expect(zhHtml).toContain('data-testid="agent-model-apply-suggested-btn"');
    expect(zhHtml).toContain('DeepSeek-V4.1-Flash-1214');
    expect(zhHtml).toContain('ep-20261105140024-gtp8b');
    expect(zhHtml).not.toMatch(/<select[\s>]/i);

    const enHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'en-US' },
        createElement(AgentDefaultModelField, {
          value: 'ep-20261105140024-gtp8b',
          availability,
          onChange: () => undefined
        })
      )
    );
    expect(enHtml).toContain('data-testid="agent-model-unavailable-banner"');
    expect(enHtml).toContain('Clear to runtime default');
    expect(enHtml).toContain('Switch to DeepSeek-V4.1-Flash-1214');
    expect(enHtml).not.toMatch(/<select[\s>]/i);
    expect(CJK_RE.test(enHtml)).toBe(false);
  });

  it('留空时展示运行时默认状态且不显示失效警示或清空按钮', () => {
    const availability = evaluateAgentModelAvailability({
      configuredModel: '',
      discovered: {
        models: [{ id: 'DeepSeek-V4.1-Flash-1214', name: 'DeepSeek-V4.1-Flash-1214' }],
        defaultModel: 'DeepSeek-V4.1-Flash-1214',
        source: 'acp'
      }
    });

    const html = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'en-US' },
        createElement(AgentDefaultModelField, {
          value: '',
          availability,
          onChange: () => undefined
        })
      )
    );
    expect(html).toContain('data-testid="agent-model-runtime-default-badge"');
    expect(html).not.toContain('data-testid="agent-model-clear-btn"');
    expect(html).not.toContain('data-testid="agent-model-unavailable-banner"');
    expect(CJK_RE.test(html)).toBe(false);
  });

  it('探测失败且存在持久化默认模型时给出温和清理入口', () => {
    const availability = evaluateAgentModelAvailability({
      configuredModel: 'ep-20261105140024-gtp8b',
      discovered: {
        models: [],
        source: 'agent',
        warning: 'Probe failed'
      }
    });

    const html = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'en-US' },
        createElement(AgentDefaultModelField, {
          value: 'ep-20261105140024-gtp8b',
          availability,
          onChange: () => undefined
        })
      )
    );
    expect(html).toContain('data-testid="agent-model-probe-warning-banner"');
    expect(html).toContain('data-testid="agent-model-clear-stale-btn"');
    expect(CJK_RE.test(html)).toBe(false);
  });
});
