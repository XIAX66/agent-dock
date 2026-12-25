/**
 * AgentDock 环境变量单一真源注册表（零 Node I/O 依赖，可供服务端、CLI、桌面端与前端共享）。
 *
 * 设计边界（Issue #187 Phase 1）：
 * 1. 五类清晰语义分级：
 *    - `override`：运行策略强制覆盖（CLI > Env > DB > 内置默认；存在时锁定对应配置）。
 *    - `default`：开箱默认 / 首次初始化值（DB > Env > 内置默认；用户在设置页保存后以持久化为准）。
 *    - `infra`：运维、监听、路径、二进制、超时、桌面端与构建基础设施参数。
 *    - `internal`：进程树 / daemon / 桌面桥接内部标记，严禁用户手动设置，不暴露、不入 `.env.example`。
 *    - `outbound`：由 AgentDock 运行时注入给受管 Agent、安全钩子或通知命令 Hook 的出站变量，不暴露、不入 `.env.example`。
 * 2. 安全红线：所有 `sensitive: true` 变量强制 `exposure: 'never'`，绝不泄露给前端或分享令牌接口。
 * 3. 单一真源防漂移：由 `env-registry.test.ts` 自动扫描全仓源码引用并校验 `.env.example` 与元数据完整性。
 */

export const envCategories = ['override', 'default', 'infra', 'internal', 'outbound'] as const;
export type EnvCategory = (typeof envCategories)[number];

export const envValueTypes = ['string', 'boolean', 'integer', 'number', 'enum', 'json', 'path', 'url'] as const;
export type EnvValueType = (typeof envValueTypes)[number];

export const envExposures = ['public', 'masked', 'never'] as const;
export type EnvExposure = (typeof envExposures)[number];

export const envScopes = [
  'server',
  'cli',
  'config',
  'acp-client',
  'herder-client',
  'lark',
  'desktop',
  'web',
  'notifications',
  'sources-router',
  'build'
] as const;
export type EnvScope = (typeof envScopes)[number];

export const envPrecedences = [
  'cli > env > db > builtin',
  'cli > env > builtin',
  'env > db > builtin',
  'db > env > builtin',
  'env > builtin',
  'runtime-managed',
  'outbound-injected'
] as const;
export type EnvPrecedence = (typeof envPrecedences)[number];

export const envExampleSections = [
  'server',
  'policy_override',
  'engine_defaults',
  'lark_channel',
  'ops_infra',
  'desktop_dev'
] as const;
export type EnvExampleSection = (typeof envExampleSections)[number];

export interface EnvVarDefinition {
  /** 精确环境变量名（区分大小写）。 */
  readonly key: string;
  /** 五类语义分级。 */
  readonly category: EnvCategory;
  /** 值类型（用于校验、解析与文档展示）。 */
  readonly valueType: EnvValueType;
  /** 内置默认值的规范字符串表示；无固定默认值或动态派生时省略。 */
  readonly defaultValue?: string;
  /** 当 `valueType === 'enum'` 时的合法枚举值集合。 */
  readonly enumValues?: readonly string[];
  /** CLI / Env / DB / 内置默认的生效优先级语义。 */
  readonly precedence: EnvPrecedence;
  /** 消费或注入该变量的模块范围。 */
  readonly scope: readonly EnvScope[];
  /** 是否包含密钥、令牌或可能携带凭据的敏感载荷。 */
  readonly sensitive: boolean;
  /** 诊断/自检接口的暴露策略；`sensitive: true` 必须强制为 `'never'`。 */
  readonly exposure: EnvExposure;
  /** 是否收录至根目录 `.env.example`（仅面向部署与外部定制的变量为 true）。 */
  readonly inEnvExample: boolean;
  /** 在 `.env.example` 中的分组区块（`inEnvExample: true` 时必填）。 */
  readonly exampleSection?: EnvExampleSection;
  /** 在 `.env.example` 中展示的示例值（缺省时回退到 `defaultValue`）。 */
  readonly exampleValue?: string;
  /** 是否在 `.env.example` 中以取消注释的生效行输出（仅安全、零配置可直跑的默认值允许为 true）。 */
  readonly exampleActive?: boolean;
  /** 对应的 CLI 启动参数（如 `--host`、`--local-only`）。 */
  readonly cliFlag?: string;
  /** 兼容的历史或上游别名列表（读取时按声明顺序回退）。 */
  readonly aliases?: readonly string[];
  /** 是否已废弃/退场（仅留作向后兼容或待清理模块引用，不入 `.env.example`）。 */
  readonly deprecated?: boolean;
  /** 替代它的规范环境变量名（如 `AGENTDOCK_HERDR_SOCKET_PATH`）。 */
  readonly deprecatedBy?: string;
  /** 废弃原因说明（无 1:1 替代项时必填）。 */
  readonly deprecationReason?: string;
  /** 简明中文说明。 */
  readonly descriptionZh: string;
  /** 简明英文说明（不得含中文字符）。 */
  readonly descriptionEn: string;
}

export interface EnvCategoryMeta {
  readonly labelZh: string;
  readonly labelEn: string;
  readonly summaryZh: string;
  readonly summaryEn: string;
}

export const ENV_CATEGORY_META: Record<EnvCategory, EnvCategoryMeta> = {
  override: {
    labelZh: '策略覆盖（Override）',
    labelEn: 'Policy Override',
    summaryZh: '高于设置页持久化配置的进程级覆盖项（CLI > Env > DB > 内置默认），存在时锁定对应配置。',
    summaryEn: 'Process-level overrides taking precedence over persisted settings (CLI > Env > DB > builtin).'
  },
  default: {
    labelZh: '开箱默认（Default）',
    labelEn: 'Out-of-the-Box Default',
    summaryZh: '仅在用户未显式保存持久化配置时生效的开箱默认值（DB > Env > 内置默认）。',
    summaryEn: 'Initial defaults applied until overridden by persisted user settings (DB > Env > builtin).'
  },
  infra: {
    labelZh: '运行与运维基础（Infra）',
    labelEn: 'Infrastructure & Operations',
    summaryZh: '服务监听、数据路径、可执行文件、日志轮转、跨节点超时、桌面壳与构建开关。',
    summaryEn: 'Runtime listener, storage paths, binaries, log rotation, remote timeouts, desktop, and build switches.'
  },
  internal: {
    labelZh: '内部进程桥接（Internal）',
    labelEn: 'Internal Process Bridge',
    summaryZh: 'daemon 与桌面端进程树内部传递的托管标记，严禁用户手动设置。',
    summaryEn: 'Internal markers propagated across daemon and desktop process trees; do not set manually.'
  },
  outbound: {
    labelZh: '出站上下文注入（Outbound）',
    labelEn: 'Outbound Context Injection',
    summaryZh: '运行时自动注入给子 Agent、安全门禁钩子与通知命令 Hook 的只读环境变量。',
    summaryEn: 'Read-only variables injected into managed agents, security hooks, and notification command hooks.'
  }
};

export interface EnvExampleSectionMeta {
  readonly titleZh: string;
  readonly titleEn: string;
  readonly noteZh: string;
  readonly noteEn: string;
}

export const ENV_EXAMPLE_SECTION_META: Record<EnvExampleSection, EnvExampleSectionMeta> = {
  server: {
    titleZh: '1. 服务监听、存储与目录（Core Server & Paths）',
    titleEn: '1. Core Server, Storage & Paths',
    noteZh: '基础监听地址、端口、数据库与数据目录；未注释项可直接随 `cp .env.example .env` 启动。',
    noteEn: 'Listener host, port, SQLite path, and base directories. Uncommented entries are safe out-of-the-box defaults.'
  },
  policy_override: {
    titleZh: '2. 运行策略强制覆盖（Policy Overrides: CLI > Env > DB）',
    titleEn: '2. Policy Overrides (CLI > Env > DB)',
    noteZh: '设置后会强制覆盖并锁定对应运行策略（如本机回环、禁听飞书、公网基址与 Web 鉴权）。',
    noteEn: 'Force-locks runtime policy over saved UI settings (loopback-only, disable Lark listener, public URL, Web auth).'
  },
  engine_defaults: {
    titleZh: '3. 执行引擎、Agent 与超时默认（Out-of-the-Box Defaults: DB > Env）',
    titleEn: '3. Execution Engine, Agent & Timeout Defaults (DB > Env)',
    noteZh: '定义开箱默认引擎、Herdr 参数、模型/工具超时与自定义 ACP Agent；在设置页保存后以持久化配置为准。',
    noteEn: 'Out-of-the-box engine, Herdr, inactivity timeouts, and custom ACP agents; superseded once saved in Settings.'
  },
  lark_channel: {
    titleZh: '4. 飞书机器人与通道配置（Lark Channel Defaults & CDN Override）',
    titleEn: '4. Lark Channel Defaults & CDN Override',
    noteZh: '可选飞书机器人环境变量回退（设置页保存的机器人配置优先）；严禁提交真实密钥。',
    noteEn: 'Optional Lark bot fallback variables (saved UI bot settings take precedence). Never commit real secrets.'
  },
  ops_infra: {
    titleZh: '5. 运维、日志轮转、跨节点超时、更新与扩展（Operations & Infra）',
    titleEn: '5. Operations, Log Rotation, Remote Timeouts, Updates & Extensions',
    noteZh: '按需调整驱动回收周期、日志轮转上限、跨节点派活超时、自更新源与插件目录。',
    noteEn: 'Tune cleanup intervals, log rotation caps, cross-node dispatch budgets, update registry/npm, and plugin paths.'
  },
  desktop_dev: {
    titleZh: '6. 桌面客户端与本地开发调试（Desktop & Dev Overrides）',
    titleEn: '6. Desktop Shell & Local Development',
    noteZh: '仅在调试前端代理或定制 Electron 桌面壳运行时/更新源时按需启用。',
    noteEn: 'Optional overrides for Vite dev proxy and Electron desktop runtime / updater customization.'
  }
};

export const ENV_REGISTRY: readonly EnvVarDefinition[] = [
  // =========================================================================
  // 1. Core Server, Storage & Paths
  // =========================================================================
  {
    key: 'AGENTDOCK_HOST',
    category: 'infra',
    valueType: 'string',
    defaultValue: '0.0.0.0',
    precedence: 'cli > env > builtin',
    scope: ['server', 'cli', 'config'],
    sensitive: false,
    exposure: 'public',
    inEnvExample: true,
    exampleSection: 'server',
    exampleValue: '0.0.0.0',
    exampleActive: true,
    cliFlag: '--host',
    descriptionZh: '服务监听主机地址（默认 0.0.0.0；启用 AGENTDOCK_LOCAL_ONLY=true 时强制回环 127.0.0.1）。',
    descriptionEn: 'Server bind host address (default: 0.0.0.0; forced to 127.0.0.1 when AGENTDOCK_LOCAL_ONLY=true).'
  },
  {
    key: 'AGENTDOCK_PORT',
    category: 'infra',
    valueType: 'integer',
    defaultValue: '4310',
    precedence: 'cli > env > builtin',
    scope: ['server', 'cli', 'config'],
    sensitive: false,
    exposure: 'public',
    inEnvExample: true,
    exampleSection: 'server',
    exampleValue: '4310',
    exampleActive: true,
    cliFlag: '--port',
    descriptionZh: '服务监听端口号（默认 4310）。',
    descriptionEn: 'HTTP/WebSocket server listening port (default: 4310).'
  },
  {
    key: 'AGENTDOCK_DATABASE_URL',
    category: 'infra',
    valueType: 'path',
    defaultValue: './.agentdock/agentdock.db',
    precedence: 'cli > env > builtin',
    scope: ['server', 'cli', 'config'],
    sensitive: false,
    exposure: 'public',
    inEnvExample: true,
    exampleSection: 'server',
    exampleValue: './.agentdock/agentdock.db',
    exampleActive: true,
    cliFlag: '--database',
    descriptionZh: 'SQLite 数据库文件路径（相对路径基于 AGENTDOCK_DEFAULT_CWD 解析）。',
    descriptionEn: 'SQLite database file path (relative paths resolve against AGENTDOCK_DEFAULT_CWD).'
  },
  {
    key: 'AGENTDOCK_DEFAULT_CWD',
    category: 'default',
    valueType: 'path',
    precedence: 'cli > env > builtin',
    scope: ['config', 'server', 'cli'],
    sensitive: false,
    exposure: 'public',
    inEnvExample: true,
    exampleSection: 'server',
    exampleValue: '/absolute/path/to/your/project',
    cliFlag: '--cwd',
    descriptionZh: '默认工作目录，决定新会话默认目录、内置 Agent cwd 及相对数据库路径基准（默认当前启动目录）。',
    descriptionEn: 'Default workspace directory for new sessions, built-in agents, and relative DB paths (defaults to process cwd).'
  },
  {
    key: 'AGENTDOCK_HOME',
    category: 'infra',
    valueType: 'path',
    defaultValue: '~/.agentdock',
    precedence: 'env > builtin',
    scope: ['herder-client', 'server'],
    sensitive: false,
    exposure: 'public',
    inEnvExample: true,
    exampleSection: 'server',
    exampleValue: '/absolute/path/to/.agentdock',
    descriptionZh: 'AgentDock 托管数据根目录（如托管二进制目录 <AGENTDOCK_HOME>/bin，默认 ~/.agentdock）。',
    descriptionEn: 'Base directory for AgentDock-managed assets such as managed binaries (default: ~/.agentdock).'
  },
  {
    key: 'AGENTDOCK_DAEMON_DIR',
    category: 'infra',
    valueType: 'path',
    defaultValue: '<cwd>/.agentdock/daemon',
    precedence: 'env > builtin',
    scope: ['server', 'cli', 'desktop'],
    sensitive: false,
    exposure: 'public',
    inEnvExample: true,
    exampleSection: 'server',
    exampleValue: '/absolute/path/to/.agentdock/daemon',
    descriptionZh: '显式指定 daemon 状态、PID 与日志目录，覆盖按 cwd 推断的默认路径。',
    descriptionEn: 'Explicit directory for daemon PID, state, and log files, overriding cwd-based discovery.'
  },

  // =========================================================================
  // 2. Policy Overrides (CLI > Env > DB > builtin)
  // =========================================================================
  {
    key: 'AGENTDOCK_LOCAL_ONLY',
    category: 'override',
    valueType: 'boolean',
    defaultValue: 'false',
    precedence: 'cli > env > builtin',
    scope: ['server', 'cli', 'config'],
    sensitive: false,
    exposure: 'public',
    inEnvExample: true,
    exampleSection: 'policy_override',
    exampleValue: 'true',
    cliFlag: '--local-only',
    descriptionZh: '设为 true 时强制仅监听 127.0.0.1 本机回环，禁用局域网与手机扫码访问。',
    descriptionEn: 'When set to true, forces loopback-only binding (127.0.0.1), disabling LAN and mobile QR access.'
  },
  {
    key: 'AGENTDOCK_DISABLE_LARK_LISTENER',
    category: 'override',
    valueType: 'boolean',
    defaultValue: 'false',
    precedence: 'cli > env > db > builtin',
    scope: ['server', 'cli', 'lark'],
    sensitive: false,
    exposure: 'public',
    inEnvExample: true,
    exampleSection: 'policy_override',
    exampleValue: 'true',
    cliFlag: '--no-lark-listen',
    descriptionZh: '设为 true 时强制禁用当前进程的飞书机器人与飞书替身长连接监听，同时保留已保存偏好。',
    descriptionEn: 'When set to true, force-disables Lark bot and avatar WebSocket listening while preserving saved preferences.'
  },
  {
    key: 'AGENTDOCK_PUBLIC_URL',
    category: 'override',
    valueType: 'url',
    precedence: 'env > db > builtin',
    scope: ['server', 'notifications'],
    sensitive: false,
    exposure: 'public',
    inEnvExample: true,
    exampleSection: 'policy_override',
    exampleValue: 'https://dock.example.com',
    descriptionZh: '强制锁定对外公网 HTTPS 访问基址（严禁含用户名密码），优先于设置页保存值用于分享链接与通知跳转。',
    descriptionEn: 'Force-locks the public HTTPS base URL (no embedded credentials) for share links and notifications, overriding UI settings.'
  },
  {
    key: 'AGENTDOCK_WEB_AUTH',
    category: 'override',
    valueType: 'enum',
    defaultValue: 'on',
    enumValues: ['on', 'off'],
    precedence: 'env > builtin',
    scope: ['server', 'desktop'],
    sensitive: false,
    exposure: 'public',
    inEnvExample: true,
    exampleSection: 'policy_override',
    exampleValue: 'on',
    descriptionZh: '本地 Web 控制台 HMAC 访问防护开关（默认 on；设为 off / 0 / false 可关闭，仅建议隔离沙箱使用）。',
    descriptionEn: 'Web console HMAC authentication gate (default: on; set off / 0 / false to disable in isolated sandboxes only).'
  },
  {
    key: 'AGENTDOCK_WEB_TOKEN_TTL_DAYS',
    category: 'override',
    valueType: 'number',
    defaultValue: '30',
    precedence: 'env > builtin',
    scope: ['server'],
    sensitive: false,
    exposure: 'public',
    inEnvExample: true,
    exampleSection: 'policy_override',
    exampleValue: '30',
    descriptionZh: '会话分享令牌（?t=）有效期（天，默认 30）。',
    descriptionEn: 'Validity period in days for session share-link (?t=) tokens (default: 30).'
  },
  {
    key: 'AGENTDOCK_ALLOW_SELF_RESTART',
    category: 'override',
    valueType: 'boolean',
    defaultValue: 'false',
    precedence: 'env > builtin',
    scope: ['cli', 'server'],
    sensitive: false,
    exposure: 'public',
    inEnvExample: true,
    exampleSection: 'policy_override',
    exampleValue: '1',
    descriptionZh: '设为 1 / true / yes 时放行受管 Agent 内部对自身所在 daemon 执行 stop / restart / update（默认拦截防自杀）。',
    descriptionEn: 'Set 1 / true / yes to bypass self-restart protection when a managed agent runs stop/restart/update on its own daemon.'
  },

  // =========================================================================
  // 3. Execution Engine, Agent & Timeout Defaults (DB > Env > builtin)
  // =========================================================================
  {
    key: 'AGENTDOCK_DEFAULT_ENGINE',
    category: 'default',
    valueType: 'enum',
    defaultValue: 'acpx',
    enumValues: ['acpx', 'herder'],
    precedence: 'db > env > builtin',
    scope: ['config', 'server'],
    sensitive: false,
    exposure: 'public',
    inEnvExample: true,
    exampleSection: 'engine_defaults',
    exampleValue: 'acpx',
    descriptionZh: '开箱默认执行引擎（acpx 或 herder）；在设置页保存后以持久化配置为准。',
    descriptionEn: 'Out-of-the-box default execution engine (acpx or herder); superseded once saved in Settings.'
  },
  {
    key: 'AGENTDOCK_HERDR_BINARY',
    category: 'default',
    valueType: 'path',
    defaultValue: 'herdr',
    precedence: 'db > env > builtin',
    scope: ['config', 'herder-client'],
    sensitive: false,
    exposure: 'public',
    inEnvExample: true,
    exampleSection: 'engine_defaults',
    exampleValue: 'herdr',
    descriptionZh: 'Herdr 可执行文件命令名或绝对路径（默认 herdr）。',
    descriptionEn: 'Default Herdr executable command name or absolute path (default: herdr).'
  },
  {
    key: 'AGENTDOCK_HERDR_SESSION',
    category: 'default',
    valueType: 'string',
    defaultValue: '',
    precedence: 'db > env > builtin',
    scope: ['config', 'herder-client'],
    sensitive: false,
    exposure: 'public',
    inEnvExample: true,
    exampleSection: 'engine_defaults',
    exampleValue: 'agentdock',
    descriptionZh: 'Herdr 默认命名会话隔离名称（留空使用共享默认会话）。',
    descriptionEn: 'Default Herdr named session for socket isolation (empty uses the shared default session).'
  },
  {
    key: 'AGENTDOCK_HERDR_SOCKET_PATH',
    category: 'default',
    valueType: 'path',
    defaultValue: '',
    precedence: 'db > env > builtin',
    scope: ['config', 'herder-client'],
    sensitive: false,
    exposure: 'public',
    inEnvExample: true,
    exampleSection: 'engine_defaults',
    exampleValue: '/absolute/path/to/herdr.sock',
    aliases: ['HERDR_SOCKET_PATH'],
    descriptionZh: 'Herdr 默认 Unix Socket 路径（留空自动解析，兼容回退上游 HERDR_SOCKET_PATH）。',
    descriptionEn: 'Default Herdr Unix domain socket path (auto-resolved when empty; falls back to upstream HERDR_SOCKET_PATH).'
  },
  {
    key: 'AGENTDOCK_HERDR_AUTO_START',
    category: 'default',
    valueType: 'boolean',
    defaultValue: 'true',
    precedence: 'db > env > builtin',
    scope: ['config', 'herder-client'],
    sensitive: false,
    exposure: 'public',
    inEnvExample: true,
    exampleSection: 'engine_defaults',
    exampleValue: 'true',
    descriptionZh: 'Herdr 服务未运行时是否默认自动拉起（默认 true；设为 0 / false / off 关闭）。',
    descriptionEn: 'Automatically start the Herdr server when unreachable by default (default: true; set 0 / false / off to disable).'
  },
  {
    key: 'AGENTDOCK_HERDR_TRANSCRIPT_SIDECAR',
    category: 'default',
    valueType: 'boolean',
    defaultValue: 'true',
    precedence: 'db > env > builtin',
    scope: ['config', 'herder-client'],
    sensitive: false,
    exposure: 'public',
    inEnvExample: true,
    exampleSection: 'engine_defaults',
    exampleValue: 'true',
    descriptionZh: '是否默认启用 Herdr 原生 JSONL 转录侧车以补齐结构化工具与思考流（默认 true）。',
    descriptionEn: 'Enable Herdr native JSONL transcript sidecar by default for structured tools and thinking (default: true).'
  },
  {
    key: 'AGENTDOCK_DRIVER_IDLE_TIMEOUT_MS',
    category: 'default',
    valueType: 'integer',
    defaultValue: '21600000',
    precedence: 'cli > env > builtin',
    scope: ['config', 'server', 'cli'],
    sensitive: false,
    exposure: 'public',
    inEnvExample: true,
    exampleSection: 'engine_defaults',
    exampleValue: '21600000',
    exampleActive: true,
    cliFlag: '--idle-timeout-ms',
    descriptionZh: '空闲 Agent 驱动回收默认阈值（毫秒，默认 21600000 即 6 小时；0 表示不按空闲回收，Agent 级设置优先）。',
    descriptionEn: 'Default idle timeout in milliseconds before recycling inactive Agent drivers (default: 21600000 = 6h; 0 disables).'
  },
  {
    key: 'AGENTDOCK_MODEL_IDLE_TIMEOUT_MS',
    category: 'default',
    valueType: 'integer',
    defaultValue: '600000',
    precedence: 'db > env > builtin',
    scope: ['acp-client'],
    sensitive: false,
    exposure: 'public',
    inEnvExample: true,
    exampleSection: 'engine_defaults',
    exampleValue: '600000',
    descriptionZh: '等待模型输出无活动默认超时（毫秒，默认 600000；优先于 AGENTDOCK_MODEL_TIMEOUT_SECONDS，Agent 级设置优先）。',
    descriptionEn: 'Default model inactivity timeout in ms (default: 600000; beats AGENTDOCK_MODEL_TIMEOUT_SECONDS; per-Agent config wins).'
  },
  {
    key: 'AGENTDOCK_MODEL_TIMEOUT_SECONDS',
    category: 'default',
    valueType: 'integer',
    defaultValue: '600',
    precedence: 'db > env > builtin',
    scope: ['acp-client'],
    sensitive: false,
    exposure: 'public',
    inEnvExample: true,
    exampleSection: 'engine_defaults',
    exampleValue: '600',
    descriptionZh: '等待模型输出无活动默认超时（秒，默认 600；未设 AGENTDOCK_MODEL_IDLE_TIMEOUT_MS 时生效）。',
    descriptionEn: 'Default model inactivity timeout in seconds (default: 600; used when AGENTDOCK_MODEL_IDLE_TIMEOUT_MS is unset).'
  },
  {
    key: 'AGENTDOCK_TOOL_IDLE_TIMEOUT_MS',
    category: 'default',
    valueType: 'integer',
    defaultValue: '1800000',
    precedence: 'db > env > builtin',
    scope: ['acp-client'],
    sensitive: false,
    exposure: 'public',
    inEnvExample: true,
    exampleSection: 'engine_defaults',
    exampleValue: '1800000',
    descriptionZh: '工具执行期间无活动默认超时（毫秒，默认 1800000；优先于 AGENTDOCK_TOOL_TIMEOUT_SECONDS，Agent 级设置优先）。',
    descriptionEn: 'Default tool-execution inactivity timeout in ms (default: 1800000; beats AGENTDOCK_TOOL_TIMEOUT_SECONDS; per-Agent wins).'
  },
  {
    key: 'AGENTDOCK_TOOL_TIMEOUT_SECONDS',
    category: 'default',
    valueType: 'integer',
    defaultValue: '1800',
    precedence: 'db > env > builtin',
    scope: ['acp-client'],
    sensitive: false,
    exposure: 'public',
    inEnvExample: true,
    exampleSection: 'engine_defaults',
    exampleValue: '1800',
    descriptionZh: '工具执行期间无活动默认超时（秒，默认 1800；未设 AGENTDOCK_TOOL_IDLE_TIMEOUT_MS 时生效）。',
    descriptionEn: 'Default tool-execution inactivity timeout in seconds (default: 1800; used when AGENTDOCK_TOOL_IDLE_TIMEOUT_MS is unset).'
  },
  {
    key: 'AGENTDOCK_AGENTS_JSON',
    category: 'default',
    valueType: 'json',
    defaultValue: '[]',
    precedence: 'env > builtin',
    scope: ['config'],
    sensitive: true,
    exposure: 'never',
    inEnvExample: true,
    exampleSection: 'engine_defaults',
    exampleValue: '[{"id":"custom","name":"Custom ACP Agent","command":"/absolute/path/to/agent","args":["acp","serve"],"protocol":"acp","cwd":"/absolute/path/to/project","env":{},"permissionMode":"ask","timeout":600,"capabilities":{"pause":false,"resume":true},"builtin":false}]',
    descriptionZh: '启动时加载的自定义 ACP Agent JSON 数组（与内置同 id 时覆盖；可能含凭据，绝不对外暴露）。',
    descriptionEn: 'JSON array of custom ACP agents loaded at startup (matching id overrides built-in; may contain secrets, never exposed).'
  },
  {
    key: 'AGENTDOCK_ASK_USER_QUESTION_MODE',
    category: 'default',
    valueType: 'enum',
    defaultValue: 'default',
    enumValues: ['default', 'strict'],
    precedence: 'env > builtin',
    scope: ['config', 'server'],
    sensitive: false,
    exposure: 'public',
    inEnvExample: true,
    exampleSection: 'engine_defaults',
    exampleValue: 'default',
    descriptionZh: '交互询问卡片（AskUserQuestion）引导提示词强度主开关（default 保持克制基调，strict 启用高触发率强引导；默认 default）。',
    descriptionEn: 'Primary AskUserQuestion prompt guidance mode (default keeps restraint, strict enforces high trigger rate; default: default).'
  },
  {
    key: 'AGENTDOCK_ASK_USER_QUESTION_STRICT',
    category: 'default',
    valueType: 'boolean',
    defaultValue: 'false',
    precedence: 'env > builtin',
    scope: ['config', 'server'],
    sensitive: false,
    exposure: 'public',
    inEnvExample: true,
    exampleSection: 'engine_defaults',
    exampleValue: 'false',
    descriptionZh: '交互询问卡片（AskUserQuestion）强引导布尔快捷开关（true / 1 / yes / on 等价 strict；未显式设置 AGENTDOCK_ASK_USER_QUESTION_MODE 时生效，默认 false）。',
    descriptionEn: 'Boolean shorthand for strict AskUserQuestion prompt guidance (true/1/yes/on enables strict when AGENTDOCK_ASK_USER_QUESTION_MODE is unset; default: false).'
  },

  // =========================================================================
  // 4. Lark Channel Defaults & CDN Override
  // =========================================================================
  {
    key: 'LARK_APP_ID',
    category: 'default',
    valueType: 'string',
    precedence: 'db > env > builtin',
    scope: ['lark', 'cli', 'server'],
    sensitive: false,
    exposure: 'public',
    inEnvExample: true,
    exampleSection: 'lark_channel',
    exampleValue: 'cli_xxx',
    cliFlag: '--lark-app-id',
    descriptionZh: '飞书自建应用默认 App ID（兼容历史前缀；优先使用设置页已保存的机器人配置）。',
    descriptionEn: 'Fallback Lark app ID (legacy prefix; saved UI bot configuration takes precedence).'
  },
  {
    key: 'LARK_APP_SECRET',
    category: 'default',
    valueType: 'string',
    precedence: 'db > env > builtin',
    scope: ['lark', 'cli', 'server'],
    sensitive: true,
    exposure: 'never',
    inEnvExample: true,
    exampleSection: 'lark_channel',
    exampleValue: 'replace_me',
    cliFlag: '--lark-app-secret',
    descriptionZh: '飞书自建应用默认 App Secret（敏感凭据，严禁提交到仓库或向前端暴露）。',
    descriptionEn: 'Fallback Lark app secret (sensitive credential; never commit or expose to clients).'
  },
  {
    key: 'LARK_RECEIVE_ID',
    category: 'default',
    valueType: 'string',
    precedence: 'db > env > builtin',
    scope: ['lark', 'cli', 'server'],
    sensitive: false,
    exposure: 'public',
    inEnvExample: true,
    exampleSection: 'lark_channel',
    exampleValue: 'user@example.com',
    cliFlag: '--lark-receive-id',
    descriptionZh: '飞书默认消息接收者 ID（邮箱 / open_id / user_id 等；设置 LARK_CHAT_ID 时后者优先）。',
    descriptionEn: 'Fallback Lark default recipient ID (email / open_id / user_id; overridden when LARK_CHAT_ID is set).'
  },
  {
    key: 'LARK_RECEIVE_ID_TYPE',
    category: 'default',
    valueType: 'enum',
    defaultValue: 'email',
    enumValues: ['open_id', 'union_id', 'user_id', 'email', 'chat_id'],
    precedence: 'db > env > builtin',
    scope: ['lark', 'cli', 'server'],
    sensitive: false,
    exposure: 'public',
    inEnvExample: true,
    exampleSection: 'lark_channel',
    exampleValue: 'email',
    cliFlag: '--lark-receive-id-type',
    descriptionZh: '飞书默认接收者 ID 类型（open_id / union_id / user_id / email / chat_id，默认 email）。',
    descriptionEn: 'Fallback Lark recipient ID type (open_id, union_id, user_id, email, or chat_id; default: email).'
  },
  {
    key: 'LARK_CHAT_ID',
    category: 'default',
    valueType: 'string',
    precedence: 'db > env > builtin',
    scope: ['lark', 'cli', 'server'],
    sensitive: false,
    exposure: 'public',
    inEnvExample: true,
    exampleSection: 'lark_channel',
    exampleValue: 'oc_xxx',
    cliFlag: '--lark-chat-id',
    descriptionZh: '飞书默认群聊 chat_id；非空时优先于 LARK_RECEIVE_ID。',
    descriptionEn: 'Optional fallback Lark group chat_id; takes precedence over LARK_RECEIVE_ID when set.'
  },
  {
    key: 'LARK_AGENT_NAME',
    category: 'default',
    valueType: 'string',
    defaultValue: 'AgentDock',
    precedence: 'db > env > builtin',
    scope: ['lark', 'cli', 'server'],
    sensitive: false,
    exposure: 'public',
    inEnvExample: true,
    exampleSection: 'lark_channel',
    exampleValue: 'AgentDock',
    cliFlag: '--lark-agent-name',
    descriptionZh: '飞书卡片默认展示的 Agent 名称（默认 AgentDock）。',
    descriptionEn: 'Fallback display name shown on Lark cards (default: AgentDock).'
  },
  {
    key: 'LARK_OPEN_API_BASE_URL',
    category: 'default',
    valueType: 'url',
    defaultValue: 'https://open.feishu.cn',
    precedence: 'db > env > builtin',
    scope: ['lark', 'cli', 'server'],
    sensitive: false,
    exposure: 'public',
    inEnvExample: true,
    exampleSection: 'lark_channel',
    exampleValue: 'https://open.feishu.cn',
    cliFlag: '--lark-base-url',
    descriptionZh: '飞书 / Lark OpenAPI 基础地址（默认 https://open.feishu.cn，海外可设为 https://open.larksuite.com）。',
    descriptionEn: 'Fallback Feishu/Lark OpenAPI base URL (default: https://open.feishu.cn; use https://open.larksuite.com for Lark).'
  },
  {
    key: 'AGENTDOCK_LARK_CDN_BASE_URL',
    category: 'override',
    valueType: 'url',
    precedence: 'env > db > builtin',
    scope: ['server', 'lark'],
    sensitive: false,
    exposure: 'public',
    inEnvExample: true,
    exampleSection: 'lark_channel',
    exampleValue: 'https://cdn.example.com',
    descriptionZh: '飞书托管机器人同步小猫头像时使用的公网基址前缀；优先于机器人配置中的 webBaseUrl。',
    descriptionEn: 'Public base URL prefix for serving the kitten avatar when syncing Lark bot profiles; overrides bot webBaseUrl.'
  },

  // =========================================================================
  // 5. Operations, Log Rotation, Remote Timeouts, Updates & Extensions
  // =========================================================================
  {
    key: 'AGENTDOCK_CLEANUP_INTERVAL_MS',
    category: 'infra',
    valueType: 'integer',
    defaultValue: '300000',
    precedence: 'cli > env > builtin',
    scope: ['config', 'server', 'cli'],
    sensitive: false,
    exposure: 'public',
    inEnvExample: true,
    exampleSection: 'ops_infra',
    exampleValue: '300000',
    exampleActive: true,
    cliFlag: '--cleanup-interval-ms',
    descriptionZh: '后台巡检清理空闲驱动的时间间隔（毫秒，默认 300000 即 5 分钟）。',
    descriptionEn: 'Background sweep interval in milliseconds for cleaning up idle Agent drivers (default: 300000 = 5m).'
  },
  {
    key: 'AGENTDOCK_ACPX_COMMAND',
    category: 'infra',
    valueType: 'path',
    defaultValue: 'acpx',
    precedence: 'env > builtin',
    scope: ['config', 'acp-client'],
    sensitive: false,
    exposure: 'public',
    inEnvExample: true,
    exampleSection: 'ops_infra',
    exampleValue: 'acpx',
    descriptionZh: '自定义 acpx 可执行命令名或绝对路径（默认 acpx）。',
    descriptionEn: 'Custom acpx executable command name or absolute path (default: acpx).'
  },
  {
    key: 'AGENTDOCK_SSH_CONFIG',
    category: 'infra',
    valueType: 'path',
    defaultValue: '~/.ssh/config',
    precedence: 'env > builtin',
    scope: ['server'],
    sensitive: false,
    exposure: 'public',
    inEnvExample: true,
    exampleSection: 'ops_infra',
    exampleValue: '/absolute/path/to/ssh/config',
    descriptionZh: 'SSH 远端会话主机发现读取的 OpenSSH 配置文件路径（默认 ~/.ssh/config）。',
    descriptionEn: 'OpenSSH config file path used for discovering remote SSH hosts (default: ~/.ssh/config).'
  },
  {
    key: 'AGENTDOCK_OUTPUT_PLUGINS_DIR',
    category: 'infra',
    valueType: 'path',
    defaultValue: '~/.agentdock/output-plugins',
    precedence: 'env > builtin',
    scope: ['server'],
    sensitive: false,
    exposure: 'public',
    inEnvExample: true,
    exampleSection: 'ops_infra',
    exampleValue: '/absolute/path/to/output-plugins',
    descriptionZh: '本地声明式交互输出插件（*.json）扫描目录（默认 ~/.agentdock/output-plugins）。',
    descriptionEn: 'Directory scanned for local declarative output plugin manifests (default: ~/.agentdock/output-plugins).'
  },
  {
    key: 'AGENTDOCK_LOG_MAX_BYTES',
    category: 'infra',
    valueType: 'integer',
    defaultValue: '20971520',
    precedence: 'env > builtin',
    scope: ['server'],
    sensitive: false,
    exposure: 'public',
    inEnvExample: true,
    exampleSection: 'ops_infra',
    exampleValue: '20971520',
    descriptionZh: '单份 daemon 日志文件轮转大小阈值（字节，默认 20971520 即 20 MB；设为 0 关闭大小轮转，最小生效阈值 16384）。',
    descriptionEn: 'Maximum size in bytes per daemon log file before rotation (default: 20971520 = 20 MB; 0 disables rotation; min 16384).'
  },
  {
    key: 'AGENTDOCK_LOG_MAX_FILES',
    category: 'infra',
    valueType: 'integer',
    defaultValue: '5',
    precedence: 'env > builtin',
    scope: ['server'],
    sensitive: false,
    exposure: 'public',
    inEnvExample: true,
    exampleSection: 'ops_infra',
    exampleValue: '5',
    descriptionZh: 'daemon 历史轮转日志保留份数（默认 5，合法范围 1~20）。',
    descriptionEn: 'Number of rotated historical daemon log files to retain (default: 5, range: 1-20).'
  },
  {
    key: 'AGENTDOCK_UPDATE_REGISTRY',
    category: 'default',
    valueType: 'url',
    precedence: 'db > env > builtin',
    scope: ['server'],
    sensitive: false,
    exposure: 'public',
    inEnvExample: true,
    exampleSection: 'ops_infra',
    exampleValue: 'https://registry.npmjs.org',
    descriptionZh: '自更新检查与升级的默认 npm / bnpm registry 地址（留空跟随包管理器配置，更新策略持久化项优先）。',
    descriptionEn: 'Default npm/bnpm registry URL for self-update checks and upgrades (overridden by persisted update policy).'
  },
  {
    key: 'AGENTDOCK_NPM_COMMAND',
    category: 'infra',
    valueType: 'path',
    defaultValue: 'npm',
    precedence: 'env > builtin',
    scope: ['server', 'cli'],
    sensitive: false,
    exposure: 'public',
    inEnvExample: true,
    exampleSection: 'ops_infra',
    exampleValue: 'npm',
    descriptionZh: '用于版本检查与全局升级的包管理命令（如内网 bnpm 或绝对路径，默认 npm / npm.cmd）。',
    descriptionEn: 'Package manager command used for update checks and global install (e.g. bnpm or absolute path; default: npm).'
  },
  {
    key: 'AGENTDOCK_REMOTE_SESSION_CREATE_TIMEOUT_MS',
    category: 'infra',
    valueType: 'integer',
    defaultValue: '90000',
    precedence: 'env > builtin',
    scope: ['server'],
    sensitive: false,
    exposure: 'public',
    inEnvExample: true,
    exampleSection: 'ops_infra',
    exampleValue: '90000',
    descriptionZh: '跨节点派活时在远端节点创建会话的单步超时（毫秒，默认 90000）。',
    descriptionEn: 'Per-step timeout in ms when creating a session on a remote node (default: 90000).'
  },
  {
    key: 'AGENTDOCK_REMOTE_SESSION_SEND_TIMEOUT_MS',
    category: 'infra',
    valueType: 'integer',
    defaultValue: '30000',
    precedence: 'env > builtin',
    scope: ['server'],
    sensitive: false,
    exposure: 'public',
    inEnvExample: true,
    exampleSection: 'ops_infra',
    exampleValue: '30000',
    descriptionZh: '跨节点派活时向远端节点提交首轮指令的单步超时（毫秒，默认 30000）。',
    descriptionEn: 'Per-step timeout in ms when sending the initial prompt to a remote node session (default: 30000).'
  },
  {
    key: 'AGENTDOCK_REMOTE_TASK_DISPATCH_TIMEOUT_MS',
    category: 'infra',
    valueType: 'integer',
    defaultValue: '140000',
    precedence: 'env > builtin',
    scope: ['server'],
    sensitive: false,
    exposure: 'public',
    inEnvExample: true,
    exampleSection: 'ops_infra',
    exampleValue: '140000',
    descriptionZh: '本机 daemon 跨节点派发全链路总超时预算（毫秒，默认 140000，不低于各单步之和）。',
    descriptionEn: 'Daemon end-to-end budget in ms for dispatching a task to a remote node (default: 140000, >= sum of steps).'
  },
  {
    key: 'AGENTDOCK_TASK_START_CLI_TIMEOUT_MS',
    category: 'infra',
    valueType: 'integer',
    defaultValue: '155000',
    precedence: 'env > builtin',
    scope: ['server', 'cli'],
    sensitive: false,
    exposure: 'public',
    inEnvExample: true,
    exampleSection: 'ops_infra',
    exampleValue: '155000',
    descriptionZh: 'CLI `task start / append / answer` 请求本机 daemon 的外层超时预算（毫秒，默认 155000）。',
    descriptionEn: 'Outer CLI timeout budget in ms for `task start / append / answer` calls to the local daemon (default: 155000).'
  },
  {
    key: 'AGENTDOCK_HERDR_MANAGED_DIR',
    category: 'infra',
    valueType: 'path',
    defaultValue: '~/.agentdock/bin',
    precedence: 'env > builtin',
    scope: ['herder-client'],
    sensitive: false,
    exposure: 'public',
    inEnvExample: true,
    exampleSection: 'ops_infra',
    exampleValue: '/absolute/path/to/.agentdock/bin',
    descriptionZh: '显式指定 AgentDock 托管安装 Herdr 二进制的目录（优先于 AGENTDOCK_HOME/bin）。',
    descriptionEn: 'Explicit directory for installing and locating the AgentDock-managed Herdr binary (overrides AGENTDOCK_HOME/bin).'
  },
  {
    key: 'AGENTDOCK_HERDR_MANIFEST_URL',
    category: 'infra',
    valueType: 'url',
    defaultValue: 'https://herdr.dev/latest.json',
    precedence: 'env > builtin',
    scope: ['herder-client'],
    sensitive: false,
    exposure: 'public',
    inEnvExample: true,
    exampleSection: 'ops_infra',
    exampleValue: 'https://herdr.dev/latest.json',
    descriptionZh: '自定义 Herdr 自动安装清单 URL（默认 https://herdr.dev/latest.json，用于内网镜像分发）。',
    descriptionEn: 'Custom manifest URL for automatic Herdr binary installation (default: https://herdr.dev/latest.json).'
  },
  {
    key: 'AGENTDOCK_CLAUDE_ACP_COMMAND',
    category: 'infra',
    valueType: 'path',
    precedence: 'env > builtin',
    scope: ['acp-client'],
    sensitive: false,
    exposure: 'public',
    inEnvExample: true,
    exampleSection: 'ops_infra',
    exampleValue: '/absolute/path/to/node',
    descriptionZh: '覆盖内置 claude-acp 桥接脚本启动的可执行命令。',
    descriptionEn: 'Override the executable invoked by the bundled claude-acp bridge launcher.'
  },
  {
    key: 'AGENTDOCK_CLAUDE_ACP_ARGS_JSON',
    category: 'infra',
    valueType: 'json',
    precedence: 'env > builtin',
    scope: ['acp-client'],
    sensitive: false,
    exposure: 'public',
    inEnvExample: true,
    exampleSection: 'ops_infra',
    exampleValue: '["/absolute/path/to/claude-agent-acp.mjs"]',
    descriptionZh: '覆盖内置 claude-acp 桥接脚本启动参数的 JSON 字符串数组。',
    descriptionEn: 'JSON string array overriding arguments passed by the bundled claude-acp bridge launcher.'
  },

  // =========================================================================
  // 6. Desktop Shell & Local Development (User-facing Infra)
  // =========================================================================
  {
    key: 'AGENTDOCK_API_URL',
    category: 'infra',
    valueType: 'url',
    defaultValue: 'http://127.0.0.1:4310',
    precedence: 'env > builtin',
    scope: ['web'],
    sensitive: false,
    exposure: 'public',
    inEnvExample: true,
    exampleSection: 'desktop_dev',
    exampleValue: 'http://127.0.0.1:4310',
    descriptionZh: 'Web 前端 Vite 开发服务器反向代理的后端 API 基址（默认 http://127.0.0.1:4310）。',
    descriptionEn: 'Backend API target URL proxied by the Vite dev server (default: http://127.0.0.1:4310).'
  },
  {
    key: 'AGENTDOCK_DESKTOP_CWD',
    category: 'infra',
    valueType: 'path',
    precedence: 'env > builtin',
    scope: ['desktop'],
    sensitive: false,
    exposure: 'public',
    inEnvExample: true,
    exampleSection: 'desktop_dev',
    exampleValue: '/absolute/path/to/workspace',
    descriptionZh: '指定 Electron 桌面端启动内置服务时的默认工作目录（默认用户主目录）。',
    descriptionEn: 'Default workspace directory used by the Electron desktop shell when starting its embedded server.'
  },
  {
    key: 'AGENTDOCK_DESKTOP_USER_DATA',
    category: 'infra',
    valueType: 'path',
    precedence: 'env > builtin',
    scope: ['desktop'],
    sensitive: false,
    exposure: 'public',
    inEnvExample: true,
    exampleSection: 'desktop_dev',
    exampleValue: '/absolute/path/to/desktop-profile',
    descriptionZh: '覆盖 Electron 桌面端 userData 目录，用于多实例或隔离配置运行。',
    descriptionEn: 'Override the Electron desktop userData directory for isolated profiles or multi-instance runs.'
  },
  {
    key: 'AGENTDOCK_DESKTOP_CLI',
    category: 'infra',
    valueType: 'path',
    precedence: 'env > builtin',
    scope: ['desktop'],
    sensitive: false,
    exposure: 'public',
    inEnvExample: true,
    exampleSection: 'desktop_dev',
    exampleValue: '/absolute/path/to/apps/server/dist/cli.js',
    descriptionZh: '指定 Electron 桌面端拉起内置服务所用的 CLI 入口脚本路径。',
    descriptionEn: 'Override the server CLI entrypoint path spawned by the Electron desktop shell.'
  },
  {
    key: 'AGENTDOCK_DESKTOP_NODE',
    category: 'infra',
    valueType: 'path',
    precedence: 'env > builtin',
    scope: ['desktop'],
    sensitive: false,
    exposure: 'public',
    inEnvExample: true,
    exampleSection: 'desktop_dev',
    exampleValue: '/absolute/path/to/node',
    descriptionZh: '指定 Electron 桌面端拉起内置服务与 CLI shim 所用的 Node.js 可执行路径。',
    descriptionEn: 'Override the Node.js executable used by the Electron desktop shell and CLI shim.'
  },
  {
    key: 'AGENTDOCK_DESKTOP_UPDATE_URL',
    category: 'infra',
    valueType: 'url',
    precedence: 'env > builtin',
    scope: ['desktop'],
    sensitive: false,
    exposure: 'public',
    inEnvExample: true,
    exampleSection: 'desktop_dev',
    exampleValue: 'https://updates.example.com/desktop',
    descriptionZh: '指定桌面端开发/内部分发环境的通用自动更新源 URL。',
    descriptionEn: 'Generic updater feed URL for Electron desktop development or private distribution.'
  },
  {
    key: 'AGENTDOCK_DESKTOP_UPDATE_AUTO_DOWNLOAD',
    category: 'infra',
    valueType: 'boolean',
    defaultValue: 'false',
    precedence: 'env > builtin',
    scope: ['desktop'],
    sensitive: false,
    exposure: 'public',
    inEnvExample: true,
    exampleSection: 'desktop_dev',
    exampleValue: '1',
    descriptionZh: '设为 1 时桌面端检测到新版本后自动开始下载安装包（默认 false，手动触发）。',
    descriptionEn: 'Set to 1 to automatically download desktop updates once discovered (default: false).'
  },
  {
    key: 'AGENTDOCK_DESKTOP_UPDATE_CHECK_DELAY_MS',
    category: 'infra',
    valueType: 'integer',
    defaultValue: '20000',
    precedence: 'env > builtin',
    scope: ['desktop'],
    sensitive: false,
    exposure: 'public',
    inEnvExample: true,
    exampleSection: 'desktop_dev',
    exampleValue: '20000',
    descriptionZh: '桌面端启动后首次自动检查更新的延迟时间（毫秒，默认 20000）。',
    descriptionEn: 'Delay in milliseconds before the desktop shell runs its first update check (default: 20000).'
  },
  {
    key: 'AGENTDOCK_DESKTOP_UPDATE_DEBUG',
    category: 'infra',
    valueType: 'boolean',
    defaultValue: 'false',
    precedence: 'env > builtin',
    scope: ['desktop'],
    sensitive: false,
    exposure: 'public',
    inEnvExample: true,
    exampleSection: 'desktop_dev',
    exampleValue: '1',
    descriptionZh: '设为 1 时输出桌面端 electron-updater 详细调试日志。',
    descriptionEn: 'Set to 1 to enable verbose electron-updater debug logging in the desktop shell.'
  },

  // =========================================================================
  // 7. Build / Smoke-Test / Sandbox Infra (Not in .env.example)
  // =========================================================================
  {
    key: 'AGENTDOCK_DEV_SANDBOX',
    category: 'infra',
    valueType: 'boolean',
    defaultValue: 'false',
    precedence: 'env > builtin',
    scope: ['server'],
    sensitive: false,
    exposure: 'public',
    inEnvExample: false,
    descriptionZh: '隔离开发沙箱（`agent-dock dev up`）运行标记，作为测试端点与隔离行为的硬前置条件。',
    descriptionEn: 'Isolated dev sandbox marker set by `agent-dock dev up` to gate test-only endpoints and sandbox behavior.'
  },
  {
    key: 'AGENTDOCK_ALLOW_REACTION_TEST',
    category: 'infra',
    valueType: 'boolean',
    defaultValue: 'false',
    precedence: 'env > builtin',
    scope: ['server', 'lark'],
    sensitive: false,
    exposure: 'public',
    inEnvExample: false,
    descriptionZh: '开发沙箱专用开关：需同时满足 AGENTDOCK_DEV_SANDBOX=true 才暴露飞书模拟表情测试端点。',
    descriptionEn: 'Dev sandbox test switch enabling fake Lark reaction test endpoints (requires AGENTDOCK_DEV_SANDBOX=true).'
  },
  {
    key: 'AGENTDOCK_ALLOW_MESSAGE_TEST',
    category: 'infra',
    valueType: 'boolean',
    defaultValue: 'false',
    precedence: 'env > builtin',
    scope: ['server', 'lark'],
    sensitive: false,
    exposure: 'public',
    inEnvExample: false,
    descriptionZh: '开发沙箱专用开关：需同时满足 AGENTDOCK_DEV_SANDBOX=true 才暴露飞书模拟消息测试端点。',
    descriptionEn: 'Dev sandbox test switch enabling fake Lark message test endpoints (requires AGENTDOCK_DEV_SANDBOX=true).'
  },
  {
    key: 'AGENTDOCK_HERDR_SKIP_STANDARD_PATHS',
    category: 'infra',
    valueType: 'boolean',
    defaultValue: 'false',
    precedence: 'env > builtin',
    scope: ['herder-client'],
    sensitive: false,
    exposure: 'public',
    inEnvExample: false,
    descriptionZh: '设为 1 或 true 时跳过 /opt/homebrew/bin 与 /usr/local/bin 标准目录探测 Herdr（测试与隔离场景用）。',
    descriptionEn: 'Set 1 or true to skip /opt/homebrew/bin and /usr/local/bin when probing for Herdr (testing/isolation).'
  },
  {
    key: 'AGENTDOCK_DESKTOP_CAPTURE',
    category: 'infra',
    valueType: 'path',
    precedence: 'env > builtin',
    scope: ['desktop', 'build'],
    sensitive: false,
    exposure: 'never',
    inEnvExample: false,
    descriptionZh: '桌面端冒烟测试专用：指定窗口加载完成后自动截图保存的 PNG 文件路径。',
    descriptionEn: 'Desktop smoke-test hook specifying a PNG output path to capture once the window finishes loading.'
  },
  {
    key: 'AGENTDOCK_DESKTOP_CAPTURE_DELAY_MS',
    category: 'infra',
    valueType: 'integer',
    defaultValue: '2500',
    precedence: 'env > builtin',
    scope: ['desktop', 'build'],
    sensitive: false,
    exposure: 'never',
    inEnvExample: false,
    descriptionZh: '桌面端冒烟测试截图前等待时长（毫秒，默认 2500）。',
    descriptionEn: 'Delay in milliseconds before taking the desktop smoke-test screenshot (default: 2500).'
  },
  {
    key: 'AGENTDOCK_DESKTOP_CAPTURE_OPEN_SETTINGS',
    category: 'infra',
    valueType: 'boolean',
    defaultValue: 'false',
    precedence: 'env > builtin',
    scope: ['desktop', 'build'],
    sensitive: false,
    exposure: 'never',
    inEnvExample: false,
    descriptionZh: '桌面端冒烟测试专用：设为 1 时在截图前自动展开设置菜单。',
    descriptionEn: 'Desktop smoke-test hook: set to 1 to open the settings menu before capturing the screenshot.'
  },
  {
    key: 'AGENTDOCK_DESKTOP_CAPTURE_QUIT',
    category: 'infra',
    valueType: 'boolean',
    defaultValue: 'true',
    precedence: 'env > builtin',
    scope: ['desktop', 'build'],
    sensitive: false,
    exposure: 'never',
    inEnvExample: false,
    descriptionZh: '桌面端冒烟测试专用：截图后是否自动退出应用（设为 0 时保持窗口打开）。',
    descriptionEn: 'Desktop smoke-test hook controlling whether the app exits after screenshot capture (set 0 to keep open).'
  },
  {
    key: 'AGENTDOCK_DESKTOP_NODE_BIN',
    category: 'infra',
    valueType: 'path',
    precedence: 'env > builtin',
    scope: ['desktop', 'build'],
    sensitive: false,
    exposure: 'never',
    inEnvExample: false,
    descriptionZh: '桌面端打包脚本 `prepare-runtime.mjs` 复用的本地 Node 二进制路径（避免下载）。',
    descriptionEn: 'Local Node binary path copied by desktop packaging script `prepare-runtime.mjs` instead of downloading.'
  },
  {
    key: 'AGENTDOCK_NODE_VERSION',
    category: 'infra',
    valueType: 'string',
    defaultValue: '24.16.0',
    precedence: 'env > builtin',
    scope: ['desktop', 'build'],
    sensitive: false,
    exposure: 'never',
    inEnvExample: false,
    descriptionZh: '桌面端打包脚本 `prepare-runtime.mjs` 默认下载内嵌的 Node.js 版本号（默认 24.16.0）。',
    descriptionEn: 'Node.js version downloaded by desktop packaging script `prepare-runtime.mjs` (default: 24.16.0).'
  },
  {
    key: 'AGENT_DOCK_SKIP_NATIVE_CHECK',
    category: 'infra',
    valueType: 'boolean',
    defaultValue: 'false',
    precedence: 'env > builtin',
    scope: ['build', 'server'],
    sensitive: false,
    exposure: 'never',
    inEnvExample: false,
    descriptionZh: '历史单下划线安装期开关：设为 1 时跳过 `@agent-dock/cli` postinstall 原生依赖兼容性检查。',
    descriptionEn: 'Legacy single-underscore postinstall switch: set 1 to skip native dependency compatibility checks.'
  },

  // =========================================================================
  // 8. Compatible External / Upstream Fallbacks & Deprecated Legacy Variables
  // =========================================================================
  {
    key: 'HERDR_SOCKET_PATH',
    category: 'infra',
    valueType: 'path',
    precedence: 'env > builtin',
    scope: ['herder-client'],
    sensitive: false,
    exposure: 'public',
    inEnvExample: false,
    deprecated: true,
    deprecatedBy: 'AGENTDOCK_HERDR_SOCKET_PATH',
    descriptionZh: '上游 Herdr 兼容 Socket 路径回退（仅未显式指定 socketPath 与 sessionName 时生效；请优先用 AGENTDOCK_HERDR_SOCKET_PATH）。',
    descriptionEn: 'Upstream Herdr socket path fallback when no explicit socketPath or sessionName is set; prefer AGENTDOCK_HERDR_SOCKET_PATH.'
  },
  {
    key: 'GITHUB_TOKEN',
    category: 'infra',
    valueType: 'string',
    precedence: 'env > builtin',
    scope: ['herder-client', 'build'],
    sensitive: true,
    exposure: 'never',
    inEnvExample: false,
    descriptionZh: '可选 GitHub API 访问令牌，用于提高 Herdr 自动安装查询 GitHub Release 时的速率上限（敏感凭据）。',
    descriptionEn: 'Optional GitHub API bearer token raising rate limits during Herdr release resolution and repository scripts (sensitive).'
  },
  {
    key: 'AGENTDOCK_SOURCE_BODY_LIMIT_BYTES',
    category: 'infra',
    valueType: 'integer',
    defaultValue: '1048576',
    precedence: 'env > builtin',
    scope: ['sources-router'],
    sensitive: false,
    exposure: 'never',
    inEnvExample: false,
    deprecated: true,
    deprecationReason: 'Retired with sources-router (disabled since M0, scheduled for removal in M2).',
    descriptionZh: '[已停用 sources-router] Webhook 入站请求体字节上限（默认 1048576）。',
    descriptionEn: '[Retired sources-router] Maximum inbound webhook request body size in bytes (default: 1048576).'
  },
  {
    key: 'AGENTDOCK_SOURCE_SIGNATURE_TOLERANCE_MS',
    category: 'infra',
    valueType: 'integer',
    defaultValue: '300000',
    precedence: 'env > builtin',
    scope: ['sources-router'],
    sensitive: false,
    exposure: 'never',
    inEnvExample: false,
    deprecated: true,
    deprecationReason: 'Retired with sources-router (disabled since M0, scheduled for removal in M2).',
    descriptionZh: '[已停用 sources-router] Webhook 签名时间戳容忍窗口（毫秒，默认 300000）。',
    descriptionEn: '[Retired sources-router] Allowed webhook signature timestamp skew in ms (default: 300000).'
  },
  {
    key: 'AGENTDOCK_ROUTER_AGENT_ID',
    category: 'infra',
    valueType: 'string',
    precedence: 'env > builtin',
    scope: ['sources-router'],
    sensitive: false,
    exposure: 'never',
    inEnvExample: false,
    deprecated: true,
    deprecationReason: 'Retired with sources-router (disabled since M0, scheduled for removal in M2).',
    descriptionZh: '[已停用 sources-router] 执行路由决策的 Agent ID。',
    descriptionEn: '[Retired sources-router] Agent ID used for legacy router decisions.'
  },
  {
    key: 'AGENTDOCK_ROUTER_CONFIDENCE_THRESHOLD',
    category: 'infra',
    valueType: 'number',
    defaultValue: '0.6',
    precedence: 'env > builtin',
    scope: ['sources-router'],
    sensitive: false,
    exposure: 'never',
    inEnvExample: false,
    deprecated: true,
    deprecationReason: 'Retired with sources-router (disabled since M0, scheduled for removal in M2).',
    descriptionZh: '[已停用 sources-router] 路由自动决策置信度阈值（默认 0.6）。',
    descriptionEn: '[Retired sources-router] Minimum confidence threshold for legacy router automation (default: 0.6).'
  },
  {
    key: 'AGENTDOCK_ROUTER_MAX_SESSIONS_PER_CASE',
    category: 'infra',
    valueType: 'integer',
    defaultValue: '3',
    precedence: 'env > builtin',
    scope: ['sources-router'],
    sensitive: false,
    exposure: 'never',
    inEnvExample: false,
    deprecated: true,
    deprecationReason: 'Retired with sources-router (disabled since M0, scheduled for removal in M2).',
    descriptionZh: '[已停用 sources-router] 单个 Case 允许关联的最大会话数（默认 3）。',
    descriptionEn: '[Retired sources-router] Maximum sessions allowed per case in legacy sources-router (default: 3).'
  },
  {
    key: 'AGENTDOCK_ROUTER_MAX_NEW_CASES_PER_HOUR',
    category: 'infra',
    valueType: 'integer',
    defaultValue: '20',
    precedence: 'env > builtin',
    scope: ['sources-router'],
    sensitive: false,
    exposure: 'never',
    inEnvExample: false,
    deprecated: true,
    deprecationReason: 'Retired with sources-router (disabled since M0, scheduled for removal in M2).',
    descriptionZh: '[已停用 sources-router] 每小时允许新建 Case 上限（默认 20）。',
    descriptionEn: '[Retired sources-router] Maximum new cases created per hour in legacy sources-router (default: 20).'
  },
  {
    key: 'AGENTDOCK_ROUTER_MODEL_MODE',
    category: 'infra',
    valueType: 'boolean',
    defaultValue: 'false',
    precedence: 'env > builtin',
    scope: ['sources-router'],
    sensitive: false,
    exposure: 'never',
    inEnvExample: false,
    deprecated: true,
    deprecationReason: 'Retired with sources-router (disabled since M0, scheduled for removal in M2).',
    descriptionZh: '[已停用 sources-router] 是否开启小模型直连 Router 模式（默认 false）。',
    descriptionEn: '[Retired sources-router] Toggle legacy direct small-model router driver mode (default: false).'
  },
  {
    key: 'AGENTDOCK_ROUTER_MAX_ACTIONS_PER_TICK',
    category: 'infra',
    valueType: 'integer',
    defaultValue: '10',
    precedence: 'env > builtin',
    scope: ['sources-router'],
    sensitive: false,
    exposure: 'never',
    inEnvExample: false,
    deprecated: true,
    deprecationReason: 'Retired with sources-router (disabled since M0, scheduled for removal in M2).',
    descriptionZh: '[已停用 sources-router] 单次轮询 tick 最多处理的 Action 数（默认 10）。',
    descriptionEn: '[Retired sources-router] Maximum actions processed per poll tick in legacy sources-router (default: 10).'
  },
  {
    key: 'AGENTDOCK_ROUTER_PAUSED',
    category: 'default',
    valueType: 'boolean',
    defaultValue: 'false',
    precedence: 'db > env > builtin',
    scope: ['sources-router'],
    sensitive: false,
    exposure: 'never',
    inEnvExample: false,
    deprecated: true,
    deprecationReason: 'Retired with sources-router (disabled since M0, scheduled for removal in M2).',
    descriptionZh: '[已停用 sources-router] 初始是否暂停路由自动消费（默认 false，持久化状态优先）。',
    descriptionEn: '[Retired sources-router] Initial pause state for legacy router processing (default: false; persisted state wins).'
  },
  {
    key: 'AGENTDOCK_GITHUB_API_BASE_URL',
    category: 'infra',
    valueType: 'url',
    precedence: 'env > builtin',
    scope: ['sources-router'],
    sensitive: false,
    exposure: 'never',
    inEnvExample: false,
    deprecated: true,
    deprecationReason: 'Retired with sources-router (disabled since M0, scheduled for removal in M2).',
    descriptionZh: '[已停用 sources-router] GitHub 回写动作 API 基址覆写。',
    descriptionEn: '[Retired sources-router] Override GitHub API base URL for legacy source write-back actions.'
  },

  // =========================================================================
  // 9. Internal Process-Tree & Bridge Markers (12 entries; never in .env.example)
  // =========================================================================
  {
    key: 'AGENTDOCK_DAEMONIZED',
    category: 'internal',
    valueType: 'boolean',
    precedence: 'runtime-managed',
    scope: ['server', 'desktop'],
    sensitive: false,
    exposure: 'never',
    inEnvExample: false,
    descriptionZh: '内部标记：标识当前进程由 `agent-dock start` 以脱管后台 daemon 方式拉起，严禁手动设置。',
    descriptionEn: 'Internal marker indicating the process was respawned as a background daemon; do not set manually.'
  },
  {
    key: 'AGENTDOCK_DAEMON_CWD',
    category: 'internal',
    valueType: 'path',
    precedence: 'runtime-managed',
    scope: ['server', 'desktop'],
    sensitive: false,
    exposure: 'never',
    inEnvExample: false,
    descriptionZh: '内部标记：daemon 启动父进程传递的原始工作目录。',
    descriptionEn: 'Internal marker carrying the original working directory into a spawned daemon child.'
  },
  {
    key: 'AGENTDOCK_DAEMON_STARTED_AT',
    category: 'internal',
    valueType: 'string',
    precedence: 'runtime-managed',
    scope: ['server', 'desktop'],
    sensitive: false,
    exposure: 'never',
    inEnvExample: false,
    descriptionZh: '内部标记：daemon 启动时的 ISO 时间戳。',
    descriptionEn: 'Internal marker recording the daemon launch ISO timestamp.'
  },
  {
    key: 'AGENTDOCK_DAEMON_RESTART_HOST',
    category: 'internal',
    valueType: 'string',
    precedence: 'runtime-managed',
    scope: ['server'],
    sensitive: false,
    exposure: 'never',
    inEnvExample: false,
    descriptionZh: '内部标记：daemon 重启流程中继承上一次监听 host 的临时参数。',
    descriptionEn: 'Internal handoff marker preserving the previous listener host across daemon restarts.'
  },
  {
    key: 'AGENTDOCK_DAEMON_RESTART_PORT',
    category: 'internal',
    valueType: 'integer',
    precedence: 'runtime-managed',
    scope: ['server'],
    sensitive: false,
    exposure: 'never',
    inEnvExample: false,
    descriptionZh: '内部标记：daemon 重启流程中继承上一次监听 port 的临时参数。',
    descriptionEn: 'Internal handoff marker preserving the previous listener port across daemon restarts.'
  },
  {
    key: 'AGENTDOCK_DAEMON_RESTART_CWD',
    category: 'internal',
    valueType: 'path',
    precedence: 'runtime-managed',
    scope: ['server'],
    sensitive: false,
    exposure: 'never',
    inEnvExample: false,
    descriptionZh: '内部标记：daemon 重启流程中继承上一次工作目录的临时参数。',
    descriptionEn: 'Internal handoff marker preserving the previous working directory across daemon restarts.'
  },
  {
    key: 'AGENTDOCK_DAEMON_RESTART_DATABASE',
    category: 'internal',
    valueType: 'path',
    precedence: 'runtime-managed',
    scope: ['server'],
    sensitive: false,
    exposure: 'never',
    inEnvExample: false,
    descriptionZh: '内部标记：daemon 重启流程中继承上一次数据库路径的临时参数。',
    descriptionEn: 'Internal handoff marker preserving the previous database path across daemon restarts.'
  },
  {
    key: 'AGENTDOCK_DESKTOP_INSTANCE',
    category: 'internal',
    valueType: 'string',
    precedence: 'runtime-managed',
    scope: ['desktop', 'server'],
    sensitive: true,
    exposure: 'never',
    inEnvExample: false,
    descriptionZh: '内部标记：Electron 桌面壳单次启动生成的随机实例校验令牌，用于端口归属校验与桌面运行态识别。',
    descriptionEn: 'Internal per-launch desktop ownership nonce used to identify and verify the embedded desktop server.'
  },
  {
    key: 'AGENTDOCK_DESKTOP_SHIM_DIR',
    category: 'internal',
    valueType: 'path',
    precedence: 'runtime-managed',
    scope: ['desktop', 'server'],
    sensitive: false,
    exposure: 'never',
    inEnvExample: false,
    descriptionZh: '内部标记：桌面端物化的跨平台 CLI shim 所在目录。',
    descriptionEn: 'Internal marker holding the directory where the desktop shell materializes its CLI shim.'
  },
  {
    key: 'AGENTDOCK_DESKTOP_CLI_COMMAND',
    category: 'internal',
    valueType: 'path',
    precedence: 'runtime-managed',
    scope: ['desktop', 'server'],
    sensitive: false,
    exposure: 'never',
    inEnvExample: false,
    descriptionZh: '内部标记：桌面端向子进程透传的内置 CLI 可执行命令路径。',
    descriptionEn: 'Internal marker carrying the resolved CLI shim command path under the desktop shell.'
  },
  {
    key: 'AGENTDOCK_DESKTOP_LOG_FILE',
    category: 'internal',
    valueType: 'path',
    precedence: 'runtime-managed',
    scope: ['desktop', 'server'],
    sensitive: false,
    exposure: 'never',
    inEnvExample: false,
    descriptionZh: '内部标记：桌面端内置服务的实际日志文件路径。',
    descriptionEn: 'Internal marker recording the active log file path for the embedded desktop server.'
  },
  {
    key: 'AGENTDOCK_DESKTOP_POINTER_ENABLED',
    category: 'internal',
    valueType: 'boolean',
    precedence: 'runtime-managed',
    scope: ['desktop', 'server'],
    sensitive: false,
    exposure: 'never',
    inEnvExample: false,
    descriptionZh: '内部标记：指示是否写入全局 desktop-daemon-dir 指针文件（隔离配置实例下关闭）。',
    descriptionEn: 'Internal marker controlling whether the global desktop-daemon-dir pointer file is written.'
  },

  // =========================================================================
  // 10. Outbound Context Injection (Agent Runtime, Hooks & Notifications)
  // =========================================================================
  {
    key: 'agentdock_session_id',
    category: 'outbound',
    valueType: 'string',
    precedence: 'outbound-injected',
    scope: ['server', 'acp-client', 'herder-client', 'cli'],
    sensitive: false,
    exposure: 'never',
    inEnvExample: false,
    descriptionZh: '出站注入：AgentDock 注入给受管 Agent 与 Watch 子进程的当前会话 ID（snake_case 兼容 acpx 持久化）。',
    descriptionEn: 'Outbound variable injected into managed agents and watch subprocesses with the active session ID.'
  },
  {
    key: 'agentdock_database',
    category: 'outbound',
    valueType: 'path',
    precedence: 'outbound-injected',
    scope: ['server', 'acp-client', 'cli'],
    sensitive: false,
    exposure: 'never',
    inEnvExample: false,
    descriptionZh: '出站注入：当前 Agent 所属 daemon 的 SQLite 数据库路径，供 CLI 自杀保护识别所属实例。',
    descriptionEn: 'Outbound variable carrying the owning daemon SQLite database path for CLI self-restart protection.'
  },
  {
    key: 'agentdock_group_tools_url',
    category: 'outbound',
    valueType: 'url',
    precedence: 'outbound-injected',
    scope: ['server', 'lark', 'cli'],
    sensitive: false,
    exposure: 'never',
    inEnvExample: false,
    aliases: ['AGENTDOCK_GROUP_TOOLS_URL'],
    descriptionZh: '出站注入：飞书群协作工具本机回调基址（兼容回退大写 AGENTDOCK_GROUP_TOOLS_URL）。',
    descriptionEn: 'Outbound variable providing the local callback base URL for Lark group tools (aliases AGENTDOCK_GROUP_TOOLS_URL).'
  },
  {
    key: 'AGENTDOCK_GROUP_TOOLS_URL',
    category: 'outbound',
    valueType: 'url',
    precedence: 'outbound-injected',
    scope: ['lark', 'cli'],
    sensitive: false,
    exposure: 'never',
    inEnvExample: false,
    deprecated: true,
    deprecatedBy: 'agentdock_group_tools_url',
    descriptionZh: '出站注入兼容别名：大写形式的群协作工具回调基址，已由 agentdock_group_tools_url 替代。',
    descriptionEn: 'Deprecated uppercase fallback alias for agentdock_group_tools_url.'
  },
  {
    key: 'agentdock_group_tools_token',
    category: 'outbound',
    valueType: 'string',
    precedence: 'outbound-injected',
    scope: ['server', 'lark', 'cli'],
    sensitive: true,
    exposure: 'never',
    inEnvExample: false,
    aliases: ['AGENTDOCK_GROUP_TOOLS_TOKEN'],
    descriptionZh: '出站注入：飞书群协作工具按会话签发的能力 Bearer 令牌（敏感凭据，禁止泄露或透传至远端 SSH）。',
    descriptionEn: 'Outbound per-session Bearer capability token for Lark group tools (sensitive; never expose or forward over SSH).'
  },
  {
    key: 'AGENTDOCK_GROUP_TOOLS_TOKEN',
    category: 'outbound',
    valueType: 'string',
    precedence: 'outbound-injected',
    scope: ['lark', 'cli'],
    sensitive: true,
    exposure: 'never',
    inEnvExample: false,
    deprecated: true,
    deprecatedBy: 'agentdock_group_tools_token',
    descriptionZh: '出站注入兼容别名：大写形式的群协作工具能力令牌，已由 agentdock_group_tools_token 替代（敏感凭据）。',
    descriptionEn: 'Deprecated uppercase fallback alias for agentdock_group_tools_token (sensitive).'
  },
  {
    key: 'agentdock_codex_model',
    category: 'outbound',
    valueType: 'string',
    precedence: 'outbound-injected',
    scope: ['acp-client'],
    sensitive: false,
    exposure: 'never',
    inEnvExample: false,
    descriptionZh: '出站注入：传递给 codex-acp 桥接脚本的目标模型名（运行时转写为 CODEX_CONFIG）。',
    descriptionEn: 'Outbound model identifier passed to the codex-acp launcher bridge (translated to CODEX_CONFIG).'
  },
  {
    key: 'agentdock_watch_id',
    category: 'outbound',
    valueType: 'string',
    precedence: 'outbound-injected',
    scope: ['server'],
    sensitive: false,
    exposure: 'never',
    inEnvExample: false,
    descriptionZh: '出站注入：执行后台监听命令（Watch）时注入的当前 Watch 记录 ID。',
    descriptionEn: 'Outbound variable injected into background watch command subprocesses with the watch ID.'
  },
  {
    key: 'AGENTDOCK_POLICY_ROOT',
    category: 'outbound',
    valueType: 'path',
    precedence: 'outbound-injected',
    scope: ['server', 'lark'],
    sensitive: false,
    exposure: 'never',
    inEnvExample: false,
    descriptionZh: '出站注入：飞书高危操作安全门禁钩子读取策略文件的工作区根目录。',
    descriptionEn: 'Outbound workspace root directory injected into Lark high-risk tool security guard hooks.'
  },
  {
    key: 'AGENTDOCK_NOTIFY_EVENT',
    category: 'outbound',
    valueType: 'enum',
    enumValues: ['completed', 'failed', 'waiting_approval', 'notify'],
    precedence: 'outbound-injected',
    scope: ['notifications'],
    sensitive: false,
    exposure: 'never',
    inEnvExample: false,
    descriptionZh: '通知命令 Hook 出站注入：事件类型（completed / failed / waiting_approval / notify）。',
    descriptionEn: 'Notification command hook variable: event kind (completed, failed, waiting_approval, or notify).'
  },
  {
    key: 'AGENTDOCK_NOTIFY_ID',
    category: 'outbound',
    valueType: 'string',
    precedence: 'outbound-injected',
    scope: ['notifications'],
    sensitive: false,
    exposure: 'never',
    inEnvExample: false,
    descriptionZh: '通知命令 Hook 出站注入：单条通知事件唯一 ID。',
    descriptionEn: 'Notification command hook variable: unique notification event ID.'
  },
  {
    key: 'AGENTDOCK_NOTIFY_TITLE',
    category: 'outbound',
    valueType: 'string',
    precedence: 'outbound-injected',
    scope: ['notifications'],
    sensitive: false,
    exposure: 'never',
    inEnvExample: false,
    descriptionZh: '通知命令 Hook 出站注入：格式化后的通知标题。',
    descriptionEn: 'Notification command hook variable: formatted notification heading.'
  },
  {
    key: 'AGENTDOCK_SESSION_ID',
    category: 'outbound',
    valueType: 'string',
    precedence: 'outbound-injected',
    scope: ['notifications'],
    sensitive: false,
    exposure: 'never',
    inEnvExample: false,
    descriptionZh: '通知命令 Hook 出站注入：触发通知的会话 ID。',
    descriptionEn: 'Notification command hook variable: session ID that triggered the notification.'
  },
  {
    key: 'AGENTDOCK_SESSION_TITLE',
    category: 'outbound',
    valueType: 'string',
    precedence: 'outbound-injected',
    scope: ['notifications'],
    sensitive: false,
    exposure: 'never',
    inEnvExample: false,
    descriptionZh: '通知命令 Hook 出站注入：触发通知的会话标题。',
    descriptionEn: 'Notification command hook variable: title of the session that triggered the notification.'
  },
  {
    key: 'AGENTDOCK_AGENT_ID',
    category: 'outbound',
    valueType: 'string',
    precedence: 'outbound-injected',
    scope: ['notifications'],
    sensitive: false,
    exposure: 'never',
    inEnvExample: false,
    descriptionZh: '通知命令 Hook 出站注入：执行该轮次的 Agent ID（如 claude / codex）。',
    descriptionEn: 'Notification command hook variable: Agent ID that executed the turn (e.g., claude, codex).'
  },
  {
    key: 'AGENTDOCK_STATUS',
    category: 'outbound',
    valueType: 'string',
    precedence: 'outbound-injected',
    scope: ['notifications'],
    sensitive: false,
    exposure: 'never',
    inEnvExample: false,
    descriptionZh: '通知命令 Hook 出站注入：当前通知状态标识（同 AGENTDOCK_NOTIFY_EVENT）。',
    descriptionEn: 'Notification command hook variable: current status identifier (matches AGENTDOCK_NOTIFY_EVENT).'
  },
  {
    key: 'AGENTDOCK_DURATION_MS',
    category: 'outbound',
    valueType: 'integer',
    precedence: 'outbound-injected',
    scope: ['notifications'],
    sensitive: false,
    exposure: 'never',
    inEnvExample: false,
    descriptionZh: '通知命令 Hook 出站注入：本轮运行耗时（毫秒；无耗时数据时为空串）。',
    descriptionEn: 'Notification command hook variable: turn duration in milliseconds (empty string when unavailable).'
  },
  {
    key: 'AGENTDOCK_SUMMARY',
    category: 'outbound',
    valueType: 'string',
    precedence: 'outbound-injected',
    scope: ['notifications'],
    sensitive: false,
    exposure: 'never',
    inEnvExample: false,
    descriptionZh: '通知命令 Hook 出站注入：最终回复的纯文本摘要。',
    descriptionEn: 'Notification command hook variable: plain-text summary of the final reply.'
  },
  {
    key: 'AGENTDOCK_ERROR',
    category: 'outbound',
    valueType: 'string',
    precedence: 'outbound-injected',
    scope: ['notifications'],
    sensitive: false,
    exposure: 'never',
    inEnvExample: false,
    descriptionZh: '通知命令 Hook 出站注入：失败原因文本（仅失败通知有值）。',
    descriptionEn: 'Notification command hook variable: error reason text (populated only on failure).'
  },
  {
    key: 'AGENTDOCK_SESSION_URL',
    category: 'outbound',
    valueType: 'url',
    precedence: 'outbound-injected',
    scope: ['notifications'],
    sensitive: false,
    exposure: 'never',
    inEnvExample: false,
    descriptionZh: '通知命令 Hook 出站注入：会话直达链接（已配置公网或 Web 基址时有值）。',
    descriptionEn: 'Notification command hook variable: direct session URL when a public or Web base URL is configured.'
  },
  {
    key: 'AGENTDOCK_TIMESTAMP',
    category: 'outbound',
    valueType: 'string',
    precedence: 'outbound-injected',
    scope: ['notifications'],
    sensitive: false,
    exposure: 'never',
    inEnvExample: false,
    descriptionZh: '通知命令 Hook 出站注入：通知产生的 ISO 时间戳。',
    descriptionEn: 'Notification command hook variable: ISO timestamp when the notification was emitted.'
  }
] as const;

export const ENV_REGISTRY_BY_KEY: ReadonlyMap<string, EnvVarDefinition> = new Map(
  ENV_REGISTRY.map(entry => [entry.key, entry])
);

const aliasMap = new Map<string, EnvVarDefinition>();
for (const entry of ENV_REGISTRY) {
  if (entry.aliases) {
    for (const alias of entry.aliases) {
      if (!aliasMap.has(alias)) aliasMap.set(alias, entry);
    }
  }
}
export const ENV_REGISTRY_ALIAS_TO_CANONICAL: ReadonlyMap<string, EnvVarDefinition> = aliasMap;

/** 按精确环境变量名查询定义。 */
export function getEnvVarDefinition(key: string): EnvVarDefinition | undefined {
  return ENV_REGISTRY_BY_KEY.get(key);
}

/** 按变量名或别名查询定义：优先返回精确键定义，否则返回该别名所属的规范定义。 */
export function resolveEnvVarDefinition(keyOrAlias: string): EnvVarDefinition | undefined {
  return ENV_REGISTRY_BY_KEY.get(keyOrAlias) ?? ENV_REGISTRY_ALIAS_TO_CANONICAL.get(keyOrAlias);
}

/** 解析到最终规范（未废弃）的环境变量定义（沿 `deprecatedBy` 与 `aliases` 追踪）。 */
export function getCanonicalEnvVarDefinition(keyOrAlias: string): EnvVarDefinition | undefined {
  let current = resolveEnvVarDefinition(keyOrAlias);
  const visited = new Set<string>();
  while (current?.deprecatedBy && !visited.has(current.key)) {
    visited.add(current.key);
    const next = ENV_REGISTRY_BY_KEY.get(current.deprecatedBy);
    if (!next) break;
    current = next;
  }
  return current;
}

/** 判断某个变量名是否已在统一注册表中登记（含精确键与兼容别名）。 */
export function isRegisteredEnvVar(key: string): boolean {
  return ENV_REGISTRY_BY_KEY.has(key) || ENV_REGISTRY_ALIAS_TO_CANONICAL.has(key);
}

export interface EnvVarFilter {
  category?: EnvCategory | readonly EnvCategory[];
  scope?: EnvScope | readonly EnvScope[];
  inEnvExample?: boolean;
  sensitive?: boolean;
  exposure?: EnvExposure | readonly EnvExposure[];
  deprecated?: boolean;
  prefix?: string;
}

/** 按条件筛选环境变量定义列表。 */
export function listEnvVars(
  filter: EnvVarFilter = {},
  entries: readonly EnvVarDefinition[] = ENV_REGISTRY
): EnvVarDefinition[] {
  const categories = filter.category === undefined
    ? undefined
    : new Set(Array.isArray(filter.category) ? filter.category : [filter.category]);
  const scopes = filter.scope === undefined
    ? undefined
    : new Set(Array.isArray(filter.scope) ? filter.scope : [filter.scope]);
  const exposures = filter.exposure === undefined
    ? undefined
    : new Set(Array.isArray(filter.exposure) ? filter.exposure : [filter.exposure]);

  return entries.filter(entry => {
    if (categories && !categories.has(entry.category)) return false;
    if (scopes && !entry.scope.some(item => scopes.has(item))) return false;
    if (filter.inEnvExample !== undefined && entry.inEnvExample !== filter.inEnvExample) return false;
    if (filter.sensitive !== undefined && entry.sensitive !== filter.sensitive) return false;
    if (exposures && !exposures.has(entry.exposure)) return false;
    if (filter.deprecated !== undefined && Boolean(entry.deprecated) !== filter.deprecated) return false;
    if (filter.prefix !== undefined && !entry.key.startsWith(filter.prefix)) return false;
    return true;
  });
}

/** 按五类语义分级聚合注册表条目。 */
export function groupEnvVarsByCategory(
  entries: readonly EnvVarDefinition[] = ENV_REGISTRY
): Record<EnvCategory, EnvVarDefinition[]> {
  const grouped: Record<EnvCategory, EnvVarDefinition[]> = {
    override: [],
    default: [],
    infra: [],
    internal: [],
    outbound: []
  };
  for (const entry of entries) {
    grouped[entry.category].push(entry);
  }
  return grouped;
}

/** 按消费/注入模块范围聚合注册表条目（多 scope 变量会出现在对应各分组中）。 */
export function groupEnvVarsByScope(
  entries: readonly EnvVarDefinition[] = ENV_REGISTRY
): Record<EnvScope, EnvVarDefinition[]> {
  const grouped = Object.fromEntries(envScopes.map(scope => [scope, [] as EnvVarDefinition[]])) as Record<EnvScope, EnvVarDefinition[]>;
  for (const entry of entries) {
    for (const scope of entry.scope) {
      grouped[scope].push(entry);
    }
  }
  return grouped;
}

export interface EnvRegistryStats {
  total: number;
  active: number;
  deprecated: number;
  inEnvExample: number;
  sensitive: number;
  byCategory: Record<EnvCategory, number>;
  byExposure: Record<EnvExposure, number>;
}

/** 汇总注册表统计数据（供自检报告与治理指标使用）。 */
export function getEnvRegistryStats(entries: readonly EnvVarDefinition[] = ENV_REGISTRY): EnvRegistryStats {
  const byCategory: Record<EnvCategory, number> = {
    override: 0,
    default: 0,
    infra: 0,
    internal: 0,
    outbound: 0
  };
  const byExposure: Record<EnvExposure, number> = {
    public: 0,
    masked: 0,
    never: 0
  };
  let deprecated = 0;
  let inEnvExample = 0;
  let sensitive = 0;
  for (const entry of entries) {
    byCategory[entry.category] += 1;
    byExposure[entry.exposure] += 1;
    if (entry.deprecated) deprecated += 1;
    if (entry.inEnvExample) inEnvExample += 1;
    if (entry.sensitive) sensitive += 1;
  }
  return {
    total: entries.length,
    active: entries.length - deprecated,
    deprecated,
    inEnvExample,
    sensitive,
    byCategory,
    byExposure
  };
}

export type EnvRecord = Readonly<Record<string, string | undefined>>;

export interface ResolvedEnvRawValue {
  /** 实际命中的环境变量键名（规范键或兼容别名）。 */
  readonly key: string;
  /** 原始字符串值。 */
  readonly value: string;
  /** 是否通过兼容别名回退命中。 */
  readonly viaAlias: boolean;
}

export interface ReadEnvRawOptions {
  /** 为 true 时把纯空白或空串视为未设置并继续尝试别名回退。 */
  treatEmptyAsUnset?: boolean;
}

/**
 * 纯函数读取环境变量原始值：优先读取精确键名，未命中时按注册表声明的 `aliases` 顺序回退。
 * 不直接访问全局 `process.env`，保持零 Node I/O 依赖与高可测性。
 */
export function readEnvRaw(
  key: string,
  env: EnvRecord,
  options: ReadEnvRawOptions = {}
): ResolvedEnvRawValue | undefined {
  const { treatEmptyAsUnset = false } = options;
  const isUsable = (raw: string | undefined): raw is string =>
    raw !== undefined && (!treatEmptyAsUnset || raw.trim() !== '');

  const direct = env[key];
  if (isUsable(direct)) {
    return { key, value: direct, viaAlias: false };
  }
  const def = ENV_REGISTRY_BY_KEY.get(key);
  if (def?.aliases) {
    for (const alias of def.aliases) {
      const candidate = env[alias];
      if (isUsable(candidate)) {
        return { key: alias, value: candidate, viaAlias: true };
      }
    }
  }
  return undefined;
}

export interface ReadEnvStringOptions {
  /** 是否去除首尾空白（默认 true）。 */
  trim?: boolean;
  /** 是否允许返回空串（默认 false，空串视为未设置并回退）。 */
  allowEmpty?: boolean;
  /** 未设置或为空时的兜底值。 */
  fallback?: string;
}

/** 读取字符串环境变量（支持别名回退与兜底值）。 */
export function readEnvString(
  key: string,
  env: EnvRecord,
  options: ReadEnvStringOptions = {}
): string | undefined {
  const { trim = true, allowEmpty = false, fallback } = options;
  const hit = readEnvRaw(key, env, { treatEmptyAsUnset: !allowEmpty });
  if (!hit) return fallback;
  const normalized = trim ? hit.value.trim() : hit.value;
  if (!allowEmpty && normalized === '') return fallback;
  return normalized;
}

export type EnvBooleanParseMode = 'standard' | 'strict-true' | 'truthy' | 'opt-out';

export interface ReadEnvBooleanOptions {
  /**
   * 布尔解析模式：
   * - `standard`（默认）：`1/true/yes/on` → true，`0/false/no/off` → false，其它值回退 `fallback`；
   * - `strict-true`：仅精确 `'true'` 为 true（对齐 `AGENTDOCK_LOCAL_ONLY` 等既有语义）；
   * - `truthy`：`1/true/yes/on` 为 true，其余为 false；
   * - `opt-out`：只要未设为 `0/false/no/off` 即为 true（对齐 `AGENTDOCK_WEB_AUTH` / `AGENTDOCK_HERDR_*` 既有语义）。
   */
  mode?: EnvBooleanParseMode;
  fallback?: boolean;
}

const TRUTHY_TOKENS = new Set(['1', 'true', 'yes', 'on']);
const FALSY_TOKENS = new Set(['0', 'false', 'no', 'off']);

/** 读取布尔环境变量（支持多种兼容既有运行时的解析模式）。 */
export function readEnvBoolean(
  key: string,
  env: EnvRecord,
  options: ReadEnvBooleanOptions = {}
): boolean | undefined {
  const { mode = 'standard', fallback } = options;
  const hit = readEnvRaw(key, env, { treatEmptyAsUnset: true });
  if (!hit) return fallback;
  const trimmed = hit.value.trim();
  const lower = trimmed.toLowerCase();
  if (mode === 'strict-true') return trimmed === 'true';
  if (mode === 'truthy') return TRUTHY_TOKENS.has(lower);
  if (mode === 'opt-out') return !FALSY_TOKENS.has(lower);
  if (TRUTHY_TOKENS.has(lower)) return true;
  if (FALSY_TOKENS.has(lower)) return false;
  return fallback;
}

export interface ReadEnvNumberOptions {
  integer?: boolean;
  positive?: boolean;
  nonNegative?: boolean;
  min?: number;
  max?: number;
  fallback?: number;
}

/** 读取数值/整数环境变量，非法或越界时回退到 `fallback`。 */
export function readEnvNumber(
  key: string,
  env: EnvRecord,
  options: ReadEnvNumberOptions = {}
): number | undefined {
  const { integer = false, positive = false, nonNegative = false, min, max, fallback } = options;
  const hit = readEnvRaw(key, env, { treatEmptyAsUnset: true });
  if (!hit) return fallback;
  const parsed = Number(hit.value.trim());
  if (!Number.isFinite(parsed)) return fallback;
  if (integer && !Number.isInteger(parsed)) return fallback;
  if (positive && parsed <= 0) return fallback;
  if (nonNegative && parsed < 0) return fallback;
  if (min !== undefined && parsed < min) return fallback;
  if (max !== undefined && parsed > max) return fallback;
  return parsed;
}

export interface ReadEnvEnumOptions<T extends string> {
  caseInsensitive?: boolean;
  fallback?: T;
}

/** 读取枚举型环境变量；缺省 `allowed` 时自动读取注册表声明的 `enumValues`。 */
export function readEnvEnum<T extends string>(
  key: string,
  env: EnvRecord,
  allowed?: readonly T[],
  options: ReadEnvEnumOptions<T> = {}
): T | undefined {
  const { caseInsensitive = true, fallback } = options;
  const candidates = (allowed ?? (ENV_REGISTRY_BY_KEY.get(key)?.enumValues as readonly T[] | undefined)) ?? [];
  if (candidates.length === 0) return fallback;
  const hit = readEnvRaw(key, env, { treatEmptyAsUnset: true });
  if (!hit) return fallback;
  const raw = hit.value.trim();
  if (!caseInsensitive) {
    return candidates.includes(raw as T) ? (raw as T) : fallback;
  }
  const lower = raw.toLowerCase();
  const matched = candidates.find(item => item.toLowerCase() === lower);
  return matched ?? fallback;
}

/**
 * 面向自检/诊断输出的脱敏格式化函数：
 * - 任何 `sensitive: true` 或 `exposure: 'never'` 的变量一律返回 `undefined`（绝不输出真实值）；
 * - `exposure: 'masked'` 仅保留首尾少量字符并掩码中间段；
 * - 未登记变量按安全优先默认返回 `undefined`。
 */
export function formatEnvValueForDisplay(key: string, value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const def = resolveEnvVarDefinition(key);
  if (!def || def.sensitive || def.exposure === 'never') return undefined;
  if (def.exposure === 'masked') {
    const trimmed = value.trim();
    if (!trimmed) return '';
    if (trimmed.length <= 6) return '***';
    return `${trimmed.slice(0, 2)}***${trimmed.slice(-2)}`;
  }
  return value;
}

export interface FormatEnvExampleOptions {
  entries?: readonly EnvVarDefinition[];
}

/**
 * 根据单一真源 `ENV_REGISTRY` 生成规范化的根目录 `.env.example` 模板文本。
 * 保证 `.env.example` 与注册表在分组、注释、默认值与变量清单上 100% 同源。
 */
export function formatEnvExample(options: FormatEnvExampleOptions = {}): string {
  const entries = (options.entries ?? ENV_REGISTRY).filter(entry => entry.inEnvExample);
  const lines: string[] = [
    '# =============================================================================',
    '# AgentDock Environment Configuration Template (.env.example)',
    '# =============================================================================',
    '# Single source of truth: packages/shared/src/env-registry.ts',
    '# Verified by static drift guard: packages/shared/src/env-registry.test.ts',
    '#',
    '# Copy to `.env` before customizing: cp .env.example .env',
    '# Semantic levels:',
    '#   [override] CLI > Env > DB > builtin  (locks runtime policy over UI settings)',
    '#   [default]  DB > Env > builtin        (out-of-the-box default until saved in UI)',
    '#   [infra]    Env / CLI > builtin       (listener, paths, timeouts, ops & desktop)',
    '# Internal process-tree flags and outbound hook variables are intentionally omitted.',
    '# ============================================================================='
  ];

  for (const section of envExampleSections) {
    const sectionEntries = entries.filter(entry => entry.exampleSection === section);
    if (sectionEntries.length === 0) continue;
    const meta = ENV_EXAMPLE_SECTION_META[section];
    lines.push(
      '',
      '# -----------------------------------------------------------------------------',
      `# ${meta.titleZh}`,
      `# ${meta.noteZh}`,
      '# -----------------------------------------------------------------------------'
    );
    for (const entry of sectionEntries) {
      const value = entry.exampleValue ?? entry.defaultValue ?? '';
      const metaTags = [
        `[${entry.category}]`,
        entry.cliFlag ? `CLI: ${entry.cliFlag}` : undefined,
        entry.sensitive ? 'SENSITIVE' : undefined
      ].filter((tag): tag is string => Boolean(tag)).join(' ');
      lines.push(`# ${metaTags} ${entry.descriptionZh}`);
      lines.push(entry.exampleActive ? `${entry.key}=${value}` : `# ${entry.key}=${value}`);
    }
  }

  return `${lines.join('\n')}\n`;
}

const ENV_EXAMPLE_LINE_RE = /^(?:#\s*)?([A-Za-z][A-Za-z0-9_]*)=/;

export interface ParsedEnvExampleEntry {
  readonly key: string;
  readonly value: string;
  readonly active: boolean;
  readonly lineNumber: number;
}

/**
 * 解析 `.env.example` 中所有声明的环境变量行（包含生效行 `KEY=val` 与注释示例行 `# KEY=val`）。
 * 忽略普通说明注释与空行。
 */
export function parseEnvExampleEntries(content: string): ParsedEnvExampleEntry[] {
  const results: ParsedEnvExampleEntry[] = [];
  const rawLines = content.split(/\r?\n/);
  rawLines.forEach((rawLine, index) => {
    const trimmed = rawLine.trim();
    if (!trimmed) return;
    const match = ENV_EXAMPLE_LINE_RE.exec(trimmed);
    if (!match) return;
    const key = match[1];
    if (!key) return;
    const active = !trimmed.startsWith('#');
    const eqIndex = trimmed.indexOf('=');
    const value = eqIndex >= 0 ? trimmed.slice(eqIndex + 1) : '';
    results.push({ key, value, active, lineNumber: index + 1 });
  });
  return results;
}

/** 提取 `.env.example` 中声明的全部环境变量键名（保留出现顺序与重复项，供漂移守卫检测）。 */
export function parseEnvExampleKeys(content: string): string[] {
  return parseEnvExampleEntries(content).map(entry => entry.key);
}
