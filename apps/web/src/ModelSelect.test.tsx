import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import {
  buildConcreteModelSelectState,
  buildConcreteReasoningEffortState,
  buildModelSelectOptions,
  CUSTOM_MODEL_SENTINEL,
  ModelSelect
} from './ModelSelect';

describe('buildConcreteModelSelectState & buildModelSelectOptions (#171)', () => {
  it('omits virtual default entry when probed models list is empty and keeps custom-model entry', () => {
    const state = buildConcreteModelSelectState({
      models: [],
      value: '',
      locale: 'zh-CN'
    });

    expect(state.displayValue).toBe('');
    expect(state.resolvedDefault).toBe('');
    expect(state.options).toEqual([
      { value: CUSTOM_MODEL_SENTINEL, label: '自定义模型 ID…' }
    ]);
    expect(buildModelSelectOptions({ models: [], value: '', locale: 'zh-CN' })).toEqual(state.options);
  });

  it('pre-selects concrete defaultModel with a subtle Default badge instead of prepending a virtual option', () => {
    const state = buildConcreteModelSelectState({
      models: [
        { id: 'claude-sonnet-4', name: 'Claude Sonnet 4' },
        { id: 'gpt-4o', name: 'gpt-4o' }
      ],
      defaultModel: 'claude-sonnet-4',
      value: '',
      showMeta: true,
      locale: 'en-US'
    });

    expect(state.displayValue).toBe('claude-sonnet-4');
    expect(state.resolvedDefault).toBe('claude-sonnet-4');
    expect(state.options).toEqual([
      { value: 'claude-sonnet-4', label: 'Claude Sonnet 4', badge: 'Default', meta: 'claude-sonnet-4' },
      { value: 'gpt-4o', label: 'gpt-4o' },
      { value: CUSTOM_MODEL_SENTINEL, label: 'Custom model ID…' }
    ]);
    // No empty-value virtual default option
    expect(state.options.some(opt => opt.value === '')).toBe(false);
  });

  it('promotes concrete defaultModel even when not yet present in probed models list', () => {
    const state = buildConcreteModelSelectState({
      models: [{ id: 'gpt-4o', name: 'GPT-4o' }],
      defaultModel: 'gpt-5.4',
      value: '',
      locale: 'zh-CN'
    });

    expect(state.displayValue).toBe('gpt-5.4');
    expect(state.options.map(opt => [opt.value, opt.badge])).toEqual([
      ['gpt-5.4', '默认'],
      ['gpt-4o', undefined],
      [CUSTOM_MODEL_SENTINEL, undefined]
    ]);
  });

  it('retains a saved custom model ID when probed models list is empty or incomplete', () => {
    const state = buildConcreteModelSelectState({
      models: [{ id: 'gpt-4o', name: 'GPT-4o' }],
      defaultModel: 'gpt-4o',
      value: 'my-custom-model-v2',
      locale: 'en-US'
    });

    expect(state.displayValue).toBe('my-custom-model-v2');
    expect(state.options.map(option => option.value)).toEqual([
      'my-custom-model-v2',
      'gpt-4o',
      CUSTOM_MODEL_SENTINEL
    ]);
    expect(state.options[0]?.label).toBe('my-custom-model-v2 (Saved)');
    expect(state.options[1]?.badge).toBe('Default');
  });

  it('pre-selects concrete defaultReasoningEffort without virtual default options', () => {
    const state = buildConcreteReasoningEffortState({
      efforts: [
        { id: 'low', name: 'Low' },
        { id: 'medium', name: 'Medium' },
        { id: 'high', name: 'High' }
      ],
      defaultEffort: 'medium',
      value: '',
      locale: 'zh-CN'
    });

    expect(state.displayValue).toBe('medium');
    expect(state.options).toEqual([
      { value: 'low', label: 'Low' },
      { value: 'medium', label: 'Medium', badge: '默认' },
      { value: 'high', label: 'High' }
    ]);
    expect(state.options.some(opt => opt.value === '')).toBe(false);

    // Explicit value overrides displayValue while default badge stays on the Agent default
    const overridden = buildConcreteReasoningEffortState({
      efforts: [
        { id: 'low', name: 'Low' },
        { id: 'medium', name: 'Medium' },
        { id: 'high', name: 'High' }
      ],
      defaultEffort: 'medium',
      value: 'high',
      locale: 'en-US'
    });
    expect(overridden.displayValue).toBe('high');
    expect(overridden.options[1]?.badge).toBe('Default');
  });
});

describe('ModelSelect SSR markup (#171)', () => {
  it('is not disabled when probed models list is empty and shows concrete placeholder', () => {
    const html = renderToStaticMarkup(
      createElement(ModelSelect, {
        models: [],
        value: '',
        onChange: () => undefined,
        locale: 'zh-CN',
        testIdPrefix: 'test-model'
      })
    );

    expect(html).toContain('data-testid="test-model-select-root"');
    expect(html).not.toContain('ant-select-disabled');
    expect(html).not.toContain('Agent 默认');
    expect(html).toContain('未探测到模型');
  });

  it('directly displays concrete defaultModel with subtle Default badge in SSR', () => {
    const html = renderToStaticMarkup(
      createElement(ModelSelect, {
        models: [
          { id: 'gpt-5.4', name: 'GPT-5.4' },
          { id: 'gpt-5-mini', name: 'GPT-5 Mini' }
        ],
        defaultModel: 'gpt-5.4',
        value: '',
        onChange: () => undefined,
        locale: 'zh-CN',
        testIdPrefix: 'test-model'
      })
    );

    expect(html).toContain('GPT-5.4');
    expect(html).toContain('默认');
    expect(html).not.toContain('Agent 默认（');
    expect(html).not.toContain('跟随全局默认');
  });

  it('echoes saved custom model ID when probed models list is empty', () => {
    const html = renderToStaticMarkup(
      createElement(ModelSelect, {
        models: [],
        value: 'deepseek-reasoner-custom',
        onChange: () => undefined,
        locale: 'en-US',
        testIdPrefix: 'test-model'
      })
    );

    expect(html).toContain('deepseek-reasoner-custom (Saved)');
    expect(html).not.toContain('ant-select-disabled');
  });

  it('preserves raw opaque wire values while rendering readable labels and meta for dsh-acp models', () => {
    const dshFlash = '["magpie","workbuddy/deepseek-v4.1-flash"]';
    const dshSaved = '["magpie","workbuddy/minimax-m4"]';
    const state = buildConcreteModelSelectState({
      models: [
        { id: dshFlash, name: 'DeepSeek V4.1 Flash · WorkBuddy', displayId: 'magpie/workbuddy/deepseek-v4.1-flash' }
      ],
      defaultModel: dshFlash,
      value: dshSaved,
      showMeta: true,
      locale: 'zh-CN'
    });

    // 状态值与选项 value 一律保持原始 wire 值，展示名与 meta 使用可读 ID
    expect(state.displayValue).toBe(dshSaved);
    expect(state.resolvedDefault).toBe(dshFlash);
    expect(state.options[0]).toMatchObject({
      value: dshSaved,
      label: 'magpie/workbuddy/minimax-m4（已保存）',
      meta: 'magpie/workbuddy/minimax-m4'
    });
    expect(state.options[1]).toMatchObject({
      value: dshFlash,
      label: 'DeepSeek V4.1 Flash · WorkBuddy',
      badge: '默认',
      meta: 'magpie/workbuddy/deepseek-v4.1-flash'
    });
  });
});
