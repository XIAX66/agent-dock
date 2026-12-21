import { createElement } from 'react';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { renderToStaticMarkup } from 'react-dom/server';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { describe, expect, it } from 'vitest';
import { AgentEnvEditor } from './AgentEnvEditor.js';
import { createEnvEntry } from './agent-config-form.js';
import { I18nProvider } from './i18n';
import { LlmEndpointPanel } from './LlmEndpointPanel';
import { TooltipProvider } from './HoverTooltip';

describe('AgentEnvEditor SSR rendering', () => {
  it('renders built-in defaults, override state, secret masking, and validation errors', () => {
    const html = renderToStaticMarkup(createElement(AgentEnvEditor, {
      resetKey: 'antigravity:0',
      defaultEnv: {
        AGY_CLI_AUTO_COMPACT_OVERRIDE: '1',
        BUILTIN_DEFAULT_ONLY: 'keep'
      },
      entries: [
        createEnvEntry('HTTP_PROXY', 'http://127.0.0.1:7890'),
        createEnvEntry('OPENAI_API_KEY', 'sk-secret-123456'),
        createEnvEntry('AGY_CLI_AUTO_COMPACT_OVERRIDE', '0'),
        createEnvEntry('1BAD_NAME', 'oops')
      ],
      showValidation: true,
      onChange: () => {}
    }));

    // 内置默认层与覆盖状态
    expect(html).toContain('data-testid="agent-builtin-default-env"');
    expect(html).toContain('AGY_CLI_AUTO_COMPACT_OVERRIDE');
    expect(html).toContain('已覆盖');
    expect(html).toContain('data-testid="agent-env-override-BUILTIN_DEFAULT_ONLY"');

    // 敏感值默认使用 password 脱敏，非敏感值明文展示
    expect(html).toMatch(/<input type="password"[^>]*value="sk-secret-123456"/);
    expect(html).toMatch(/<input type="text"[^>]*value="http:\/\/127\.0\.0\.1:7890"/);
    expect(html).toContain('data-testid="agent-env-toggle-secret"');

    // 行级校验错误与模式切换按钮
    expect(html).toContain('data-testid="agent-env-key-error"');
    expect(html).toContain('data-testid="agent-env-mode-kv"');
    expect(html).toContain('data-testid="agent-env-mode-dotenv"');
    expect(html).toContain('data-testid="agent-env-add-proxy-preset"');
  });

  it('closes BUG-04, BUG-10 & BUG-03: LlmEndpointPanel save-before-test/confirm-clear, AgentConfigDialog clean probe/Disable copy/no native title, and full settings-registry anchor parity', () => {
    const dir = dirname(fileURLToPath(import.meta.url));
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    // BUG-04: LlmEndpointPanel SSR (zh-CN + en-US 零 CJK) + 折叠协议高级区
    const llmZh = renderToStaticMarkup(
      createElement(QueryClientProvider, { client: qc },
        createElement(I18nProvider, { locale: 'zh-CN' },
          createElement(TooltipProvider, null, createElement(LlmEndpointPanel))
        )
      )
    );
    expect(llmZh).toContain('data-settings-field="llm-endpoint-form"');
    expect(llmZh).toContain('data-settings-field="llm-api-key"');
    expect(llmZh).toContain('data-settings-disclosure="llm-format-advanced"');

    const llmEn = renderToStaticMarkup(
      createElement(QueryClientProvider, { client: qc },
        createElement(I18nProvider, { locale: 'en-US' },
          createElement(TooltipProvider, null, createElement(LlmEndpointPanel))
        )
      )
    );
    expect(/[\u4e00-\u9fff]/.test(llmEn)).toBe(false);

    const llmSource = readFileSync(join(dir, 'LlmEndpointPanel.tsx'), 'utf8');
    expect(llmSource).toContain('missingInitialKey');
    expect(llmSource).toContain('llm-save-and-test-btn');
    expect(llmSource).toContain('api.testLlmStream');
    expect(llmSource).toContain('<ConfirmDialog');
    expect(llmSource).toContain("useSettingsDirtyGuard('llm-endpoint'");

    // BUG-10: AgentConfigDialog 干净探测不发 PUT + 英文 Disable 动词 + 零原生 button title=
    const agentSource = readFileSync(join(dir, 'AgentConfigDialog.tsx'), 'utf8');
    const envSource = readFileSync(join(dir, 'AgentEnvEditor.tsx'), 'utf8');
    expect(agentSource).toContain('if (!dirty && !isNew && selected)');
    expect(agentSource).toContain('confirmLabel={selected?.disabled ? L("重新启用", "Re-enable") : L("停用", "Disable")}');
    expect(agentSource).not.toMatch(/confirmLabel=.*L\("停用", "Disabled"\)/);
    expect(agentSource).not.toMatch(/<button[^>]*\btitle=/);
    expect(envSource).not.toMatch(/<button[^>]*\btitle=/);
    expect(agentSource).toContain("useSettingsDirtyGuard('agents-manage'");
    expect(agentSource).toContain('confirmBeforeSwitch(');

    // BUG-03: 验证 settings-registry.ts 中全部 27 个 expandAdvancedGroup ID 均存在于业务面板中
    const registrySource = readFileSync(join(dir, 'settings/settings-registry.ts'), 'utf8');
    const groupIds = [...new Set([...registrySource.matchAll(/expandAdvancedGroup:\s*'([^']+)'/g)].map(m => m[1]))];
    const ownedPanelsSource = [
      'LlmEndpointPanel.tsx',
      'ExecutionEnginePanel.tsx',
      'AgentConfigDialog.tsx',
      'LarkConfigPanel.tsx',
      'LarkReactionTriggerPanel.tsx',
      'LarkAvatarPanel.tsx',
      'LarkRegexTriggerDialog.tsx',
      'AssistantSettingsDialog.tsx',
      'companion/CatProfile.tsx',
      'SideTaskRoutingPolicyPanel.tsx',
      'SideTaskCwdPolicyPanel.tsx',
      'SideChatConfigPanel.tsx',
      'TaskRecoverySettingsDialog.tsx',
      'NotificationSettingsDialog.tsx',
      'ScheduleDialog.tsx',
      'ThemeStudioDialog.tsx',
      'NodesSettingsPanel.tsx'
    ].map(rel => readFileSync(join(dir, rel), 'utf8')).join('\n');

    expect(groupIds.length).toBeGreaterThanOrEqual(20);
    for (const groupId of groupIds) {
      expect(ownedPanelsSource).toContain(`groupId="${groupId}"`);
    }
  });
});
