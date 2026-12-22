import { createHash } from 'node:crypto';
import { basename, dirname } from 'node:path';
import type { ProjectRecord } from '@agent-dock/agent-dock-shared';
import type { ProjectSummaryBoardResponse } from '../project-summary/service.js';
import type { StoredLarkConfig } from './config.js';
import {
  LarkProjectAmbiguousError,
  LarkProjectNameConflictError,
  resolveProjectRootDir,
  type LarkChatProjectBinding,
  type LarkProjectBindingService,
  type ProjectNameConflictDetails
} from './project-binding.js';

export type LarkProjectCommand =
  | { kind: 'status' }
  | { kind: 'list' }
  | { kind: 'unbind' }
  | { kind: 'help' }
  | { kind: 'summary'; refresh: boolean }
  | { kind: 'bind'; target: string; agentId?: string }
  | { kind: 'new'; name: string; agentId?: string; description?: string };

export const LARK_PROJECT_CARD_ACTIONS = [
  'project_bind',
  'project_bind_select',
  'project_create_and_bind',
  'project_filter',
  'project_manage',
  'project_unbind',
  'project_summary',
  'project_summary_refresh'
] as const;

export type LarkProjectCardAction = (typeof LARK_PROJECT_CARD_ACTIONS)[number];

export function isLarkProjectCardAction(action: string): action is LarkProjectCardAction {
  return (LARK_PROJECT_CARD_ACTIONS as readonly string[]).includes(action);
}

/** 是否为会修改群/私聊绑定关系的命令（仅允许机器人创建者本人操作）。 */
export function isLarkProjectMutationCommand(command: LarkProjectCommand): boolean {
  return command.kind === 'bind' || command.kind === 'new' || command.kind === 'unbind';
}

/** 是否为仅允许机器人创建者本人操作的卡片按钮（含打开仅本人可见管理面板、搜索、切换、新建、解绑）。 */
export function isLarkProjectMutationCardAction(action: LarkProjectCardAction): boolean {
  return action === 'project_bind'
    || action === 'project_bind_select'
    || action === 'project_create_and_bind'
    || action === 'project_filter'
    || action === 'project_manage'
    || action === 'project_unbind';
}

/** 生成飞书 select_static 选项短键（16 位哈希，避免长路径触发飞书 Schema 2.0 value 长度限制）。 */
export function projectOptionKey(cwd: string): string {
  return `p_${createHash('sha256').update(cwd).digest('hex').slice(0, 16)}`;
}

export function findProjectByOptionKey(projects: readonly ProjectRecord[], key: string): ProjectRecord | undefined {
  const clean = key.trim();
  if (!clean) return undefined;
  return projects.find(project => projectOptionKey(project.cwd) === clean || project.cwd === clean);
}

/** 当项目列表中存在重名项目时，自动附带上一级目录名区分（如 `a/app` vs `b/app`）。 */
export function formatProjectDisplayLabel(
  project: Pick<ProjectRecord, 'name' | 'cwd'>,
  allProjects: readonly Pick<ProjectRecord, 'name' | 'cwd'>[],
  maxLen = 22
): string {
  const lower = project.name.toLowerCase();
  const duplicateCount = allProjects.filter(item => item.name.toLowerCase() === lower).length;
  let label = project.name;
  if (duplicateCount > 1) {
    const parent = basename(dirname(project.cwd));
    if (parent && parent !== '.' && parent !== '/') {
      label = `${parent}/${project.name}`;
    }
  }
  return label.length > maxLen ? `${label.slice(0, maxLen - 1)}…` : label;
}

function extractFlag(text: string, flag: string): { value?: string; rest: string } {
  const quoted = new RegExp(`(?:^|\\s)--${flag}\\s+(?:"([^"]+)"|'([^']+)')`, 'i');
  const quotedMatch = quoted.exec(text);
  if (quotedMatch) {
    const value = (quotedMatch[1] ?? quotedMatch[2] ?? '').trim();
    const rest = `${text.slice(0, quotedMatch.index)} ${text.slice(quotedMatch.index + quotedMatch[0].length)}`.trim();
    return { value, rest };
  }
  const bare = new RegExp(`(?:^|\\s)--${flag}\\s+(\\S+)`, 'i');
  const bareMatch = bare.exec(text);
  if (bareMatch) {
    const value = (bareMatch[1] ?? '').trim();
    const rest = `${text.slice(0, bareMatch.index)} ${text.slice(bareMatch.index + bareMatch[0].length)}`.trim();
    return { value, rest };
  }
  return { rest: text };
}

/**
 * 解析飞书 `/project` 系列命令。
 * 仅在消息以 `/project` 开头时触发，绝不误拦截普通对话。
 */
export function parseLarkProjectCommand(rawText: string | undefined): LarkProjectCommand | undefined {
  const trimmed = (rawText ?? '').trim();
  if (!trimmed) return undefined;
  const match = /^\/project(?:\s+([\s\S]+))?$/i.exec(trimmed);
  if (!match) return undefined;
  const argText = (match[1] ?? '').trim();
  if (!argText) return { kind: 'status' };

  const spaceIdx = argText.search(/\s/);
  const sub = (spaceIdx === -1 ? argText : argText.slice(0, spaceIdx)).toLowerCase();
  const tail = spaceIdx === -1 ? '' : argText.slice(spaceIdx + 1).trim();

  if (sub === 'status' || sub === 'info') return { kind: 'status' };
  if (sub === 'list' || sub === 'ls') return { kind: 'list' };
  if (sub === 'unbind' || sub === 'clear' || sub === 'reset') return { kind: 'unbind' };
  if (sub === 'help' || sub === '?') return { kind: 'help' };
  if (sub === 'summary' || sub === 'board') {
    const refresh = /(?:^|\s)(?:--refresh|-r|refresh)(?:\s|$)/i.test(tail);
    return { kind: 'summary', refresh };
  }
  if (sub === 'bind') {
    const { value: agentId, rest } = extractFlag(tail, 'agent');
    const target = rest.replace(/^["']|["']$/g, '').trim();
    if (!target) return { kind: 'list' };
    return { kind: 'bind', target, ...(agentId ? { agentId } : {}) };
  }
  if (sub === 'new' || sub === 'create') {
    const { value: agentId, rest: afterAgent } = extractFlag(tail, 'agent');
    const { value: description, rest } = extractFlag(afterAgent, 'desc');
    const name = rest.replace(/^["']|["']$/g, '').trim();
    if (!name) return { kind: 'help' };
    return { kind: 'new', name, ...(agentId ? { agentId } : {}), ...(description ? { description } : {}) };
  }
  // 快捷写法：`/project <项目名>` 等价于 `/project bind <项目名>`
  const { value: agentId, rest } = extractFlag(argText, 'agent');
  const target = rest.replace(/^["']|["']$/g, '').trim();
  if (!target) return { kind: 'status' };
  return { kind: 'bind', target, ...(agentId ? { agentId } : {}) };
}

function buildRawProjectCard(input: {
  title: string;
  template: 'blue' | 'green' | 'turquoise' | 'orange' | 'red' | 'indigo';
  markdown: string;
  buttons?: Array<{ label: string; type?: 'primary' | 'default' | 'danger'; value: Record<string, unknown> }>;
  note?: string;
  ephemeral?: boolean;
}): Record<string, unknown> {
  const elements: Array<Record<string, unknown>> = [
    { tag: 'markdown', content: input.markdown }
  ];
  if (input.buttons?.length) {
    elements.push({
      tag: 'column_set',
      flex_mode: 'flow',
      horizontal_spacing: '8px',
      columns: input.buttons.slice(0, 8).map(button => ({
        tag: 'column',
        width: 'auto',
        elements: [{
          tag: 'button',
          text: { tag: 'plain_text', content: button.label },
          type: button.type ?? 'default',
          size: 'small',
          value: button.value
        }]
      }))
    });
  }
  if (input.note) {
    elements.push({
      tag: 'markdown',
      content: `<font color="grey">${input.note}</font>`
    });
  }
  return {
    schema: '2.0',
    config: { wide_screen_mode: true, ...(!input.ephemeral ? { update_multi: true } : {}) },
    header: {
      template: input.template,
      title: { tag: 'plain_text', content: input.title }
    },
    body: { elements }
  };
}

export function buildProjectHelpCard(config: StoredLarkConfig): Record<string, unknown> {
  const rootDir = resolveProjectRootDir(config);
  const lines = [
    '**群聊 / 私聊项目绑定命令速查**',
    '- `/project` — 查看当前绑定状态',
    '- `/project list` — 列出所有已登记项目（仅机器人创建者私聊可用，群聊中不暴露本地项目列表）',
    '- `/project bind <项目名或路径>` — 绑定已有项目；若项目名不存在则自动新建并绑定',
    '- `/project new <项目名> [--agent claude|codex|antigravity] [--desc "目标"]` — 在受控根目录下新建项目并绑定',
    '- `/project summary [--refresh]` — 推送当前绑定项目的「项目总结看板」',
    '- `/project unbind` — 解除绑定，回退到机器人默认工作区',
    '',
    `当前自动建项目根目录：\`${rootDir}\``
  ];
  return buildRawProjectCard({
    title: '📁 项目绑定命令帮助',
    template: 'blue',
    markdown: lines.join('\n'),
    note: '权限说明：切换/绑定/新建/解绑项目仅限机器人创建者本人操作；查看状态与项目总结按机器人白名单控制。'
  });
}

export function buildProjectPickerCard(input: {
  appId: string;
  chatId: string;
  chatType: 'group' | 'p2p';
  binding?: LarkChatProjectBinding;
  projects: ProjectRecord[];
  config: StoredLarkConfig;
  notice?: string;
  /** 仅在「私聊 + 机器人创建者本人」场景允许直接展示项目搜索与下拉选择面板。 */
  showCandidateProjects?: boolean;
  filterQuery?: string;
}): Record<string, unknown> {
  if (input.chatType === 'p2p' && input.showCandidateProjects === true) {
    return buildProjectOwnerPanelCard({
      appId: input.appId,
      chatId: input.chatId,
      chatType: input.chatType,
      binding: input.binding,
      projects: input.projects,
      config: input.config,
      notice: input.notice,
      filterQuery: input.filterQuery,
      ephemeral: false
    });
  }

  const lines: string[] = [];
  if (input.notice) lines.push(input.notice, '');
  if (input.binding) {
    lines.push(
      `**当前已绑定项目**：\`${input.binding.projectName}\``,
      `- 工作目录：\`${input.binding.cwd}\``,
      `- 默认 Agent：\`${input.binding.defaultAgentId || input.config.defaultAgentId || '继承项目/机器人默认'}\``
    );
  } else {
    lines.push(
      '**当前未绑定专属项目**',
      `- 沿用机器人默认工作区：\`${input.config.workspace || '未设置'}\``
    );
  }

  const buttons: Array<{ label: string; type?: 'primary' | 'default' | 'danger'; value: Record<string, unknown> }> = [];
  if (input.binding) {
    buttons.push({
      label: '📊 查看项目总结',
      type: 'primary',
      value: { action: 'project_summary', app_id: input.appId, chat_id: input.chatId, cwd: input.binding.cwd }
    });
  }
  if (input.chatType === 'group') {
    buttons.push({
      label: '⚙️ 管理绑定',
      type: 'default',
      value: { action: 'project_manage', app_id: input.appId, chat_id: input.chatId, chat_type: input.chatType }
    });
  }

  return buildRawProjectCard({
    title: input.binding ? `📁 已绑定项目：${input.binding.projectName}` : '📁 当前会话项目状态',
    template: input.binding ? 'green' : 'blue',
    markdown: lines.join('\n'),
    buttons,
    note: input.chatType === 'group'
      ? '查看/刷新项目总结按机器人白名单控制；项目绑定与切换仅机器人创建者可见并操作。'
      : '查看/刷新项目总结按机器人白名单控制。'
  });
}

/**
 * 仅机器人创建者本人可见的项目切换与管理面板（群聊通过 ephemeral/v1/send 仅本人可见，私聊直接渲染）。
 * 包含「关键词搜索筛选输入框 + 下拉选项框（select_static）+ 绑定/解绑操作」。
 */
export function buildProjectOwnerPanelCard(input: {
  appId: string;
  chatId: string;
  chatType: 'group' | 'p2p';
  binding?: LarkChatProjectBinding;
  projects: ProjectRecord[];
  config: StoredLarkConfig;
  notice?: string;
  filterQuery?: string;
  ephemeral?: boolean;
}): Record<string, unknown> {
  const filterQuery = (input.filterQuery ?? '').trim();
  const lowerQuery = filterQuery.toLowerCase();
  const filteredProjects = lowerQuery
    ? input.projects.filter(project =>
        project.name.toLowerCase().includes(lowerQuery)
        || project.cwd.toLowerCase().includes(lowerQuery)
      )
    : input.projects;
  const boundedProjects = filteredProjects.slice(0, 50);

  const lines: string[] = [];
  if (input.ephemeral) {
    lines.push('🔒 **仅你可见**：其他群成员看不到以下项目列表、搜索框与操作按钮。', '');
  }
  if (input.notice) lines.push(input.notice, '');
  if (input.binding) {
    lines.push(
      `**当前已绑定项目**：\`${input.binding.projectName}\``,
      `- 工作目录：\`${input.binding.cwd}\``,
      `- 默认 Agent：\`${input.binding.defaultAgentId || input.config.defaultAgentId || '继承项目/机器人默认'}\``
    );
  } else {
    lines.push(
      '**当前未绑定专属项目**',
      `- 沿用机器人默认工作区：\`${input.config.workspace || '未设置'}\``,
      `- 发送 \`/project new <项目名>\` 可自动在 \`${resolveProjectRootDir(input.config)}\` 下新建项目并绑定`
    );
  }

  const elements: Array<Record<string, unknown>> = [
    { tag: 'markdown', content: lines.join('\n') }
  ];

  // 1. 搜索筛选区（仅在有项目或已输入关键词时展示；弥补飞书 select_static 原生不支持下拉内搜索）
  if (input.projects.length > 0 || filterQuery) {
    elements.push({ tag: 'hr', margin: '6px 0px 4px 0px' });
    const filterStatus = filterQuery
      ? `**切换已有项目**（搜索「\`${filterQuery}\`」命中 ${filteredProjects.length}/${input.projects.length} 个）`
      : `**切换已有项目**（共 ${input.projects.length} 个，可先按关键词筛选再从下拉框选择）`;
    elements.push({ tag: 'markdown', content: filterStatus, margin: '0px' });

    const filterFormElements: Array<Record<string, unknown>> = [
      {
        tag: 'input',
        name: 'keyword',
        width: 'fill',
        ...(filterQuery ? { default_value: filterQuery } : {}),
        placeholder: {
          tag: 'plain_text',
          content: '输入项目名或路径关键词筛选…'
        }
      },
      {
        tag: 'column_set',
        flex_mode: 'flow',
        horizontal_spacing: '8px',
        columns: [
          {
            tag: 'column',
            width: 'auto',
            elements: [{
              tag: 'button',
              name: 'project_filter_submit',
              form_action_type: 'submit',
              type: 'default',
              size: 'small',
              text: { tag: 'plain_text', content: '🔍 筛选项目' },
              behaviors: [{
                type: 'callback',
                value: {
                  action: 'project_filter',
                  app_id: input.appId,
                  chat_id: input.chatId,
                  chat_type: input.chatType,
                  ...(input.ephemeral ? { ephemeral: true } : {})
                }
              }]
            }]
          },
          ...(filterQuery ? [{
            tag: 'column',
            width: 'auto',
            elements: [{
              tag: 'button',
              name: 'project_filter_clear',
              type: 'default',
              size: 'small',
              text: { tag: 'plain_text', content: '清空筛选' },
              behaviors: [{
                type: 'callback',
                value: {
                  action: 'project_filter',
                  app_id: input.appId,
                  chat_id: input.chatId,
                  chat_type: input.chatType,
                  filter: '',
                  ...(input.ephemeral ? { ephemeral: true } : {})
                }
              }]
            }]
          }] : [])
        ]
      }
    ];
    elements.push({
      tag: 'form',
      name: 'project_filter_form',
      element_id: 'project_filter_form',
      direction: 'vertical',
      vertical_spacing: '6px',
      elements: filterFormElements
    });

    // 2. 下拉选择绑定区（select_static）
    if (boundedProjects.length > 0) {
      const options = boundedProjects.map(project => {
        const baseLabel = formatProjectDisplayLabel(project, input.projects, 36);
        const isCurrent = input.binding?.cwd === project.cwd;
        return {
          text: {
            tag: 'plain_text',
            content: isCurrent ? `${baseLabel}（当前）` : baseLabel
          },
          value: projectOptionKey(project.cwd)
        };
      });
      const currentOption = input.binding
        ? boundedProjects.find(project => project.cwd === input.binding?.cwd)
        : undefined;
      const initialOption = currentOption ? projectOptionKey(currentOption.cwd) : options[0]?.value;

      elements.push({
        tag: 'form',
        name: 'project_select_form',
        element_id: 'project_select_form',
        direction: 'vertical',
        vertical_spacing: '6px',
        elements: [
          {
            tag: 'select_static',
            name: 'project_key',
            width: 'fill',
            placeholder: {
              tag: 'plain_text',
              content: `请选择要绑定的项目（当前列表 ${boundedProjects.length} 项）`
            },
            options,
            ...(initialOption ? { initial_option: initialOption } : {}),
            required: true
          },
          {
            tag: 'button',
            name: 'project_select_submit',
            form_action_type: 'submit',
            type: 'primary',
            size: 'small',
            text: { tag: 'plain_text', content: '✅ 绑定所选项目' },
            behaviors: [{
              type: 'callback',
              value: {
                action: 'project_bind_select',
                app_id: input.appId,
                chat_id: input.chatId,
                chat_type: input.chatType,
                ...(input.ephemeral ? { ephemeral: true } : {})
              }
            }]
          }
        ]
      });
      if (filteredProjects.length > boundedProjects.length) {
        elements.push({
          tag: 'markdown',
          content: `<font color="grey">仅展示前 ${boundedProjects.length} 个匹配项，输入更精确关键词可进一步缩小范围。</font>`
        });
      }
    } else {
      elements.push({
        tag: 'markdown',
        content: `<font color="grey">未找到匹配「${filterQuery}」的已有项目，可清空筛选或发 \`/project new <名称>\` 新建。</font>`
      });
    }
  }

  // 3. 底部快捷操作（查看总结 / 解除绑定）
  const footerButtons: Array<Record<string, unknown>> = [];
  if (input.binding) {
    footerButtons.push({
      tag: 'button',
      text: { tag: 'plain_text', content: '📊 查看项目总结' },
      type: 'default',
      size: 'small',
      behaviors: [{
        type: 'callback',
        value: {
          action: 'project_summary',
          app_id: input.appId,
          chat_id: input.chatId,
          cwd: input.binding.cwd,
          ...(input.ephemeral ? { ephemeral: true } : {})
        }
      }]
    });
    footerButtons.push({
      tag: 'button',
      text: { tag: 'plain_text', content: '解除绑定' },
      type: 'danger',
      size: 'small',
      behaviors: [{
        type: 'callback',
        value: {
          action: 'project_unbind',
          app_id: input.appId,
          chat_id: input.chatId,
          chat_type: input.chatType,
          ...(input.ephemeral ? { ephemeral: true } : {})
        }
      }]
    });
  }
  if (footerButtons.length > 0) {
    elements.push({
      tag: 'column_set',
      flex_mode: 'flow',
      horizontal_spacing: '8px',
      columns: footerButtons.map(button => ({
        tag: 'column',
        width: 'auto',
        elements: [button]
      }))
    });
  }

  elements.push({
    tag: 'markdown',
    content: '<font color="grey">也可直接发送 `/project new <名称>` 在受控目录新建并绑定项目。</font>'
  });

  return {
    schema: '2.0',
    config: {
      wide_screen_mode: true,
      ...(!input.ephemeral ? { update_multi: true } : {})
    },
    header: {
      template: input.ephemeral ? 'indigo' : (input.binding ? 'green' : 'blue'),
      title: {
        tag: 'plain_text',
        content: input.ephemeral
          ? '🔒 项目绑定管理（仅你可见）'
          : (input.binding ? `📁 已绑定项目：${input.binding.projectName}` : '📁 选择或新建绑定项目')
      }
    },
    body: { elements }
  };
}

export function buildProjectAmbiguousCard(input: {
  appId: string;
  chatId: string;
  chatType: 'group' | 'p2p';
  query: string;
  matches: ProjectRecord[];
  allProjects: ProjectRecord[];
  defaultAgentId?: string;
}): Record<string, unknown> {
  const lines: string[] = [
    `找到 **${input.matches.length}** 个与 \`${input.query}\` 匹配的项目，请确认要绑定哪一个：`,
    ''
  ];
  const buttons: Array<{ label: string; type?: 'primary' | 'default' | 'danger'; value: Record<string, unknown> }> = [];
  for (const project of input.matches.slice(0, 6)) {
    const label = formatProjectDisplayLabel(project, input.allProjects, 20);
    lines.push(input.chatType === 'p2p' ? `- **${label}**：\`${project.cwd}\`` : `- **${label}**`);
    buttons.push({
      label: `绑定 ${label}`,
      type: 'default',
      value: {
        action: 'project_bind',
        app_id: input.appId,
        chat_id: input.chatId,
        chat_type: input.chatType,
        cwd: project.cwd,
        ...(input.defaultAgentId ? { default_agent_id: input.defaultAgentId } : {})
      }
    });
  }
  return buildRawProjectCard({
    title: `⚠️ 检测到同名/多个匹配项目：${input.query}`,
    template: 'orange',
    markdown: lines.join('\n'),
    buttons,
    note: '权限提示：仅机器人创建者本人可点击绑定；也可直接使用完整目录路径 `/project bind /path/to/dir`。'
  });
}

export function buildProjectConflictCard(input: {
  appId: string;
  chatId: string;
  chatType: 'group' | 'p2p';
  conflict: ProjectNameConflictDetails;
  allProjects: ProjectRecord[];
  defaultAgentId?: string;
  description?: string;
}): Record<string, unknown> {
  const { conflict } = input;
  const lines: string[] = [];
  if (conflict.dirExists) {
    lines.push(`目标目录 \`${conflict.targetPath}\` **已存在**，为避免误复用或覆盖原项目配置，已暂停自动创建。`);
  } else {
    lines.push(`已存在同名项目 \`${conflict.requestedName}\`，为避免重名混淆，已暂停自动创建。`);
  }

  if (conflict.sameNameProjects.length > 0) {
    lines.push('', '**已存在的同名/同目录项目：**');
    for (const proj of conflict.sameNameProjects.slice(0, 4)) {
      lines.push(`- **${formatProjectDisplayLabel(proj, input.allProjects, 24)}**：\`${proj.cwd}\``);
    }
  }
  if (conflict.boundChats.length > 0) {
    const otherChats = conflict.boundChats.filter(b => !(b.appId === input.appId && b.chatId === input.chatId));
    if (otherChats.length > 0) {
      if (input.chatType === 'p2p') {
        const chatLabels = otherChats.slice(0, 3).map(b => `\`${b.chatName || b.chatId}\``).join('、');
        lines.push('', `⚠️ 该目录当前已被 **${otherChats.length}** 个其他飞书会话绑定（${chatLabels}），直接复用会共享同一工作区。`);
      } else {
        lines.push('', `⚠️ 该目录当前已被 **${otherChats.length}** 个其他飞书会话绑定，直接复用会共享同一工作区。`);
      }
    } else {
      lines.push('', 'ℹ️ 当前会话已经绑定了该目录。');
    }
  }
  lines.push('', `请选择：**直接绑定已有项目**，或**自动加后缀新建 \`${conflict.suggestedName}\`**。`);

  const buttons: Array<{ label: string; type?: 'primary' | 'default' | 'danger'; value: Record<string, unknown> }> = [
    {
      label: `✨ 新建 ${conflict.suggestedName.slice(0, 18)}`,
      type: 'primary',
      value: {
        action: 'project_create_and_bind',
        app_id: input.appId,
        chat_id: input.chatId,
        chat_type: input.chatType,
        project_name: conflict.suggestedName,
        ...(input.defaultAgentId ? { default_agent_id: input.defaultAgentId } : {}),
        ...(input.description ? { description: input.description } : {})
      }
    }
  ];

  const existingTargets = new Map<string, string>();
  for (const proj of conflict.sameNameProjects.slice(0, 4)) {
    existingTargets.set(proj.cwd, formatProjectDisplayLabel(proj, input.allProjects, 16));
  }
  if (conflict.dirExists && !existingTargets.has(conflict.targetPath)) {
    existingTargets.set(conflict.targetPath, conflict.requestedName.slice(0, 16));
  }
  for (const [cwd, label] of existingTargets) {
    buttons.push({
      label: `绑定已有 ${label}`,
      type: 'default',
      value: {
        action: 'project_bind',
        app_id: input.appId,
        chat_id: input.chatId,
        chat_type: input.chatType,
        cwd,
        ...(input.defaultAgentId ? { default_agent_id: input.defaultAgentId } : {})
      }
    });
  }

  return buildRawProjectCard({
    title: `⚠️ 项目名称或目录已存在：${conflict.requestedName}`,
    template: 'orange',
    markdown: lines.join('\n'),
    buttons,
    note: '权限提示：仅机器人创建者本人可确认绑定或新建。'
  });
}

function formatCompactTokens(tokens: number): string {
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(2)}M`;
  if (tokens >= 1_000) return `${(tokens / 1_000).toFixed(1)}K`;
  return String(tokens);
}

export function buildProjectSummaryLarkCard(
  board: ProjectSummaryBoardResponse,
  context: { appId: string; chatId: string; ephemeral?: boolean }
): Record<string, unknown> {
  const { project, summary, repoPulse, stats, usage, liveAlerts } = board;
  const payload = summary.summary;
  const lines: string[] = [];

  lines.push(`**${payload.headline || `${project.name} 项目总结`}**`);
  if (project.description) lines.push(`> 目标：${project.description}`);

  const metaParts: string[] = [];
  if (payload.stage) metaParts.push(`阶段：**${payload.stage}**`);
  if (repoPulse.isGitRepo && repoPulse.branch) {
    metaParts.push(`Git：\`${repoPulse.branch}\`${repoPulse.dirtyCount > 0 ? `（${repoPulse.dirtyCount} 处未提交）` : ''}`);
  }
  metaParts.push(`会话：${stats.activeSessions} 活跃 / ${stats.completedTasks} 轮完成`);
  metaParts.push(`用量：${formatCompactTokens(usage.totalTokens)} tokens（$${usage.costUsd.toFixed(2)}）`);
  lines.push('', metaParts.join(' · '));

  if (liveAlerts.length > 0) {
    lines.push('', `**⚠️ 待处理告警（${liveAlerts.length}）**`);
    for (const alert of liveAlerts.slice(0, 4)) {
      lines.push(`- [${alert.kind === 'permission' ? '待审批' : '异常'}] **${alert.sessionTitle}**（${alert.agentId}）：${alert.detail}`);
    }
  }

  if (payload.activeWork.length > 0) {
    lines.push('', '**⚡ 进行中事项**');
    for (const item of payload.activeWork.slice(0, 4)) {
      lines.push(`- **${item.title}**（${item.agentId ?? 'Agent'} · ${item.status}）：${item.summary}`);
    }
  }

  if (payload.recentCompleted.length > 0) {
    lines.push('', '**✅ 近期已完成**');
    for (const item of payload.recentCompleted.slice(0, 4)) {
      lines.push(`- **${item.title}**：${item.outcome}`);
    }
  }

  if (payload.nextSteps.length > 0) {
    lines.push('', '**📌 建议下一步**');
    for (const step of payload.nextSteps.slice(0, 3)) {
      lines.push(`- ${step}`);
    }
  }

  const sourceTag = summary.source === 'llm'
    ? `LLM${summary.modelUsed ? ` · ${summary.modelUsed}` : ''}`
    : summary.source === 'acp'
      ? `ACP${summary.modelUsed ? ` · ${summary.modelUsed}` : ''}`
      : '实时聚合';

  return buildRawProjectCard({
    title: `📊 项目总结看板 · ${project.name}`,
    template: liveAlerts.length > 0 ? 'orange' : 'turquoise',
    markdown: lines.join('\n'),
    buttons: [
      {
        label: '🔄 刷新总结',
        type: 'primary',
        value: {
          action: 'project_summary_refresh',
          app_id: context.appId,
          chat_id: context.chatId,
          cwd: project.cwd,
          ...(context.ephemeral ? { ephemeral: true } : {})
        }
      }
    ],
    note: `目录：${project.cwd} · 来源：${sourceTag}`,
    ...(context.ephemeral ? { ephemeral: true } : {})
  });
}

export interface ExecuteLarkProjectCommandResult {
  ok: boolean;
  card: Record<string, unknown>;
  /** 群聊下仅向机器人创建者本人发送的临时管理卡片（包含搜索框与下拉项目列表）。 */
  ownerPanelCard?: Record<string, unknown>;
  /** 若为 true，且成功发出 ownerPanelCard，则无需再在群里发公开回复，进一步减少群内噪音。 */
  ephemeralOnly?: boolean;
}

export async function executeLarkProjectCommand(input: {
  command: LarkProjectCommand;
  config: StoredLarkConfig;
  chatId: string;
  chatType: 'group' | 'p2p';
  chatName?: string;
  operatorOpenId?: string;
  isProjectOwner?: boolean;
  allowArbitraryPath: boolean;
  bindings: LarkProjectBindingService;
  listProjects: () => Promise<ProjectRecord[]>;
  getLatestConfig?: () => Promise<StoredLarkConfig | undefined>;
  getProjectSummary?: (cwd: string) => Promise<ProjectSummaryBoardResponse>;
  refreshProjectSummary?: (cwd: string) => Promise<ProjectSummaryBoardResponse>;
}): Promise<ExecuteLarkProjectCommandResult> {
  const { command, config, chatId, chatType, chatName, operatorOpenId, allowArbitraryPath, bindings } = input;
  const isOwner = input.isProjectOwner === true;
  const showCandidateProjects = chatType === 'p2p' && isOwner;
  if (command.kind === 'help') {
    return { ok: true, card: buildProjectHelpCard(config) };
  }

  if (command.kind === 'status' || command.kind === 'list') {
    const needProjects = isOwner;
    const [binding, projects] = await Promise.all([
      bindings.getBinding(config.appId, chatId),
      needProjects ? input.listProjects() : Promise.resolve([])
    ]);
    if (chatType === 'group' && isOwner) {
      const ownerPanelCard = buildProjectOwnerPanelCard({
        appId: config.appId,
        chatId,
        chatType,
        binding,
        projects,
        config,
        ephemeral: true
      });
      const fallbackCard = buildProjectPickerCard({
        appId: config.appId,
        chatId,
        chatType,
        binding,
        projects: [],
        config,
        ...(command.kind === 'list' ? {
          notice: '🔒 为保护隐私，群聊公开卡片不展示本地项目列表。当前群若暂不支持「仅本人可见」临时卡片（如话题群），请私聊机器人发送 `/project list` 或前往 Web 控制台管理。'
        } : {})
      });
      return {
        ok: true,
        card: fallbackCard,
        ownerPanelCard,
        ...(command.kind === 'list' ? { ephemeralOnly: true } : {})
      };
    }
    const listPrivacyNotice = command.kind === 'list' && !showCandidateProjects
      ? (chatType === 'group'
          ? '🔒 为保护隐私，群聊中不展示本地项目列表；仅机器人创建者本人可管理项目绑定。'
          : '🔒 仅机器人创建者本人可查看本地项目列表。')
      : undefined;
    return {
      ok: true,
      card: buildProjectPickerCard({
        appId: config.appId,
        chatId,
        chatType,
        binding,
        projects: showCandidateProjects ? projects : [],
        config,
        showCandidateProjects,
        ...(listPrivacyNotice ? { notice: listPrivacyNotice } : {})
      })
    };
  }

  if (command.kind === 'unbind') {
    const removed = await bindings.unbind(config.appId, chatId);
    const projects = showCandidateProjects ? await input.listProjects() : [];
    return {
      ok: true,
      card: buildProjectPickerCard({
        appId: config.appId,
        chatId,
        chatType,
        projects,
        config,
        showCandidateProjects,
        notice: removed
          ? '✅ 已解除当前会话的项目绑定，后续消息将沿用机器人默认工作区。'
          : 'ℹ️ 当前会话本来就没有绑定专属项目。'
      })
    };
  }

  if (command.kind === 'summary') {
    const binding = await bindings.getBinding(config.appId, chatId);
    const targetCwd = binding?.cwd || config.workspace;
    if (!targetCwd) {
      return {
        ok: false,
        card: buildRawProjectCard({
          title: '📊 无法获取项目总结',
          template: 'orange',
          markdown: '当前会话尚未绑定项目，且机器人未配置默认工作区。请先发送 `/project bind <项目名>` 绑定项目。'
        })
      };
    }
    if (!input.getProjectSummary) {
      return {
        ok: false,
        card: buildRawProjectCard({
          title: '📊 项目总结服务未启用',
          template: 'orange',
          markdown: '当前实例未启用项目总结看板服务。'
        })
      };
    }
    const board = command.refresh && input.refreshProjectSummary
      ? await input.refreshProjectSummary(targetCwd)
      : await input.getProjectSummary(targetCwd);
    // 摘要生成/刷新期间当前会话可能已被解绑或切换其他项目；发卡前必须再次核验最新绑定授权，防止 TOCTOU 泄露原项目摘要。
    const latestConfig = (await input.getLatestConfig?.().catch(() => undefined)) ?? config;
    const latestBinding = await bindings.getBinding(latestConfig.appId, chatId);
    const latestAuthorizedCwd = latestBinding?.cwd || latestConfig.workspace;
    if (latestAuthorizedCwd !== targetCwd) {
      return {
        ok: false,
        card: buildRawProjectCard({
          title: '📊 项目绑定已变更',
          template: 'orange',
          markdown: '在生成项目总结期间，当前会话的项目绑定已变更或解除，已放弃展示原项目总结。请重新发送 `/project summary`。'
        })
      };
    }
    return {
      ok: true,
      card: buildProjectSummaryLarkCard(board, { appId: config.appId, chatId })
    };
  }

  if (command.kind === 'new') {
    try {
      const result = await bindings.createAndBind({
        appId: config.appId,
        chatId,
        chatType,
        ...(chatName?.trim() ? { chatName: chatName.trim() } : {}),
        projectName: command.name,
        defaultAgentId: command.agentId,
        description: command.description,
        boundByOpenId: operatorOpenId,
        botConfig: config
      });
      const projects = showCandidateProjects ? await input.listProjects() : [];
      const noticeLines = [
        result.created
          ? `✅ 已新建项目 \`${result.project.name}\` 并绑定到当前会话！`
          : `✅ 已将项目 \`${result.project.name}\` 绑定到当前会话！`
      ];
      if (result.hookNote) noticeLines.push(`🛡️ ${result.hookNote}`);
      return {
        ok: true,
        card: buildProjectPickerCard({
          appId: config.appId,
          chatId,
          chatType,
          binding: result.binding,
          projects,
          config,
          showCandidateProjects,
          notice: noticeLines.join('\n')
        })
      };
    } catch (error) {
      if (error instanceof LarkProjectNameConflictError) {
        const projects = await input.listProjects();
        const conflictCard = buildProjectConflictCard({
          appId: config.appId,
          chatId,
          chatType,
          conflict: error.conflict,
          allProjects: projects,
          defaultAgentId: command.agentId,
          description: command.description
        });
        if (chatType === 'group') {
          return {
            ok: true,
            card: buildRawProjectCard({
              title: '⚠️ 项目名称冲突',
              template: 'orange',
              markdown: [
                `目标项目名 \`${error.conflict.requestedName}\` 已存在冲突。`,
                `为保护本地项目隐私，详细候选项仅在「仅本人可见」面板中展示；若当前群不支持临时卡片，可改用 \`/project new ${error.conflict.suggestedName}\` 或前往私聊/Web 控制台处理。`
              ].join('\n\n')
            }),
            ownerPanelCard: conflictCard,
            ephemeralOnly: true
          };
        }
        return { ok: true, card: conflictCard };
      }
      throw error;
    }
  }

  // kind === 'bind'
  try {
    const result = await bindings.bindByQuery({
      appId: config.appId,
      chatId,
      chatType,
      ...(chatName?.trim() ? { chatName: chatName.trim() } : {}),
      query: command.target,
      defaultAgentId: command.agentId,
      boundByOpenId: operatorOpenId,
      allowArbitraryPath,
      botConfig: config
    });
    const projects = showCandidateProjects ? await input.listProjects() : [];
    const noticeLines = [
      result.created
        ? `✅ 未找到同名项目，已自动新建项目 \`${result.project.name}\` 并绑定到当前会话！`
        : `✅ 已将当前会话绑定到项目 \`${result.project.name}\`！`
    ];
    if (result.hookNote) noticeLines.push(`🛡️ ${result.hookNote}`);
    return {
      ok: true,
      card: buildProjectPickerCard({
        appId: config.appId,
        chatId,
        chatType,
        binding: result.binding,
        projects,
        config,
        showCandidateProjects,
        notice: noticeLines.join('\n')
      })
    };
  } catch (error) {
    if (error instanceof LarkProjectAmbiguousError) {
      const projects = await input.listProjects();
      const ambiguousCard = buildProjectAmbiguousCard({
        appId: config.appId,
        chatId,
        chatType,
        query: error.query,
        matches: error.matches,
        allProjects: projects,
        defaultAgentId: command.agentId
      });
      if (chatType === 'group') {
        return {
          ok: true,
          card: buildRawProjectCard({
            title: '🔎 匹配到多个候选项目',
            template: 'orange',
            markdown: [
              `关键词 \`${error.query}\` 匹配到多个项目。`,
              '为保护本地项目隐私，候选项目列表仅在「仅本人可见」面板中展示；若当前群不支持临时卡片，请私聊机器人执行 `/project bind` 或前往 Web 控制台绑定。'
            ].join('\n\n')
          }),
          ownerPanelCard: ambiguousCard,
          ephemeralOnly: true
        };
      }
      return { ok: true, card: ambiguousCard };
    }
    if (error instanceof LarkProjectNameConflictError) {
      const projects = await input.listProjects();
      const conflictCard = buildProjectConflictCard({
        appId: config.appId,
        chatId,
        chatType,
        conflict: error.conflict,
        allProjects: projects,
        defaultAgentId: command.agentId
      });
      if (chatType === 'group') {
        return {
          ok: true,
          card: buildRawProjectCard({
            title: '⚠️ 项目名称冲突',
            template: 'orange',
            markdown: [
              `目标项目名 \`${error.conflict.requestedName}\` 已存在冲突。`,
              `为保护本地项目隐私，详细候选项仅在「仅本人可见」面板中展示；若当前群不支持临时卡片，可改用 \`/project new ${error.conflict.suggestedName}\` 或前往私聊/Web 控制台处理。`
            ].join('\n\n')
          }),
          ownerPanelCard: conflictCard,
          ephemeralOnly: true
        };
      }
      return { ok: true, card: conflictCard };
    }
    throw error;
  }
}
