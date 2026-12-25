import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { AgentTimeoutsEditor } from './AgentTimeoutsEditor';
import { resolveAgentTimeoutDefaults } from './agent-config-form';
import { I18nProvider } from './i18n';

const CJK_RE = /[\u4e00-\u9fff]/;

describe('AgentTimeoutsEditor (Issue #193)', () => {
  it('直接展示真实具体生效秒数与常用时长档位，不含原生 select/range，且 en-US 零中文泄漏', () => {
    const defaults = resolveAgentTimeoutDefaults({
      timeout: 600,
      builtin: true,
      env: {}
    });

    const zhHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'zh-CN' },
        createElement(AgentTimeoutsEditor, {
          modelTimeout: '600',
          modelTimeoutCustom: false,
          toolTimeout: '1800',
          toolTimeoutCustom: false,
          defaults,
          onModelTimeoutChange: () => undefined,
          onModelTimeoutPreset: () => undefined,
          onModelTimeoutReset: () => undefined,
          onToolTimeoutChange: () => undefined,
          onToolTimeoutPreset: () => undefined,
          onToolTimeoutReset: () => undefined
        })
      )
    );
    expect(zhHtml).toContain('data-testid="agent-timeouts-editor"');
    expect(zhHtml).toContain('data-validation-field="agent-model-timeout"');
    expect(zhHtml).toContain('data-validation-field="agent-tool-timeout"');
    expect(zhHtml).toContain('data-testid="agent-model-timeout-input"');
    expect(zhHtml).toContain('data-testid="agent-tool-timeout-input"');
    expect(zhHtml).toContain('value="600"');
    expect(zhHtml).toContain('value="1800"');
    expect(zhHtml).toContain('高思考自动放宽');
    expect(zhHtml).toContain('10 分钟');
    expect(zhHtml).toContain('30 分钟');
    expect(zhHtml).not.toContain('agent-model-timeout-reset-btn');
    expect(zhHtml).not.toMatch(/<select[\s>]/i);
    expect(zhHtml).not.toMatch(/type="range"/i);

    const enHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'en-US' },
        createElement(AgentTimeoutsEditor, {
          modelTimeout: '600',
          modelTimeoutCustom: false,
          toolTimeout: '1800',
          toolTimeoutCustom: false,
          defaults,
          onModelTimeoutChange: () => undefined,
          onModelTimeoutPreset: () => undefined,
          onModelTimeoutReset: () => undefined,
          onToolTimeoutChange: () => undefined,
          onToolTimeoutPreset: () => undefined,
          onToolTimeoutReset: () => undefined
        })
      )
    );
    expect(enHtml).toContain('Model response timeout');
    expect(enHtml).toContain('Tool execution timeout');
    expect(enHtml).toContain('Auto-extends on high effort');
    expect(enHtml).toContain('value="600"');
    expect(enHtml).toContain('value="1800"');
    expect(CJK_RE.test(enHtml), `AgentTimeoutsEditor en-US leaked CJK: ${enHtml}`).toBe(false);
  });

  it('自定义状态展示一键恢复按钮，非法校验失败展示 InlineFieldError 且定位框内首个可聚焦元素为输入框', () => {
    const defaults = resolveAgentTimeoutDefaults({
      timeout: 600,
      builtin: true,
      env: {}
    });

    const html = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'zh-CN' },
        createElement(AgentTimeoutsEditor, {
          modelTimeout: '10',
          modelTimeoutCustom: true,
          toolTimeout: '3600',
          toolTimeoutCustom: true,
          defaults,
          modelError: '等待模型响应超时需在 30–86400 秒之间',
          onModelTimeoutChange: () => undefined,
          onModelTimeoutPreset: () => undefined,
          onModelTimeoutReset: () => undefined,
          onToolTimeoutChange: () => undefined,
          onToolTimeoutPreset: () => undefined,
          onToolTimeoutReset: () => undefined
        })
      )
    );
    expect(html).toContain('data-testid="agent-model-timeout-reset-btn"');
    expect(html).toContain('data-testid="agent-tool-timeout-reset-btn"');
    expect(html).toContain('data-testid="agent-model-timeout-error"');
    expect(html).toContain('等待模型响应超时需在 30–86400 秒之间');
    expect(html).toContain('aria-invalid="true"');

    // 确保 data-validation-field="agent-model-timeout" 内 <input> 出现在任何预设 <button> 之前，保证 focusInvalidField 直接聚焦输入框
    const validationStart = html.indexOf('data-validation-field="agent-model-timeout"');
    const inputIdx = html.indexOf('data-testid="agent-model-timeout-input"', validationStart);
    const firstPresetIdx = html.indexOf('data-testid="agent-model-timeout-preset-600"', validationStart);
    expect(validationStart).toBeGreaterThan(-1);
    expect(inputIdx).toBeGreaterThan(validationStart);
    expect(firstPresetIdx).toBeGreaterThan(inputIdx);
  });

  it('存在 Agent 环境变量超时覆写时直接展示真实生效值与环境变量徽标', () => {
    const defaults = resolveAgentTimeoutDefaults({
      timeout: 600,
      builtin: true,
      env: { AGENTDOCK_MODEL_TIMEOUT_SECONDS: '1500' }
    });
    const html = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'en-US' },
        createElement(AgentTimeoutsEditor, {
          modelTimeout: '1500',
          modelTimeoutCustom: false,
          toolTimeout: '1800',
          toolTimeoutCustom: false,
          defaults,
          onModelTimeoutChange: () => undefined,
          onModelTimeoutPreset: () => undefined,
          onModelTimeoutReset: () => undefined,
          onToolTimeoutChange: () => undefined,
          onToolTimeoutPreset: () => undefined,
          onToolTimeoutReset: () => undefined
        })
      )
    );
    expect(html).toContain('value="1500"');
    expect(html).toContain('From env');
    expect(CJK_RE.test(html)).toBe(false);
  });
});
