import type { Locale } from '@agent-dock/agent-dock-shared';
import type { AppDialogKind } from '../dialog-store';
import { getCurrentLocale, tWeb, type WebMessageKey } from '../i18n';

/**
 * 左侧导航轻量分组标题（纯视觉归类，不构成嵌套层级；其下每个分类均为平级一键直达）。
 */
export type SettingsGroupId = 'system' | 'agents' | 'automation' | 'collaboration';

/**
 * 单层扁平一级分类：彻底消灭「一级导航 + 二级 Tab」嵌套，点击左侧任一分类直接平铺呈现全部配置项。
 */
export type SettingsCategoryId =
  | 'general'
  | 'theme-studio'
  | 'models-engines'
  | 'agents'
  | 'capabilities'
  | 'automation'
  | 'schedules'
  | 'lark'
  | 'lark-regex'
  | 'lark-avatar'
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
  { id: 'system', labelKey: 'settings.group.system' },
  { id: 'agents', labelKey: 'settings.group.agents' },
  { id: 'automation', labelKey: 'settings.group.automation' },
  { id: 'collaboration', labelKey: 'settings.group.collaboration' }
];

const RAW_SETTINGS_CATEGORIES: readonly RawSettingsCategoryMeta[] = [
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
    id: 'lark-regex',
    group: 'collaboration',
    labelKey: 'settings.cat.lark-regex.label',
    mobileLabelKey: 'settings.cat.lark-regex.mobile',
    descriptionKey: 'settings.cat.lark-regex.desc'
  },
  {
    id: 'lark-avatar',
    group: 'collaboration',
    labelKey: 'settings.cat.lark-avatar.label',
    mobileLabelKey: 'settings.cat.lark-avatar.mobile',
    descriptionKey: 'settings.cat.lark-avatar.desc'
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

export interface SettingsSearchItem {
  id: string;
  title: string;
  description: string;
  category: SettingsCategoryId;
  section?: SettingsSectionId;
  keywords: readonly string[];
  quickAction?: SettingsQuickActionId;
  requiresPwaVisible?: boolean;
}

interface RawSettingsSearchItem {
  id: string;
  titleKey: WebMessageKey;
  descriptionKey: WebMessageKey;
  category: SettingsCategoryId;
  section?: SettingsSectionId;
  keywords: readonly string[];
  quickAction?: SettingsQuickActionId;
  requiresPwaVisible?: boolean;
}

const RAW_SETTINGS_SEARCH_ITEMS: readonly RawSettingsSearchItem[] = [
  // 1. General & System / Theme Studio
  {
    id: 'keep-awake',
    titleKey: 'settings.search.keepAwake.title',
    descriptionKey: 'settings.search.keepAwake.desc',
    category: 'general',
    section: 'power',
    keywords: ['永不休眠', '休眠', '屏幕常亮', '常亮', '熄屏', '电源', '防休眠', 'xiumian', 'yongbuxiumian', 'pingmuchangliang', 'changliang', 'xiping', 'dianyuan', 'ybxm', 'pmcl', 'xm', 'caffeinate', 'awake', 'display', 'sleep', 'power']
  },
  {
    id: 'autostart',
    titleKey: 'settings.search.autostart.title',
    descriptionKey: 'settings.search.autostart.desc',
    category: 'general',
    section: 'power',
    keywords: ['开机', '自启', '登录启动', '启动项', 'kaiji', 'ziqi', 'kaijiziqi', 'qidong', 'kj', 'kjzq', 'launchd', 'autostart', 'startup', 'boot', 'login']
  },
  {
    id: 'version-update',
    titleKey: 'settings.search.versionUpdate.title',
    descriptionKey: 'settings.search.versionUpdate.desc',
    category: 'general',
    section: 'app',
    keywords: ['版本', '更新', '升级', '检查更新', '新版', 'banben', 'gengxin', 'shengji', 'bb', 'gx', 'sj', 'version', 'update', 'upgrade', 'release']
  },
  {
    id: 'pwa-install',
    titleKey: 'settings.search.pwaInstall.title',
    descriptionKey: 'settings.search.pwaInstall.desc',
    category: 'general',
    section: 'app',
    keywords: ['安装', '桌面应用', 'pwa', '浏览器', '独立窗口', 'anzhuang', 'zhuomian', 'zhuomianyingyong', 'az', 'zm', 'install', 'desktop', 'app'],
    requiresPwaVisible: true
  },
  {
    id: 'language-region',
    titleKey: 'settings.search.language.title',
    descriptionKey: 'settings.search.language.desc',
    category: 'general',
    section: 'appearance',
    keywords: ['语言', '地区', '中文', '简体中文', '英文', '英语', '双语', '国际化', '跟随系统', 'yuyan', 'zhongwen', 'yingwen', 'yingyu', 'shuangyu', 'guojihua', 'yy', 'zw', 'yw', 'language', 'locale', 'region', 'english', 'chinese', 'zh', 'en', 'i18n', 'bilingual', 'system']
  },
  {
    id: 'appearance-mode',
    titleKey: 'settings.search.appearance.title',
    descriptionKey: 'settings.search.appearance.desc',
    category: 'general',
    section: 'appearance',
    keywords: ['外观', '浅色', '深色', '暗黑', '亮色', '夜间', '跟随系统', 'waiguan', 'qianse', 'shense', 'anhei', 'liangse', 'yejian', 'gensuixitong', 'wg', 'qs', 'ss', 'theme', 'dark', 'light', 'mode', 'appearance']
  },
  {
    id: 'theme-studio',
    titleKey: 'settings.search.themeStudio.title',
    descriptionKey: 'settings.search.themeStudio.desc',
    category: 'theme-studio',
    keywords: ['主题', '工坊', '配色', '皮肤', '颜色', '画廊', '调色板', 'zhuti', 'zhutigongfang', 'gongfang', 'peise', 'pifu', 'yanse', 'tiaoseban', 'hualang', 'zt', 'ztgf', 'ps', 'vscode', 'vsix', 'wcag', 'tokyo', 'dracula', 'matcha', 'theme', 'studio', 'palette', 'color']
  },
  {
    id: 'editor-mode',
    titleKey: 'settings.search.editorMode.title',
    descriptionKey: 'settings.search.editorMode.desc',
    category: 'general',
    section: 'input',
    keywords: ['纯文本', '富文本', '编辑模式', '输入框', '输入模式', '格式', '转义', '代码', 'markdown', 'chunwenben', 'fuwenben', 'bianjimoshi', 'shurukuang', 'shurumoshi', 'zhuanyi', 'daima', 'cwb', 'fwb', 'bjms', 'plain', 'rich', 'text', 'raw', 'editor', 'mode', 'composer', 'input', 'code']
  },
  {
    id: 'send-shortcut',
    titleKey: 'settings.search.sendShortcut.title',
    descriptionKey: 'settings.search.sendShortcut.desc',
    category: 'general',
    section: 'input',
    keywords: ['发送', '快捷键', '回车', '换行', '误触', '输入框', '仅点击', '鼠标', 'fasong', 'kuaijiejian', 'huiche', 'huanhang', 'wuchu', 'shurukuang', 'jindianji', 'fs', 'kjj', 'hc', 'wc', 'enter', 'cmd', 'ctrl', 'shift', 'send', 'shortcut', 'newline', 'click', 'button', 'composer', 'input']
  },
  {
    id: 'usage-dashboard',
    titleKey: 'settings.search.usage.title',
    descriptionKey: 'settings.search.usage.desc',
    category: 'general',
    section: 'tools',
    quickAction: 'usage',
    keywords: ['消耗', '看板', '用量', '费用', '额度', '统计', 'xiaohao', 'kanban', 'xiaohaokanban', 'yongliang', 'edu', 'xh', 'xhkb', 'token', 'usage', 'cost', 'quota', 'dashboard']
  },
  {
    id: 'archived-sessions',
    titleKey: 'settings.search.archived.title',
    descriptionKey: 'settings.search.archived.desc',
    category: 'general',
    section: 'tools',
    quickAction: 'archived',
    keywords: ['归档', '历史会话', '找回', '恢复会话', 'guidang', 'guidanghuihua', 'lishi', 'gd', 'gdhh', 'archived', 'archive', 'sessions']
  },
  {
    id: 'import-session',
    titleKey: 'settings.search.import.title',
    descriptionKey: 'settings.search.import.desc',
    category: 'general',
    section: 'tools',
    quickAction: 'import',
    keywords: ['导入', '外部会话', '历史', '迁移', 'daoru', 'waibuhuihua', 'dr', 'claude', 'codex', 'import', 'session']
  },
  {
    id: 'share-mobile',
    titleKey: 'settings.search.share.title',
    descriptionKey: 'settings.search.share.desc',
    category: 'general',
    section: 'tools',
    quickAction: 'share',
    keywords: ['手机', '扫码', '二维码', '移动端', '局域网', '访问', 'shouji', 'saoma', 'erweima', 'sj', 'sm', 'ewm', 'share', 'mobile', 'qr']
  },

  // 2. Models & Agents
  {
    id: 'llm-endpoint',
    titleKey: 'settings.search.llm.title',
    descriptionKey: 'settings.search.llm.desc',
    category: 'models-engines',
    section: 'llm',
    keywords: ['模型', '端点', 'ai', '文本辅助', '优化', '润色', 'moxing', 'duandian', 'moxingduandian', 'wenbenfuzhu', 'runse', 'mx', 'dd', 'wbfz', 'api', 'key', 'base url', 'openai', 'anthropic', 'llm', 'endpoint', 'assist']
  },
  {
    id: 'execution-engines',
    titleKey: 'settings.search.engines.title',
    descriptionKey: 'settings.search.engines.desc',
    category: 'models-engines',
    section: 'engines',
    keywords: ['执行引擎', '引擎', 'acpx', 'herdr', 'herder', 'pty', 'jsonl', 'socket', '旁路', '直驱', 'zhixingyinqing', 'yinqing', 'zxyq', 'engine', 'engines', 'direct', 'cli', 'transcript', 'sidecar']
  },
  {
    id: 'agents-manage',
    titleKey: 'settings.search.agents.title',
    descriptionKey: 'settings.search.agents.desc',
    category: 'agents',
    keywords: ['agent', '智能体', '内置', '自定义', '探测', '停用', '启用', '环境变量', '额外环境变量', '代理', '额外模型', '自定义模型', '网关模型', '模型列表', 'extramodels', 'extra models', 'gateway', 'models', 'ewaimoxing', 'zidingyimoxing', 'huanjingbianliang', 'hjbl', 'daili', 'zhinengti', 'zidingyi', 'tance', 'guanli', 'znt', 'claude', 'codex', 'cursor', 'opencode', 'antigravity', 'cli', 'env', 'proxy', 'http_proxy', 'https_proxy', 'no_proxy']
  },
  {
    id: 'side-chat',
    titleKey: 'settings.search.sideChat.title',
    descriptionKey: 'settings.search.sideChat.desc',
    category: 'capabilities',
    section: 'side-chat',
    keywords: ['侧边对话', '侧边聊天', '副屏', 'btw', '快捷指令', 'cebian', 'cebianduihua', 'cebianliaotian', 'fuping', 'cb', 'cbdh', 'side', 'chat']
  },
  {
    id: 'output-plugins',
    titleKey: 'settings.search.outputPlugins.title',
    descriptionKey: 'settings.search.outputPlugins.desc',
    category: 'capabilities',
    section: 'output-plugins',
    keywords: ['交互插件', '插件中心', '询问卡', '确认卡', '富文本', '指标', '时间轴', 'xml', 'metrics', 'steps', 'kpi', 'rich-blocks', '插件', 'chajian', 'jiaohuchajian', 'chajianzhongxin', 'xunwenka', 'querenka', 'fuwenben', 'cj', 'jhcj', 'askuserquestion', 'confirm', 'plugin', 'plugins', 'output']
  },

  // 3. Automation
  {
    id: 'assistant',
    titleKey: 'settings.search.assistant.title',
    descriptionKey: 'settings.search.assistant.desc',
    category: 'automation',
    section: 'assistant',
    keywords: ['小猫', '督办', '主会话', '认领', '改名', '形象', '宠物', '换形象', '导入', 'codex pets', 'codexpets', '精灵图', '便签', '交接', '退休', '生命周期', '路由', '模型路由', '路由策略', '目录路由', '默认目录', '工作目录', '工作区', '侧边任务', 'xiaomao', 'duban', 'xiaomaoyuduban', 'zhuhuihua', 'renling', 'xingxiang', 'chongwu', 'daoru', 'bianqian', 'jiaojie', 'luyou', 'moxingluyou', 'mululuyou', 'morenmulu', 'xm', 'db', 'xmdb', 'assistant', 'companion', 'cat', 'kitten', 'pet', 'pets', 'avatar', 'sprite', 'supervision', 'routing', 'route', 'profile', 'model routing', 'cwd', 'directory', 'workspace', 'defaultSideTaskCwd', 'inherit-cwd']
  },
  {
    id: 'task-recovery',
    titleKey: 'settings.search.taskRecovery.title',
    descriptionKey: 'settings.search.taskRecovery.desc',
    category: 'automation',
    section: 'task-recovery',
    keywords: ['中断', '自动恢复', '恢复', '断点续跑', '重启', '护栏', '错峰', '确认卡', 'huifu', 'zidonghuifu', 'zhongduan', 'zhongduanhuifu', 'xupao', 'chongqi', 'hulan', 'hf', 'zdhf', 'zd', 'recovery', 'resume', 'restart', 'auto']
  },
  {
    id: 'schedules',
    titleKey: 'settings.search.schedules.title',
    descriptionKey: 'settings.search.schedules.desc',
    category: 'schedules',
    keywords: ['定时任务', '定时', '计划任务', '周期', 'cron', '巡检', '提醒', 'dingshi', 'dingshirenwu', 'jihuarenwu', 'zhouqi', 'ds', 'dsrw', 'schedule', 'schedules', 'timer']
  },

  // 4. Lark & Notifications
  {
    id: 'lark-bots',
    titleKey: 'settings.search.larkBots.title',
    descriptionKey: 'settings.search.larkBots.desc',
    category: 'lark',
    keywords: ['飞书', '机器人', '长连接', '白名单', '门禁', 'hook', '静默回复', 'trace', '同步', 'feishu', 'jiqiren', 'feishujiqiren', 'baimingdan', 'menjin', 'fs', 'fsjqr', 'jqr', 'lark', 'bot', 'bots']
  },
  {
    id: 'lark-regex',
    titleKey: 'settings.search.larkRegex.title',
    descriptionKey: 'settings.search.larkRegex.desc',
    category: 'lark-regex',
    keywords: ['飞书', '群聊', '正则', '唤起', '自动触发', '补偿', '监听规则', 'feishu', 'qunliao', 'zhengze', 'huanqi', 'qunliaozhengze', 'buchang', 'fs', 'zz', 'qlzz', 'regex', 'trigger', 'lark']
  },
  {
    id: 'lark-avatar',
    titleKey: 'settings.search.larkAvatar.title',
    descriptionKey: 'settings.search.larkAvatar.desc',
    category: 'lark-avatar',
    keywords: ['飞书', '替身', '分身', '私聊', '草稿', '表情', '转发', 'feishu', 'tishen', 'feishutishen', 'fenshen', 'siliao', 'caogao', 'biaoqing', 'fs', 'ts', 'fsts', 'avatar', 'lark']
  },
  {
    id: 'notifications',
    titleKey: 'settings.search.notifications.title',
    descriptionKey: 'settings.search.notifications.desc',
    category: 'notifications',
    section: 'notifications-rules',
    keywords: ['通知', '提醒', '渠道', '降噪', '弹窗', '提示音', '声音', '飞书推送', 'webhook', '钉钉', '企微', 'bark', 'ntfy', 'slack', 'discord', 'shell', 'hook', 'tongzhi', 'tixing', 'qudao', 'jiangzao', 'tanchuang', 'tishiyin', 'shengyin', 'tz', 'tx', 'tzqd', 'notification', 'notifications', 'notify', 'alert']
  }
];

export function getSettingsSearchItems(locale: Locale = getCurrentLocale()): readonly SettingsSearchItem[] {
  return RAW_SETTINGS_SEARCH_ITEMS.map(item => ({
    id: item.id,
    title: tWeb(item.titleKey, undefined, locale),
    description: tWeb(item.descriptionKey, undefined, locale),
    category: item.category,
    ...(item.section ? { section: item.section } : {}),
    keywords: item.keywords,
    ...(item.quickAction ? { quickAction: item.quickAction } : {}),
    ...(item.requiresPwaVisible ? { requiresPwaVisible: item.requiresPwaVisible } : {})
  }));
}

export const SETTINGS_SEARCH_ITEMS: readonly SettingsSearchItem[] = getSettingsSearchItems('zh-CN');

const SUGGESTED_TAG_KEYS: readonly WebMessageKey[] = [
  'settings.tag.language',
  'settings.tag.themeStudio',
  'settings.tag.llm',
  'settings.tag.plugins',
  'settings.tag.schedules',
  'settings.tag.recovery',
  'settings.tag.larkRegex',
  'settings.tag.webhook'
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
  overview: { category: 'general' },
  power: { category: 'general', section: 'power' },
  'keep-awake': { category: 'general', section: 'power' },
  autostart: { category: 'general', section: 'power' },
  app: { category: 'general', section: 'app' },
  version: { category: 'general', section: 'app' },
  'version-update': { category: 'general', section: 'app' },
  appearance: { category: 'general', section: 'appearance' },
  language: { category: 'general', section: 'appearance' },
  input: { category: 'general', section: 'input' },
  'send-shortcut': { category: 'general', section: 'input' },
  'editor-mode': { category: 'general', section: 'input' },
  tools: { category: 'general', section: 'tools' },
  'theme-studio': { category: 'theme-studio' },

  // Old 'agent' category & its 6 sub-tabs
  agent: { category: 'models-engines', section: 'llm' },
  llm: { category: 'models-engines', section: 'llm' },
  engines: { category: 'models-engines', section: 'engines' },
  agents: { category: 'agents' },
  'side-chat': { category: 'capabilities', section: 'side-chat' },
  'output-plugins': { category: 'capabilities', section: 'output-plugins' },
  'ask-user-question': { category: 'capabilities', section: 'output-plugins' },
  schedules: { category: 'schedules' },

  // Automation
  assistant: { category: 'automation', section: 'assistant' },
  'task-recovery': { category: 'automation', section: 'task-recovery' },

  // Old 'lark' 3 sub-tabs
  bots: { category: 'lark' },
  regex: { category: 'lark-regex' },
  avatar: { category: 'lark-avatar' },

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
    const mappedSub = LEGACY_KEY_MAP[subTabOrSection];
    if (mappedSub) {
      // 如果传入的 category 本身是已识别的新分类且与 mappedSub 不冲突，仅在合法或跨旧分类迁移时采用 mappedSub
      const isLegacyParent = category === 'general' || category === 'agent' || category === 'automation' || category === 'lark' || category === 'notifications';
      if (isLegacyParent || mappedSub.category === category) {
        return mappedSub;
      }
      // 显式新分类 + 未知/跨类 subTab：平滑回落到该分类本身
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

  // 2. 直接匹配新的一级扁平分类 ID
  if (VALID_CATEGORY_IDS.has(category)) {
    return { category: category as SettingsCategoryId };
  }

  // 3. 兼容直接把旧分类名或旧 subTab 名作为 category / initialTab 传入
  const mappedCategory = LEGACY_KEY_MAP[category];
  if (mappedCategory) return mappedCategory;

  return { category: 'general' };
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
    case 'settings':
      return normalizeSettingsTarget(
        options?.settingsCategory ?? 'general',
        options?.settingsSection ?? options?.settingsSubTab
      );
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
 * Bilingual keyword search & ranking:
 * Matches Chinese, English, and Pinyin tokens regardless of active display locale
 * (searching "飞书" or "语言" in English UI, or "lark" / "language" in Chinese UI both work),
 * returning items localized in `options.locale ?? getCurrentLocale()`.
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

    const zhTitle = tWeb(raw.titleKey, undefined, 'zh-CN');
    const enTitle = tWeb(raw.titleKey, undefined, 'en-US');
    const zhDesc = tWeb(raw.descriptionKey, undefined, 'zh-CN');
    const enDesc = tWeb(raw.descriptionKey, undefined, 'en-US');
    const zhCat = zhCatMap[raw.category].label;
    const enCat = enCatMap[raw.category].label;

    const titleLower = `${zhTitle} ${enTitle}`.toLowerCase();
    const activeTitleLower = (displayLocale === 'en-US' ? enTitle : zhTitle).toLowerCase();
    const descLower = `${zhDesc} ${enDesc}`.toLowerCase();
    const catLower = `${zhCat} ${enCat}`.toLowerCase();
    const kwJoined = raw.keywords.join(' ').toLowerCase();
    const haystack = `${titleLower} ${descLower} ${catLower} ${kwJoined}`;

    if (!tokens.every(token => haystack.includes(token))) continue;

    let score = 0;
    const zhTitleLower = zhTitle.toLowerCase();
    const enTitleLower = enTitle.toLowerCase();
    if (activeTitleLower === trimmed || zhTitleLower === trimmed || enTitleLower === trimmed) score += 100;
    else if (activeTitleLower.startsWith(trimmed) || zhTitleLower.startsWith(trimmed) || enTitleLower.startsWith(trimmed)) score += 60;
    else if (titleLower.includes(trimmed)) score += 40;

    for (const token of tokens) {
      if (titleLower.includes(token)) score += 20;
      else if (raw.keywords.some(kw => kw.toLowerCase() === token)) score += 16;
      else if (raw.keywords.some(kw => kw.toLowerCase().includes(token))) score += 12;
      else if (catLower.includes(token)) score += 8;
      else if (descLower.includes(token)) score += 6;
    }

    scored.push({
      item: {
        id: raw.id,
        title: displayLocale === 'en-US' ? enTitle : zhTitle,
        description: displayLocale === 'en-US' ? enDesc : zhDesc,
        category: raw.category,
        ...(raw.section ? { section: raw.section } : {}),
        keywords: raw.keywords,
        ...(raw.quickAction ? { quickAction: raw.quickAction } : {}),
        ...(raw.requiresPwaVisible ? { requiresPwaVisible: raw.requiresPwaVisible } : {})
      },
      score
    });
  }

  return scored
    .sort((a, b) => b.score - a.score)
    .map(entry => entry.item);
}
