import { readFileSync } from 'node:fs';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { resolveEngineCapabilities } from '@agent-dock/agent-dock-shared';

vi.mock('./ComposerEditor', () => ({
  ComposerEditor: () => createElement('div', { 'data-testid': 'mock-composer-editor' })
}));
vi.mock('./AiTextAssist', () => ({
  AiTextAssistControl: () => null,
  AiUndoCapsule: () => null,
  useAiFlash: () => ({ flashClass: '', triggerFlash: () => undefined })
}));

import { Composer, ComposerModelPanel, resolveComposerReasoningState } from './Composer';
import { TooltipProvider } from './HoverTooltip';
import { I18nProvider, setLocalePreference } from './i18n';
import { createSessionConfigSwitchLane } from './session-config-switch';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

type ComposerProps = Parameters<typeof Composer>[0];

const baseComposerProps: ComposerProps = {
  sessionId: 'sess_test',
  state: 'completed',
  value: '',
  references: [],
  sending: false,
  mode: 'queue',
  queuedTasks: [],
  skills: [],
  models: [
    { id: 'claude-sonnet-4-5', name: 'Sonnet 4.5' },
    { id: 'claude-opus-4-5', name: 'Opus 4.5' }
  ],
  reasoningEfforts: [
    { id: 'low', name: '低' },
    { id: 'high', name: '高' }
  ],
  currentModel: 'claude-sonnet-4-5',
  currentReasoningEffort: 'low',
  advertisedCommands: [],
  modelReadiness: { kind: 'ready' },
  switchingModel: false,
  switchingReasoningEffort: false,
  refreshingModels: false,
  onChange: () => undefined,
  onReferencesChange: () => undefined,
  onModeChange: () => undefined,
  onSubmit: () => undefined,
  onInterrupt: () => undefined,
  onCancelQueued: () => undefined,
  onSteerQueued: () => undefined,
  onEditQueued: () => undefined,
  onModelChange: () => undefined,
  onReasoningEffortChange: () => undefined,
  onRefreshModels: () => undefined
};

function renderComposer(overrides: Partial<ComposerProps> = {}) {
  const props = { ...baseComposerProps, ...overrides } as ComposerProps;
  return renderToStaticMarkup(
    createElement(TooltipProvider, null, createElement(Composer, props))
  );
}

describe('Composer model & reasoning loading/saved micro-interactions', () => {
  it('renders clear loading state, spinner, aria-busy and target name while switching model', () => {
    const html = renderComposer({
      switchingModel: true,
      pendingModel: 'claude-opus-4-5',
      modelReadiness: { kind: 'blocked', label: '模型切换中…', reason: '正在切换模型，完成后即可发送。' }
    });
    expect(html).toContain('data-testid="composer-model-trigger"');
    expect(html).toContain('data-state="switching"');
    expect(html).toContain('aria-busy="true"');
    expect(html).toContain('ui-chip-loading');
    expect(html).toContain('animate-spin');
    expect(html).toContain('切换至 Opus 4.5…');
  });

  it('renders clear loading state, spinner and aria-busy while switching reasoning effort', () => {
    const html = renderComposer({
      switchingReasoningEffort: true,
      pendingReasoningEffort: 'high'
    });
    expect(html).toContain('data-testid="composer-reasoning-trigger"');
    expect(html).toContain('data-state="switching"');
    expect(html).toContain('aria-busy="true"');
    expect(html).toContain('ui-chip-loading');
    expect(html).toContain('animate-spin');
    expect(html).toContain('高…');
  });

  it('renders spinner and loading state while fetching model catalog', () => {
    const html = renderComposer({
      models: [],
      reasoningEfforts: [],
      currentModel: undefined,
      currentReasoningEffort: undefined,
      refreshingModels: true,
      modelReadiness: { kind: 'loading', label: '模型加载中…', reason: '正在读取模型列表…' }
    });
    expect(html).toContain('data-state="loading"');
    expect(html).toContain('aria-busy="true"');
    expect(html).toContain('模型加载中…');
    expect(html).toContain('animate-spin');
  });

  it('renders brief saved confirmation feedback on model and reasoning chips after completion', () => {
    const html = renderComposer({
      modelJustSwitched: true,
      reasoningJustSwitched: true
    });
    expect(html).toContain('data-state="saved"');
    expect(html).toContain('ui-chip-saved');
    expect(html).toContain('ui-icon-pop');
  });

  it('keeps mobile 390px readable width guards on both model and reasoning chips (no Ex... truncation)', () => {
    const html = renderComposer({
      models: [{ id: 'gemini-4-neon', name: 'Gemini Neon' }],
      reasoningEfforts: [{ id: 'xhigh', name: 'Extra High' }],
      currentModel: 'gemini-4-neon',
      currentReasoningEffort: 'xhigh'
    });
    expect(html).toContain('max-w-[204px]');
    expect(html).toContain('max-w-[152px]');
    expect(html).not.toContain('max-w-[88px]');
    expect(html).toContain('sm:max-w-[16rem]');
    expect(html).toContain('sm:max-w-[10rem]');
    expect(html).toContain('Gemini Neon');
    expect(html).toContain('Extra High');
  });

  it('never flashes loading spinner on the model chip when session already has a known currentModel during background SWR fetch', () => {
    const html = renderComposer({
      models: [],
      reasoningEfforts: [],
      currentModel: 'gemini-4-neon',
      currentReasoningEffort: 'xhigh',
      refreshingModels: true,
      modelReadiness: { kind: 'ready' }
    });
    const modelTriggerMatch = html.match(/<button[^>]*data-testid="composer-model-trigger"[^>]*>.*?<\/button>/);
    expect(modelTriggerMatch).toBeTruthy();
    const triggerHtml = modelTriggerMatch![0];
    expect(triggerHtml).toContain('data-state="idle"');
    expect(triggerHtml).not.toContain('aria-busy="true"');
    expect(triggerHtml).not.toContain('animate-spin');
    expect(triggerHtml).not.toContain('模型加载中');
    expect(triggerHtml).toContain('gemini-4-neon');
  });

  it('never displays virtual "默认深度": pre-selects concrete effort when catalog exists and hides reasoning chip when model has no reasoning options', () => {
    // 1. Catalog has concrete efforts, currentReasoningEffort is undefined -> pre-selects concrete medium/first option (never 默认深度)
    const preselected = resolveComposerReasoningState({
      reasoningEfforts: [
        { id: 'low', name: 'Low' },
        { id: 'medium', name: 'Medium' },
        { id: 'high', name: 'High' }
      ],
      currentReasoningEffort: undefined,
      switchingReasoningEffort: false,
      liveReasoningSwitchDisabled: false,
      refreshingModels: false
    });
    expect(preselected.activeReasoningId).toBe('medium');
    expect(preselected.activeReasoningLabel).toBe('Medium');
    expect(preselected.showReasoningControl).toBe(true);

    const htmlConcrete = renderComposer({
      reasoningEfforts: [
        { id: 'low', name: 'Low' },
        { id: 'medium', name: 'Medium' },
        { id: 'high', name: 'High' }
      ],
      currentReasoningEffort: undefined
    });
    expect(htmlConcrete).toContain('data-testid="composer-reasoning-trigger"');
    expect(htmlConcrete).toContain('Medium');
    expect(htmlConcrete).not.toContain('默认深度');

    // 2. Model without reasoning support (e.g. OMP Kuka-T-max with thinking: null in Herdr locked mode) -> hides trigger cleanly, zero 默认深度
    const htmlUnsupportedHerdr = renderComposer({
      engine: 'herder',
      engineCapabilities: resolveEngineCapabilities('herder', undefined, { agentId: 'omp' }),
      reasoningEfforts: [],
      currentReasoningEffort: undefined,
      refreshingModels: false
    });
    expect(htmlUnsupportedHerdr).not.toContain('data-testid="composer-reasoning-trigger"');
    expect(htmlUnsupportedHerdr).not.toContain('默认深度');

    // 3. en-US locale check: concrete pre-selection with zero CJK leaks
    try {
      setLocalePreference('en-US');
      const enHtml = renderToStaticMarkup(
        createElement(I18nProvider, { locale: 'en-US' },
          createElement(TooltipProvider, null, createElement(Composer, {
            ...baseComposerProps,
            reasoningEfforts: [{ id: 'high', name: 'High' }],
            currentReasoningEffort: undefined
          }))
        )
      );
      expect(enHtml).toContain('data-testid="composer-reasoning-trigger"');
      expect(enHtml).toContain('High');
      expect(enHtml).not.toContain('默认深度');
      expect(/[\u4e00-\u9fff]/.test(enHtml)).toBe(false);
    } finally {
      setLocalePreference('zh-CN');
    }

    // 4. Static guard: Composer.tsx must not regress to virtual "默认深度"
    const composerSrc = readFileSync(new URL('./Composer.tsx', import.meta.url), 'utf8');
    expect(composerSrc).not.toContain('默认深度');
  });
});

describe('session config switch lane (optimistic + last-write-wins + rollback)', () => {
  it('optimistically updates, tracks pending, and converges on success', async () => {
    const lane = createSessionConfigSwitchLane();
    const req = deferred<{ model: string }>();
    let current = 'sonnet';
    const optimistic: string[] = [];
    const applied: string[] = [];

    const run = lane.submit('opus', {
      currentValue: current,
      request: () => req.promise,
      onOptimistic: target => { optimistic.push(target); current = target; },
      onSuccess: res => { applied.push(res.model); current = res.model; },
      onRollback: () => { throw new Error('must not rollback'); }
    });

    expect(lane.pending).toBe('opus');
    expect(lane.rollbackValue).toBe('sonnet');
    expect(optimistic).toEqual(['opus']);
    // 重复点击当前在途目标值应去重跳过。
    expect(await lane.submit('opus', {
      currentValue: current,
      request: () => { throw new Error('must not fire duplicate request'); },
      onOptimistic: () => undefined,
      onSuccess: () => undefined,
      onRollback: () => undefined
    })).toBe('skipped');

    req.resolve({ model: 'opus' });
    expect(await run).toBe('applied');
    expect(lane.pending).toBeUndefined();
    expect(applied).toEqual(['opus']);
    expect(current).toBe('opus');
  });

  it('enforces last-write-wins when an older request resolves or fails after a newer selection', async () => {
    const lane = createSessionConfigSwitchLane();
    const first = deferred<{ model: string }>();
    const second = deferred<{ model: string }>();
    let current: string | undefined = 'sonnet';
    const applied: string[] = [];
    const rollbacks: Array<string | undefined> = [];

    const p1 = lane.submit('opus', {
      currentValue: current,
      request: () => first.promise,
      onOptimistic: target => { current = target; },
      onSuccess: res => { applied.push(res.model); current = res.model; },
      onRollback: prev => { rollbacks.push(prev); current = prev; }
    });
    const p2 = lane.submit('haiku', {
      currentValue: current,
      request: () => second.promise,
      onOptimistic: target => { current = target; },
      onSuccess: res => { applied.push(res.model); current = res.model; },
      onRollback: prev => { rollbacks.push(prev); current = prev; }
    });

    // 第一次请求更晚失败/返回，绝不能覆盖或回滚掉用户后选的 haiku。
    second.resolve({ model: 'haiku' });
    expect(await p2).toBe('applied');
    expect(current).toBe('haiku');

    first.reject(new Error('stale timeout'));
    expect(await p1).toBe('stale');
    expect(applied).toEqual(['haiku']);
    expect(rollbacks).toEqual([]);
    expect(current).toBe('haiku');
  });

  it('rolls back to the pre-burst original value and reports error message when the latest request fails', async () => {
    const lane = createSessionConfigSwitchLane();
    const first = deferred<void>();
    const second = deferred<void>();
    let current: string | undefined = 'low';
    const errors: Array<{ previous: string | undefined; message: string }> = [];

    const p1 = lane.submit('medium', {
      currentValue: current,
      request: () => first.promise,
      onOptimistic: target => { current = target; },
      onSuccess: () => undefined,
      onRollback: (previous, message) => { current = previous; errors.push({ previous, message }); }
    });
    const p2 = lane.submit('high', {
      currentValue: current,
      request: () => second.promise,
      onOptimistic: target => { current = target; },
      onSuccess: () => undefined,
      onRollback: (previous, message) => { current = previous; errors.push({ previous, message }); }
    });

    second.reject(new Error('不支持该思考深度'));
    expect(await p2).toBe('rolled_back');
    first.resolve();
    expect(await p1).toBe('stale');

    // 连切 low -> medium -> high 中最后一个失败时，回滚回连切前初始值 low（而非中途值 medium）。
    expect(current).toBe('low');
    expect(errors).toEqual([{ previous: 'low', message: '不支持该思考深度' }]);
    expect(lane.pending).toBeUndefined();
  });

  it('shields in-flight responses after reset() on session switch', async () => {
    const lane = createSessionConfigSwitchLane();
    const req = deferred<{ model: string }>();
    const onSuccess = vi.fn();
    const onRollback = vi.fn();

    const run = lane.submit('opus', {
      currentValue: 'sonnet',
      request: () => req.promise,
      onOptimistic: () => undefined,
      onSuccess,
      onRollback
    });
    lane.reset();
    req.resolve({ model: 'opus' });
    expect(await run).toBe('stale');
    expect(onSuccess).not.toHaveBeenCalled();
    expect(onRollback).not.toHaveBeenCalled();
  });

  it('forwards the raw rejection error (including discoveredModels) to onRollback', async () => {
    const lane = createSessionConfigSwitchLane();
    const freshModels = { models: [{ id: 'gw-b/neon', name: 'Neon' }], reasoningEfforts: [], source: 'acp' as const };
    const apiErr = Object.assign(new Error('模型不在当前网关列表内'), { status: 422, discoveredModels: freshModels });
    let receivedError: unknown;
    const outcome = await lane.submit('gw-a/stale', {
      currentValue: 'gw-a/old',
      request: async () => { throw apiErr; },
      onOptimistic: () => undefined,
      onSuccess: () => undefined,
      onRollback: (_prev, _msg, err) => { receivedError = err; }
    });
    expect(outcome).toBe('rolled_back');
    expect(receivedError).toBe(apiErr);
  });
});

describe('ComposerModelPanel custom model ID across all engines (#73)', () => {
  const basePanelProps = {
    models: [
      { id: 'default', name: 'Default' },
      { id: 'sonnet', name: 'Sonnet' }
    ],
    modelQuery: '',
    onModelQueryChange: () => undefined,
    activeModelId: 'default',
    switchingModel: false,
    refreshingModels: false,
    allowCustomModel: true,
    effectiveEngine: 'acpx' as const,
    modelReadiness: { kind: 'ready' as const },
    onModelChange: () => undefined,
    onSaveExtraModel: () => undefined,
    onRefreshModels: () => undefined,
    onClose: () => undefined
  };

  it('shows custom model ID apply and save-to-extraModels actions for ACPX when query is not in catalog', () => {
    const html = renderToStaticMarkup(createElement(ComposerModelPanel, {
      ...basePanelProps,
      modelQuery: 'provider-a/model-x'
    }));

    expect(html).toContain('data-testid="composer-custom-model-apply"');
    expect(html).toContain('使用自定义模型 ID：provider-a/model-x');
    expect(html).toContain('data-testid="composer-custom-model-save-extra"');
    expect(html).toContain('加入额外模型');
  });

  it('renders active custom model row with save affordance when current model is outside discovered list', () => {
    const html = renderToStaticMarkup(createElement(ComposerModelPanel, {
      ...basePanelProps,
      activeModelId: 'provider-b/model-y',
      modelQuery: ''
    }));

    expect(html).toContain('data-testid="composer-active-custom-model"');
    expect(html).toContain('provider-b/model-y');
    expect(html).toContain('data-testid="composer-active-custom-model-save-extra"');
  });

  it('shows current model + background loading notice instead of Custom badge when panel opens before catalog arrives', () => {
    const html = renderToStaticMarkup(createElement(ComposerModelPanel, {
      ...basePanelProps,
      models: [],
      activeModelId: 'gemini-4-neon',
      refreshingModels: true,
      modelQuery: ''
    }));

    expect(html).toContain('data-testid="composer-active-custom-model"');
    expect(html).toContain('gemini-4-neon');
    expect(html).toContain('当前模型');
    expect(html).not.toContain('data-testid="composer-active-custom-model-save-extra"');
    expect(html).toContain('正在后台读取可选模型列表…');
  });

  it('keeps ACPX empty-state copy distinct from Herdr and blocks control characters in custom IDs', () => {
    const acpxEmpty = renderToStaticMarkup(createElement(ComposerModelPanel, {
      ...basePanelProps,
      models: [],
      activeModelId: undefined,
      effectiveEngine: 'acpx'
    }));
    expect(acpxEmpty).toContain('Agent 未提供可切换模型');
    expect(acpxEmpty).not.toContain('Herdr 模式下跳过 ACP 模型探测');

    const herdrEmpty = renderToStaticMarkup(createElement(ComposerModelPanel, {
      ...basePanelProps,
      models: [],
      activeModelId: undefined,
      effectiveEngine: 'herder'
    }));
    expect(herdrEmpty).toContain('Herdr 模式下跳过 ACP 模型探测');

    const invalidCustom = renderToStaticMarkup(createElement(ComposerModelPanel, {
      ...basePanelProps,
      modelQuery: 'bad\0model'
    }));
    expect(invalidCustom).not.toContain('data-testid="composer-custom-model-apply"');
  });

  it('renders readable displayId instead of raw JSON arrays for dsh-acp opaque models in panel and trigger', () => {
    const dshFlash = '["magpie","workbuddy/deepseek-v4.1-flash"]';
    const dshGlm = '["magpie","workbuddy/glm-5.4"]';
    const dshModels = [
      { id: dshFlash, name: 'DeepSeek V4.1 Flash · WorkBuddy', displayId: 'magpie/workbuddy/deepseek-v4.1-flash' },
      // 即使命中未带 displayId 的旧缓存，前端也应安全解码展示
      { id: dshGlm, name: 'GLM-5.4' }
    ];

    const panelHtml = renderToStaticMarkup(createElement(ComposerModelPanel, {
      ...basePanelProps,
      models: dshModels,
      activeModelId: dshFlash,
      modelQuery: ''
    }));
    expect(panelHtml).toContain('DeepSeek V4.1 Flash · WorkBuddy');
    expect(panelHtml).toContain('magpie/workbuddy/deepseek-v4.1-flash');
    expect(panelHtml).toContain('magpie/workbuddy/glm-5.4');
    expect(panelHtml).not.toContain('[&quot;magpie&quot;');
    expect(panelHtml).not.toContain('["magpie"');

    // 搜索框输入解码后的 displayId 时，已命中列表项，不应重复弹出「使用自定义模型 ID」
    const matchedQueryHtml = renderToStaticMarkup(createElement(ComposerModelPanel, {
      ...basePanelProps,
      models: dshModels,
      activeModelId: dshFlash,
      modelQuery: 'magpie/workbuddy/glm-5.4'
    }));
    expect(matchedQueryHtml).toContain('GLM-5.4');
    expect(matchedQueryHtml).not.toContain('data-testid="composer-custom-model-apply"');

    // 触发器在有目录与无目录（加载中/缓存未命中）时均不泄露原始 JSON 数组
    const triggerWithCatalog = renderComposer({
      models: dshModels,
      currentModel: dshFlash
    });
    expect(triggerWithCatalog).toContain('DeepSeek V4.1 Flash · WorkBuddy');
    expect(triggerWithCatalog).toContain('DeepSeek V4.1 Flash · WorkBuddy · magpie/workbuddy/deepseek-v4.1-flash');
    expect(triggerWithCatalog).not.toContain('[&quot;magpie&quot;');

    const triggerWithoutCatalog = renderComposer({
      models: [],
      currentModel: dshFlash
    });
    expect(triggerWithoutCatalog).toContain('magpie/workbuddy/deepseek-v4.1-flash');
    expect(triggerWithoutCatalog).not.toContain('[&quot;magpie&quot;');
  });
});
