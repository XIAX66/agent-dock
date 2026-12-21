import {
  buildGenUiDisabledNotice,
  buildGenUiL1Prompt,
  buildGenUiLarkUnsupportedNotice,
  GENUI_PROTOCOL_EXAMPLE
} from '../genui/prompt.js';
import {
  BUILTIN_GEN_UI_PLUGIN_ID,
  type OutputPluginDefinition
} from './types.js';

export const GEN_UI_TAG_NAME = 'agentdock-gen-ui';

/**
 * 内置插件 #4：`builtin:gen-ui`（生成式交互视图：OpenUI Lang / A2UI v1.0）。
 *
 * - 全局默认关闭（`defaultEnabled: false`）：关闭时不注入任何提示词（0 Token 开销），Web 端 0 KB 加载且保留原始代码块；
 * - 通道边界：仅支持 Web / 桌面端交互渲染，**飞书通道不支持**（`capabilities.lark: false`，`supportedChannels: ['web', 'desktop']`，`unsupportedChannels: ['lark']`）；
 * - 开启后按需注入精简 L1 索引提示词（~140 Token，支持上下文压缩后自动重注），L2 完整 22 组件速查通过 `agent-dock genui guide` 按需获取；
 * - 飞书通道/飞书触发轮次不注入 GenUI 语法提示；若跨端/历史回复含 GenUI 块同步到飞书，通过 `degradeGenUiBlocksInMarkdown` 优雅降级为文本摘要并附带明确说明；
 * - 高风险操作确认与多选拍板继续独占 `builtin:confirm-action` / `builtin:ask-user-question` 与 DecisionInbox。
 */
export const genUiOutputPlugin: OutputPluginDefinition<never, never> = {
  id: BUILTIN_GEN_UI_PLUGIN_ID,
  name: '生成式交互视图（GenUI · OpenUI / A2UI）',
  description: '默认关闭（0 Token、0 KB 加载），仅支持 Web / 桌面端，飞书通道不支持；开启后按需注入极简索引，将 ```openui 与 ```a2ui 围栏块流式渲染为本地可交互对比视图、滑块估算器与按需懒加载 ECharts 图表，支持明文跟进按钮；同步到飞书的内容将自动降级为纯文本摘要。',
  icon: 'sparkles',
  tagName: GEN_UI_TAG_NAME,
  syntaxKind: 'markdown-blocks',
  defaultEnabled: false,
  version: '1.0.0',
  builtin: true,
  source: 'builtin',
  capabilities: {
    web: true,
    lark: false,
    interactive: false,
    streamingPlaceholder: false
  },
  supportedChannels: ['web', 'desktop'],
  unsupportedChannels: ['lark'],
  protocolExample: GENUI_PROTOCOL_EXAMPLE,
  promptInstruction: buildGenUiL1Prompt,
  disabledNotice: buildGenUiDisabledNotice,
  channelUnsupportedNotice: channel => (channel === 'lark' ? buildGenUiLarkUnsupportedNotice() : undefined),
  parseOutput: () => null,
  splitStreaming: text => ({ kind: 'none', proseText: text ?? '' }),
  getInstanceId: () => 'gen-ui'
};
