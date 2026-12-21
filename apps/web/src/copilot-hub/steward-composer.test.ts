import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { StewardAgentOption } from '@agent-dock/agent-dock-shared';

const shellModeMock = vi.hoisted(() => ({ current: 'desktop' as 'desktop' | 'phone' }));

vi.mock('../ComposerEditor', () => ({
  ComposerEditor: () => createElement('div', { 'data-testid': 'mock-composer-editor' })
}));
vi.mock('../AiTextAssist', () => ({
  AiTextAssistControl: () => null,
  AiUndoCapsule: () => null,
  useAiFlash: () => ({ flashClass: '', triggerFlash: () => undefined })
}));
vi.mock('../mobile/shell-mode', () => ({
  useActiveShellMode: () => shellModeMock.current
}));

import { Composer, ComposerModelPanel } from '../Composer';
import { TooltipProvider } from '../HoverTooltip';
import { resolveStewardCascadeSelection } from './StewardComposer';

const AGENTS: StewardAgentOption[] = [
  { id: 'antigravity', name: 'Google Antigravity' },
  { id: 'codex', name: 'Codex' },
  { id: 'claude', name: 'Claude Code', model: 'claude-sonnet-4-5' }
];

const ANTIGRAVITY_MODELS = [
  { id: 'gemini-4-neon', name: 'Gemini Neon' },
  { id: 'gemini-helium', name: 'Gemini Helium' },
  { id: 'claude-opus-5-5', name: 'Claude Opus 5.5' }
];

const ANTIGRAVITY_EFFORTS = [
  { id: 'low', name: 'Low' },
  { id: 'high', name: 'High' },
  { id: 'xhigh', name: 'Extra High' }
];

type ComposerProps = Parameters<typeof Composer>[0];

function makeStewardComposerProps(overrides: Partial<ComposerProps> = {}): ComposerProps {
  return {
    embedded: true,
    showAgentSelector: true,
    alwaysShowPhoneChips: true,
    allowCustomModel: false,
    sessionId: '__steward__',
    state: 'idle',
    value: '',
    references: [],
    sending: false,
    mode: 'queue',
    queuedTasks: [],
    skills: [],
    agents: AGENTS,
    currentAgentId: 'antigravity',
    models: ANTIGRAVITY_MODELS,
    reasoningEfforts: ANTIGRAVITY_EFFORTS,
    currentModel: 'gemini-4-neon',
    currentReasoningEffort: 'high',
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
    onAgentChange: () => undefined,
    onModelChange: () => undefined,
    onReasoningEffortChange: () => undefined,
    onRefreshModels: () => undefined,
    ...overrides
  };
}

describe('StewardComposer Agent -> Model -> Reasoning cascade (Issue #133)', () => {
  it('sanitizes leaked Agent display name/ID and falls back to catalog defaultModel / defaultReasoningEffort', () => {
    const catalog = {
      models: ANTIGRAVITY_MODELS,
      defaultModel: 'gemini-4-neon',
      reasoningEfforts: ANTIGRAVITY_EFFORTS,
      defaultReasoningEffort: 'high',
      source: 'acp' as const
    };

    // 历史脏值 "Google Antigravity" 不得成为 currentModel
    expect(resolveStewardCascadeSelection({
      steward: { model: 'Google Antigravity', availableAgents: AGENTS },
      catalog
    })).toEqual({
      currentModel: 'gemini-4-neon',
      currentReasoningEffort: 'high'
    });

    // 历史脏值 agentId ("antigravity") 同样安全清洗
    expect(resolveStewardCascadeSelection({
      steward: { model: 'antigravity', availableAgents: AGENTS },
      catalog
    })).toEqual({
      currentModel: 'gemini-4-neon',
      currentReasoningEffort: 'high'
    });

    // 切换 Agent 后旧模型 (gpt-5.4) 不在 Antigravity 目录中 → 自动回落 defaultModel
    expect(resolveStewardCascadeSelection({
      steward: { model: 'gpt-5.4', reasoningEffort: 'minimal', availableAgents: AGENTS },
      catalog
    })).toEqual({
      currentModel: 'gemini-4-neon',
      currentReasoningEffort: 'high'
    });

    // 正在切换 Agent 期间，绝不沿用旧 Agent 的 model/reasoningEffort
    expect(resolveStewardCascadeSelection({
      steward: { model: 'gpt-5.4', reasoningEffort: 'high', availableAgents: AGENTS },
      catalog: undefined,
      isSwitchingAgent: true
    })).toEqual({
      currentModel: undefined,
      currentReasoningEffort: undefined
    });

    // 合法显式选择保持生效
    expect(resolveStewardCascadeSelection({
      steward: { model: 'claude-opus-5-5', reasoningEffort: 'xhigh', availableAgents: AGENTS },
      catalog
    })).toEqual({
      currentModel: 'claude-opus-5-5',
      currentReasoningEffort: 'xhigh'
    });
  });

  it('renders Agent, Model, and Reasoning triggers in exact 3-level cascade order on Desktop without draft-only controls or native <select>', () => {
    shellModeMock.current = 'desktop';
    const html = renderToStaticMarkup(
      createElement(TooltipProvider, null, createElement(Composer, makeStewardComposerProps()))
    );

    const agentIdx = html.indexOf('data-testid="composer-agent-trigger"');
    const modelIdx = html.indexOf('data-testid="composer-model-trigger"');
    const reasoningIdx = html.indexOf('data-testid="composer-reasoning-trigger"');
    expect(agentIdx).toBeGreaterThan(-1);
    expect(modelIdx).toBeGreaterThan(agentIdx);
    expect(reasoningIdx).toBeGreaterThan(modelIdx);

    // 展示 Agent 展示名、真实模型名与思考深度，不出现 draft 专属控件与原生 <select>
    expect(html).toContain('Google Antigravity');
    expect(html).toContain('Gemini Neon');
    expect(html).toContain('High');
    expect(html).not.toContain('composer-workspace-trigger');
    expect(html).not.toContain('draft-system-prompt-trigger');
    expect(html).not.toMatch(/<select(?:\s|>)/i);
  });

  it('never shows fake custom model badge ("自定义") when steward.model was an Agent display name', () => {
    shellModeMock.current = 'desktop';
    const resolved = resolveStewardCascadeSelection({
      steward: { model: 'Google Antigravity', availableAgents: AGENTS },
      catalog: {
        models: ANTIGRAVITY_MODELS,
        defaultModel: 'gemini-4-neon',
        reasoningEfforts: ANTIGRAVITY_EFFORTS,
        defaultReasoningEffort: 'high'
      }
    });

    const panelHtml = renderToStaticMarkup(
      createElement(
        TooltipProvider,
        null,
        createElement(ComposerModelPanel, {
          models: ANTIGRAVITY_MODELS,
          modelQuery: '',
          onModelQueryChange: () => undefined,
          activeModelId: resolved.currentModel,
          switchingModel: false,
          refreshingModels: false,
          allowCustomModel: false,
          effectiveEngine: 'acpx',
          modelReadiness: { kind: 'ready' },
          onModelChange: () => undefined,
          onRefreshModels: () => undefined,
          onClose: () => undefined
        })
      )
    );

    expect(panelHtml).toContain('切换模型');
    expect(panelHtml).not.toContain('选择或输入模型 ID');
    expect(panelHtml).not.toContain('composer-active-custom-model');
    expect(panelHtml).not.toContain('Google Antigravity');
    expect(panelHtml).toContain('Gemini Neon');
    expect(panelHtml).toContain('data-selected="true"');
  });

  it('renders Agent -> Model -> Reasoning cascade chips immediately on Phone Shell (MobileStewardPage) with zero native <select>', () => {
    shellModeMock.current = 'phone';
    const html = renderToStaticMarkup(
      createElement(TooltipProvider, null, createElement(Composer, makeStewardComposerProps()))
    );

    const agentIdx = html.indexOf('data-testid="phone-chip-agent"');
    const modelIdx = html.indexOf('data-testid="phone-chip-model"');
    const reasoningIdx = html.indexOf('data-testid="phone-chip-reasoning"');
    expect(agentIdx).toBeGreaterThan(-1);
    expect(modelIdx).toBeGreaterThan(agentIdx);
    expect(reasoningIdx).toBeGreaterThan(modelIdx);

    expect(html).toContain('Google Antigravity');
    expect(html).toContain('Gemini Neon');
    expect(html).toContain('High');
    // 移动端 390px 窄屏采用紧凑 flex-wrap 无遮罩布局，防止 3 个级联胶囊贴边裁切
    expect(html).toContain('data-testid="phone-composer-chips"');
    expect(html).toContain('data-layout="wrap"');
    expect(html).toContain('flex-wrap');
    expect(html).not.toContain('ui-phone-chips-scroll');
    // 管家无输出插件与命令时不展示冗余胶囊
    expect(html).not.toContain('phone-chip-plugins');
    expect(html).not.toContain('phone-chip-commands');
    expect(html).not.toMatch(/<select(?:\s|>)/i);
  });
});
