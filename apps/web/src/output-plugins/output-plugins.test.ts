import { createElement } from 'react';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import {
  BUILTIN_ASK_USER_QUESTION_PLUGIN_ID,
  BUILTIN_CONFIRM_ACTION_PLUGIN_ID,
  BUILTIN_GEN_UI_PLUGIN_ID,
  BUILTIN_RICH_BLOCKS_PLUGIN_ID,
  CONFIRM_ACTION_INTERACTION_ORIGIN,
  createDeclarativeOutputPlugin,
  declarativePluginInteractionOrigin,
  outputPluginInstanceKey,
  serializeConfirmActionInteraction,
  type ConfirmActionInteractionPayload,
  type DeclarativeOutputPluginInteractionPayload,
  type DeclarativeOutputPluginManifest,
  type OutputPluginCatalogItem,
  type OutputPluginsCatalogSnapshot
} from '@agent-dock/agent-dock-shared';
import { Composer } from '../Composer';
import { TooltipProvider } from '../HoverTooltip';
import { I18nProvider, setLocalePreference } from '../i18n';
import { ActivityPanel, TimelineItem } from '../TimelineItems';
import { detectInjectionTags } from '../bubble-injection';
import {
  EMPTY_DRAFT_COMPOSER_PREFS,
  normalizeDraftComposerPrefs,
  withDraftOutputPluginOverride,
  withoutDraftOutputPluginOverrides
} from '../last-used-prefs';
import { buildTimelineSections, groupTimelineSections, type TimelineEvent } from '../timeline';
import { searchTimeline } from '../timeline-search';
import {
  buildClientOutputPluginRegistry,
  buildEffectiveGlobalPluginsConfig,
  buildFallbackOutputPluginCatalogItems,
  buildSessionOutputPluginItems,
  OUTPUT_PLUGINS_QUERY_KEY,
  OutputPluginsCenterPanel,
  resolveSessionEnabledOutputPluginIds,
  SessionOutputPluginsDialog
} from './index';
import type { Session } from '../api';

const deployApprovalManifest: DeclarativeOutputPluginManifest = {
  id: 'local:deploy-approval',
  name: '发布审批卡',
  description: '在执行生产发布前请负责人一键确认或取消。',
  icon: 'shield-check',
  tagName: 'agentdock-deploy-approval',
  version: '1.0.0',
  defaultEnabled: false,
  kind: 'action-card',
  card: {
    accentTone: 'amber',
    headerTitle: '生产发布确认',
    allowNote: true,
    notePlaceholder: '可选：审批备注…',
    actions: [
      { value: 'approve', label: '确认发布', style: 'primary' },
      { value: 'cancel', label: '取消发布', style: 'danger' }
    ]
  }
};

const envFormManifest: DeclarativeOutputPluginManifest = {
  id: 'local:env-form',
  name: '部署参数表',
  description: '收集结构化部署参数。',
  icon: 'clipboard-list',
  tagName: 'agentdock-env-form',
  version: '1.0.0',
  defaultEnabled: true,
  kind: 'form-card',
  card: {
    accentTone: 'sky',
    submitLabel: '确认参数',
    allowNote: false
  }
};

const catalogItems: OutputPluginCatalogItem[] = [
  ...buildFallbackOutputPluginCatalogItems(),
  {
    ...createDeclarativeOutputPlugin(deployApprovalManifest),
    promptInstruction: createDeclarativeOutputPlugin(deployApprovalManifest).promptInstruction as string,
    globalEnabled: false
  },
  {
    ...createDeclarativeOutputPlugin(envFormManifest),
    promptInstruction: createDeclarativeOutputPlugin(envFormManifest).promptInstruction as string,
    globalEnabled: true
  }
];

describe('Web Output Plugins system', () => {
  it('hydrates declarative plugins into client registry and renders action-card, form-card, streaming placeholder, locked card & echo turn', () => {
    const registry = buildClientOutputPluginRegistry(catalogItems);
    const enabledIds = resolveSessionEnabledOutputPluginIds(
      catalogItems,
      { plugins: { [BUILTIN_ASK_USER_QUESTION_PLUGIN_ID]: true, 'local:deploy-approval': true, 'local:env-form': true } }
    );

    const actionEvent: TimelineEvent = {
      id: 'a_act',
      sequence: 2,
      type: 'text',
      timestamp: '2026-11-27T10:00:00.000Z',
      data: {
        role: 'assistant',
        text: `构建已完成，请确认：\n\n<agentdock-deploy-approval id="rel_7" title="发布 v0.4.0">\n  <summary>生产集群升级</summary>\n  <field label="集群">prod-cn</field>\n</agentdock-deploy-approval>`
      }
    } as TimelineEvent;

    const actionHtml = renderToStaticMarkup(
      createElement(TooltipProvider, null, createElement(TimelineItem, {
        event: actionEvent,
        final: true,
        replay: true,
        sessionId: 'ses_1',
        outputPluginRegistry: registry,
        enabledOutputPluginIds: enabledIds,
        onInteractOutputPlugin: () => undefined
      }))
    );
    expect(actionHtml).toContain('构建已完成，请确认：');
    expect(actionHtml).toContain('data-output-plugin-card="local:deploy-approval"');
    expect(actionHtml).toContain('data-output-plugin-state="pending"');
    expect(actionHtml).toContain('发布 v0.4.0');
    expect(actionHtml).toContain('prod-cn');
    expect(actionHtml).toContain('确认发布');
    expect(actionHtml).toContain('取消发布');
    expect(actionHtml).not.toContain('&lt;agentdock-deploy-approval');

    // 已响应锁定态
    const answeredPayload: DeclarativeOutputPluginInteractionPayload = {
      version: 1,
      pluginId: 'local:deploy-approval',
      pluginName: '发布审批卡',
      instanceId: 'rel_7',
      title: '发布 v0.4.0',
      source: 'lark',
      actedBy: '暮雪离歌',
      actedAt: '2026-11-27T10:01:00.000Z',
      actionValue: 'approve',
      actionLabel: '确认发布',
      fields: [],
      note: '先灰度 10%'
    };
    const interactionsMap = new Map<string, unknown>([
      [outputPluginInstanceKey('local:deploy-approval', 'rel_7'), answeredPayload]
    ]);
    const lockedHtml = renderToStaticMarkup(
      createElement(TooltipProvider, null, createElement(TimelineItem, {
        event: actionEvent,
        final: true,
        replay: true,
        sessionId: 'ses_1',
        outputPluginRegistry: registry,
        enabledOutputPluginIds: enabledIds,
        pluginInteractionsByKey: interactionsMap
      }))
    );
    expect(lockedHtml).toContain('data-output-plugin-state="answered"');
    expect(lockedHtml).toContain('已响应');
    expect(lockedHtml).toContain('飞书 · 暮雪离歌');
    expect(lockedHtml).toContain('先灰度 10%');
    expect(lockedHtml).not.toContain('data-plugin-action="approve"');

    // 交互回传轮次专属回显卡片
    const turnEvent: TimelineEvent = {
      id: 'u_turn_1',
      sequence: 3,
      type: 'text',
      timestamp: '2026-11-27T10:01:00.000Z',
      data: {
        role: 'user',
        origin: declarativePluginInteractionOrigin('local:deploy-approval'),
        text: JSON.stringify(answeredPayload)
      }
    } as TimelineEvent;
    const echoHtml = renderToStaticMarkup(
      createElement(TooltipProvider, null, createElement(TimelineItem, {
        event: turnEvent,
        sessionId: 'ses_1',
        outputPluginRegistry: registry
      }))
    );
    expect(echoHtml).toContain('data-output-plugin-interaction-card="local:deploy-approval"');
    expect(echoHtml).toContain('发布审批卡');
    expect(echoHtml).toContain('确认发布');
    expect(echoHtml).toContain('先灰度 10%');

    // 流式未闭合占位（ActivityPanel & TimelineItem）
    const streamingEvent: TimelineEvent = {
      id: 'a_stream',
      sequence: 4,
      type: 'text',
      timestamp: '2026-11-27T10:02:00.000Z',
      data: {
        role: 'assistant',
        text: '准备收集参数：\n\n<agentdock-env-form id="f1" title="部署参数">\n  <field name="env"'
      }
    } as TimelineEvent;
    const panelHtml = renderToStaticMarkup(
      createElement(TooltipProvider, null, createElement(ActivityPanel, {
        groups: [{
          id: 'g1',
          label: '执行过程',
          labelTitle: '执行过程',
          events: [streamingEvent],
          startedAt: '2026-11-27T10:02:00.000Z'
        }],
        ongoing: true,
        replay: true,
        sessionId: 'ses_1',
        modelLabel: 'Codex',
        outputPluginRegistry: registry,
        enabledOutputPluginIds: enabledIds
      }))
    );
    expect(panelHtml).toContain('data-output-plugin-placeholder="local:env-form"');
    expect(panelHtml).toContain('正在生成「部署参数」卡片…');
    expect(panelHtml).not.toContain('agentdock-env-form');

    // 时间线 Cmd+F 搜索与注入标签识别
    const turns = groupTimelineSections(buildTimelineSections([actionEvent, turnEvent]));
    expect(searchTimeline({ turns, query: '先灰度 10%', outputPluginRegistry: registry })).toHaveLength(1);
    expect(searchTimeline({ turns, query: 'prod-cn', outputPluginRegistry: registry })).toHaveLength(1);
    expect(detectInjectionTags('[AgentDock 交互插件协议：发布审批卡]\n...')).toContain('交互插件协议');
  });

  it('renders OutputPluginsCenterPanel with builtin + local plugins, warnings, and zero native titles on buttons', () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const snapshot: OutputPluginsCatalogSnapshot = {
      configured: true,
      config: {
        plugins: {
          [BUILTIN_ASK_USER_QUESTION_PLUGIN_ID]: true,
          'local:deploy-approval': false,
          'local:env-form': true
        }
      },
      localDir: '/Users/demo/.agentdock/output-plugins',
      localDirExists: true,
      warnings: [{ file: 'broken.json', message: 'JSON 解析失败' }],
      plugins: catalogItems
    };
    qc.setQueryData(OUTPUT_PLUGINS_QUERY_KEY, snapshot);

    const html = renderToStaticMarkup(
      createElement(QueryClientProvider, { client: qc },
        createElement(TooltipProvider, null, createElement(OutputPluginsCenterPanel))
      )
    );
    expect(html).toContain('data-testid="output-plugins-center"');
    expect(html).toContain('data-testid="output-plugins-global-scope-banner"');
    expect(html).toContain('全局默认仅影响未单独覆写的会话');
    expect(html).toContain('询问卡片（AskUserQuestion）');
    expect(html).toContain('操作确认卡（ConfirmAction）');
    expect(html).toContain('富文本排版块（metrics / steps）');
    expect(html).toContain('生成式交互视图（GenUI · OpenUI / A2UI）');
    expect(html).toContain(`data-testid="plugin-channel-badge-${BUILTIN_GEN_UI_PLUGIN_ID}"`);
    expect(html).toContain('仅支持 Web / 桌面端 · 飞书通道不支持');
    expect(html).toContain('默认关闭');
    expect(html).toContain('发布审批卡');
    expect(html).toContain('部署参数表');
    expect(html).toContain('broken.json');
    expect(html).toContain('/Users/demo/.agentdock/output-plugins');
    expect(html).toContain('data-testid="output-plugins-reload"');

    // en-US 渲染内置 3 插件（不含中文自定义扩展）时零中文泄漏，且默认 2/3 开启（Rich Blocks 关闭）
    const enQc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const builtinSnapshot: OutputPluginsCatalogSnapshot = {
      configured: false,
      config: {
        plugins: {
          [BUILTIN_ASK_USER_QUESTION_PLUGIN_ID]: true,
          [BUILTIN_CONFIRM_ACTION_PLUGIN_ID]: true,
          [BUILTIN_RICH_BLOCKS_PLUGIN_ID]: false
        }
      },
      localDir: '/Users/demo/.agentdock/output-plugins',
      localDirExists: false,
      warnings: [],
      plugins: buildFallbackOutputPluginCatalogItems()
    };
    enQc.setQueryData(OUTPUT_PLUGINS_QUERY_KEY, builtinSnapshot);
    const enHtml = renderToStaticMarkup(
      createElement(I18nProvider, { locale: 'en-US' },
        createElement(QueryClientProvider, { client: enQc },
          createElement(TooltipProvider, null, createElement(OutputPluginsCenterPanel))
        )
      )
    );
    expect(enHtml).toContain('Rich Blocks (metrics / steps)');
    expect(enHtml).toContain('Generative UI (OpenUI / A2UI)');
    expect(enHtml).toContain(`data-testid="plugin-channel-badge-${BUILTIN_GEN_UI_PLUGIN_ID}"`);
    expect(enHtml).toContain('Web &amp; Desktop only · Not supported in Feishu/Lark');
    expect(enHtml).toContain('Off by default');
    expect(enHtml).toContain(`data-testid="plugin-center-card-${BUILTIN_RICH_BLOCKS_PLUGIN_ID}"`);
    expect(enHtml).toContain(`data-testid="plugin-center-card-${BUILTIN_GEN_UI_PLUGIN_ID}"`);
    expect(enHtml).toContain('data-plugin-enabled="false"');
    expect(enHtml).toContain('data-lark-supported="false"');
    expect(/[\u4e00-\u9fff]/.test(enHtml)).toBe(false);
  });

  it('renders SessionOutputPluginsDialog with clear per-session scope, override states, reset actions, and dual-session isolation', () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const builtinCatalog = buildFallbackOutputPluginCatalogItems();
    const globalConfig = buildEffectiveGlobalPluginsConfig(builtinCatalog, {
      plugins: {
        [BUILTIN_ASK_USER_QUESTION_PLUGIN_ID]: true,
        [BUILTIN_CONFIRM_ACTION_PLUGIN_ID]: true
      }
    });

    const baseSession: Session = {
      id: 'ses_a',
      agentId: 'codex',
      state: 'idle',
      cwd: '/tmp/project',
      runId: 'run_a',
      createdAt: '2026-11-28T00:00:00.000Z',
      updatedAt: '2026-11-28T00:00:00.000Z',
      title: '会话 A'
    };

    const renderDialog = (session: Session, items = builtinCatalog, global = globalConfig) =>
      renderToStaticMarkup(
        createElement(QueryClientProvider, { client: qc },
          createElement(TooltipProvider, null,
            createElement(SessionOutputPluginsDialog, {
              session,
              outputPluginItems: items,
              outputPluginsGlobalConfig: global,
              onClose: () => undefined,
              onOpenGlobalCenter: () => undefined
            })
          )
        )
      );

    // 1. 默认态（无覆写）：全部跟随全局（2/4 启用：AskUserQuestion 开、ConfirmAction 开、Rich Blocks 与 GenUI 默认关闭）、不展示重置全部条
    const inheritHtml = renderDialog(baseSession);
    expect(inheritHtml).toContain('data-testid="session-output-plugins-dialog"');
    expect(inheritHtml).toContain('data-session-id="ses_a"');
    expect(inheritHtml).toContain('当前会话 · 交互插件');
    expect(inheritHtml).toContain('作用会话：会话 A');
    expect(inheritHtml).toContain('仅影响当前会话，不改动全局默认与其他会话');
    expect(inheritHtml).toContain('2/4 启用');
    expect(inheritHtml).toContain('全部跟随全局默认');
    expect(inheritHtml).toContain('跟随全局');
    expect(inheritHtml).toContain('富文本排版块（metrics / steps）');
    expect(inheritHtml).toContain('```metrics / ```steps');
    expect(inheritHtml).toContain('```openui / ```a2ui');
    expect(inheritHtml).toContain('前往全局插件中心管理默认开关与本地插件');
    expect(inheritHtml).not.toContain('data-testid="session-plugins-reset-all"');
    expect(inheritHtml).not.toContain('仅本会话关闭');

    // 2. 会话 A 单独关闭 ConfirmAction，同时单独开启全局默认关闭的本地扩展
    const sessionAOverridden: Session = {
      ...baseSession,
      outputPlugins: {
        [BUILTIN_CONFIRM_ACTION_PLUGIN_ID]: false,
        'local:deploy-approval': true
      }
    };
    const extendedGlobal = buildEffectiveGlobalPluginsConfig(catalogItems, {
      plugins: {
        [BUILTIN_ASK_USER_QUESTION_PLUGIN_ID]: true,
        [BUILTIN_CONFIRM_ACTION_PLUGIN_ID]: true,
        'local:deploy-approval': false,
        'local:env-form': true
      }
    });
    const overriddenHtml = renderDialog(sessionAOverridden, catalogItems, extendedGlobal);
    expect(overriddenHtml).toContain('已独立覆写 2 项');
    expect(overriddenHtml).toContain('仅本会话关闭');
    expect(overriddenHtml).toContain('仅本会话开启');
    expect(overriddenHtml).toContain('跟随全局');
    expect(overriddenHtml).toContain(`data-testid="session-plugin-reset-${BUILTIN_CONFIRM_ACTION_PLUGIN_ID}"`);
    expect(overriddenHtml).toContain('data-testid="session-plugin-reset-local:deploy-approval"');
    expect(overriddenHtml).toContain('data-testid="session-plugins-reset-all"');
    expect(overriddenHtml).toContain('恢复跟随全局默认');

    // 3. 双会话隔离：会话 A 关闭 ConfirmAction 后，会话 B 仍 100% 跟随全局保持 2/2 启用；
    //    反过来全局关闭 ConfirmAction 后，若会话 A 显式开启则仍保持开启，会话 B 则跟随全局关闭。
    const sessionAItems = buildSessionOutputPluginItems(
      builtinCatalog,
      globalConfig,
      { [BUILTIN_CONFIRM_ACTION_PLUGIN_ID]: false }
    );
    const sessionBItems = buildSessionOutputPluginItems(builtinCatalog, globalConfig, undefined);
    expect(sessionAItems.filter(p => p.enabled).map(p => p.id)).toEqual([BUILTIN_ASK_USER_QUESTION_PLUGIN_ID]);
    expect(sessionAItems.find(p => p.id === BUILTIN_CONFIRM_ACTION_PLUGIN_ID)?.override).toBe(false);
    expect(sessionBItems.filter(p => p.enabled).map(p => p.id)).toEqual([
      BUILTIN_ASK_USER_QUESTION_PLUGIN_ID,
      BUILTIN_CONFIRM_ACTION_PLUGIN_ID
    ]);
    expect(sessionBItems.every(p => p.override === null)).toBe(true);

    const globalConfirmOff = buildEffectiveGlobalPluginsConfig(builtinCatalog, {
      plugins: {
        [BUILTIN_ASK_USER_QUESTION_PLUGIN_ID]: true,
        [BUILTIN_CONFIRM_ACTION_PLUGIN_ID]: false
      }
    });
    const sessionAPinnedOn = buildSessionOutputPluginItems(
      builtinCatalog,
      globalConfirmOff,
      { [BUILTIN_CONFIRM_ACTION_PLUGIN_ID]: true }
    );
    const sessionBFollowsGlobal = buildSessionOutputPluginItems(builtinCatalog, globalConfirmOff, undefined);
    expect(sessionAPinnedOn.find(p => p.id === BUILTIN_CONFIRM_ACTION_PLUGIN_ID)?.enabled).toBe(true);
    expect(sessionAPinnedOn.find(p => p.id === BUILTIN_CONFIRM_ACTION_PLUGIN_ID)?.override).toBe(true);
    expect(sessionBFollowsGlobal.find(p => p.id === BUILTIN_CONFIRM_ACTION_PLUGIN_ID)?.enabled).toBe(false);

    // 4. 归档会话为只读，禁用开关并隐藏重置按钮
    const archivedHtml = renderDialog({
      ...sessionAOverridden,
      archivedAt: '2026-11-28T01:00:00.000Z'
    }, builtinCatalog, globalConfig);
    expect(archivedHtml).toContain('当前会话已归档，交互插件配置为只读状态');
    expect(archivedHtml).not.toContain('data-testid="session-plugins-reset-all"');

    // 4.5 通道边界与飞书绑定提示：普通会话展示「仅支持 Web / 桌面端 · 飞书通道不支持」不展示绑定告警；飞书会话显式展示绑定提示（zh + en 零中文泄漏）
    expect(inheritHtml).toContain(`data-testid="session-plugin-channel-${BUILTIN_GEN_UI_PLUGIN_ID}"`);
    expect(inheritHtml).toContain('仅支持 Web / 桌面端 · 飞书通道不支持');
    expect(inheritHtml).not.toContain(`data-testid="session-plugin-lark-notice-${BUILTIN_GEN_UI_PLUGIN_ID}"`);

    const larkSession: Session = {
      ...baseSession,
      id: 'ses_lark_bound',
      source: 'lark',
      sourceId: 'cli_bot:oc_chat123:group',
      title: '飞书测试群'
    };
    const larkZhHtml = renderDialog(larkSession, builtinCatalog, globalConfig);
    expect(larkZhHtml).toContain(`data-testid="session-plugin-channel-${BUILTIN_GEN_UI_PLUGIN_ID}"`);
    expect(larkZhHtml).toContain(`data-testid="session-plugin-lark-notice-${BUILTIN_GEN_UI_PLUGIN_ID}"`);
    expect(larkZhHtml).toContain('当前会话已绑定飞书：飞书通道不支持交互渲染');

    const larkEnHtml = renderToStaticMarkup(
      createElement(I18nProvider, { locale: 'en-US' },
        createElement(QueryClientProvider, { client: qc },
          createElement(TooltipProvider, null,
            createElement(SessionOutputPluginsDialog, {
              session: { ...larkSession, title: 'Lark Group Session' },
              outputPluginItems: builtinCatalog,
              outputPluginsGlobalConfig: globalConfig,
              onClose: () => undefined,
              onOpenGlobalCenter: () => undefined
            })
          )
        )
      )
    );
    expect(larkEnHtml).toContain(`data-testid="session-plugin-channel-${BUILTIN_GEN_UI_PLUGIN_ID}"`);
    expect(larkEnHtml).toContain('Web &amp; Desktop only · Not supported in Feishu/Lark');
    expect(larkEnHtml).toContain(`data-testid="session-plugin-lark-notice-${BUILTIN_GEN_UI_PLUGIN_ID}"`);
    expect(larkEnHtml).toContain('This session is bound to Feishu/Lark');
    expect(/[\u4e00-\u9fff]/.test(larkEnHtml)).toBe(false);

    // 5. 源码守卫：会话级弹窗与底栏组件绝不调用全局 saveOutputPluginsConfig 接口，且桌面/移动插件选择器均含飞书不支持提示
    const here = dirname(fileURLToPath(import.meta.url));
    const dialogSource = readFileSync(join(here, 'SessionOutputPluginsDialog.tsx'), 'utf8');
    const sessionPaneSource = readFileSync(join(here, '..', 'SessionPane.tsx'), 'utf8');
    const composerSource = readFileSync(join(here, '..', 'Composer.tsx'), 'utf8');
    const draftComposerSource = readFileSync(join(here, '..', 'DraftComposer.tsx'), 'utf8');
    expect(dialogSource).toContain('api.setSessionOutputPlugins');
    expect(dialogSource).not.toContain('saveOutputPluginsConfig');
    expect(sessionPaneSource).not.toContain('saveOutputPluginsConfig');
    expect(composerSource).not.toContain('saveOutputPluginsConfig');
    expect(draftComposerSource).not.toContain('saveOutputPluginsConfig');
    expect(composerSource).toContain('仅对当前会话生效，不影响全局默认与其他会话');
    expect(composerSource).toContain('仅对即将创建的会话生效，不影响全局默认与其他会话');
    expect(composerSource).toContain('全局插件中心');
    expect(composerSource).toContain('composer-plugin-channel-');
    expect(composerSource).toContain('composer-plugin-lark-notice-');
    expect(composerSource).toContain('mobile-plugin-channel-');
    expect(composerSource).toContain('mobile-plugin-lark-notice-');
    expect(sessionPaneSource).toContain('larkBound={isLarkBoundSession}');
  });

  it('renders builtin ConfirmAction card (pending, confirmed, cancelled, streaming placeholder) and bespoke echo turn', () => {
    const registry = buildClientOutputPluginRegistry(catalogItems);
    const enabledIds = new Set([BUILTIN_ASK_USER_QUESTION_PLUGIN_ID, BUILTIN_CONFIRM_ACTION_PLUGIN_ID]);

    const confirmEvent: TimelineEvent = {
      id: 'a_confirm',
      sequence: 10,
      type: 'text',
      timestamp: '2026-11-27T11:00:00.000Z',
      data: {
        role: 'assistant',
        text: `即将推送生产版本，请拍板：\n\n<agentdock-confirm-action id="prod_rel_1" title="确认发布 v0.3.28 到生产" risk="high" confirm-label="确认发布" cancel-label="暂缓">\n  <summary>包含数据库迁移与服务滚动重启</summary>\n  <detail label="集群">prod-cn-east</detail>\n  <command>pnpm deploy --env prod</command>\n</agentdock-confirm-action>`
      }
    } as TimelineEvent;

    const pendingHtml = renderToStaticMarkup(
      createElement(TooltipProvider, null, createElement(TimelineItem, {
        event: confirmEvent,
        final: true,
        replay: true,
        sessionId: 'ses_1',
        outputPluginRegistry: registry,
        enabledOutputPluginIds: enabledIds,
        onInteractOutputPlugin: () => undefined
      }))
    );
    expect(pendingHtml).toContain('即将推送生产版本，请拍板：');
    expect(pendingHtml).toContain('data-confirm-card=""');
    expect(pendingHtml).toContain('data-confirm-card-state="pending"');
    expect(pendingHtml).toContain('data-confirm-risk="high"');
    expect(pendingHtml).toContain('高风险');
    expect(pendingHtml).toContain('prod-cn-east');
    expect(pendingHtml).toContain('pnpm deploy --env prod');
    expect(pendingHtml).toContain('确认发布');
    expect(pendingHtml).toContain('暂缓');
    expect(pendingHtml).not.toContain('&lt;agentdock-confirm-action');

    const confirmedPayload: ConfirmActionInteractionPayload = {
      version: 1,
      pluginId: BUILTIN_CONFIRM_ACTION_PLUGIN_ID,
      actionId: 'prod_rel_1',
      title: '确认发布 v0.3.28 到生产',
      risk: 'high',
      decision: 'confirm',
      decisionLabel: '确认发布',
      comment: '先灰度 10% 观察指标',
      source: 'web',
      decidedAt: '2026-11-27T11:01:00.000Z'
    };
    const confirmedMap = new Map<string, unknown>([
      [outputPluginInstanceKey(BUILTIN_CONFIRM_ACTION_PLUGIN_ID, 'prod_rel_1'), confirmedPayload]
    ]);
    const answeredHtml = renderToStaticMarkup(
      createElement(TooltipProvider, null, createElement(TimelineItem, {
        event: confirmEvent,
        final: true,
        replay: true,
        sessionId: 'ses_1',
        outputPluginRegistry: registry,
        enabledOutputPluginIds: enabledIds,
        pluginInteractionsByKey: confirmedMap
      }))
    );
    expect(answeredHtml).toContain('data-confirm-card-state="answered"');
    expect(answeredHtml).toContain('data-confirm-decision="confirm"');
    expect(answeredHtml).toContain('已确认执行');
    expect(answeredHtml).toContain('先灰度 10% 观察指标');
    expect(answeredHtml).not.toContain('data-confirm-submit=""');

    const echoEvent: TimelineEvent = {
      id: 'u_confirm_echo',
      sequence: 11,
      type: 'text',
      timestamp: '2026-11-27T11:01:00.000Z',
      data: {
        role: 'user',
        origin: CONFIRM_ACTION_INTERACTION_ORIGIN,
        text: serializeConfirmActionInteraction(confirmedPayload)
      }
    } as TimelineEvent;
    const echoHtml = renderToStaticMarkup(
      createElement(TooltipProvider, null, createElement(TimelineItem, {
        event: echoEvent,
        sessionId: 'ses_1',
        outputPluginRegistry: registry
      }))
    );
    expect(echoHtml).toContain('data-confirm-interaction-card=""');
    expect(echoHtml).toContain('data-confirm-interaction-decision="confirm"');
    expect(echoHtml).toContain('已确认执行');
    expect(echoHtml).toContain('先灰度 10% 观察指标');

    const streamingConfirm: TimelineEvent = {
      id: 'a_confirm_stream',
      sequence: 12,
      type: 'text',
      timestamp: '2026-11-27T11:02:00.000Z',
      data: {
        role: 'assistant',
        text: '请确认：\n\n<agentdock-confirm-action id="s1" title="删除测试库">\n  <summary>释放磁盘'
      }
    } as TimelineEvent;
    const streamHtml = renderToStaticMarkup(
      createElement(TooltipProvider, null, createElement(ActivityPanel, {
        groups: [{
          id: 'g_confirm',
          label: '执行过程',
          labelTitle: '执行过程',
          events: [streamingConfirm],
          startedAt: '2026-11-27T11:02:00.000Z'
        }],
        ongoing: true,
        replay: true,
        sessionId: 'ses_1',
        modelLabel: 'Codex',
        outputPluginRegistry: registry,
        enabledOutputPluginIds: enabledIds
      }))
    );
    expect(streamHtml).toContain('data-confirm-streaming-placeholder=""');
    expect(streamHtml).toContain('正在生成「删除测试库」操作确认卡…');
    expect(streamHtml).not.toContain('agentdock-confirm-action');

    const turns = groupTimelineSections(buildTimelineSections([confirmEvent, echoEvent]));
    expect(searchTimeline({ turns, query: 'pnpm deploy --env prod', outputPluginRegistry: registry })).toHaveLength(1);
    expect(searchTimeline({ turns, query: '先灰度 10% 观察指标', outputPluginRegistry: registry })).toHaveLength(1);
    expect(detectInjectionTags('[AgentDock 操作确认卡片协议]\n...')).toContain('操作确认协议');
  });

  it('scales Composer bottom bar to multi-plugin trigger badge and migrates draft prefs cleanly', () => {
    const html = renderToStaticMarkup(createElement(TooltipProvider, null, createElement(Composer, {
      sessionId: 'ses_1',
      state: 'idle',
      value: '',
      references: [],
      sending: false,
      mode: 'queue',
      queuedTasks: [],
      skills: [],
      models: [{ id: 'gpt-5', name: 'GPT-5' }],
      reasoningEfforts: [{ id: 'medium', name: '中' }],
      currentModel: 'gpt-5',
      currentReasoningEffort: 'medium',
      advertisedCommands: [],
      modelReadiness: { kind: 'ready' },
      switchingModel: false,
      switchingReasoningEffort: false,
      refreshingModels: false,
      outputPlugins: [
        {
          id: BUILTIN_ASK_USER_QUESTION_PLUGIN_ID,
          name: '询问卡片',
          description: '选项卡片',
          icon: 'message-circle-question',
          tagName: 'agentdock-ask-user-question',
          builtin: true,
          enabled: true,
          globalEnabled: true,
          override: null
        },
        {
          id: 'local:deploy-approval',
          name: '发布审批卡',
          description: '一键审批',
          icon: 'shield-check',
          tagName: 'agentdock-deploy-approval',
          builtin: false,
          enabled: true,
          globalEnabled: false,
          override: true
        }
      ],
      onSetOutputPlugin: () => undefined,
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
    })));
    expect(html).toContain('data-testid="composer-output-plugins-trigger"');
    expect(html).toContain('data-enabled-count="2"');
    expect(html).toContain('data-override-count="1"');

    // 草稿偏好兼容旧 askUserQuestionEnabled 并支持多插件覆写与一键清空
    const migrated = normalizeDraftComposerPrefs({ version: 1, askUserQuestionEnabled: false, byAgent: {} });
    expect(migrated.outputPlugins).toEqual({ [BUILTIN_ASK_USER_QUESTION_PLUGIN_ID]: false });
    expect(migrated.askUserQuestionEnabled).toBe(false);

    const multi = withDraftOutputPluginOverride(
      withDraftOutputPluginOverride(EMPTY_DRAFT_COMPOSER_PREFS, 'ask-user-question', false),
      'local:deploy-approval',
      true
    );
    expect(multi.outputPlugins).toEqual({
      [BUILTIN_ASK_USER_QUESTION_PLUGIN_ID]: false,
      'local:deploy-approval': true
    });
    expect(multi.askUserQuestionEnabled).toBe(false);

    const cleared = withoutDraftOutputPluginOverrides(multi);
    expect(cleared.outputPlugins).toBeUndefined();
    expect(cleared.askUserQuestionEnabled).toBeUndefined();
  });

  it('renders JSON-in-XML AskUserQuestion payloads (rich_text_upgrade_plan) as an interactive card in Web TimelineItem without leaking raw XML/JSON', () => {
    const registry = buildClientOutputPluginRegistry(catalogItems);
    const enabledIds = resolveSessionEnabledOutputPluginIds(
      catalogItems,
      { plugins: { [BUILTIN_ASK_USER_QUESTION_PLUGIN_ID]: true } }
    );
    const event: TimelineEvent = {
      id: 'a_rich_json',
      sequence: 15253,
      type: 'text',
      timestamp: '2026-11-28T12:05:45.666Z',
      data: {
        role: 'assistant',
        text: `请你拍板两个细节：\n\n<agentdock-ask-user-question>\n{\n  "id": "rich_text_upgrade_plan",\n  "title": "原生富文本渲染升级范围确认",\n  "description": "确认你想落地的范围：",\n  "questions": [\n    {\n      "id": "scope",\n      "question": "这次落地范围选哪一档？",\n      "options": [\n        { "value": "full_rich_text_plus_prompt", "label": "全套原生富文本渲染 + 教 Agent 会主动输出（推荐）", "description": "一次做齐全部组件" },\n        { "value": "render_only", "label": "只做前端全套富文本渲染器", "description": "零 Token 增量" }\n      ]\n    },\n    {\n      "id": "release_order",\n      "question": "怎么安排发版？",\n      "options": [\n        { "value": "ship_0331_first", "label": "先发 0.3.31 上线来源 Tag（推荐）" },\n        { "value": "bundle_together", "label": "合并发一版" }\n      ]\n    }\n  ]\n}\n</agentdock-ask-user-question>`
      }
    } as TimelineEvent;

    const html = renderToStaticMarkup(
      createElement(TooltipProvider, null, createElement(TimelineItem, {
        event,
        final: true,
        replay: true,
        outputPluginRegistry: registry,
        enabledOutputPluginIds: enabledIds
      }))
    );
    expect(html).toContain('data-ask-card=""');
    expect(html).toContain('data-ask-card-id="rich_text_upgrade_plan"');
    expect(html).toContain('原生富文本渲染升级范围确认');
    expect(html).toContain('data-ask-option="full_rich_text_plus_prompt"');
    expect(html).toContain('data-ask-option="ship_0331_first"');
    expect(html).not.toContain('agentdock-ask-user-question');
    expect(html).not.toContain('&quot;questions&quot;');
  });

  it('gates metrics/steps rendering in TimelineItem on builtin:rich-blocks while keeping standard rich Markdown always on', () => {
    const builtinCatalog = buildFallbackOutputPluginCatalogItems();
    const defaultEnabledIds = resolveSessionEnabledOutputPluginIds(builtinCatalog);
    expect(defaultEnabledIds.has(BUILTIN_ASK_USER_QUESTION_PLUGIN_ID)).toBe(true);
    expect(defaultEnabledIds.has(BUILTIN_CONFIRM_ACTION_PLUGIN_ID)).toBe(true);
    expect(defaultEnabledIds.has(BUILTIN_RICH_BLOCKS_PLUGIN_ID)).toBe(false);

    const richEvent: TimelineEvent = {
      id: 'a_rich_blocks_gate',
      sequence: 20,
      type: 'text',
      timestamp: '2026-11-28T14:00:00.000Z',
      data: {
        role: 'assistant',
        text: [
          '> [!TIP]',
          '> 标准 Callout 与表格默认始终开启。',
          '',
          '| 模块 | 状态 |',
          '| --- | --- |',
          '| Callout | 默认开启 |',
          '',
          '```metrics',
          '线上版本: v0.3.31 | +6 路合入',
          '```',
          '',
          '```steps',
          '[x] 基线检查 | 已完成',
          '[~] 灰度观察 | 进行中',
          '```'
        ].join('\n')
      }
    } as TimelineEvent;

    // 1. 默认关闭态：Callout 与紧凑表格照常富文本渲染，metrics / steps 保持原始清晰代码块
    const offHtml = renderToStaticMarkup(
      createElement(TooltipProvider, null, createElement(TimelineItem, {
        event: richEvent,
        final: true,
        replay: true,
        sessionId: 'ses_rich_gate',
        enabledOutputPluginIds: defaultEnabledIds
      }))
    );
    expect(offHtml).toContain('data-callout="tip"');
    expect(offHtml).toContain('data-testid="rich-table"');
    expect(offHtml).not.toContain('data-testid="rich-metrics"');
    expect(offHtml).not.toContain('data-testid="rich-steps"');
    expect(offHtml).toContain('code-renderer');

    // 2. 会话开启 builtin:rich-blocks 后：metrics / steps 即刻渲染为无框 KPI 条与步进时间轴
    const onIds = resolveSessionEnabledOutputPluginIds(builtinCatalog, undefined, {
      [BUILTIN_RICH_BLOCKS_PLUGIN_ID]: true
    });
    expect(onIds.has(BUILTIN_RICH_BLOCKS_PLUGIN_ID)).toBe(true);
    const onHtml = renderToStaticMarkup(
      createElement(TooltipProvider, null, createElement(TimelineItem, {
        event: richEvent,
        final: true,
        replay: true,
        sessionId: 'ses_rich_gate',
        enabledOutputPluginIds: onIds
      }))
    );
    expect(onHtml).toContain('data-callout="tip"');
    expect(onHtml).toContain('data-testid="rich-table"');
    expect(onHtml).toContain('data-testid="rich-metrics"');
    expect(onHtml).toContain('data-testid="rich-steps"');
    expect(onHtml).not.toContain('code-renderer');

    // 注入标签识别
    expect(detectInjectionTags('[AgentDock 富文本排版块指引]\n...')).toContain('富文本排版块');
  });

  it('positions the output plugins pill in Composer top-bar left across all four top-bar combinations without duplicating it in the bottom bar', () => {
    const baseProps = {
      sessionId: 'ses_top_left_plugins',
      state: 'idle',
      value: '',
      references: [],
      sending: false,
      mode: 'queue' as const,
      queuedTasks: [],
      skills: [],
      models: [{ id: 'gpt-5', name: 'GPT-5' }],
      reasoningEfforts: [{ id: 'medium', name: 'Medium' }],
      currentModel: 'gpt-5',
      currentReasoningEffort: 'medium',
      advertisedCommands: [],
      modelReadiness: { kind: 'ready' as const },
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

    const samplePlugins = [
      {
        id: BUILTIN_ASK_USER_QUESTION_PLUGIN_ID,
        name: '询问卡片',
        description: '选项卡片',
        icon: 'message-circle-question',
        tagName: 'agentdock-ask-user-question',
        builtin: true,
        enabled: true,
        globalEnabled: true,
        override: null
      },
      {
        id: BUILTIN_CONFIRM_ACTION_PLUGIN_ID,
        name: '确认操作卡片',
        description: '高风险操作确认',
        icon: 'shield-alert',
        tagName: 'agentdock-confirm-action',
        builtin: true,
        enabled: true,
        globalEnabled: false,
        override: true
      }
    ];

    const renderWithLocale = (locale: 'zh-CN' | 'en-US', overrides: Partial<Parameters<typeof Composer>[0]>) => {
      setLocalePreference(locale);
      try {
        return renderToStaticMarkup(
          createElement(
            I18nProvider,
            { locale },
            createElement(TooltipProvider, null, createElement(Composer, { ...baseProps, ...overrides }))
          )
        );
      } finally {
        setLocalePreference('zh-CN');
      }
    };

    // 1. Both plugins + engine (draft mode, zh-CN & en-US): left plugin pill & right engine pill in top-bar, absent from bottom-bar
    const draftBothZh = renderWithLocale('zh-CN', {
      draft: true,
      engine: 'acpx',
      onEngineChange: () => undefined,
      outputPlugins: samplePlugins,
      onSetOutputPlugin: () => undefined
    });
    const topBarIdx = draftBothZh.indexOf('data-testid="composer-top-bar"');
    const pluginsIdx = draftBothZh.indexOf('data-testid="composer-output-plugins-trigger"');
    const engineIdx = draftBothZh.indexOf('data-testid="composer-engine-trigger"');
    const editorIdx = draftBothZh.indexOf('class="composer-editor"');
    const bottomBarIdx = draftBothZh.indexOf('data-testid="composer-bottom-bar"');
    expect(topBarIdx).toBeGreaterThan(-1);
    expect(pluginsIdx).toBeGreaterThan(topBarIdx);
    expect(engineIdx).toBeGreaterThan(pluginsIdx);
    expect(editorIdx).toBeGreaterThan(engineIdx);
    expect(bottomBarIdx).toBeGreaterThan(editorIdx);
    expect(draftBothZh.slice(bottomBarIdx)).not.toContain('composer-output-plugins-trigger');
    expect(draftBothZh).toContain('data-has-top-bar="true"');
    expect(draftBothZh).toContain('data-testid="composer-output-plugins-count"');
    expect(draftBothZh).toContain('>插件<');
    expect(draftBothZh).toContain('bg-sky-500');
    // Both corner pills share the compact h-6 rounded-full capsule geometry
    expect(draftBothZh.slice(pluginsIdx, engineIdx)).toContain('h-6');
    expect(draftBothZh.slice(pluginsIdx, engineIdx)).toContain('rounded-full');
    expect(draftBothZh.slice(engineIdx, editorIdx)).toContain('h-6');
    expect(draftBothZh.slice(engineIdx, editorIdx)).toContain('rounded-full');

    const draftBothEn = renderWithLocale('en-US', {
      draft: true,
      engine: 'acpx',
      onEngineChange: () => undefined,
      outputPlugins: samplePlugins,
      onSetOutputPlugin: () => undefined
    });
    expect(draftBothEn).toContain('>Plugins<');
    expect(/[\u3400-\u9fff]/.test(draftBothEn)).toBe(false);

    // 2. Both plugins + locked engine badge (active session mode)
    const sessionBoth = renderWithLocale('zh-CN', {
      draft: false,
      engine: 'herder',
      engineTranscriptSource: 'claude-jsonl',
      outputPlugins: samplePlugins,
      onSetOutputPlugin: () => undefined
    });
    expect(sessionBoth.indexOf('data-testid="composer-top-bar"')).toBeLessThan(sessionBoth.indexOf('data-testid="composer-output-plugins-trigger"'));
    expect(sessionBoth.indexOf('data-testid="composer-output-plugins-trigger"')).toBeLessThan(sessionBoth.indexOf('data-testid="session-engine-badge"'));
    expect(sessionBoth.slice(sessionBoth.indexOf('data-testid="composer-bottom-bar"'))).not.toContain('composer-output-plugins-trigger');

    // 3. Plugins only (companion lockedTarget draft without engine selector)
    const pluginsOnly = renderWithLocale('zh-CN', {
      draft: true,
      lockedTarget: createElement('span', null, '团子 · 主会话'),
      outputPlugins: samplePlugins.map(item => ({ ...item, enabled: false, override: null })),
      onSetOutputPlugin: () => undefined
    });
    expect(pluginsOnly).toContain('data-testid="composer-top-bar"');
    expect(pluginsOnly).toContain('data-testid="composer-output-plugins-trigger"');
    expect(pluginsOnly).toContain('data-state="off"');
    expect(pluginsOnly).not.toContain('data-testid="composer-output-plugins-count"');
    expect(pluginsOnly).not.toContain('data-testid="composer-engine-trigger"');
    expect(pluginsOnly).not.toContain('data-testid="session-engine-badge"');
    expect(pluginsOnly).toContain('data-has-top-bar="true"');
    expect(pluginsOnly.slice(pluginsOnly.indexOf('data-testid="composer-bottom-bar"'))).not.toContain('composer-output-plugins-trigger');

    // 4. Engine only (no plugins) keeps right-aligned engine via ml-auto
    const engineOnly = renderWithLocale('zh-CN', {
      draft: true,
      engine: 'acpx',
      onEngineChange: () => undefined
    });
    expect(engineOnly).toContain('data-testid="composer-top-bar"');
    expect(engineOnly).not.toContain('data-testid="composer-output-plugins-trigger"');
    expect(engineOnly).toContain('data-testid="composer-engine-trigger"');
    expect(engineOnly.slice(engineOnly.indexOf('data-testid="composer-top-bar"'), engineOnly.indexOf('class="composer-editor"'))).toContain('ml-auto');

    // 5. Neither plugins nor engine: no empty top-bar row rendered
    const neither = renderWithLocale('zh-CN', {
      draft: true,
      lockedTarget: createElement('span', null, '团子 · 主会话')
    });
    expect(neither).not.toContain('data-testid="composer-top-bar"');
    expect(neither).not.toContain('data-has-top-bar="true"');

    // 6. Quote / attachment banner below top-bar preserves normal editor padding
    const withQuote = renderWithLocale('zh-CN', {
      draft: false,
      engine: 'acpx',
      quotedText: '引用上下文内容',
      onClearQuote: () => undefined,
      outputPlugins: samplePlugins,
      onSetOutputPlugin: () => undefined
    });
    expect(withQuote.indexOf('data-testid="composer-top-bar"')).toBeLessThan(withQuote.indexOf('data-testid="composer-quote-bar"'));
    expect(withQuote.indexOf('data-testid="composer-quote-bar"')).toBeLessThan(withQuote.indexOf('class="composer-editor"'));
    expect(withQuote).not.toContain('data-has-top-bar="true"');

    // 7. Source guard: left-aligned plugins popover + viewport-safe placement
    const here = dirname(fileURLToPath(import.meta.url));
    const composerSource = readFileSync(join(here, '..', 'Composer.tsx'), 'utf8');
    expect(composerSource).toContain("panel === 'plugins' ? 'left-0 sm:left-1 sm:w-[min(440px,100%)]'");
    expect(composerSource).toContain('resolveTopLeftPopoverPlacement');
    expect(composerSource).toContain("isPluginsDown ? 'bottom-start' : 'top-start'");
  });
});
