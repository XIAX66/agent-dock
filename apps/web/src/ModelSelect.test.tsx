import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { buildModelSelectOptions, CUSTOM_MODEL_SENTINEL, ModelSelect } from './ModelSelect';

describe('buildModelSelectOptions', () => {
  it('keeps default and custom-model entry even when probed models list is empty', () => {
    const options = buildModelSelectOptions({
      models: [],
      value: '',
      locale: 'zh-CN',
    });

    expect(options).toEqual([
      { value: '', label: 'Agent 默认模型' },
      { value: CUSTOM_MODEL_SENTINEL, label: '自定义模型 ID…' },
    ]);
  });

  it('preserves probed models as suggestions and includes custom-model entry in English locale', () => {
    const options = buildModelSelectOptions({
      models: [
        { id: 'claude-sonnet-4', name: 'Claude Sonnet 4' },
        { id: 'gpt-4o', name: 'gpt-4o' },
      ],
      defaultModel: 'claude-sonnet-4',
      value: '',
      showMeta: true,
      locale: 'en-US',
    });

    expect(options).toEqual([
      { value: '', label: 'Agent Default (claude-sonnet-4)' },
      { value: 'claude-sonnet-4', label: 'Claude Sonnet 4', meta: 'claude-sonnet-4' },
      { value: 'gpt-4o', label: 'gpt-4o' },
      { value: CUSTOM_MODEL_SENTINEL, label: 'Custom model ID…' },
    ]);
  });

  it('retains a saved custom model ID when probed models list is empty or incomplete', () => {
    const options = buildModelSelectOptions({
      models: [{ id: 'gpt-4o', name: 'GPT-4o' }],
      value: 'my-custom-model-v2',
      locale: 'en-US',
    });

    expect(options.map(option => option.value)).toEqual([
      '',
      'my-custom-model-v2',
      'gpt-4o',
      CUSTOM_MODEL_SENTINEL,
    ]);
    expect(options[1].label).toBe('my-custom-model-v2 (Saved)');
  });
});

describe('ModelSelect SSR markup', () => {
  it('is not disabled when probed models list is empty', () => {
    const html = renderToStaticMarkup(
      createElement(ModelSelect, {
        models: [],
        value: '',
        onChange: () => undefined,
        locale: 'zh-CN',
        testIdPrefix: 'test-model',
      })
    );

    expect(html).toContain('data-testid="test-model-select-root"');
    expect(html).not.toContain('ant-select-disabled');
    expect(html).toContain('Agent 默认模型');
  });

  it('echoes saved custom model ID when probed models list is empty', () => {
    const html = renderToStaticMarkup(
      createElement(ModelSelect, {
        models: [],
        value: 'deepseek-reasoner-custom',
        onChange: () => undefined,
        locale: 'en-US',
        testIdPrefix: 'test-model',
      })
    );

    expect(html).toContain('deepseek-reasoner-custom (Saved)');
    expect(html).not.toContain('ant-select-disabled');
  });
});
