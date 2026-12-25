import type { Locale } from '@agent-dock/agent-dock-shared';
import type { AppDialogKind } from '../dialog-store';
import { getCurrentLocale, tWeb, type WebMessageKey } from '../i18n';
import type { SettingsDeepLinkTarget } from './settings-context';

export type { SettingsDeepLinkTarget };

/**
 * 左侧导航轻量分组标题（5 组纯视觉归类，不构成嵌套层级；其下 12 个分类均为平级一键直达）。
 */
export type SettingsGroupId = 'start' | 'system' | 'agents' | 'automation' | 'collaboration';

/**
 * 单层扁平一级分类（12 项）：
 * - 完整保留既有 11 个 Category ID（外观分类继续保持 `'theme-studio'`）；
 * - 顶层新增 `'overview'`（总览与体检）。
 */
export type SettingsCategoryId =
  | 'overview'
  | 'general'
  | 'theme-studio'
  | 'nodes'
  | 'models-engines'
  | 'agents'
  | 'capabilities'
  | 'automation'
  | 'schedules'
  | 'lark'
  | 'lark-avatar'
  | 'lark-regex'
  | 'notifications';

/**
 * 垂直平铺分类内的区块锚点 ID，用于搜索直达与历史二级 Tab 深链平滑滚动定位。
 */
export type SettingsSectionId =
  | 'power'
  | 'app'
  | 'appearance'
  | 'input'
  | 'tools'
  | 'llm'
  | 'engines'
  | 'side-chat'
  | 'output-plugins'
  | 'assistant'
  | 'task-recovery'
  | 'notifications-rules'
  | 'notifications-local'
  | 'notifications-lark'
  | 'notifications-extensions';

/** 兼容历史外部调用传入的旧一级分类或旧二级 Tab 标识。 */
export type LegacySettingsCategoryId = 'agent';
export type SettingsSubTab =
  | 'overview'
  | 'theme-studio'
  | 'llm'
  | 'agents'
  | 'engines'
  | 'side-chat'
  | 'output-plugins'
  | 'ask-user-question'
  | 'schedules'
  | 'assistant'
  | 'task-recovery'
  | 'bots'
  | 'regex'
  | 'avatar'
  | 'rules'
  | 'local'
  | 'lark'
  | 'extensions'
  | 'main'
  | SettingsSectionId;

export interface SettingsNavigationTarget {
  category: SettingsCategoryId;
  /** 可选：自动平滑滚动并轻高亮对应的平铺区块。 */
  section?: SettingsSectionId;
  /** 可选：目标分类内部的视图子页（如飞书机器人内的 `'reaction-trigger'`）。 */
  subTab?: string;
}

export interface SettingsCategoryMeta {
  id: SettingsCategoryId;
  group: SettingsGroupId;
  label: string;
  mobileLabel: string;
  description: string;
}

export interface SettingsGroupMeta {
  id: SettingsGroupId;
  label: string;
  categories: readonly SettingsCategoryMeta[];
}

interface RawSettingsGroupMeta {
  id: SettingsGroupId;
  labelKey: WebMessageKey;
}

interface RawSettingsCategoryMeta {
  id: SettingsCategoryId;
  group: SettingsGroupId;
  labelKey: WebMessageKey;
  mobileLabelKey: WebMessageKey;
  descriptionKey: WebMessageKey;
}

const RAW_SETTINGS_GROUPS: readonly RawSettingsGroupMeta[] = [
  { id: 'start', labelKey: 'settings.group.start' },
  { id: 'system', labelKey: 'settings.group.system' },
  { id: 'agents', labelKey: 'settings.group.agents' },
  { id: 'automation', labelKey: 'settings.group.automation' },
  { id: 'collaboration', labelKey: 'settings.group.collaboration' }
];

const RAW_SETTINGS_CATEGORIES: readonly RawSettingsCategoryMeta[] = [
  {
    id: 'overview',
    group: 'start',
    labelKey: 'settings.cat.overview.label',
    mobileLabelKey: 'settings.cat.overview.mobile',
    descriptionKey: 'settings.cat.overview.desc'
  },
  {
    id: 'general',
    group: 'system',
    labelKey: 'settings.cat.general.label',
    mobileLabelKey: 'settings.cat.general.mobile',
    descriptionKey: 'settings.cat.general.desc'
  },
  {
    id: 'theme-studio',
    group: 'system',
    labelKey: 'settings.cat.theme-studio.label',
    mobileLabelKey: 'settings.cat.theme-studio.mobile',
    descriptionKey: 'settings.cat.theme-studio.desc'
  },
  {
    id: 'nodes',
    group: 'system',
    labelKey: 'settings.cat.nodes.label',
    mobileLabelKey: 'settings.cat.nodes.mobile',
    descriptionKey: 'settings.cat.nodes.desc'
  },
  {
    id: 'models-engines',
    group: 'agents',
    labelKey: 'settings.cat.models-engines.label',
    mobileLabelKey: 'settings.cat.models-engines.mobile',
    descriptionKey: 'settings.cat.models-engines.desc'
  },
  {
    id: 'agents',
    group: 'agents',
    labelKey: 'settings.cat.agents.label',
    mobileLabelKey: 'settings.cat.agents.mobile',
    descriptionKey: 'settings.cat.agents.desc'
  },
  {
    id: 'capabilities',
    group: 'agents',
    labelKey: 'settings.cat.capabilities.label',
    mobileLabelKey: 'settings.cat.capabilities.mobile',
    descriptionKey: 'settings.cat.capabilities.desc'
  },
  {
    id: 'automation',
    group: 'automation',
    labelKey: 'settings.cat.automation.label',
    mobileLabelKey: 'settings.cat.automation.mobile',
    descriptionKey: 'settings.cat.automation.desc'
  },
  {
    id: 'schedules',
    group: 'automation',
    labelKey: 'settings.cat.schedules.label',
    mobileLabelKey: 'settings.cat.schedules.mobile',
    descriptionKey: 'settings.cat.schedules.desc'
  },
  {
    id: 'lark',
    group: 'collaboration',
    labelKey: 'settings.cat.lark.label',
    mobileLabelKey: 'settings.cat.lark.mobile',
    descriptionKey: 'settings.cat.lark.desc'
  },
  {
    id: 'lark-avatar',
    group: 'collaboration',
    labelKey: 'settings.cat.lark-avatar.label',
    mobileLabelKey: 'settings.cat.lark-avatar.mobile',
    descriptionKey: 'settings.cat.lark-avatar.desc'
  },
  {
    id: 'lark-regex',
    group: 'collaboration',
    labelKey: 'settings.cat.lark-regex.label',
    mobileLabelKey: 'settings.cat.lark-regex.mobile',
    descriptionKey: 'settings.cat.lark-regex.desc'
  },
  {
    id: 'notifications',
    group: 'collaboration',
    labelKey: 'settings.cat.notifications.label',
    mobileLabelKey: 'settings.cat.notifications.mobile',
    descriptionKey: 'settings.cat.notifications.desc'
  }
];

export function getSettingsCategories(locale: Locale = getCurrentLocale()): readonly SettingsCategoryMeta[] {
  return RAW_SETTINGS_CATEGORIES.map(cat => ({
    id: cat.id,
    group: cat.group,
    label: tWeb(cat.labelKey, undefined, locale),
    mobileLabel: tWeb(cat.mobileLabelKey, undefined, locale),
    description: tWeb(cat.descriptionKey, undefined, locale)
  }));
}

export function getSettingsGroups(locale: Locale = getCurrentLocale()): readonly SettingsGroupMeta[] {
  const categories = getSettingsCategories(locale);
  return RAW_SETTINGS_GROUPS.map(group => ({
    id: group.id,
    label: tWeb(group.labelKey, undefined, locale),
    categories: categories.filter(cat => cat.group === group.id)
  }));
}

export function getSettingsCategoryMap(locale: Locale = getCurrentLocale()): Readonly<Record<SettingsCategoryId, SettingsCategoryMeta>> {
  return Object.fromEntries(
    getSettingsCategories(locale).map(cat => [cat.id, cat])
  ) as Readonly<Record<SettingsCategoryId, SettingsCategoryMeta>>;
}

/** Default zh-CN category list (backward compatibility for static callers & tests). */
export const SETTINGS_CATEGORIES: readonly SettingsCategoryMeta[] = getSettingsCategories('zh-CN');

export const SETTINGS_CATEGORY_MAP: Readonly<Record<SettingsCategoryId, SettingsCategoryMeta>> = getSettingsCategoryMap('zh-CN');

export type SettingsQuickActionId = 'usage' | 'archived' | 'import' | 'share';
export type SettingsSearchItemKind = 'category' | 'section' | 'field' | 'action' | 'preset';

export interface SettingsSearchItem {
  id: string;
  kind: SettingsSearchItemKind;
  title: string;
  description: string;
  category: SettingsCategoryId;
  section?: SettingsSectionId;
  fieldAnchor?: string;
  subTab?: string;
  step?: 1 | 2;
  expandAdvancedGroup?: string;
  inAdvanced?: boolean;
  breadcrumb: string;
  breadcrumbBi: readonly [string, string];
  keywords: readonly string[];
  quickAction?: SettingsQuickActionId;
  requiresPwaVisible?: boolean;
}

interface RawSettingsSearchItem {
  id: string;
  kind: SettingsSearchItemKind;
  titleKey?: WebMessageKey;
  descriptionKey?: WebMessageKey;
  titleBi?: readonly [string, string];
  descriptionBi?: readonly [string, string];
  breadcrumbBi: readonly [string, string];
  category: SettingsCategoryId;
  section?: SettingsSectionId;
  fieldAnchor?: string;
  subTab?: string;
  step?: 1 | 2;
  expandAdvancedGroup?: string;
  inAdvanced?: boolean;
  keywords: readonly string[];
  quickAction?: SettingsQuickActionId;
  requiresPwaVisible?: boolean;
}

const RAW_SETTINGS_SEARCH_ITEMS: readonly RawSettingsSearchItem[] = [
  // ==================== 0. 总览与体检（Overview / Quick Start） ====================
  {
    id: 'overview-health',
    kind: 'category',
    titleKey: 'settings.search.overview.title',
    descriptionKey: 'settings.search.overview.desc',
    breadcrumbBi: ['开始 › 总览与体检', 'Get Started › Overview & Health'],
    category: 'overview',
    fieldAnchor: 'overview-health-card',
    keywords: ['总览', '体检', '诊断', '依赖', '排查', '健康', '快速开始', '新手', '向导', 'zonglan', 'tijian', 'zhenduan', 'yilai', 'zl', 'tj', 'overview', 'health', 'check', 'diagnostics', 'prerequisites', 'quickstart']
  },
  {
    id: 'nodes-federation',
    kind: 'category',
    titleBi: ['节点互联（正向直连 / 反向 WSS 隧道 / 跨节点派活）', 'Multi-Node Federation (Direct & Reverse WSS Tunnel)'],
    descriptionBi: ['聚合管理多台 Mac / Windows / NAS / Linux 服务器，在单一控制面板查看、新建与跨节点派活', 'Manage multiple Mac, Windows, NAS, or Linux servers from one control panel with reverse tunnels or direct links'],
    breadcrumbBi: ['基础设置 › 节点互联', 'Basics › Nodes'],
    category: 'nodes',
    fieldAnchor: 'nodes-list',
    keywords: ['节点', '互联', '多节点', '服务器', '隧道', '反向隧道', '直连', '配对', '跨节点', '远端', '内网', 'nas', '双向', '入站', '控制端', '互连', 'jiedian', 'hulian', 'suidao', 'fuwuqi', 'duojiedian', 'peidui', 'shuangxiang', 'ruzhan', 'kongzhiduan', 'jd', 'hl', 'sd', 'sx', 'node', 'nodes', 'remote', 'tunnel', 'federation', 'direct', 'pair', 'spoke', 'hub', 'cluster', 'multi-node', 'bidirectional', 'mutual', 'inbound']
  },
  {
    id: 'nodes-add-entry',
    kind: 'section',
    titleBi: ['接入新节点（生成配对命令 / 添加直连服务器）', 'Add Node (Reverse Tunnel Pairing / Direct Server)'],
    descriptionBi: ['生成一次性反向隧道配对码，或使用独立节点密钥（adn_*）直连公网/局域网服务器', 'Generate a one-time reverse tunnel join command or add a directly reachable server with a dedicated node token'],
    breadcrumbBi: ['节点互联 › 接入新节点', 'Nodes › Add a Node'],
    category: 'nodes',
    fieldAnchor: 'nodes-add',
    keywords: ['接入节点', '配对码', '加入', '反向隧道', '直连服务器', 'node join', 'node pair', 'tunnel', 'direct', 'pair', 'token', 'remote']
  },
  {
    id: 'nodes-credentials-outbound',
    kind: 'field',
    titleBi: ['本机直连密钥与 Spoke 连出隧道', 'Local Access Tokens & Outbound Hub Tunnels'],
    descriptionBi: ['签发或吊销供其他控制台直连本机的独立密钥（adn_*），或在 UI 中主动连出到远端 Hub', 'Issue/revoke dedicated adn_* access tokens for this host or connect outbound as a Spoke to a remote Hub'],
    breadcrumbBi: ['节点互联 › 本机凭证与连出隧道', 'Nodes › Local Credentials & Outbound Tunnels'],
    category: 'nodes',
    fieldAnchor: 'nodes-credentials-outbound',
    expandAdvancedGroup: 'nodes-credentials-outbound',
    inAdvanced: true,
    keywords: ['直连密钥', '节点密钥', '吊销', '连出', 'spoke', 'hub', 'adn', 'adp', 'access token', 'revoke', 'outbound', 'credentials']
  },
  {
    id: 'overview-presets',
    kind: 'preset',
    titleBi: ['一键场景预设（主会话收口 / 群聊静默 / 分身终稿 / 专注免打扰）', 'One-Click Scenario Presets (Unified / Quiet / Avatar / Focus)'],
    descriptionBi: ['预览字段变更 Diff 后一键应用，随时无损撤销还原到应用前配置', 'Preview exact field diffs before applying, with one-click lossless undo'],
    breadcrumbBi: ['总览与体检 › 场景预设', 'Overview & Health › Scenario Presets'],
    category: 'overview',
    fieldAnchor: 'overview-presets-section',
    keywords: ['场景预设', '一键配置', '预设', '模板', '回滚', '撤销', 'yushe', 'changjing', 'huigun', 'ys', 'preset', 'presets', 'rollback', 'undo']
  },
  {
    id: 'preset-unified-main',
    kind: 'preset',
    titleBi: ['场景预设：主会话统一收口', 'Preset: Unified Main Session'],
    descriptionBi: ['飞书分身与表情触发汇入主会话、仅发终稿，搭配自动崩溃恢复与精简通知', 'Route Lark Avatar & emoji triggers to Main Session with final-only replies & auto-recovery'],
    breadcrumbBi: ['总览与体检 › 场景预设', 'Overview & Health › Presets'],
    category: 'overview',
    fieldAnchor: 'preset-card-unified-main',
    keywords: ['主会话统一收口', '统一收口', '收口预设', 'shoukou', 'unified', 'main preset']
  },
  {
    id: 'preset-quiet-group',
    kind: 'preset',
    titleBi: ['场景预设：群聊静默助手', 'Preset: Quiet Group Assistant'],
    descriptionBi: ['关闭飞书进度卡/排队卡刷屏，开启静默终稿、按群共享会话与防打扰节流', 'Silence progress/queue cards, enable quiet final replies, shared group sessions & anti-spam'],
    breadcrumbBi: ['总览与体检 › 场景预设', 'Overview & Health › Presets'],
    category: 'overview',
    fieldAnchor: 'preset-card-quiet-group',
    keywords: ['群聊静默助手', '不刷屏', '静默助手', 'qunliaojingmo', 'quiet group', 'no spam']
  },
  {
    id: 'preset-personal-avatar',
    kind: 'preset',
    titleBi: ['场景预设：个人飞书分身（仅发终稿）', 'Preset: Personal Lark Avatar (Final Only)'],
    descriptionBi: ['个人飞书独立会话 + 锚点记忆 + OK 表情触发自动回复终稿，关闭冗余随机回执', 'Isolated avatar chat, anchor memory, OK emoji triggers with final reply & no duplicate receipts'],
    breadcrumbBi: ['总览与体检 › 场景预设', 'Overview & Health › Presets'],
    category: 'overview',
    fieldAnchor: 'preset-card-personal-avatar',
    keywords: ['个人飞书分身', '分身终稿', 'gerenfenshen', 'personal avatar']
  },
  {
    id: 'preset-focus-zero',
    kind: 'preset',
    titleBi: ['场景预设：专注零打扰模式', 'Preset: Deep Focus Zero-Distraction'],
    descriptionBi: ['仅在失败/待审批时提醒、关闭提示音、仅后台弹窗、旁聊复用副屏会话（零前置依赖）', 'Alert only on failures/approvals, mute sounds, background popups only, reuse side-pane chat'],
    breadcrumbBi: ['总览与体检 › 场景预设', 'Overview & Health › Presets'],
    category: 'overview',
    fieldAnchor: 'preset-card-focus-zero',
    keywords: ['专注零打扰', '专注模式', '零打扰', '沉浸模式', 'zhuanzhu', 'lingdarao', 'focus mode', 'dnd', 'zero distraction']
  },

  // ==================== 1. 通用与习惯 / 外观与主题（Basics） ====================
  {
    id: 'keep-awake',
    kind: 'section',
    titleKey: 'settings.search.keepAwake.title',
    descriptionKey: 'settings.search.keepAwake.desc',
    breadcrumbBi: ['通用与习惯 › 系统与电源', 'General › System & Power'],
    category: 'general',
    section: 'power',
    fieldAnchor: 'keep-awake',
    keywords: ['永不休眠', '休眠', '屏幕常亮', '常亮', '熄屏', '电源', '防休眠', 'xiumian', 'yongbuxiumian', 'pingmuchangliang', 'changliang', 'xiping', 'dianyuan', 'ybxm', 'pmcl', 'xm', 'caffeinate', 'awake', 'display', 'sleep', 'power']
  },
  {
    id: 'autostart',
    kind: 'section',
    titleKey: 'settings.search.autostart.title',
    descriptionKey: 'settings.search.autostart.desc',
    breadcrumbBi: ['通用与习惯 › 系统与电源', 'General › System & Power'],
    category: 'general',
    section: 'power',
    fieldAnchor: 'autostart',
    keywords: ['开机', '自启', '登录启动', '启动项', 'kaiji', 'ziqi', 'kaijiziqi', 'qidong', 'kj', 'kjzq', 'launchd', 'autostart', 'startup', 'boot', 'login']
  },
  {
    id: 'version-update',
    kind: 'section',
    titleKey: 'settings.search.versionUpdate.title',
    descriptionKey: 'settings.search.versionUpdate.desc',
    breadcrumbBi: ['通用与习惯 › 版本与更新', 'General › Version & Updates'],
    category: 'general',
    section: 'app',
    keywords: ['版本', '更新', '升级', '检查更新', '新版', 'banben', 'gengxin', 'shengji', 'bb', 'gx', 'sj', 'version', 'update', 'upgrade', 'release']
  },
  {
    id: 'auto-update',
    kind: 'field',
    titleKey: 'settings.search.autoUpdate.title',
    descriptionKey: 'settings.search.autoUpdate.desc',
    breadcrumbBi: ['通用与习惯 › 版本与更新', 'General › Version & Updates'],
    category: 'general',
    section: 'app',
    fieldAnchor: 'auto-update',
    keywords: ['自动更新', '自动升级', '定时检查', '时间窗', '空闲重启', '跨午夜', '退避', 'bnpm', 'registry', 'dist-tag', 'zidonggengxin', 'zidongshengji', 'shijianchuang', 'zdgx', 'zdsj', 'auto update', 'auto install', 'update window', 'idle restart', 'schedule check']
  },
  {
    id: 'pwa-install',
    kind: 'field',
    titleKey: 'settings.search.pwaInstall.title',
    descriptionKey: 'settings.search.pwaInstall.desc',
    breadcrumbBi: ['通用与习惯 › 版本与更新', 'General › Version & Updates'],
    category: 'general',
    section: 'app',
    keywords: ['安装', '桌面应用', 'pwa', '浏览器', '独立窗口', 'anzhuang', 'zhuomian', 'zhuomianyingyong', 'az', 'zm', 'install', 'desktop', 'app'],
    requiresPwaVisible: true
  },
  {
    id: 'language-region',
    kind: 'field',
    titleKey: 'settings.search.language.title',
    descriptionKey: 'settings.search.language.desc',
    breadcrumbBi: ['通用与习惯 › 语言与外观', 'General › Language & Appearance'],
    category: 'general',
    section: 'appearance',
    fieldAnchor: 'language-region',
    keywords: ['语言', '地区', '中文', '简体中文', '英文', '英语', '双语', '国际化', '跟随系统', 'yuyan', 'zhongwen', 'yingwen', 'yingyu', 'shuangyu', 'guojihua', 'yy', 'zw', 'yw', 'language', 'locale', 'region', 'english', 'chinese', 'zh', 'en', 'i18n', 'bilingual', 'system']
  },
  {
    id: 'appearance-mode',
    kind: 'field',
    titleKey: 'settings.search.appearance.title',
    descriptionKey: 'settings.search.appearance.desc',
    breadcrumbBi: ['通用与习惯 › 语言与外观', 'General › Language & Appearance'],
    category: 'general',
    section: 'appearance',
    fieldAnchor: 'appearance-mode',
    keywords: ['外观', '浅色', '深色', '暗黑', '暗色', '亮色', '夜间', '跟随系统', 'waiguan', 'qianse', 'shense', 'anhei', 'anse', 'liangse', 'yejian', 'gensuixitong', 'wg', 'qs', 'ss', 'theme', 'dark', 'light', 'mode', 'appearance']
  },
  {
    id: 'editor-mode',
    kind: 'field',
    titleKey: 'settings.search.editorMode.title',
    descriptionKey: 'settings.search.editorMode.desc',
    breadcrumbBi: ['通用与习惯 › 输入与发送', 'General › Input & Sending'],
    category: 'general',
    section: 'input',
    fieldAnchor: 'editor-mode',
    keywords: ['纯文本', '富文本', '编辑模式', '输入框', '输入模式', '格式', '转义', '代码', 'markdown', 'chunwenben', 'fuwenben', 'bianjimoshi', 'shurukuang', 'shurumoshi', 'zhuanyi', 'daima', 'cwb', 'fwb', 'bjms', 'plain', 'rich', 'text', 'raw', 'editor', 'mode', 'composer', 'input', 'code']
  },
  {
    id: 'send-shortcut',
    kind: 'field',
    titleKey: 'settings.search.sendShortcut.title',
    descriptionKey: 'settings.search.sendShortcut.desc',
    breadcrumbBi: ['通用与习惯 › 输入与发送', 'General › Input & Sending'],
    category: 'general',
    section: 'input',
    fieldAnchor: 'send-shortcut',
    keywords: ['发送', '快捷键', '回车', '换行', '误触', '输入框', '仅点击', '鼠标', 'fasong', 'kuaijiejian', 'huiche', 'huanhang', 'wuchu', 'shurukuang', 'jindianji', 'fs', 'kjj', 'hc', 'wc', 'enter', 'cmd', 'ctrl', 'shift', 'send', 'shortcut', 'newline', 'click', 'button', 'composer', 'input']
  },
  {
    id: 'custom-context-menu',
    kind: 'field',
    titleKey: 'settings.search.contextMenu.title',
    descriptionKey: 'settings.search.contextMenu.desc',
    breadcrumbBi: ['通用与习惯 › 输入与发送', 'General › Input & Sending'],
    category: 'general',
    section: 'input',
    fieldAnchor: 'custom-context-menu',
    keywords: ['右键', '右键菜单', '自定义右键', '上下文菜单', '原生菜单', 'youjian', 'youjiancaidan', 'zidingyiyoujian', 'yj', 'yjcd', 'context', 'menu', 'contextmenu', 'right', 'click', 'native']
  },
  {
    id: 'usage-dashboard',
    kind: 'action',
    titleKey: 'settings.search.usage.title',
    descriptionKey: 'settings.search.usage.desc',
    breadcrumbBi: ['通用与习惯 › 工作区工具', 'General › Workspace Tools'],
    category: 'general',
    section: 'tools',
    quickAction: 'usage',
    keywords: ['消耗', '看板', '用量', '费用', '额度', '统计', 'xiaohao', 'kanban', 'xiaohaokanban', 'yongliang', 'edu', 'xh', 'xhkb', 'token', 'usage', 'cost', 'quota', 'dashboard']
  },
  {
    id: 'archived-sessions',
    kind: 'action',
    titleKey: 'settings.search.archived.title',
    descriptionKey: 'settings.search.archived.desc',
    breadcrumbBi: ['通用与习惯 › 工作区工具', 'General › Workspace Tools'],
    category: 'general',
    section: 'tools',
    quickAction: 'archived',
    keywords: ['归档', '历史会话', '找回', '恢复会话', 'guidang', 'guidanghuihua', 'lishi', 'gd', 'gdhh', 'archived', 'archive', 'sessions']
  },
  {
    id: 'import-session',
    kind: 'action',
    titleKey: 'settings.search.import.title',
    descriptionKey: 'settings.search.import.desc',
    breadcrumbBi: ['通用与习惯 › 工作区工具', 'General › Workspace Tools'],
    category: 'general',
    section: 'tools',
    quickAction: 'import',
    keywords: ['导入', '外部会话', '历史', '迁移', 'daoru', 'waibuhuihua', 'dr', 'claude', 'codex', 'import', 'session']
  },
  {
    id: 'share-mobile',
    kind: 'action',
    titleKey: 'settings.search.share.title',
    descriptionKey: 'settings.search.share.desc',
    breadcrumbBi: ['通用与习惯 › 工作区工具', 'General › Workspace Tools'],
    category: 'general',
    section: 'tools',
    quickAction: 'share',
    keywords: ['手机', '扫码', '二维码', '移动端', '局域网', '访问', 'shouji', 'saoma', 'erweima', 'sj', 'sm', 'ewm', 'share', 'mobile', 'qr']
  },
  {
    id: 'theme-studio',
    kind: 'category',
    titleKey: 'settings.search.themeStudio.title',
    descriptionKey: 'settings.search.themeStudio.desc',
    breadcrumbBi: ['外观与主题 › 主题画廊', 'Appearance › Theme Gallery'],
    category: 'theme-studio',
    subTab: 'gallery',
    keywords: ['主题', '工坊', '配色', '皮肤', '颜色', '画廊', '调色板', 'zhuti', 'zhutigongfang', 'gongfang', 'peise', 'pifu', 'yanse', 'tiaoseban', 'hualang', 'zt', 'ztgf', 'ps', 'wcag', 'tokyo', 'dracula', 'matcha', 'theme', 'studio', 'palette', 'color']
  },
  {
    id: 'theme-ai-generate',
    kind: 'field',
    titleBi: ['AI 一句话生成主题配色', 'AI Theme Generator'],
    descriptionBi: ['输入氛围描述（如「深海极光」「抹茶纸感」），由 LLM 自动生成并校验对比度', 'Describe a mood and let the configured LLM generate a contrast-checked theme'],
    breadcrumbBi: ['外观与主题 › AI 生成主题', 'Appearance › AI Theme'],
    category: 'theme-studio',
    subTab: 'ai',
    fieldAnchor: 'theme-ai-generator',
    keywords: ['ai主题', 'ai配色', '生成主题', '智能配色', 'aizhuti', 'shengchengzhuti', 'ai theme', 'generate theme', 'palette']
  },
  {
    id: 'theme-vscode-import',
    kind: 'field',
    titleBi: ['导入 VS Code 主题（VSIX / Marketplace）', 'Import VS Code Theme (VSIX / Marketplace)'],
    descriptionBi: ['粘贴 VS Code 扩展链接或上传 JSON/VSIX 文件，一键映射为 AgentDock 主题', 'Paste a VS Code marketplace URL or upload JSON/VSIX to import a color theme'],
    breadcrumbBi: ['外观与主题 › 导入 VS Code', 'Appearance › Import VS Code'],
    category: 'theme-studio',
    subTab: 'vscode',
    fieldAnchor: 'theme-vscode-import',
    keywords: ['vscode', 'vs code', 'vsix', '导入主题', '插件主题', 'daoruzhuti', 'marketplace', 'theme import', 'json']
  },
  {
    id: 'theme-token-editor',
    kind: 'field',
    titleBi: ['底层语义色板微调（20 色 Token）', 'Custom Color Token Editor (20 Tokens)'],
    descriptionBi: ['精细调节背景、侧栏、强调色、代码区与边框等 20 项底层色彩变量', 'Fine-tune all 20 surface, rail, accent, border, and code color tokens'],
    breadcrumbBi: ['外观与主题 › 色板编辑器', 'Appearance › Token Editor'],
    category: 'theme-studio',
    subTab: 'editor',
    fieldAnchor: 'theme-token-editor',
    inAdvanced: true,
    keywords: ['色板', '微调', '颜色变量', 'token', '强调色', '字体颜色', '背景色', 'seban', 'weitiao', 'accent', 'color editor', 'custom colors']
  },

  // ==================== 2. 大脑与引擎（Models & Engines / Agents / Capabilities） ====================
  {
    id: 'llm-endpoint',
    kind: 'section',
    titleKey: 'settings.search.llm.title',
    descriptionKey: 'settings.search.llm.desc',
    breadcrumbBi: ['模型与运行引擎 › AI 辅助模型接口', 'Models & Engines › LLM Endpoint'],
    category: 'models-engines',
    section: 'llm',
    fieldAnchor: 'llm-endpoint-form',
    keywords: ['模型', '端点', '模型接口', 'ai', '文本辅助', '优化', '润色', 'base url', 'api key', 'moxing', 'duandian', 'moxingduandian', 'wenbenfuzhu', 'runse', 'mx', 'dd', 'wbfz', 'api', 'key', 'openai', 'anthropic', 'llm', 'endpoint', 'assist']
  },
  {
    id: 'llm-api-key',
    kind: 'field',
    titleBi: ['LLM API Key 与 Base URL 凭据', 'LLM API Key & Base URL'],
    descriptionBi: ['配置直连模型的接口地址、模型名、API 密钥并测试连通性', 'Set direct LLM base URL, model name, API key, and run connection test'],
    breadcrumbBi: ['模型与运行引擎 › AI 辅助模型接口', 'Models & Engines › LLM Endpoint'],
    category: 'models-engines',
    section: 'llm',
    fieldAnchor: 'llm-api-key',
    keywords: ['api key', 'apikey', '密钥', 'base url', 'baseurl', '测试连接', '试跑', 'miyao', 'ceshilianjie', 'openai', 'anthropic', 'bearer', 'token']
  },
  {
    id: 'llm-protocol-format',
    kind: 'field',
    titleBi: ['LLM 协议格式与鉴权方式（OpenAI / Anthropic）', 'LLM Protocol Format & Auth Type'],
    descriptionBi: ['手动指定 OpenAI Chat / Responses / Anthropic Messages 格式与鉴权头', 'Manually override OpenAI Chat, Responses, or Anthropic Messages wire format'],
    breadcrumbBi: ['模型与运行引擎 › 协议格式高级选项', 'Models & Engines › Protocol Format'],
    category: 'models-engines',
    section: 'llm',
    fieldAnchor: 'llm-format-advanced',
    expandAdvancedGroup: 'llm-format-advanced',
    inAdvanced: true,
    keywords: ['协议格式', '线格式', '鉴权头', 'x-api-key', 'bearer', 'openai-chat', 'openai-responses', 'anthropic-messages', 'xieyi', 'format', 'auth']
  },
  {
    id: 'execution-engines',
    kind: 'section',
    titleKey: 'settings.search.engines.title',
    descriptionKey: 'settings.search.engines.desc',
    breadcrumbBi: ['模型与运行引擎 › 后台执行引擎', 'Models & Engines › Execution Engines'],
    category: 'models-engines',
    section: 'engines',
    fieldAnchor: 'execution-engine-default',
    keywords: ['执行引擎', '引擎', 'acpx', 'herdr', 'herder', 'direct', '直连', '直驱', 'zhixingyinqing', 'yinqing', 'zxyq', 'engine', 'engines', 'cli']
  },
  {
    id: 'engines-per-agent-override',
    kind: 'field',
    titleBi: ['按 Agent 覆写执行引擎', 'Per-Agent Execution Engine Override'],
    descriptionBi: ['为单个 CLI 助手指定独立执行引擎（局部覆写或恢复沿用全局默认）', 'Override Direct or Herdr execution engine for individual CLI agents'],
    breadcrumbBi: ['模型与运行引擎 › 按 Agent 覆写', 'Models & Engines › Per-Agent Overrides'],
    category: 'models-engines',
    section: 'engines',
    fieldAnchor: 'engines-per-agent-advanced',
    expandAdvancedGroup: 'engines-per-agent-advanced',
    inAdvanced: true,
    keywords: ['局部覆写', '按agent覆写', '单独引擎', '覆写引擎', 'fuxie', 'override', 'per-agent', 'engine override', 'inherit']
  },
  {
    id: 'engines-herder-socket',
    kind: 'field',
    titleBi: ['Socket 路径、超时与 JSONL 转录旁路（Herdr）', 'Socket Path, Timeout & JSONL Sidecar (Herdr)'],
    descriptionBi: ['调整 Herdr 守护进程 Socket 路径、隔离模式、自动启动与 JSONL 转录旁路开关', 'Configure Herdr socket path, isolation mode, auto-start, and JSONL transcript sidecar'],
    breadcrumbBi: ['模型与运行引擎 › Herdr Socket 高级参数', 'Models & Engines › Herdr Socket Settings'],
    category: 'models-engines',
    section: 'engines',
    fieldAnchor: 'engines-socket-advanced',
    expandAdvancedGroup: 'engines-socket-advanced',
    inAdvanced: true,
    keywords: ['socket', 'jsonl', '旁路', '转录', 'herdr', 'herder', '超时', 'timeout', 'isolation', 'sidecar', 'transcript', 'binary', 'chaoshi']
  },
  {
    id: 'engines-adapters-matrix',
    kind: 'field',
    titleBi: ['CLI Adapter 引擎兼容矩阵', 'CLI Adapter Compatibility Matrix'],
    descriptionBi: ['查看各内置 CLI 助手对 Herdr 与 JSONL 转录旁路的适配状态', 'Inspect Herdr and JSONL sidecar compatibility across all supported CLIs'],
    breadcrumbBi: ['模型与运行引擎 › CLI 兼容矩阵', 'Models & Engines › CLI Compatibility'],
    category: 'models-engines',
    section: 'engines',
    fieldAnchor: 'engines-adapters-advanced',
    expandAdvancedGroup: 'engines-adapters-advanced',
    inAdvanced: true,
    keywords: ['adapter', '适配', '兼容', '矩阵', 'shipei', 'jianrong', 'compatibility', 'matrix', 'cli support']
  },
  {
    id: 'agents-manage',
    kind: 'category',
    titleKey: 'settings.search.agents.title',
    descriptionKey: 'settings.search.agents.desc',
    breadcrumbBi: ['AI 助手（Agents）', 'Agents'],
    category: 'agents',
    fieldAnchor: 'agent-probe-btn',
    keywords: ['agent', '智能体', '助手', '内置', '自定义', '探测', '停用', '启用', 'zhinengti', 'zhushou', 'zidingyi', 'tance', 'guanli', 'znt', 'claude', 'codex', 'gemini', 'cursor', 'opencode', 'antigravity', 'cli', 'probe']
  },
  {
    id: 'agent-timeouts',
    kind: 'field',
    titleBi: ['Agent 响应与工具执行超时', 'Agent Response & Tool Timeouts'],
    descriptionBi: ['调整等待模型响应与工具执行无输出超时，避免长思考或慢响应被提前取消', 'Adjust model response and tool execution idle timeouts to prevent premature cancellation during long reasoning'],
    breadcrumbBi: ['AI 助手 › 响应与工具超时', 'Agents › Response & Tool Timeouts'],
    category: 'agents',
    fieldAnchor: 'agent-timeouts-advanced',
    expandAdvancedGroup: 'agent-timeouts-advanced',
    inAdvanced: true,
    keywords: [
      '超时', '响应超时', '模型超时', '模型等待超时', '工具超时', '工具执行超时', '长思考', '无活动', '无输出', '取消任务',
      'chaoshi', 'xiangyingchaoshi', 'moxingchaoshi', 'gongjuchaoshi', 'cs', 'xycs', 'mxcs', 'gjcs',
      'timeout', 'timeouts', 'modeltimeout', 'tooltimeout', 'model timeout', 'tool timeout', 'idle timeout', 'reasoning', 'slow model'
    ]
  },
  {
    id: 'agent-env-vars',
    kind: 'field',
    titleBi: ['Agent 环境变量与代理（.env / HTTP_PROXY）', 'Agent Environment Variables & Proxy (.env)'],
    descriptionBi: ['按 Agent 配置自定义环境变量、代理地址、密钥覆写与 .env 批量编辑', 'Configure per-agent environment variables, HTTP proxy, and .env overrides'],
    breadcrumbBi: ['AI 助手 › 环境变量与密钥', 'Agents › Environment Variables'],
    category: 'agents',
    fieldAnchor: 'agent-env-advanced',
    expandAdvancedGroup: 'agent-env-advanced',
    inAdvanced: true,
    keywords: ['环境变量', '额外环境变量', '.env', '代理', 'http_proxy', 'https_proxy', 'no_proxy', 'huanjingbianliang', 'hjbl', 'daili', 'env', 'environment', 'proxy', 'secret']
  },
  {
    id: 'agent-default-model',
    kind: 'field',
    titleBi: ['Agent 默认模型配置与失效清理', 'Agent Default Model & Stale Cleanup'],
    descriptionBi: ['查看、修改或清空 Agent 持久化的默认模型 ID，并在模型不可用时一键恢复运行时默认', 'View, edit, or clear an agent default model ID and reset unavailable models to runtime default'],
    breadcrumbBi: ['AI 助手 › 默认模型', 'Agents › Default Model'],
    category: 'agents',
    fieldAnchor: 'agent-default-model',
    keywords: ['默认模型', '模型', '清空模型', '失效模型', '403', 'model', 'default model', 'morenmoxing', 'shixiaomoxing', 'clear model']
  },
  {
    id: 'agent-extra-models',
    kind: 'field',
    titleBi: ['Agent 额外可选模型与网关模型列表', 'Agent Extra & Gateway Models'],
    descriptionBi: ['手动追加自定义模型 ID 或第三方网关模型，便于会话内一键切换', 'Add custom or gateway model IDs to an agent model selector'],
    breadcrumbBi: ['AI 助手 › 额外可选模型', 'Agents › Extra Models'],
    category: 'agents',
    fieldAnchor: 'agent-extra-models-advanced',
    expandAdvancedGroup: 'agent-extra-models-advanced',
    inAdvanced: true,
    keywords: ['额外模型', '自定义模型', '网关模型', '模型列表', 'extramodels', 'extra models', 'gateway', 'ewaimoxing', 'zidingyimoxing', 'custom model']
  },
  {
    id: 'agent-usage-quota',
    kind: 'field',
    titleBi: ['Agent 账号用量与额度面板', 'Agent Account Usage & Quota'],
    descriptionBi: ['查看 Claude、Codex、Cursor、Antigravity 等账号实时剩余额度与刷新周期', 'Inspect live quota windows and rate limits per CLI agent account'],
    breadcrumbBi: ['AI 助手 › 近期用量与额度', 'Agents › Usage & Quotas'],
    category: 'agents',
    fieldAnchor: 'agent-usage-advanced',
    expandAdvancedGroup: 'agent-usage-advanced',
    inAdvanced: true,
    keywords: ['账号用量', '额度', '配额', '限流', '剩余额度', 'edu', 'peie', 'usage', 'quota', 'rate limit', 'magpie']
  },
  {
    id: 'agent-command-config',
    kind: 'field',
    titleBi: ['Agent 启动命令、参数与默认工作目录', 'Agent Launch Command, Args & Default Workspace'],
    descriptionBi: ['查看内置 CLI 或配置自定义 Agent 的启动命令、命令行参数与默认工作目录', 'Inspect built-in CLI commands or configure custom Agent launch command, args, and workspace'],
    breadcrumbBi: ['AI 助手 › 启动命令与工作目录', 'Agents › Command & Workspace'],
    category: 'agents',
    fieldAnchor: 'agent-command-config',
    keywords: ['启动命令', '命令行参数', '工作目录', '工作区', 'qidongmingling', 'gongzuomulu', 'command', 'args', 'workspace', 'cwd']
  },
  {
    id: 'agent-engine-scope',
    kind: 'field',
    titleBi: ['Agent 执行引擎继承与局部覆写（ACPX / Herdr）', 'Agent Execution Engine Inheritance & Override'],
    descriptionBi: ['查看当前 Agent 是沿用全局默认引擎还是单独覆写，一键跳往引擎设置或恢复沿用全局', 'Check whether this Agent inherits the global execution engine or overrides it, and reset in one click'],
    breadcrumbBi: ['AI 助手 › 执行引擎继承', 'Agents › Execution Engine'],
    category: 'agents',
    fieldAnchor: 'agent-engine-scope',
    keywords: ['执行引擎', '局部覆写', '继承引擎', 'acpx', 'herdr', 'yinqing', 'engine', 'override']
  },
  {
    id: 'side-chat',
    kind: 'section',
    titleKey: 'settings.search.sideChat.title',
    descriptionKey: 'settings.search.sideChat.desc',
    breadcrumbBi: ['旁聊与输出插件 › 侧边旁聊（/btw）', 'Side Chat & Plugins › Side Chat (/btw)'],
    category: 'capabilities',
    section: 'side-chat',
    fieldAnchor: 'side-chat-config',
    keywords: ['侧边对话', '旁聊', '侧边聊天', '副屏', 'btw', '/btw', '快捷指令', '会话复用', 'cebian', 'pangliao', 'cebianduihua', 'cebianliaotian', 'fuping', 'cb', 'cbdh', 'side', 'chat', 'side-chat', 'reuse']
  },
  {
    id: 'side-chat-open-mode',
    kind: 'field',
    titleBi: ['旁聊打开方式（右侧副屏 vs 切换会话）与触发前缀', 'Side Chat Open Mode & Trigger Prefix'],
    descriptionBi: ['设置 /btw 旁聊是否在右侧分屏打开、是否复用上次旁聊会话与自定义前缀', 'Choose split-pane vs switch-session open mode, session reuse, and /btw trigger prefix'],
    breadcrumbBi: ['旁聊与输出插件 › 侧边旁聊', 'Side Chat & Plugins › Side Chat'],
    category: 'capabilities',
    section: 'side-chat',
    fieldAnchor: 'side-chat-open-mode',
    keywords: ['右侧副屏', '分屏', '旁聊前缀', 'btw前缀', 'side_pane', 'openMode', 'btwSessionReuse', 'triggerPrefix']
  },
  {
    id: 'output-plugins',
    kind: 'section',
    titleKey: 'settings.search.outputPlugins.title',
    descriptionKey: 'settings.search.outputPlugins.desc',
    breadcrumbBi: ['旁聊与输出插件 › 输出插件中心', 'Side Chat & Plugins › Output Plugins'],
    category: 'capabilities',
    section: 'output-plugins',
    fieldAnchor: 'output-plugins-center',
    keywords: ['交互插件', '输出插件', '插件中心', '询问卡', '确认卡', '富文本', '生成式视图', '图表', '交互视图', '指标', '时间轴', 'xml', 'metrics', 'steps', 'kpi', 'rich-blocks', 'genui', 'gen-ui', 'openui', 'a2ui', 'echarts', 'chart', '插件', 'chajian', 'jiaohuchajian', 'chajianzhongxin', 'xunwenka', 'querenka', 'fuwenben', 'cj', 'jhcj', 'askuserquestion', 'confirm', 'plugin', 'plugins', 'output']
  },
  {
    id: 'output-plugins-reload',
    kind: 'field',
    titleBi: ['输出插件热重载与局部会话覆写说明', 'Reload Declarative Output Plugins & Session Overrides'],
    descriptionBi: ['热重载本地声明式 JSON 输出插件，了解全局默认开关与单会话覆写继承规则', 'Hot-reload local declarative JSON output plugins and review global vs session overrides'],
    breadcrumbBi: ['旁聊与输出插件 › 输出插件中心', 'Side Chat & Plugins › Output Plugins'],
    category: 'capabilities',
    section: 'output-plugins',
    fieldAnchor: 'output-plugins-reload',
    keywords: ['热重载', 'json插件', '声明式插件', '会话覆写', 'rechongzai', 'reload', 'declarative']
  },

  // ==================== 3. 接管与自动化（Automation & Schedules） ====================
  {
    id: 'assistant',
    kind: 'section',
    titleKey: 'settings.search.assistant.title',
    descriptionKey: 'settings.search.assistant.desc',
    breadcrumbBi: ['主会话与托管策略 › 主会话与伴侣', 'Main Session & Policies › Companion'],
    category: 'automation',
    section: 'assistant',
    fieldAnchor: 'assistant-main-session',
    keywords: ['小猫', '伴侣', '督办', '主会话', '认领', '改名', '形象', '宠物', '换形象', '导入', 'codex pets', 'codexpets', '精灵图', 'xiaomao', 'banlv', 'duban', 'zhuhuihua', 'renling', 'xingxiang', 'chongwu', 'xm', 'db', 'assistant', 'companion', 'cat', 'kitten', 'pet', 'pets', 'sprite', 'supervision']
  },
  {
    id: 'assistant-pet-picker',
    kind: 'field',
    titleBi: ['伴侣形象选择与 Codex Pets 精灵图导入', 'Companion Pet Picker & Codex Pets Import'],
    descriptionBi: ['切换内置小猫/宠物外观，或上传自定义 Codex Pets ZIP 精灵图包', 'Switch built-in companion pets or import custom Codex Pets sprite packs'],
    breadcrumbBi: ['主会话与托管策略 › 伴侣形象', 'Main Session & Policies › Companion Pet'],
    category: 'automation',
    section: 'assistant',
    fieldAnchor: 'companion-pet-picker',
    keywords: ['换形象', '宠物形象', '精灵图', 'codex pets', 'zip', 'pet picker', 'sprite', 'huanxingxiang']
  },
  {
    id: 'assistant-brand-logo-pet',
    kind: 'field',
    titleBi: ['侧栏左上角品牌 Logo 使用 Codex Pet', 'Sidebar Brand Logo Codex Pet'],
    descriptionBi: ['让侧栏左上角品牌图标跟随当前激活的 Codex Pet 或指定自定义宠物，支持一键恢复官方小猫 Logo', 'Use your active or pinned Codex Pet for the top-left sidebar logo, with one-click restore to the official kitten mark'],
    breadcrumbBi: ['主会话与托管策略 › 侧栏左上角 Logo', 'Main Session & Policies › Sidebar Brand Logo'],
    category: 'automation',
    section: 'assistant',
    fieldAnchor: 'brand-logo-pet',
    keywords: ['侧栏 logo', '左上角 logo', '品牌 logo', '品牌标识', 'codex pets', 'brand logo', 'sidebar logo', 'kitten mark', 'celanlogo', 'pinpai']
  },
  {
    id: 'assistant-adopt-rename',
    kind: 'field',
    titleBi: ['认领主会话、给小猫改名与切换托管会话', 'Adopt Main Session & Rename Companion'],
    descriptionBi: ['认领当前主会话作为全局督办入口，随时改名或释放托管状态', 'Adopt or switch your Main Session companion, rename it, or release supervision'],
    breadcrumbBi: ['主会话与托管策略 › 主会话状态', 'Main Session & Policies › Main Session'],
    category: 'automation',
    section: 'assistant',
    fieldAnchor: 'assistant-main-session',
    keywords: ['认领主会话', '主会话认领', '小猫改名', '释放托管', 'renling', 'gaiming', 'adopt', 'rename', 'mainSession']
  },
  {
    id: 'cat-lifecycle-thresholds',
    kind: 'field',
    titleBi: ['伴侣生命值、老化阈值与自动整理参数', 'Companion Lifecycle Thresholds & Auto-Maintenance'],
    descriptionBi: ['调整轮次、压缩次数、便签数、上下文占比等生命阈值与每日自动整理上限', 'Configure rounds, compaction, note thresholds, and daily auto-maintenance limits'],
    breadcrumbBi: ['主会话与托管策略 › 伴侣生命值高级参数', 'Main Session & Policies › Lifecycle Thresholds'],
    category: 'automation',
    section: 'assistant',
    fieldAnchor: 'cat-lifecycle-advanced',
    expandAdvancedGroup: 'cat-lifecycle-advanced',
    inAdvanced: true,
    keywords: ['生命阈值', '生命周期', '老化', '自动整理', '便签归档', '退休', '交接阈值', 'shengming', 'yuzhi', 'zhengli', 'tuixiu', 'lifecycle', 'threshold', 'maintenance', 'handoff', 'fold']
  },
  {
    id: 'cat-history-logs',
    kind: 'field',
    titleBi: ['伴侣成长记录、整理日志与代际交接历史', 'Companion Growth, Maintenance & Handoff History'],
    descriptionBi: ['查看历代小猫谱系、自动整理批次与交接迁移明细', 'View companion lineage, maintenance runs, and handoff transfer records'],
    breadcrumbBi: ['主会话与托管策略 › 成长与交接日志', 'Main Session & Policies › History Logs'],
    category: 'automation',
    section: 'assistant',
    fieldAnchor: 'cat-history-advanced',
    expandAdvancedGroup: 'cat-history-advanced',
    inAdvanced: true,
    keywords: ['成长记录', '交接日志', '整理记录', '历代小猫', '谱系', '归档批次', 'jiaojie', 'puxi', 'rizhi', 'lineage', 'handoff history', 'maintenance runs']
  },
  {
    id: 'subtask-routing-policy',
    kind: 'field',
    titleBi: ['子任务自动分派与模型路由策略', 'Subtask Model Routing Policy'],
    descriptionBi: ['按任务关键词自动指派最合适的 Agent 与模型，支持快捷场景模板与兜底策略', 'Route subtasks to the best Agent and model automatically with templates and fallback'],
    breadcrumbBi: ['主会话与托管策略 › 子任务分派策略', 'Main Session & Policies › Subtask Routing'],
    category: 'automation',
    section: 'assistant',
    fieldAnchor: 'subtask-routing-policy',
    keywords: ['子任务路由', '分派策略', '模型路由', '路由规则', '侧边任务', '兜底策略', '额度感知', '热备链', '429', '限流', '熔断', 'luyou', 'moxingluyou', 'fenpai', 'zirenwu', 'edu', 'rebei', 'rongduan', 'routing', 'route', 'profile', 'model routing', 'subtask', 'fallback', 'quota', 'failover', 'rate limit', 'circuit breaker']
  },
  {
    id: 'subtask-routing-advanced',
    kind: 'field',
    titleBi: ['子任务路由附加引导语与原始 XML 预览', 'Subtask Routing Guidance & Raw XML'],
    descriptionBi: ['自定义注入给主会话的路由提示词与查看编译后的 <agentdock-routing-policy> XML', 'Customize routing prompt guidance and inspect compiled routing policy XML'],
    breadcrumbBi: ['主会话与托管策略 › 路由高级设置', 'Main Session & Policies › Routing Advanced'],
    category: 'automation',
    section: 'assistant',
    fieldAnchor: 'routing-advanced',
    expandAdvancedGroup: 'routing-advanced',
    inAdvanced: true,
    keywords: ['路由提示词', '引导语', '原始xml', 'routing xml', 'guidance', 'yindaoyu', 'prompt', 'routing policy']
  },
  {
    id: 'subtask-cwd-policy',
    kind: 'field',
    titleBi: ['子任务默认工作目录与工作区约束', 'Subtask Workspace & Directory Policy (CWD)'],
    descriptionBi: ['设置子任务目录约束模式（自由 / 优先已注册 / 严格限定）与已注册工作区别名', 'Set directory constraints (free / prefer registered / strict) and workspace hints'],
    breadcrumbBi: ['主会话与托管策略 › 工作目录约束', 'Main Session & Policies › Directory Policy'],
    category: 'automation',
    section: 'assistant',
    fieldAnchor: 'subtask-cwd-policy',
    keywords: ['工作目录', '目录约束', '默认目录', '目录路由', '工作区', 'cwd', 'workspace', 'directory', 'mululuyou', 'morenmulu', 'gongzuomulu', 'gongzuoqu', 'defaultSideTaskCwd', 'inherit-cwd']
  },
  {
    id: 'subtask-cwd-advanced',
    kind: 'field',
    titleBi: ['目录约束附加引导语与原始 XML 预览', 'Directory Policy Guidance & Raw XML'],
    descriptionBi: ['自定义工作目录附加约束提示词与查看编译后的目录策略 XML', 'Customize directory policy guidance text and inspect compiled XML'],
    breadcrumbBi: ['主会话与托管策略 › 目录高级设置', 'Main Session & Policies › CWD Advanced'],
    category: 'automation',
    section: 'assistant',
    fieldAnchor: 'cwd-advanced',
    expandAdvancedGroup: 'cwd-advanced',
    inAdvanced: true,
    keywords: ['目录提示词', '目录引导语', 'cwd xml', 'cwd guidance', 'directory prompt']
  },
  {
    id: 'task-recovery',
    kind: 'section',
    titleKey: 'settings.search.taskRecovery.title',
    descriptionKey: 'settings.search.taskRecovery.desc',
    breadcrumbBi: ['主会话与托管策略 › 崩溃自动恢复', 'Main Session & Policies › Task Recovery'],
    category: 'automation',
    section: 'task-recovery',
    fieldAnchor: 'task-recovery-mode',
    keywords: ['崩溃恢复', '中断', '自动恢复', '恢复', '断点续跑', '重启', '确认卡', 'huifu', 'zidonghuifu', 'bengkui', 'zhongduan', 'zhongduanhuifu', 'xupao', 'chongqi', 'hf', 'zdhf', 'zd', 'recovery', 'resume', 'restart', 'auto', 'crash']
  },
  {
    id: 'task-recovery-guardrails',
    kind: 'field',
    titleBi: ['恢复防风暴护栏（时间窗 / 最大次数 / 错峰）与审计记录', 'Recovery Storm Guardrails & Audit Log'],
    descriptionBi: ['设置中断恢复时间窗口、单链最大自动重试次数、错峰间隔与历史恢复审计日志', 'Tune recovery window minutes, max auto attempts, stagger delay, and audit records'],
    breadcrumbBi: ['主会话与托管策略 › 崩溃恢复高级护栏', 'Main Session & Policies › Recovery Guardrails'],
    category: 'automation',
    section: 'task-recovery',
    fieldAnchor: 'recovery-advanced',
    expandAdvancedGroup: 'recovery-advanced',
    inAdvanced: true,
    keywords: ['护栏', '时间窗', '错峰', '最大自动次数', '防风暴', '恢复日志', '审计', 'hulan', 'cuofeng', 'shijianchuang', 'guardrail', 'window', 'stagger', 'maxAutoAttempts', 'audit']
  },
  {
    id: 'schedules',
    kind: 'category',
    titleKey: 'settings.search.schedules.title',
    descriptionKey: 'settings.search.schedules.desc',
    breadcrumbBi: ['定时任务', 'Schedules'],
    category: 'schedules',
    fieldAnchor: 'schedules-list',
    keywords: ['定时任务', '定时', '计划任务', '周期', 'cron', '巡检', '提醒', '日历', 'dingshi', 'dingshirenwu', 'jihuarenwu', 'zhouqi', 'ds', 'dsrw', 'schedule', 'schedules', 'timer', 'interval']
  },
  {
    id: 'schedule-advanced',
    kind: 'field',
    titleBi: ['定时任务自定义名称与执行时区', 'Schedule Custom Name & Timezone'],
    descriptionBi: ['为定时任务设置展示名称（支持 AI 生成）并查看当前执行时区', 'Set a custom display name (with AI assist) and inspect the execution timezone'],
    breadcrumbBi: ['定时任务 › 自定义名称与时区', 'Schedules › Custom Name & Timezone'],
    category: 'schedules',
    fieldAnchor: 'schedule-advanced',
    expandAdvancedGroup: 'schedule-advanced',
    inAdvanced: true,
    keywords: ['时区', '任务名称', '定时模板', '定时高级', 'shiqu', 'timezone', 'schedule name', 'cron advanced']
  },

  // ==================== 4. 通道与提醒（Lark Bots / Lark Avatar / Regex / Notifications） ====================
  {
    id: 'lark-bots',
    kind: 'category',
    titleKey: 'settings.search.larkBots.title',
    descriptionKey: 'settings.search.larkBots.desc',
    breadcrumbBi: ['飞书机器人', 'Lark Bots'],
    category: 'lark',
    step: 1,
    fieldAnchor: 'lark-bot-connection',
    keywords: ['飞书', '机器人', '长连接', '自建应用', 'app id', 'app secret', '扫码创建', 'feishu', 'jiqiren', 'feishujiqiren', 'changlianjie', 'fs', 'fsjqr', 'jqr', 'lark', 'bot', 'bots', 'ws', 'websocket']
  },
  {
    id: 'lark-bot-allowlist',
    kind: 'field',
    titleBi: ['飞书机器人访问白名单（允许成员 / 互聊机器人）', 'Lark Bot Access Allowlist (Allowed Users & Peer Bots)'],
    descriptionBi: ['限制哪些飞书成员或同伴机器人可以唤起当前机器人，位于第 2 步「安全与访问控制」', 'Restrict which Lark members or peer bots can message this bot under Step 2 Safety & Access'],
    breadcrumbBi: ['飞书机器人 › 第 2 步 › 安全与访问控制', 'Lark Bots › Step 2 › Safety & Access'],
    category: 'lark',
    step: 2,
    fieldAnchor: 'lark-allowed-users',
    keywords: ['白名单', '权限', '谁能对话', '允许用户', '互聊机器人', 'peer bot', 'open_id', 'ou_', '成员ID', 'baimingdan', 'yunxuyonghu', 'huliao', 'bmd', 'allowlist', 'whitelist', 'allowedUsers', 'allowedBots', 'peerBotsAllowed']
  },
  {
    id: 'lark-bot-display-sync',
    kind: 'field',
    titleBi: ['飞书机器人回复风格（安静终稿 / 进度卡 / 全轮次同步）', 'Lark Bot Reply Style, Trace Cards & Turn Sync'],
    descriptionBi: ['配置静默只发终稿、排队卡、进度卡 @ 提及、Trace 过程卡上限、详情链接域名与全轮次同步开关', 'Configure quiet final reply, queued card, progress mentions, trace card limit, details URL & turn sync'],
    breadcrumbBi: ['飞书机器人 › 第 1 步 › 飞书消息呈现、卡片与同步', 'Lark Bots › Step 1 › Messages, Cards & Sync'],
    category: 'lark',
    step: 1,
    fieldAnchor: 'lark-quiet-reply',
    expandAdvancedGroup: 'lark-display-advanced',
    inAdvanced: true,
    keywords: ['静默回复', '过程卡', '进度卡', '排队卡', 'trace', '全轮次同步', 'turn sync', '刷屏', 'jingmohuifu', 'guochengka', 'jinduka', 'tongbu', 'quietReply', 'showQueuedCard', 'mentionOnProgressCard', 'traceLimit', 'turnSync']
  },
  {
    id: 'lark-bot-jwt-domain',
    kind: 'field',
    titleBi: ['飞书 JWT 私钥鉴权（PEM / Exec）与私有化域名', 'Lark JWT Private Key Auth (PEM / Exec) & Custom Domain'],
    descriptionBi: ['切换 App Secret / JWT 鉴权，配置 PEM 私钥、动态签发命令、TTL 及私有化开放平台域名', 'Switch to JWT client assertion (PEM / exec), TTL, algorithm, and custom Lark domain'],
    breadcrumbBi: ['飞书机器人 › 第 1 步 › JWT 鉴权与私有化域名', 'Lark Bots › Step 1 › JWT Auth & Domain'],
    category: 'lark',
    step: 1,
    fieldAnchor: 'lark-auth-mode',
    expandAdvancedGroup: 'lark-auth-domain-advanced',
    inAdvanced: true,
    keywords: ['私钥', 'pem', 'jwt', 'client_assertion', 'exec', 'ttl', 'kid', 'rs256', 'es256', '域名', '私有化', '开放平台', 'siyao', 'yuming', 'siyouhua', 'private key', 'domain', 'oauth', 'authMode']
  },
  {
    id: 'lark-bot-web-base-url',
    kind: 'field',
    titleBi: ['飞书卡片详情跳转域名（Web Base URL）', 'Lark Card Details Link (Web Base URL)'],
    descriptionBi: ['配置后，飞书卡片底部会显示「查看详情」链接，指向指定域名下的会话 Trace 页面', 'Set the Web Base URL for the "View Details" Trace link at the bottom of Lark cards'],
    breadcrumbBi: ['飞书机器人 › 第 1 步 › 飞书消息呈现、卡片与同步', 'Lark Bots › Step 1 › Messages, Cards & Sync'],
    category: 'lark',
    step: 1,
    fieldAnchor: 'lark-web-base-url',
    expandAdvancedGroup: 'lark-display-advanced',
    inAdvanced: true,
    keywords: ['卡片链接', '详情链接', 'webbaseurl', 'web访问地址', '跳转域名', 'kapianlianjie', 'webBaseUrl', 'details link']
  },
  {
    id: 'lark-bot-turn-sync',
    kind: 'field',
    titleBi: ['飞书全轮次同步（Web / 定时 / 督办回复同步到群）', 'Lark Turn Sync (Mirror Web / Schedule / Supervision Turns)'],
    descriptionBi: ['把 Web 端、定时任务或小猫督办产生的对话轮次自动同步回对应飞书群', 'Mirror turns from Web, Schedules, and Supervision back into bound Lark chats'],
    breadcrumbBi: ['飞书机器人 › 第 1 步 › 飞书消息呈现、卡片与同步', 'Lark Bots › Step 1 › Messages, Cards & Sync'],
    category: 'lark',
    step: 1,
    fieldAnchor: 'lark-turn-sync',
    expandAdvancedGroup: 'lark-display-advanced',
    inAdvanced: true,
    keywords: ['全轮次同步', '轮次同步', '同步到飞书', '静默定时过滤', 'luncitongbu', 'turnSync', 'supervision', 'filterSilentSchedule']
  },
  {
    id: 'lark-bot-superagent',
    kind: 'field',
    titleBi: ['飞书机器人 SuperAgent 编排模式与子会话可见性', 'Lark Bot SuperAgent Orchestration & Subtask Visibility'],
    descriptionBi: ['配置新会话默认 SuperAgent 模式（关闭 / 常开 / 单轮）、编排者 agent_text 异步回推、三档子过程可见性与话题折叠', 'Configure default SuperAgent mode (off / on / once), orchestrator agent_text pushback, 3-tier subtask visibility & thread collapse'],
    breadcrumbBi: ['飞书机器人 › 第 2 步 › SuperAgent 编排与可见性', 'Lark Bots › Step 2 › SuperAgent Orchestration'],
    category: 'lark',
    step: 2,
    fieldAnchor: 'lark-superagent-settings',
    expandAdvancedGroup: 'lark-superagent-advanced',
    inAdvanced: true,
    keywords: ['superagent', '超级智能体', '编排', '拆活', '派活', '子会话', '过程可见性', '话题折叠', '异步回推', 'agent_text', 'bianpai', 'chaihuo', 'zihuihua', 'orchestrator', 'subtaskVisibility', 'threadCollapse', 'deliveryFormat', 'orchestratorReplyMode']
  },
  {
    id: 'lark-bot-queued-steer',
    kind: 'field',
    titleBi: ['飞书排队卡、插队打断与过程卡条数上限', 'Lark Queued Card, Mid-Turn Steer & Trace Limit'],
    descriptionBi: ['控制任务排队提示卡、运行中插队策略（mid-turn / interrupt）与 Trace 过程卡保留条数', 'Control queued cards, mid-turn vs interrupt steering, and max Trace card entries'],
    breadcrumbBi: ['飞书机器人 › 第 1 步 › 飞书消息呈现、卡片与同步', 'Lark Bots › Step 1 › Messages, Cards & Sync'],
    category: 'lark',
    step: 1,
    fieldAnchor: 'lark-trace-limit',
    expandAdvancedGroup: 'lark-display-advanced',
    inAdvanced: true,
    keywords: ['排队卡', '插队', '打断', 'trace条数', '隐藏过程卡', 'paidui', 'chadui', 'queuedSteerMode', 'showQueuedCard', 'traceLimit', 'hideTraceOnComplete']
  },
  {
    id: 'lark-bot-workspace-hook',
    kind: 'field',
    titleBi: ['飞书机器人默认工作区（Agent 执行目录）', 'Lark Bot Default Workspace Directory'],
    descriptionBi: ['第 2 步核心配置：指定该机器人新建飞书会话时 Agent 执行的宿主机目录（配置硬门禁 Hook 时必填）', 'Step 2: Set the host workspace directory where the bound Agent runs new Lark sessions (required for Hard Gate Hook)'],
    breadcrumbBi: ['飞书机器人 › 第 2 步 › AI 执行环境', 'Lark Bots › Step 2 › AI Execution'],
    category: 'lark',
    step: 2,
    fieldAnchor: 'lark-workspace',
    keywords: ['机器人工作区', '默认工作区', '工作目录', '飞书工作区', 'jiqirengongzuoqu', 'gongzuoqu', 'workspace', 'cwd', 'hook workspace']
  },
  {
    id: 'lark-bot-project-bindings',
    kind: 'field',
    titleBi: ['飞书机器人自动建项目根目录与群项目绑定', 'Lark Bot Project Root Dir & Chat Bindings'],
    descriptionBi: ['设置 /project new 受控根目录、项目绑定管理员 open_id，并管理当前已绑定的飞书群项目映射', 'Configure /project new root directory, binding owner open_id, and manage bound Lark chats'],
    breadcrumbBi: ['飞书机器人 › 第 2 步 › 自动建项目与群项目绑定', 'Lark Bots › Step 2 › Project Bindings'],
    category: 'lark',
    step: 2,
    fieldAnchor: 'lark-project-root-dir',
    expandAdvancedGroup: 'lark-workspace-projects-advanced',
    inAdvanced: true,
    keywords: ['项目根目录', '群项目绑定', '自动建项目', 'project bind', 'projectRootDir', 'projectOwnerOpenId', 'xiangmubangding']
  },
  {
    id: 'lark-bot-peer-bots',
    kind: 'field',
    titleBi: ['允许同伴飞书机器人互聊白名单', 'Allowed Peer Lark Bots'],
    descriptionBi: ['限定允许互相触发的同伴飞书机器人列表，位于第 2 步「安全与访问控制」', 'Control which peer Lark bots can invoke this bot under Step 2 Safety & Access'],
    breadcrumbBi: ['飞书机器人 › 第 2 步 › 安全与访问控制', 'Lark Bots › Step 2 › Safety & Access'],
    category: 'lark',
    step: 2,
    fieldAnchor: 'lark-peer-bots',
    keywords: ['同伴机器人', '机器人互聊', '互聊', 'peerBotsAllowed', 'allowedBots', 'peer bot']
  },
  {
    id: 'lark-bot-custom-domain',
    kind: 'field',
    titleBi: ['飞书国际版（Lark）与私有化开放平台域名', 'Lark Global & Private Deployment Domain'],
    descriptionBi: ['配置自定义飞书 OpenAPI 与 OAuth 域名，适配 Lark 海外版或企业私有化部署', 'Set custom OpenAPI and OAuth base URLs for Lark Global or private deployments'],
    breadcrumbBi: ['飞书机器人 › 第 1 步 › JWT 鉴权与私有化域名', 'Lark Bots › Step 1 › Custom Domain'],
    category: 'lark',
    step: 1,
    fieldAnchor: 'lark-custom-domain',
    expandAdvancedGroup: 'lark-auth-domain-advanced',
    inAdvanced: true,
    keywords: ['私有化域名', '国际版', '海外版', 'oauth', 'open.larksuite.com', 'siyouhua', 'domain', 'oauthBaseUrl']
  },
  {
    id: 'lark-bot-group-tools',
    kind: 'field',
    titleBi: ['飞书群消息读取与发送工具权限（Group Tools）', 'Lark Group Read/Send Tools'],
    descriptionBi: ['允许机器人内 Agent 主动查询群聊历史或代发群消息', 'Grant agents tools to inspect Lark group history or send messages'],
    breadcrumbBi: ['飞书机器人 › 第 2 步 › 群工具与前置提示词', 'Lark Bots › Step 2 › Group Tools'],
    category: 'lark',
    step: 2,
    fieldAnchor: 'lark-group-tools',
    expandAdvancedGroup: 'lark-agent-advanced',
    inAdvanced: true,
    keywords: ['群工具', '读群消息', '发群消息', 'qungongju', 'groupToolsEnabled', 'groupToolsAllowSend']
  },
  {
    id: 'lark-bot-agent-model',
    kind: 'field',
    titleBi: ['飞书机器人默认执行 Agent、模型与推理强度', 'Lark Bot Default Agent, Model & Reasoning Effort'],
    descriptionBi: ['第 2 步核心配置：为机器人绑定默认 CLI 助手、模型与思考深度', 'Step 2: Bind default CLI agent, model, and reasoning effort for this bot'],
    breadcrumbBi: ['飞书机器人 › 第 2 步 › 绑定 AI 与安全', 'Lark Bots › Step 2 › Agent & Safety'],
    category: 'lark',
    step: 2,
    fieldAnchor: 'lark-default-agent',
    keywords: ['机器人agent', '机器人模型', '推理强度', '思考深度', '默认agent', 'tuiliqiangdu', 'sikaoshendu', 'defaultAgentId', 'defaultModel', 'reasoningEffort', 'step 2']
  },
  {
    id: 'lark-bot-ack-reaction',
    kind: 'field',
    titleBi: ['飞书机器人收到消息自动贴确认表情（默认 OnIt）', 'Lark Bot Auto-React Arrival Ack Emoji (Default OnIt)'],
    descriptionBi: ['独立控制机器人收到消息时是否自动贴确认表情及具体飞书表情代码（默认固定 OnIt，不影响入站表情监听与触发）', 'Independently configure arrival ack reaction toggle and exact Lark emoji code (fixed OnIt by default, decoupled from inbound reactions)'],
    breadcrumbBi: ['飞书机器人 › 第 1 步 › 飞书消息呈现、卡片与同步', 'Lark Bots › Step 1 › Messages, Cards & Sync'],
    category: 'lark',
    step: 1,
    fieldAnchor: 'lark-ack-reaction',
    expandAdvancedGroup: 'lark-display-advanced',
    inAdvanced: true,
    keywords: ['确认表情', '收到消息表情', '自动贴表情', 'OnIt', '在办了', 'ack', 'ackReactionEnabled', 'ackReactionEmoji', 'querenbiaoqing', 'tiebiaoqing', 'emoji_type']
  },
  {
    id: 'lark-bot-reaction-confirmation',
    kind: 'field',
    titleBi: ['飞书机器人表情回应与交互确认范围', 'Lark Bot Emoji Reactions & Confirmation Scope'],
    descriptionBi: ['配置入站表情监听总开关、机器人消息/交互卡表情确认范围与文字回执（独立于出站自动贴确认表情与按机器人表情触发任务）', 'Configure inbound reaction switch, confirmation scope on bot messages/cards, and confirmation replies (separate from outbound ack emoji & per-bot Emoji Trigger)'],
    breadcrumbBi: ['飞书机器人 › 第 1 步 › 飞书消息呈现、卡片与同步', 'Lark Bots › Step 1 › Messages, Cards & Sync'],
    category: 'lark',
    step: 1,
    fieldAnchor: 'lark-reaction-confirmation',
    expandAdvancedGroup: 'lark-display-advanced',
    inAdvanced: true,
    keywords: ['表情回应', '表情确认', '交互卡确认', '待确认卡片', 'biaoqingqueren', 'biaoqinghuiying', 'reactionResponseEnabled', 'reactionConfirmation', 'pending_only', 'bot_messages', 'ackReply']
  },
  {
    id: 'lark-reaction-trigger',
    kind: 'field',
    titleBi: ['表情触发任务（按机器人独立配置，支持飞书内 /reaction 修改）', 'Emoji Reaction Trigger (Per-Bot Rules & In-Lark /reaction)'],
    descriptionBi: ['按每个飞书机器人独立开启表情触发，配置触发表情、命中路由与结果回发；管理员也可在飞书内发 /reaction 快捷修改', 'Configure per-bot Emoji Trigger rules (toggle, emojis, route, reply back); admins can also edit via /reaction in Lark'],
    breadcrumbBi: ['飞书机器人 › 表情触发', 'Lark Bots › Emoji Trigger'],
    category: 'lark',
    subTab: 'reaction-trigger',
    fieldAnchor: 'reaction-trigger-enabled',
    keywords: ['表情', '表情触发', '贴表情', 'reaction', 'ok表情', '点赞触发', '派活', 'biaoqing', 'biaoqingchufa', 'tiebiaoqing', 'bq', 'bqcf', 'emoji', 'reactionTriggerEnabled', 'reactionTriggerEmoji', 'reactionTriggerEmojis', 'reactionTrigger', 'trigger', '飞书机器人表情', '/reaction']
  },
  {
    id: 'lark-reaction-reply',
    kind: 'field',
    titleBi: ['表情触发结果发回飞书（回复发回飞书开关）', 'Send Reaction Trigger Replies Back to Lark'],
    descriptionBi: ['控制该机器人表情触发执行完成后，是否将 AI 最终回答静默回复回原飞书消息或话题', 'Control whether results from this bot\'s emoji-triggered tasks are posted back to the Lark message or thread'],
    breadcrumbBi: ['飞书机器人 › 表情触发', 'Lark Bots › Emoji Trigger'],
    category: 'lark',
    subTab: 'reaction-trigger',
    fieldAnchor: 'reaction-reply-enabled',
    keywords: ['回复发回飞书', '表情回复', '发回飞书', '表情结果', 'fahui', 'huifufahui', 'reactionReplyEnabled', 'reactionReplyMode', 'reply back']
  },
  {
    id: 'lark-reaction-bots',
    kind: 'field',
    titleBi: ['多机器人表情触发定向与同群仲裁（按机器人维度）', 'Multi-Bot Reaction Direction & Arbitration (Per-Bot)'],
    descriptionBi: ['配置目标消息范围、隐式定向响应、同群多机器人选择卡仲裁以及一键应用规则到全部机器人', 'Configure target message scope, implicit bot direction, multi-bot arbitration, and batch apply to all bots'],
    breadcrumbBi: ['飞书机器人 › 表情触发 › 高级规则', 'Lark Bots › Emoji Trigger › Advanced'],
    category: 'lark',
    subTab: 'reaction-trigger',
    fieldAnchor: 'reaction-trigger-bots',
    expandAdvancedGroup: 'reaction-trigger-advanced',
    keywords: ['绑定机器人', '监听机器人', '多机器人', '定向', '隐式定向', '仲裁', '选机器人', 'bangdingjiqiren', 'duojiqiren', 'dingxiang', 'reactionTriggerBotAppIds', 'reactionTriggerTargetScope', 'reactionTriggerDirected', 'reactionTriggerMultiBotMode', 'own_bot_messages', 'all_messages']
  },
  {
    id: 'lark-listener-pipeline',
    kind: 'field',
    titleBi: ['飞书监听链路独立面板（WS 长连接 / 订阅权限 / 覆盖群 / 一键恢复）', 'Lark Listener Pipeline Panel (WS / Permissions / Chats / Recover)'],
    descriptionBi: ['按机器人独立查看 WS 长连接、im.message.reaction.created_v1 权限、已入群数与最近事件忽略原因，支持一键恢复监听', 'Monitor per-bot WebSocket links, reaction permissions, joined chat coverage, and recent events with one-click recovery'],
    breadcrumbBi: ['飞书机器人 › 监听链路', 'Lark Bots › Listener Links'],
    category: 'lark',
    subTab: 'listener-pipeline',
    fieldAnchor: 'lark-listener-pipeline',
    keywords: ['监听链路', '长连接', 'WS', '入群覆盖', '重连', '恢复监听', 'listener', 'pipeline', 'jiantinglianlu', 'changlianjie', 'reaction-diagnostics']
  },
  {
    id: 'lark-reaction-diagnostics',
    kind: 'field',
    titleBi: ['表情触发路由、会话复用粒度（按群/话题/消息）与实时诊断', 'Reaction Trigger Route, Session Scope & Live Diagnostics'],
    descriptionBi: ['配置表情触发独立会话复用粒度、多机器人定向规则，并在监听链路面板排查群覆盖与逐应用诊断', 'Tune independent session scope and multi-bot direction, or inspect per-bot diagnostics in Listener Links'],
    breadcrumbBi: ['飞书机器人 › 表情触发 › 高级规则', 'Lark Bots › Emoji Trigger › Advanced'],
    category: 'lark',
    subTab: 'reaction-trigger',
    fieldAnchor: 'reaction-trigger-advanced',
    expandAdvancedGroup: 'reaction-trigger-advanced',
    inAdvanced: true,
    keywords: ['表情诊断', '表情路由', '话题隔离', '按群', '按话题', '按消息', '群覆盖', '多机器人定向', 'reactionSessionScope', 'reactionTriggerRoute', 'reactionTriggerTargetScope', 'diagnostics', 'biaoqingzhenduan']
  },
  {
    id: 'lark-bot-group-session-scope',
    kind: 'field',
    titleBi: ['飞书机器人会话路由（独立会话 / 发送给主会话）与群聊归属', 'Lark Bot Session Route (Isolated / Main Session) & Group Scope'],
    descriptionBi: ['选择进入独立会话（全群共享 / 按人隔离 / 每次新开）或统一汇入主会话，并设置无主会话时的回退策略', 'Route bot turns to isolated sessions (shared chat / per user / per turn) or Main Session with fallback guardrails'],
    breadcrumbBi: ['飞书机器人 › 第 2 步 › 会话路由与群聊归属', 'Lark Bots › Step 2 › Session Route & Scope'],
    category: 'lark',
    step: 2,
    fieldAnchor: 'lark-session-route',
    keywords: ['会话路由', '发送给主会话', '主会话', '群聊共享', '会话隔离', '会话归属', '每次新开', '按群', '按人', '同群共享', 'huihualuyou', 'zhuhuihua', 'qunliaogongxiang', 'huihuageli', 'meicixinkai', 'sessionRoute', 'mainRouteFallback', 'groupSessionScope', 'per_turn', 'shared chat', 'isolated', 'main session']
  },
  {
    id: 'lark-bot-group-main-reply-mode',
    kind: 'field',
    titleBi: ['飞书群主对话流 @ 触发回复方式（直接回复 / 自动新建话题）', 'Lark Group Main-Stream @Mention Reply (Direct / Auto-New Thread)'],
    descriptionBi: ['配置在普通群主对话流直接 @ 机器人时直接引用回复，还是自动新建话题回复并按话题管理上下文', 'Choose whether @mentioning the bot in a normal group main stream replies directly or auto-creates a thread with thread-scoped context'],
    breadcrumbBi: ['飞书机器人 › 第 2 步 › 群主对话流 @ 触发回复方式', 'Lark Bots › Step 2 › Group Main-Stream @Mention Reply'],
    category: 'lark',
    step: 2,
    fieldAnchor: 'group-main-reply-mode',
    keywords: ['群主对话流', '自动新建话题', '新建话题', '话题回复', '直接回复主流', '主对话流', 'reply_in_thread', 'groupMainReplyMode', 'auto thread', 'new thread', 'direct reply', 'huatihuifu', 'xinjianhuati', 'zidongxinjianhuati', 'qunzhuduihualiu']
  },
  {
    id: 'lark-bot-pre-inject-prompt',
    kind: 'field',
    titleBi: ['飞书机器人前置提示词（Pre-inject Prompt）与群工具', 'Lark Bot Pre-inject Prompt & Group Tools'],
    descriptionBi: ['为飞书对话自动附加系统前置提示词，以及是否允许读取/发送群消息工具', 'Configure pre-injected system prompt and Lark group message tools'],
    breadcrumbBi: ['飞书机器人 › 第 2 步 › 群工具与前置提示词', 'Lark Bots › Step 2 › Group Tools & Prompt'],
    category: 'lark',
    step: 2,
    fieldAnchor: 'lark-pre-inject-prompt',
    expandAdvancedGroup: 'lark-agent-advanced',
    inAdvanced: true,
    keywords: ['提示词', '前置提示词', '预注入', 'system prompt', '群工具', 'tishici', 'qianzhi', 'yuzhuru', 'qungongju', 'preInjectPrompt', 'groupTools', 'prompt']
  },
  {
    id: 'lark-bot-gate',
    kind: 'field',
    titleBi: ['飞书高风险操作门禁与审批拦截（Gate / Hook）', 'Lark Security Gate & High-Risk Approval'],
    descriptionBi: ['配置软/硬门禁、高风险命令正则表达式、审批人白名单与本地 Hook 安装', 'Configure soft/hard gates, high-risk regex patterns, approvers, and local Hook setup'],
    breadcrumbBi: ['飞书机器人 › 第 2 步 › 精细门禁与高风险正则', 'Lark Bots › Step 2 › Security Gate'],
    category: 'lark',
    step: 2,
    fieldAnchor: 'lark-gate-config',
    expandAdvancedGroup: 'lark-gate-advanced',
    inAdvanced: true,
    keywords: ['门禁', '安全门禁', '高风险', '审批', '自动执行', '权限模式', 'hook', '高风险正则', 'menjin', 'gaofengxian', 'shenpi', 'mj', 'gfx', 'gate', 'softGate', 'hardGate', 'highRiskPattern', 'approval']
  },
  {
    id: 'lark-avatar',
    kind: 'category',
    titleKey: 'settings.search.larkAvatar.title',
    descriptionKey: 'settings.search.larkAvatar.desc',
    breadcrumbBi: ['AI 飞书分身', 'Lark Avatar'],
    category: 'lark-avatar',
    subTab: 'settings',
    fieldAnchor: 'avatar-connection',
    keywords: ['飞书', '替身', '分身', '个人飞书', '扫码登录', '私聊', '草稿', 'feishu', 'tishen', 'feishutishen', 'fenshen', 'feishufenshen', 'siliao', 'caogao', 'fs', 'ts', 'fsts', 'avatar', 'lark', 'personal']
  },
  {
    id: 'avatar-wake-commands',
    kind: 'field',
    titleBi: ['飞书分身唤醒规则 Tab 配置（自由增删 /ai、@我、自定义前缀）', 'Lark Avatar Wake Rule Tabs (Add / Edit / Delete Rules)'],
    descriptionBi: ['自由新增、编辑与删除唤醒规则（/ai、@我、/ask 等），每条规则独立设置 Agent、模型、推理强度、上下文、会话路由与回复方式', 'Freely add, edit, and delete wake rules (/ai, @Me, /ask, etc.), each with independent Agent, model, effort, context, routing, and reply settings'],
    breadcrumbBi: ['AI 飞书分身 › 设置 › 唤醒规则', 'Lark Avatar › Settings › Wake Rules'],
    category: 'lark-avatar',
    subTab: 'settings',
    fieldAnchor: 'avatar-wake-commands',
    keywords: ['唤醒规则', '唤醒指令', '分指令', '按指令', '指令tab', '/ai', '/ask', '@我', '@自己', 'huanxingguize', 'huanxingzhiling', 'fenzhiling', 'wakeCommands', 'wake command', 'wake rules', 'trigger tabs', 'mention']
  },
  {
    id: 'avatar-listening-scope',
    kind: 'field',
    titleBi: ['飞书分身收消息范围（全部会话 / 指定会话）', 'Lark Avatar Listening Scope (All / Specific Chats)'],
    descriptionBi: ['选择个人分身监听全部可见会话，或仅监听指定的私聊/群聊', 'Select whether your personal Lark Avatar monitors all visible chats or specific chats only'],
    breadcrumbBi: ['AI 飞书分身 › 设置 › 收消息范围', 'Lark Avatar › Settings › Listening Scope'],
    category: 'lark-avatar',
    subTab: 'settings',
    fieldAnchor: 'listening-scope',
    keywords: ['收消息范围', '监听群聊', '指定会话', 'jiantingqun', 'listenChats', 'scope']
  },
  {
    id: 'avatar-message-route',
    kind: 'field',
    titleBi: ['飞书分身对话路由（汇入主会话 vs 独立分身会话）', 'Lark Avatar Message Route (Main Session vs Avatar Session)'],
    descriptionBi: ['在各唤醒规则内决定收到的飞书私聊/群消息进入主会话统一收口，还是独立分身会话处理', 'Choose per wake rule whether incoming Lark Avatar messages route to your Main Session or an isolated Avatar session'],
    breadcrumbBi: ['AI 飞书分身 › 设置 › 唤醒规则', 'Lark Avatar › Settings › Wake Rules'],
    category: 'lark-avatar',
    subTab: 'settings',
    fieldAnchor: 'message-route',
    keywords: ['主会话', '汇入主会话', '独立会话', '进哪聊', '对话路由', '消息路由', 'zhuhuihua', 'dulihuihua', 'huiru', 'messageRoute', 'route', 'main session', 'avatar session']
  },
  {
    id: 'avatar-reply-forward-mode',
    kind: 'field',
    titleBi: ['飞书分身回复转发策略（仅发终稿 / 流式转发 / 仅本地）', 'Lark Avatar Reply Forward Mode (Final Only / All / Local Only)'],
    descriptionBi: ['在各唤醒规则内控制 AI 回答是只把最终结论发回飞书、逐段转发过程文本，还是仅在本地留存', 'Choose per wake rule whether to forward only the final reply, all progress chunks, or keep replies local'],
    breadcrumbBi: ['AI 飞书分身 › 设置 › 唤醒规则', 'Lark Avatar › Settings › Wake Rules'],
    category: 'lark-avatar',
    subTab: 'settings',
    fieldAnchor: 'reply-forward-mode',
    keywords: ['仅发终稿', '回复转发', '谁来回', '不在飞书回复', '过程文本', '流式', 'zhonggao', 'huifuzhuanfa', 'replyForwardMode', 'final_only', 'forward']
  },
  {
    id: 'avatar-emoji-receipt',
    kind: 'field',
    titleBi: ['收到消息贴确认表情回执（仅已读确认，非触发任务）', 'Arrival Ack Emoji Read Receipt (Acknowledgement Only)'],
    descriptionBi: ['分身触发后在原消息上贴 1 个指定确认表情（如 OnIt）表示已读收到；与「表情触发任务」完全独立', 'Add 1 chosen acknowledgement emoji (such as OnIt) on incoming messages as a read receipt (separate from Emoji Triggers)'],
    breadcrumbBi: ['AI 飞书分身 › 设置 › 分身基础设置', 'Lark Avatar › Settings › Basic Settings'],
    category: 'lark-avatar',
    subTab: 'settings',
    fieldAnchor: 'emoji-reactions',
    keywords: ['表情回执', '已读表情', '确认表情', '表情确认', '表情', 'OnIt', 'biaoqinghuizhi', 'yidubiaoqing', 'querenbiaoqing', 'emojiReactions', 'ackReactionEmoji', 'read receipt', 'ack emoji', 'emoji', 'reaction']
  },
  {
    id: 'avatar-reply-style',
    kind: 'field',
    titleBi: ['飞书分身回复位置、触发前缀、落款签名与上下文条数', 'Lark Avatar Reply Placement, Prefix, Signature & Context'],
    descriptionBi: ['在各唤醒规则内独立调整话题内回复、消息触发前缀、回复落款签名与附带的历史消息条数', 'Customize thread reply placement, trigger prefix, reply signature, and context message count per wake rule'],
    breadcrumbBi: ['AI 飞书分身 › 设置 › 唤醒规则', 'Lark Avatar › Settings › Wake Rules'],
    category: 'lark-avatar',
    subTab: 'settings',
    fieldAnchor: 'avatar-wake-commands',
    keywords: ['签名', '落款', '触发前缀', '上下文条数', '话题回复', '引用回复', '提示词', 'qianming', 'qianzhui', 'shangxiawen', 'replySignature', 'triggerPrefix', 'contextMessages', 'replyInTopic', 'signature']
  },
  {
    id: 'avatar-runtime-timeout',
    kind: 'field',
    titleBi: ['飞书分身单轮超时、会话隔离粒度与历史消息清理', 'Lark Avatar Timeout, Session Scope & Inbox Retention'],
    descriptionBi: ['在各唤醒规则内配置单次执行超时秒数、工作区路径与隔离粒度，并在维护区管理消息记录留存上限', 'Configure agent timeout seconds, workspace, and isolation scope per wake rule, plus inbox retention cleanup in Maintenance'],
    breadcrumbBi: ['AI 飞书分身 › 设置 › 维护与记录留存', 'Lark Avatar › Settings › Maintenance & Retention'],
    category: 'lark-avatar',
    subTab: 'settings',
    fieldAnchor: 'avatar-inbox-retention',
    expandAdvancedGroup: 'avatar-runtime-advanced',
    inAdvanced: true,
    keywords: ['超时', 'timeout', '阻塞', '等待', '记忆', '留存', '清理', '收件箱', 'chaoshi', 'jiyi', 'liucun', 'qingli', 'agentTimeoutSeconds', 'contextScope', 'inboxMaxItems', 'retention', 'cleanup']
  },
  {
    id: 'avatar-agent-model',
    kind: 'field',
    titleBi: ['飞书分身执行大脑（Agent、模型与推理强度）', 'Lark Avatar Agent, Model & Reasoning Effort'],
    descriptionBi: ['为每条唤醒规则指定使用的 CLI 助手、模型与思考深度', 'Select which CLI agent, model, and reasoning effort power each wake rule'],
    breadcrumbBi: ['AI 飞书分身 › 设置 › 唤醒规则', 'Lark Avatar › Settings › Wake Rules'],
    category: 'lark-avatar',
    subTab: 'settings',
    fieldAnchor: 'avatar-agent-model',
    keywords: ['分身模型', '分身agent', '执行大脑', 'fenshenmoxing', 'avatar model', 'avatar agent']
  },
  {
    id: 'avatar-trigger-prefix',
    kind: 'field',
    titleBi: ['飞书分身消息触发前缀与落款签名', 'Lark Avatar Trigger Prefix & Reply Signature'],
    descriptionBi: ['在唤醒规则中自定义消息触发前缀（如 /ai、/ask）并配置自动回复落款签名', 'Customize trigger prefixes (e.g. /ai, /ask) and reply signatures per wake rule'],
    breadcrumbBi: ['AI 飞书分身 › 设置 › 唤醒规则', 'Lark Avatar › Settings › Wake Rules'],
    category: 'lark-avatar',
    subTab: 'settings',
    fieldAnchor: 'avatar-trigger-prefix',
    keywords: ['触发前缀', '落款签名', '前缀', 'chufaqianzhui', 'luokuan', 'triggerPrefix', 'replySignature']
  },
  {
    id: 'avatar-memory-scope',
    kind: 'field',
    titleBi: ['飞书分身会话隔离粒度（同群共用 / 按话题独立 / 每条新开）', 'Lark Avatar Session Isolation Scope (Chat / Thread / Message)'],
    descriptionBi: ['按每条唤醒规则决定独立替身会话是同群共用、按话题独立，还是每条消息新开', 'Choose per wake rule whether Avatar sessions are shared per chat, isolated per thread, or fresh per message'],
    breadcrumbBi: ['AI 飞书分身 › 设置 › 唤醒规则', 'Lark Avatar › Settings › Wake Rules'],
    category: 'lark-avatar',
    subTab: 'settings',
    fieldAnchor: 'avatar-context-scope',
    keywords: ['锚点记忆', '整群记忆', '记忆作用域', '隔离粒度', 'maodian', 'contextScope', 'sessionScope', 'anchor']
  },
  {
    id: 'avatar-inbox-cleanup',
    kind: 'field',
    titleBi: ['飞书分身收件箱留存上限与一键清理', 'Lark Avatar Inbox Retention Limit & Cleanup'],
    descriptionBi: ['设定本地收件箱最多保留条数、预警阈值并手动清理历史记录', 'Configure max stored inbox items, cleanup threshold, and manual inbox purge'],
    breadcrumbBi: ['AI 飞书分身 › 设置 › 维护与记录留存', 'Lark Avatar › Settings › Maintenance & Retention'],
    category: 'lark-avatar',
    subTab: 'settings',
    fieldAnchor: 'avatar-inbox-retention',
    expandAdvancedGroup: 'avatar-runtime-advanced',
    inAdvanced: true,
    keywords: ['收件箱清理', '历史消息清理', '留存上限', 'shoujianxiang', 'inboxMaxItems', 'inboxCleanupWarnThreshold', 'cleanup']
  },
  {
    id: 'lark-watch-wizard',
    kind: 'field',
    titleBi: ['智能值守向导（自然语言生成监听规则 + 历史试跑）', 'Smart Watch Wizard (NL Rule Draft + Dry-Run)'],
    descriptionBi: ['通过场景模板或一句话描述生成带保守护栏的飞书监听规则草稿，经历史消息试跑确认后再启用', 'Generate guarded Lark watch rule drafts from templates or natural language, verify via dry-run, then enable'],
    breadcrumbBi: ['群消息自动触发 › 智能值守向导', 'Regex Triggers › Smart Watch Wizard'],
    category: 'lark-regex',
    fieldAnchor: 'lark-watch-wizard',
    keywords: ['智能值守', '值守向导', '自然语言规则', '自动感知', '告警分诊', '技术求助值班', '关键词值班', '会议通知提取', '历史试跑', 'zhinengzhishou', 'zhishou', 'xiangdao', 'zidongganzhi', 'watch', 'wizard', 'lark watch', 'triage', 'dry-run']
  },
  {
    id: 'lark-watch-context-window',
    kind: 'field',
    titleBi: ['智能值守上下文双上限（条数 + 时间窗 / 安静群不回退）', 'Watch Context Dual Cap (Count + Max Age Window)'],
    descriptionBi: ['同时限制带入 Agent 的群历史消息条数与时间窗（如 5 条 / 近 10 分钟），安静群不足不回退，引用原消息豁免', 'Cap injected group history by both message count and time window (e.g. 5 msgs / 10m) with quiet-group no-fallback and quoted parent exemption'],
    breadcrumbBi: ['群消息自动触发 › 智能值守 › 护栏与上下文窗', 'Regex Triggers › Smart Watch › Guard & Window'],
    category: 'lark-regex',
    fieldAnchor: 'lark-watch-context-window',
    keywords: ['时间窗', '上下文双上限', '条数上限', '近10分钟', '安静群', '引用豁免', 'shijianchuang', 'shangxiawen', 'contextMaxAgeMinutes', 'contextMessages', 'dual cap', 'quiet group']
  },
  {
    id: 'lark-watch-advanced',
    kind: 'field',
    titleBi: ['智能值守高级规则编辑器（卡片字段 / LLM 精判 / 限流护栏）', 'Smart Watch Advanced Editor (Card Field / LLM Judge / Guardrails)'],
    descriptionBi: ['精细编辑匹配条件树、LLM 判定阈值、话题/静默/只记录交付策略与冷却/并发护栏', 'Fine-tune match condition trees, LLM judge threshold, thread/quiet/none delivery, and rate/concurrency guardrails'],
    breadcrumbBi: ['群消息自动触发 › 智能值守 › 高级编辑', 'Regex Triggers › Smart Watch › Advanced Edit'],
    category: 'lark-regex',
    fieldAnchor: 'lark-watch-advanced',
    keywords: ['高级编辑', '卡片字段', 'LLM精判', '置信阈值', '冷却', '并发上限', '一键停用', 'cardField', 'WatchLlmJudge', 'cooldownSeconds', 'allowBots', 'advanced watch']
  },
  {
    id: 'lark-regex',
    kind: 'category',
    titleKey: 'settings.search.larkRegex.title',
    descriptionKey: 'settings.search.larkRegex.desc',
    breadcrumbBi: ['群消息自动触发', 'Regex Triggers'],
    category: 'lark-regex',
    fieldAnchor: 'lark-regex-editor',
    keywords: ['飞书', '群聊', '群消息', '正则', '关键词', '唤起', '自动触发', '监听规则', 'feishu', 'qunliao', 'zhengze', 'huanqi', 'qunliaozhengze', 'guanjianci', 'fs', 'zz', 'qlzz', 'regex', 'trigger', 'keyword', 'lark']
  },
  {
    id: 'lark-regex-filter-advanced',
    kind: 'field',
    titleBi: ['群自动触发发送人过滤、正则 Flags 与话题策略', 'Regex Trigger Sender Filter, Flags & Thread Policy'],
    descriptionBi: ['忽略机器人消息、排除指定发送人、调整正则标志位与同话题触发频率', 'Ignore bot messages, exclude specific senders, set regex flags & thread trigger policy'],
    breadcrumbBi: ['群消息自动触发 › 过滤与高级参数', 'Regex Triggers › Filter & Advanced'],
    category: 'lark-regex',
    fieldAnchor: 'regex-filter-advanced',
    expandAdvancedGroup: 'regex-filter-advanced',
    inAdvanced: true,
    keywords: ['发送人过滤', '发送人策略', '白名单', '全群人类成员', '仅指定群成员', '防刷限流', '忽略机器人', '正则flags', '冷却', '防抖', 'guolv', 'huluejiqiren', 'ignoreBotMessages', 'ignoredSenderIds', 'senderPolicy', 'allowedSenderIds', 'rateLimitMaxPerMinute', 'flags', 'threadTriggerPolicy']
  },
  {
    id: 'lark-regex-backfill',
    kind: 'field',
    titleBi: ['群消息正则历史试跑与批量回扫补偿', 'Regex Trigger History Preview & Batch Backfill'],
    descriptionBi: ['拉取群历史消息实时试跑正则高亮，并对漏触发消息执行批量回扫补跑', 'Preview regex highlights on past group messages and batch backfill missed triggers'],
    breadcrumbBi: ['群消息自动触发 › 历史试跑与批量回扫', 'Regex Triggers › Backfill & Preview'],
    category: 'lark-regex',
    fieldAnchor: 'regex-backfill-advanced',
    expandAdvancedGroup: 'regex-backfill-advanced',
    inAdvanced: true,
    keywords: ['回扫', '补偿', '历史试跑', '批量补跑', 'huisao', 'buchang', 'backfill', 'history preview']
  },
  {
    id: 'notifications',
    kind: 'category',
    titleKey: 'settings.search.notifications.title',
    descriptionKey: 'settings.search.notifications.desc',
    breadcrumbBi: ['消息与打扰控制', 'Notifications'],
    category: 'notifications',
    section: 'notifications-rules',
    fieldAnchor: 'notifications-master',
    keywords: ['通知', '提醒', '渠道', '消息提醒', '任务完成提醒', '审批提醒', 'tongzhi', 'tixing', 'qudao', 'tz', 'tx', 'tzqd', 'notification', 'notifications', 'notify', 'alert']
  },
  {
    id: 'notifications-local',
    kind: 'section',
    titleBi: ['本机桌面弹窗与提示时机', 'Local Desktop Popups & Timing'],
    descriptionBi: ['控制浏览器/桌面原生系统弹窗开关，以及仅后台触发还是切走会话即提醒', 'Configure native desktop popups and whether they fire only in background or on inactive tabs'],
    breadcrumbBi: ['消息与打扰控制 › 本机提醒', 'Notifications › Local Alerts'],
    category: 'notifications',
    section: 'notifications-local',
    fieldAnchor: 'notifications-local-popup',
    keywords: ['弹窗', '桌面提醒', '系统通知', '后台弹窗', 'tanchuang', 'zhuomiantixing', 'popup', 'popupWhen', 'desktop notification', 'systemPopup']
  },
  {
    id: 'notifications-sound',
    kind: 'field',
    titleBi: ['提示音、音色主题、音量与 Dock 角标红点', 'Notification Sound, Theme, Volume & Dock Badge'],
    descriptionBi: ['开启或静音提示音，选择 Chime / Soft / Crystal 音色、调节音量与标签页红点', 'Toggle sound alerts, pick Chime/Soft/Crystal themes, tune volume, and Dock/tab badges'],
    breadcrumbBi: ['消息与打扰控制 › 提示音与角标细节', 'Notifications › Sound & Badges'],
    category: 'notifications',
    section: 'notifications-local',
    fieldAnchor: 'notifications-sound-advanced',
    expandAdvancedGroup: 'notifications-sound-advanced',
    inAdvanced: true,
    keywords: ['声音', '提示音', '音量', '静音', '音效', '角标', '红点', 'shengyin', 'tishiyin', 'yinliang', 'jingyin', 'yinxiao', 'sy', 'tsy', 'sound', 'audio', 'volume', 'mute', 'chime', 'badge', 'dock']
  },
  {
    id: 'notifications-anti-spam',
    kind: 'field',
    titleBi: ['防打扰节流、合并窗口与监听会话范围', 'Anti-Spam Throttling, Coalescing & Session Scopes'],
    descriptionBi: ['设置最短运行时长阈值、合并窗口、离开判定秒数，以及子任务/定时任务是否提醒', 'Set minimum duration, coalesce window, away-only remote push, and subtask/schedule scopes'],
    breadcrumbBi: ['消息与打扰控制 › 防打扰与会话范围', 'Notifications › Anti-Spam & Scopes'],
    category: 'notifications',
    section: 'notifications-rules',
    fieldAnchor: 'notifications-anti-spam',
    expandAdvancedGroup: 'notifications-anti-spam',
    inAdvanced: true,
    keywords: ['防打扰', '降噪', '节流', '合并窗口', '离开时推送', '免打扰', 'fangdarao', 'jiangzao', 'jieliu', 'miandarao', 'fdr', 'anti-spam', 'antispam', 'throttle', 'coalesce', 'away', 'scopes', 'minDurationSec']
  },
  {
    id: 'notifications-events',
    kind: 'field',
    titleBi: ['通知触发事件（任务完成 / 任务失败 / 等待审批）', 'Notification Trigger Events (Completed / Failed / Approval)'],
    descriptionBi: ['精细勾选需要提醒的事件类型，例如专注时只保留失败与审批提醒', 'Choose which lifecycle events trigger alerts: completed, failed, or waiting approval'],
    breadcrumbBi: ['消息与打扰控制 › 触发事件', 'Notifications › Trigger Events'],
    category: 'notifications',
    section: 'notifications-rules',
    fieldAnchor: 'notifications-events',
    keywords: ['触发事件', '完成提醒', '失败提醒', '等待审批', 'chufashijian', 'completed', 'failed', 'waitingApproval']
  },
  {
    id: 'notifications-away-only',
    kind: 'field',
    titleBi: ['离开电脑时才推送远程通知（Away Mode）', 'Remote Push Only When Away'],
    descriptionBi: ['人在电脑前操作 Web 控制台时不重复发飞书/Webhook，离开超过设定秒数再推送', 'Suppress remote Lark/Webhook alerts while active at your desk; send only when away'],
    breadcrumbBi: ['消息与打扰控制 › 防打扰与会话范围', 'Notifications › Anti-Spam'],
    category: 'notifications',
    section: 'notifications-rules',
    fieldAnchor: 'notifications-remote-away',
    expandAdvancedGroup: 'notifications-anti-spam',
    inAdvanced: true,
    keywords: ['离开推送', '人在电脑前', '远程推送', 'likai', 'remoteOnlyWhenAway', 'awayAfterSec']
  },
  {
    id: 'notifications-scopes',
    kind: 'field',
    titleBi: ['通知会话范围（普通会话 / 小猫子任务 / 定时任务）', 'Notification Session Scopes (Normal / Subtasks / Schedules)'],
    descriptionBi: ['分别控制普通会话、主会话子任务以及定时任务是否发送通知（或仅失败提醒）', 'Toggle alerts independently for normal chats, assistant subtasks, and scheduled runs'],
    breadcrumbBi: ['消息与打扰控制 › 防打扰与会话范围', 'Notifications › Session Scopes'],
    category: 'notifications',
    section: 'notifications-rules',
    fieldAnchor: 'notifications-scopes',
    expandAdvancedGroup: 'notifications-anti-spam',
    inAdvanced: true,
    keywords: ['会话范围', '子任务通知', '定时任务通知', 'huihuafanwei', 'normalSessions', 'assistantSubtasks', 'scheduledSessions']
  },
  {
    id: 'notifications-dock-badge',
    kind: 'field',
    titleBi: ['标签页角标、侧栏未读红点与桌面 Dock 弹跳', 'Tab Title Badge, Sidebar Unread Dot & Dock Bounce'],
    descriptionBi: ['独立控制浏览器标签标题未读数、侧栏红点提示与桌面客户端 Dock 图标弹跳', 'Configure browser tab badges, sidebar unread indicators, and desktop Dock bounce'],
    breadcrumbBi: ['消息与打扰控制 › 提示音与角标细节', 'Notifications › Badges & Dock'],
    category: 'notifications',
    section: 'notifications-local',
    fieldAnchor: 'notifications-badges',
    expandAdvancedGroup: 'notifications-sound-advanced',
    inAdvanced: true,
    keywords: ['未读红点', '标签页角标', 'dock弹跳', 'hongdian', 'jiaobiao', 'tabTitleBadge', 'sidebarUnreadDot', 'desktopBounceAndBadge']
  },
  {
    id: 'notifications-lark-push',
    kind: 'section',
    titleBi: ['飞书主动推送通知与目标群选择', 'Lark Push Notifications & Target Chat'],
    descriptionBi: ['将任务完成/失败/审批事件推送到飞书私聊或指定群（支持选择群或手填 oc_ 群 ID）', 'Push task alerts to Lark DM or a chosen group chat (picker or manual oc_ chat ID)'],
    breadcrumbBi: ['消息与打扰控制 › 飞书推送', 'Notifications › Lark Push'],
    category: 'notifications',
    section: 'notifications-lark',
    fieldAnchor: 'notifications-lark-push',
    keywords: ['飞书推送', '飞书通知', '目标群', 'oc_', '跳过原飞书群', 'feishutuisong', 'feishutongzhi', 'mubiaoqun', 'lark push', 'chatId', 'fallbackReceiveId']
  },
  {
    id: 'notifications-skip-origin-lark',
    kind: 'field',
    titleBi: ['飞书推送跳过原飞书群（防群内重复刷屏）', 'Skip Original Lark Chat on Push Notifications'],
    descriptionBi: ['当会话本身来自飞书群时，避免任务完成后再往同一个群发重复通知卡片', 'Prevent duplicate notification pushes to the same Lark group where the task started'],
    breadcrumbBi: ['消息与打扰控制 › 飞书推送', 'Notifications › Lark Push'],
    category: 'notifications',
    section: 'notifications-lark',
    fieldAnchor: 'notifications-skip-origin-lark',
    keywords: ['跳过原群', '重复通知', 'tiaoguoyuanqun', 'skipOriginalLarkChat']
  },
  {
    id: 'notifications-webhooks',
    kind: 'field',
    titleBi: ['Webhook 推送渠道（钉钉 / 企微 / Bark / ntfy / Slack / Discord）', 'Webhook Channels (DingTalk / WeCom / Bark / ntfy / Slack / Discord)'],
    descriptionBi: ['配置自定义 Webhook 推送地址、Header、密钥签名与事件过滤', 'Configure custom Webhook endpoints, headers, signing secrets, and event filters'],
    breadcrumbBi: ['消息与打扰控制 › Webhook 渠道', 'Notifications › Webhooks'],
    category: 'notifications',
    section: 'notifications-extensions',
    fieldAnchor: 'notifications-webhooks',
    expandAdvancedGroup: 'notifications-webhooks',
    inAdvanced: true,
    keywords: ['webhook', 'webhooks', '钉钉', '企微', '企业微信', 'bark', 'ntfy', 'slack', 'discord', '推送地址', 'dingding', 'qiwei', 'http hook']
  },
  {
    id: 'notifications-shell-hook',
    kind: 'field',
    titleBi: ['本地 Shell Hook 通知脚本', 'Local Shell Hook Command'],
    descriptionBi: ['在任务完成或异常时自动触发本机自定义 Shell 命令并注入事件环境变量', 'Execute a local shell script with event env vars whenever notifications fire'],
    breadcrumbBi: ['消息与打扰控制 › 本地 Shell Hook', 'Notifications › Shell Hook'],
    category: 'notifications',
    section: 'notifications-extensions',
    fieldAnchor: 'notifications-shell',
    expandAdvancedGroup: 'notifications-shell',
    inAdvanced: true,
    keywords: ['shell', 'shell hook', 'command hook', '本地脚本', '命令行通知', 'jiaoben', 'mingling', 'commandHook', 'script', 'hook']
  }
];

function resolveItemTitle(raw: RawSettingsSearchItem, locale: Locale): string {
  if (raw.titleKey) return tWeb(raw.titleKey, undefined, locale);
  return locale === 'en-US' ? raw.titleBi![1] : raw.titleBi![0];
}

function resolveItemDescription(raw: RawSettingsSearchItem, locale: Locale): string {
  if (raw.descriptionKey) return tWeb(raw.descriptionKey, undefined, locale);
  return locale === 'en-US' ? raw.descriptionBi![1] : raw.descriptionBi![0];
}

function toPublicSearchItem(raw: RawSettingsSearchItem, locale: Locale): SettingsSearchItem {
  return {
    id: raw.id,
    kind: raw.kind,
    title: resolveItemTitle(raw, locale),
    description: resolveItemDescription(raw, locale),
    category: raw.category,
    ...(raw.section ? { section: raw.section } : {}),
    ...(raw.fieldAnchor ? { fieldAnchor: raw.fieldAnchor } : {}),
    ...(raw.subTab ? { subTab: raw.subTab } : {}),
    ...(raw.step ? { step: raw.step } : {}),
    ...(raw.expandAdvancedGroup ? { expandAdvancedGroup: raw.expandAdvancedGroup } : {}),
    ...(raw.inAdvanced ? { inAdvanced: raw.inAdvanced } : {}),
    breadcrumb: locale === 'en-US' ? raw.breadcrumbBi[1] : raw.breadcrumbBi[0],
    breadcrumbBi: raw.breadcrumbBi,
    keywords: raw.keywords,
    ...(raw.quickAction ? { quickAction: raw.quickAction } : {}),
    ...(raw.requiresPwaVisible ? { requiresPwaVisible: raw.requiresPwaVisible } : {})
  };
}

export function getSettingsSearchItems(locale: Locale = getCurrentLocale()): readonly SettingsSearchItem[] {
  return RAW_SETTINGS_SEARCH_ITEMS.map(item => toPublicSearchItem(item, locale));
}

export const SETTINGS_SEARCH_ITEMS: readonly SettingsSearchItem[] = getSettingsSearchItems('zh-CN');

const SUGGESTED_TAG_KEYS: readonly WebMessageKey[] = [
  'settings.tag.reaction',
  'settings.tag.webhook',
  'settings.tag.gate',
  'settings.tag.llm',
  'settings.tag.themeStudio',
  'settings.tag.recovery',
  'settings.tag.larkRegex',
  'settings.tag.language'
];

export function getSuggestedSearchTags(locale: Locale = getCurrentLocale()): readonly string[] {
  return SUGGESTED_TAG_KEYS.map(key => tWeb(key, undefined, locale));
}

export const SUGGESTED_SEARCH_TAGS = getSuggestedSearchTags('zh-CN');

const VALID_CATEGORY_IDS = new Set<string>(RAW_SETTINGS_CATEGORIES.map(c => c.id));

const SECTIONS_BY_CATEGORY: Readonly<Partial<Record<SettingsCategoryId, readonly SettingsSectionId[]>>> = {
  general: ['power', 'app', 'appearance', 'input', 'tools'],
  'models-engines': ['llm', 'engines'],
  capabilities: ['side-chat', 'output-plugins'],
  automation: ['assistant', 'task-recovery'],
  notifications: ['notifications-rules', 'notifications-local', 'notifications-lark', 'notifications-extensions']
};

/** 历史二级 Tab / 独立标识到单层扁平分类与平铺区块的兼容映射表。 */
const LEGACY_KEY_MAP: Readonly<Record<string, SettingsNavigationTarget>> = {
  // General & Appearance
  power: { category: 'general', section: 'power' },
  'keep-awake': { category: 'general', section: 'power' },
  autostart: { category: 'general', section: 'power' },
  app: { category: 'general', section: 'app' },
  version: { category: 'general', section: 'app' },
  'version-update': { category: 'general', section: 'app' },
  'auto-update': { category: 'general', section: 'app' },
  appearance: { category: 'general', section: 'appearance' },
  language: { category: 'general', section: 'appearance' },
  input: { category: 'general', section: 'input' },
  'send-shortcut': { category: 'general', section: 'input' },
  'editor-mode': { category: 'general', section: 'input' },
  tools: { category: 'general', section: 'tools' },
  'theme-studio': { category: 'theme-studio' },
  nodes: { category: 'nodes' },
  federation: { category: 'nodes' },
  tunnel: { category: 'nodes' },

  // Old 'agent' category & its 6 sub-tabs
  agent: { category: 'models-engines', section: 'llm' },
  models: { category: 'models-engines', section: 'llm' },
  llm: { category: 'models-engines', section: 'llm' },
  'llm-endpoint': { category: 'models-engines', section: 'llm' },
  engines: { category: 'models-engines', section: 'engines' },
  agents: { category: 'agents' },
  'side-chat': { category: 'capabilities', section: 'side-chat' },
  'output-plugins': { category: 'capabilities', section: 'output-plugins' },
  'ask-user-question': { category: 'capabilities', section: 'output-plugins' },
  schedules: { category: 'schedules' },

  // Automation
  assistant: { category: 'automation', section: 'assistant' },
  'task-recovery': { category: 'automation', section: 'task-recovery' },

  // Old 'lark' sub-tabs & reaction trigger alias (#143)
  bots: { category: 'lark' },
  regex: { category: 'lark-regex' },
  avatar: { category: 'lark-avatar' },
  'reaction-trigger': { category: 'lark', subTab: 'reaction-trigger' },
  'emoji-trigger': { category: 'lark', subTab: 'reaction-trigger' },
  'listener-pipeline': { category: 'lark', subTab: 'listener-pipeline' },

  // Old Notification internal tabs
  rules: { category: 'notifications', section: 'notifications-rules' },
  local: { category: 'notifications', section: 'notifications-local' },
  extensions: { category: 'notifications', section: 'notifications-extensions' },
  'notifications-rules': { category: 'notifications', section: 'notifications-rules' },
  'notifications-local': { category: 'notifications', section: 'notifications-local' },
  'notifications-lark': { category: 'notifications', section: 'notifications-lark' },
  'notifications-extensions': { category: 'notifications', section: 'notifications-extensions' }
};

/**
 * 规范化外部深链或历史二级 Tab 调用，自动映射到单层扁平分类与区块锚点。
 * - `normalizeSettingsTarget('overview')` -> `{ category: 'overview' }`
 * - `normalizeSettingsTarget('general')` -> `{ category: 'general' }`
 * - 全部历史 alias（`agent`/`theme-studio`/`lark`/`notifications`/`assistant`/`task-recovery` 等）保持原映射不变。
 */
export function normalizeSettingsTarget(
  category: SettingsCategoryId | LegacySettingsCategoryId | string = 'general',
  subTabOrSection?: SettingsSubTab | string
): SettingsNavigationTarget {
  // 1. 优先识别显式传入的历史 subTab / section（如 ('general', 'theme-studio')、('agent', 'engines')、('lark', 'regex')）
  if (subTabOrSection && subTabOrSection !== 'main') {
    if (category === 'notifications' && subTabOrSection === 'lark') {
      return { category: 'notifications', section: 'notifications-lark' };
    }
    if (subTabOrSection === 'overview' && category === 'general') {
      return { category: 'general' };
    }
    const mappedSub = LEGACY_KEY_MAP[subTabOrSection];
    if (mappedSub) {
      const isLegacyParent =
        category === 'general' ||
        category === 'agent' ||
        category === 'automation' ||
        category === 'lark' ||
        category === 'lark-avatar' ||
        category === 'notifications';
      if (isLegacyParent || mappedSub.category === category) {
        return mappedSub;
      }
      if (VALID_CATEGORY_IDS.has(category)) {
        return { category: category as SettingsCategoryId };
      }
      return mappedSub;
    }
    if (VALID_CATEGORY_IDS.has(category)) {
      const catId = category as SettingsCategoryId;
      const validSections = SECTIONS_BY_CATEGORY[catId];
      if (validSections?.includes(subTabOrSection as SettingsSectionId)) {
        return { category: catId, section: subTabOrSection as SettingsSectionId };
      }
      return { category: catId };
    }
  }

  // 2. 直接匹配新的一级扁平分类 ID（含 'overview'、'general'、'theme-studio' 等全部 12 项）
  if (VALID_CATEGORY_IDS.has(category)) {
    return { category: category as SettingsCategoryId };
  }

  // 3. 兼容直接把旧分类名或旧 subTab 名作为 category / initialTab 传入
  const mappedCategory = LEGACY_KEY_MAP[category];
  if (mappedCategory) return mappedCategory;

  return { category: 'general' };
}

const LEGACY_AVATAR_REACTION_ANCHORS = new Set([
  'reaction-trigger-enabled',
  'reaction-trigger-bots',
  'reaction-trigger-emoji',
  'reaction-reply-enabled',
  'reaction-trigger-advanced',
  'reaction-session-scope',
  'reaction-multi-bot-direction'
]);

const LEGACY_REACTION_SUBTABS = new Set(['reaction-trigger', 'emoji-trigger']);

const LEGACY_LARK_STEP2_ANCHORS = new Set([
  'lark-workspace',
  'lark-project-root-dir',
  'lark-project-owner-open-id',
  'lark-allowed-users',
  'lark-peer-bots',
  'lark-superagent-settings'
]);
const LEGACY_LARK_STEP2_GROUPS = new Set([
  'lark-access-advanced',
  'lark-workspace-projects-advanced',
  'lark-superagent-advanced'
]);

/**
 * 兼容旧版深链协议（Issue #143 及飞书机器人 Step 2 逻辑归位）：
 * 1. 凡是指向 `lark-avatar` 下的表情触发字段/折叠组，统一自动重定向到 `lark` 域的 `reaction-trigger` 视图；
 * 2. 凡是历史指向 `lark` 第 1 步的工作区 / 访问白名单 / SuperAgent 字段与折叠组，自动归位到第 2 步「绑定 AI 与安全」。
 */
export function normalizeSettingsDeepLink(target: SettingsDeepLinkTarget): SettingsDeepLinkTarget {
  const isReactionTarget = Boolean(
    (target.subTab && LEGACY_REACTION_SUBTABS.has(target.subTab))
    || target.expandAdvancedGroup === 'reaction-trigger-advanced'
    || (target.fieldAnchor && LEGACY_AVATAR_REACTION_ANCHORS.has(target.fieldAnchor))
  );
  if (target.category === 'lark-avatar' && isReactionTarget) {
    return {
      ...target,
      category: 'lark',
      subTab: 'reaction-trigger'
    };
  }
  if (target.category === 'lark' && isReactionTarget && target.subTab !== 'reaction-trigger') {
    return {
      ...target,
      subTab: 'reaction-trigger'
    };
  }
  if (
    target.category === 'lark'
    && (
      (target.fieldAnchor && LEGACY_LARK_STEP2_ANCHORS.has(target.fieldAnchor))
      || (target.expandAdvancedGroup && LEGACY_LARK_STEP2_GROUPS.has(target.expandAdvancedGroup))
    )
    && target.step !== 2
  ) {
    return {
      ...target,
      step: 2
    };
  }
  return target;
}

export function resolveDialogKindToSettingsTarget(
  kind: AppDialogKind,
  options?: {
    sessionId?: string;
    settingsCategory?: SettingsCategoryId | LegacySettingsCategoryId | string;
    settingsSubTab?: SettingsSubTab | string;
    settingsSection?: SettingsSectionId | string;
  }
): SettingsNavigationTarget | null {
  switch (kind) {
    case 'settings': {
      const hasExplicitSub = Boolean(options?.settingsSection ?? options?.settingsSubTab);
      if (!options?.settingsCategory && !hasExplicitSub) {
        return { category: 'overview' };
      }
      return normalizeSettingsTarget(
        options?.settingsCategory ?? 'general',
        options?.settingsSection ?? options?.settingsSubTab
      );
    }
    case 'theme-studio':
      return { category: 'theme-studio' };
    case 'agent':
      return { category: 'models-engines', section: 'llm' };
    case 'side-chat':
      return { category: 'capabilities', section: 'side-chat' };
    case 'output-plugins':
      return { category: 'capabilities', section: 'output-plugins' };
    case 'schedule':
      return options?.sessionId ? null : { category: 'schedules' };
    case 'assistant':
      return { category: 'automation', section: 'assistant' };
    case 'task-recovery':
      return { category: 'automation', section: 'task-recovery' };
    case 'lark':
      return { category: 'lark' };
    case 'lark-regex':
      return { category: 'lark-regex' };
    case 'lark-avatar':
      return { category: 'lark-avatar' };
    case 'notifications':
      return { category: 'notifications' };
    default:
      return null;
  }
}

export interface SearchSettingsOptions {
  showPwaInstall?: boolean;
  locale?: Locale;
}

/**
 * Bilingual + Pinyin field-level keyword search & ranking:
 * Matches Chinese, English, and Pinyin tokens regardless of active display locale,
 * returning field-level deep-link items localized in `options.locale ?? getCurrentLocale()`.
 */
export function searchSettingsItems(
  rawQuery: string,
  options: SearchSettingsOptions = {}
): SettingsSearchItem[] {
  const showPwaInstall = options.showPwaInstall ?? true;
  const displayLocale = options.locale ?? getCurrentLocale();
  const trimmed = rawQuery.trim().toLowerCase();
  if (!trimmed) return [];

  const tokens = trimmed.split(/\s+/).filter(Boolean);
  const scored: Array<{ item: SettingsSearchItem; score: number }> = [];
  const zhCatMap = getSettingsCategoryMap('zh-CN');
  const enCatMap = getSettingsCategoryMap('en-US');

  for (const raw of RAW_SETTINGS_SEARCH_ITEMS) {
    if (raw.requiresPwaVisible && !showPwaInstall) continue;

    const zhTitle = resolveItemTitle(raw, 'zh-CN');
    const enTitle = resolveItemTitle(raw, 'en-US');
    const zhDesc = resolveItemDescription(raw, 'zh-CN');
    const enDesc = resolveItemDescription(raw, 'en-US');
    const zhCat = zhCatMap[raw.category].label;
    const enCat = enCatMap[raw.category].label;
    const crumbLower = `${raw.breadcrumbBi[0]} ${raw.breadcrumbBi[1]}`.toLowerCase();

    const titleLower = `${zhTitle} ${enTitle}`.toLowerCase();
    const activeTitleLower = (displayLocale === 'en-US' ? enTitle : zhTitle).toLowerCase();
    const descLower = `${zhDesc} ${enDesc}`.toLowerCase();
    const catLower = `${zhCat} ${enCat}`.toLowerCase();
    const kwLowerList = raw.keywords.map(kw => kw.toLowerCase());
    const kwJoined = kwLowerList.join(' ');
    const haystack = `${titleLower} ${descLower} ${catLower} ${crumbLower} ${kwJoined}`;

    if (!tokens.every(token => haystack.includes(token))) continue;

    let score = 0;
    const zhTitleLower = zhTitle.toLowerCase();
    const enTitleLower = enTitle.toLowerCase();

    if (activeTitleLower === trimmed || zhTitleLower === trimmed || enTitleLower === trimmed) score += 110;
    else if (activeTitleLower.startsWith(trimmed) || zhTitleLower.startsWith(trimmed) || enTitleLower.startsWith(trimmed)) score += 68;
    else if (titleLower.includes(trimmed)) score += 46;

    if (kwLowerList.includes(trimmed)) score += 26;

    for (const token of tokens) {
      if (titleLower.includes(token)) score += 22;
      else if (kwLowerList.includes(token)) score += 18;
      else if (kwLowerList.some(kw => kw.startsWith(token))) score += 14;
      else if (kwLowerList.some(kw => kw.includes(token))) score += 11;
      else if (catLower.includes(token) || crumbLower.includes(token)) score += 8;
      else if (descLower.includes(token)) score += 5;
    }

    // 同分时一级分类 / 区块略优先于折叠高级子字段，保持大类关键词直觉排序
    if (raw.kind === 'category' || raw.kind === 'section') score += 4;
    if (!raw.inAdvanced) score += 2;

    scored.push({
      item: toPublicSearchItem(raw, displayLocale),
      score
    });
  }

  return scored
    .sort((a, b) => b.score - a.score)
    .map(entry => entry.item);
}
