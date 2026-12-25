import type {
  PaperAnnotation,
  PaperAnnotationColor,
  PaperAnnotationKind,
  PaperCandidateItem,
  PaperDocumentRecord,
  PaperNormalizedRect
} from './paper-reading/paper-utils';

export type {
  PaperAnnotation,
  PaperAnnotationColor,
  PaperAnnotationKind,
  PaperCandidateItem,
  PaperDocumentRecord,
  PaperNormalizedRect
};

import type {
  AskUserQuestionAnswerItem,
  AskUserQuestionAnswerPayload,
  AskUserQuestionConfig,
  AssistantCwdPolicy,
  AssistantCwdPolicyState,
  AssistantRoutingPolicy,
  AssistantRoutingPolicyState,
  AutoUpdateLastAction,
  AutoUpdatePolicy,
  AutoUpdatePolicyInput,
  AutoUpdateRuntimeState,
  AutoUpdateSkipReason,
  AutoUpdateWindow,
  AutoUpdateWorkloadSnapshot,
  ChannelReplyContext,
  CwdPolicyWarning,
  ConfirmActionDecision,
  ConfirmActionInteractionPayload,
  ConfirmActionRisk,
  ConfirmActionSpec,
  DeclarativeInteractionField,
  DeclarativeOutputPluginInteractionPayload,
  EngineCapabilities,
  ExecutionEngineDescriptor,
  ExecutionEngineId,
  ExecutionEngineOverview,
  ExecutionEngineSettings,
  HerdrBinarySource,
  HerdrCliSupportInfo,
  HerdrEngineSettings,
  HerdrInstallPhase,
  HerdrInstallState,
  HerdrProbeStatus,
  LarkSuperagentConfig,
  LarkSuperagentConfigInput,
  LarkSuperagentDeliveryFormat,
  LarkSuperagentOrchestratorReplyMode,
  LarkSuperagentSubtaskVisibility,
  ModelRouteRule,
  OutputPluginCatalogItem,
  OutputPluginsCatalogSnapshot,
  OutputPluginsGlobalConfig,
  RouteFallbackEntry,
  RouteFallbackTarget,
  RoutingCircuitBreakerStatus,
  RoutingFallbackMode,
  RoutingPolicyPreset,
  RoutingPolicyWarning,
  RoutingQuotaPolicy,
  RoutingQuotaSnapshotSummary,
  RoutingQuotaStrategy,
  RoutingRouteRuntimeStatus,
  SessionOrchestratorMode,
  SessionTurnIndexEntry,
  SessionTurnPreview,
  SessionTurnPreviewStatus,
  SessionTurnsIndex,
  SideTaskDefaultCwdMode,
  TaskCwdMismatchWarning,
  WorkspaceRouteHint,
  SessionEngineMeta,
  BoardActor,
  BoardColumnColor,
  BoardColumnRecord,
  BoardColumnRule,
  BoardDensity,
  BoardDropAction,
  BoardEntityKind,
  BoardFilter,
  BoardItemLiveDigest,
  BoardItemRecord,
  BoardRecord,
  BoardTemplate,
  BoardTemplatePayload,
  BoardViewMode,
  CustomTheme,
  CustomThemeMode,
  CustomThemeSource,
  CustomThemeTokenKey,
  CustomThemeTokens,
  HydratedBoard,
  HydratedBoardColumn,
  HydratedBoardItem,
  HydratedScheduleRecord,
  Locale,
  LocalePreference,
  LocaleStateSnapshot,
  ScheduleTargetKind,
  ScheduleTargetLarkInfo,
  ScheduleTargetSummary,
  StartupFlagSource,
  TaskRecoveryConfig,
  TaskRecoveryConfigInput,
  TaskRecoveryDecisionSource,
  TaskRecoveryMode,
  TaskRecoveryRecord,
  TaskRecoverySkipReason,
  TaskRecoveryStatus,
  TaskSupersession,
  ThemeContrastAdjustment,
  ThemeContrastReport,
  ThemePreferenceMode,
  ThemePreferences,
  ThemesStateSnapshot,
  VsCodeThemeMeta,
  AggregatedSessionsResponse,
  FederatedSessionItem,
  NodeAccessTokenCreated,
  NodeAccessTokenRecord,
  NodeAgentSummary,
  NodeCapabilities,
  NodeDescriptor,
  NodeInboundPeer,
  NodeLanAddressCandidate,
  NodeMutualDirectResult,
  NodePairingInfo,
  NodePairingRecord,
  NodeSelfIdentity,
  NodeSessionSummary,
  NodeStatus,
  NodeTransportMode,
  SpokeHubLinkStatus,
  SpokeLinkStatus,
  OpenPathRequest,
  OpenPathResponse,
  SystemOpenMode,
  SystemOpenerApp,
  SystemOpenerKind,
  SystemOpenerPlatform,
  SystemOpenersResponse
} from '@agent-dock/agent-dock-shared';
import type {
  BatchInteractionItemInput,
  BatchInteractionResult,
  DecisionInboxSnapshot,
  StewardApplyProposalInput,
  StewardConfigPatch,
  StewardProposalByFilterInput,
  StewardTriggerMode,
  StewardWorkstreamFilter,
  StewardWorkstreamsQueryResult,
  WorkstreamReworkInput,
  WorkstreamsSnapshot
} from '@agent-dock/agent-dock-shared';
import {
  buildNodeApiUrl,
  buildNodeProxyPrefix,
  buildSessionApiUrl,
  isRemoteNodeId,
  registerSessionNode
} from './nodes/node-routing';

export type BoardVisualState = BoardItemLiveDigest['visualState'];

export type {
  AskUserQuestionAnswerItem,
  AskUserQuestionAnswerPayload,
  AskUserQuestionConfig,
  AssistantCwdPolicy,
  AssistantCwdPolicyState,
  AssistantRoutingPolicy,
  AssistantRoutingPolicyState,
  ChannelReplyContext,
  CwdPolicyWarning,
  ConfirmActionDecision,
  ConfirmActionInteractionPayload,
  ConfirmActionRisk,
  ConfirmActionSpec,
  DeclarativeInteractionField,
  DeclarativeOutputPluginInteractionPayload,
  EngineCapabilities,
  ExecutionEngineDescriptor,
  ExecutionEngineId,
  ExecutionEngineOverview,
  ExecutionEngineSettings,
  HerdrBinarySource,
  HerdrCliSupportInfo,
  HerdrEngineSettings,
  HerdrInstallPhase,
  HerdrInstallState,
  HerdrProbeStatus,
  LarkSuperagentConfig,
  LarkSuperagentConfigInput,
  LarkSuperagentDeliveryFormat,
  LarkSuperagentOrchestratorReplyMode,
  LarkSuperagentSubtaskVisibility,
  ModelRouteRule,
  OutputPluginCatalogItem,
  OutputPluginsCatalogSnapshot,
  OutputPluginsGlobalConfig,
  RouteFallbackEntry,
  RouteFallbackTarget,
  RoutingCircuitBreakerStatus,
  RoutingFallbackMode,
  RoutingPolicyPreset,
  RoutingPolicyWarning,
  RoutingQuotaPolicy,
  RoutingQuotaSnapshotSummary,
  RoutingQuotaStrategy,
  RoutingRouteRuntimeStatus,
  SessionOrchestratorMode,
  SessionTurnIndexEntry,
  SessionTurnPreview,
  SessionTurnPreviewStatus,
  SessionTurnsIndex,
  SideTaskDefaultCwdMode,
  TaskCwdMismatchWarning,
  WorkspaceRouteHint,
  SessionEngineMeta,
  BoardActor,
  BoardColumnColor,
  BoardColumnRecord,
  BoardColumnRule,
  BoardDensity,
  BoardDropAction,
  BoardEntityKind,
  BoardFilter,
  BoardItemLiveDigest,
  BoardItemRecord,
  BoardRecord,
  BoardTemplate,
  BoardTemplatePayload,
  BoardViewMode,
  CustomTheme,
  CustomThemeMode,
  CustomThemeSource,
  CustomThemeTokenKey,
  CustomThemeTokens,
  HydratedBoard,
  HydratedBoardColumn,
  HydratedBoardItem,
  HydratedScheduleRecord,
  Locale,
  LocalePreference,
  LocaleStateSnapshot,
  ScheduleTargetKind,
  ScheduleTargetLarkInfo,
  ScheduleTargetSummary,
  StartupFlagSource,
  TaskRecoveryConfig,
  TaskRecoveryConfigInput,
  TaskRecoveryDecisionSource,
  TaskRecoveryMode,
  TaskRecoveryRecord,
  TaskRecoverySkipReason,
  TaskRecoveryStatus,
  TaskSupersession,
  ThemeContrastAdjustment,
  ThemeContrastReport,
  ThemePreferenceMode,
  ThemePreferences,
  ThemesStateSnapshot,
  VsCodeThemeMeta,
  AggregatedSessionsResponse,
  FederatedSessionItem,
  NodeAccessTokenCreated,
  NodeAccessTokenRecord,
  NodeAgentSummary,
  NodeCapabilities,
  NodeDescriptor,
  NodeInboundPeer,
  NodeLanAddressCandidate,
  NodeMutualDirectResult,
  NodePairingInfo,
  NodePairingRecord,
  NodeSelfIdentity,
  NodeSessionSummary,
  NodeStatus,
  NodeTransportMode,
  SpokeHubLinkStatus,
  SpokeLinkStatus,
  OpenPathRequest,
  OpenPathResponse,
  SystemOpenMode,
  SystemOpenerApp,
  SystemOpenerKind,
  SystemOpenerPlatform,
  SystemOpenersResponse
};

export interface NodeAgentsEntry {
  nodeId: string;
  nodeName: string;
  isLocal: boolean;
  status: NodeStatus;
  platform?: string;
  defaultCwd?: string;
  agents: NodeAgentSummary[];
}

export interface NodeTestResult {
  ok: boolean;
  node: NodeDescriptor;
  latencyMs: number | null;
  error?: string;
}

export interface ParsedVsCodeThemeVariant {
  theme: CustomTheme;
  adjustments: ThemeContrastAdjustment[];
  report: ThemeContrastReport;
  label: string;
  uiTheme?: string;
  colorCount: number;
}

export interface ImportVsCodeThemeResponse {
  sourceLabel: string;
  extensionId?: string;
  extensionName?: string;
  publisher?: string;
  version?: string;
  marketplaceUrl?: string;
  variants: ParsedVsCodeThemeVariant[];
  imported: CustomTheme[];
  appliedTheme?: CustomTheme;
  state: ThemesStateSnapshot;
}

export interface GenerateThemeResponse {
  theme: CustomTheme;
  adjustments: ThemeContrastAdjustment[];
  report: ThemeContrastReport;
  saved: boolean;
  applied: boolean;
  model: string;
  state: ThemesStateSnapshot;
}

export const protocols = ['auto', 'acp', 'jsonl', 'pipe', 'pty'] as const;
export type Protocol = (typeof protocols)[number];
export const permissionModes = ['ask', 'approve-reads', 'deny-all', 'full-trust'] as const;
export type PermissionMode = (typeof permissionModes)[number];
/** 三种模型线格式。与 apps/server/src/llm/types.ts 的 llmFormats 对应（服务端也会回传选项列表）。 */
export const llmFormats = ['openai-chat', 'openai-responses', 'anthropic-messages'] as const;
export type LlmFormat = (typeof llmFormats)[number];
/** Anthropic 兼容端点的鉴权头：原生 API Key 用 x-api-key，代理/OAuth token 用 Bearer。 */
export const llmAuthTypes = ['api-key', 'bearer'] as const;
export type LlmAuthType = (typeof llmAuthTypes)[number];
export type Agent = {
  id: string;
  name: string;
  command: string;
  args: string[];
  protocol: Protocol;
  engine?: ExecutionEngineId;
  model?: string;
  extraModels?: string[];
  reasoningEffort?: string;
  fastMode?: boolean;
  version?: string;
  cwd?: string;
  env: Record<string, string>;
  defaultEnv?: Record<string, string>;
  userEnv?: Record<string, string>;
  systemPrompt?: string;
  permissionMode: PermissionMode;
  timeout: number;
  modelTimeout?: number;
  toolTimeout?: number;
  capabilities: { pause: boolean; resume: boolean };
  builtin: boolean;
  disabled?: boolean;
  idleTimeoutMs?: number;
  authErrorPattern?: string;
};
export type AgentModel = { id: string; name: string; displayId?: string };
export type UsageSourceKind = 'official' | 'magpie';
export type UsageMatchedBy = 'session_model' | 'magpie_route' | 'agent_config' | 'magpie_applied' | 'official_direct';
export type UsageUnavailableCode = 'magpie_unreachable' | 'magpie_auth_required' | 'provider_no_quota' | 'official_unavailable';
export type UsageWindowStatus = 'normal' | 'warning' | 'exhausted' | 'cooldown';
export type UsageSourceMeta = {
  service: UsageSourceKind;
  providerId?: string;
  providerName?: string;
  endpoint?: string;
  gatewayVersion?: string;
  matchedBy: UsageMatchedBy;
  matchedModel?: string;
  activeAccount?: string;
  accountCount?: number;
};
export type UsageBalance = { display: string; currency?: string; amount?: number };
export type AgentUsageWindow = {
  label: string;
  usedPercent: number;
  resetsAt?: number;
  display?: string;
  amount?: number;
  limit?: number;
  unit?: string;
  runsOutAt?: number;
  pool?: string;
  status?: UsageWindowStatus;
  aggregated?: boolean;
};
export type UsageAccountSummary = {
  label: string;
  plan?: string;
  active?: boolean;
  windows: AgentUsageWindow[];
  balance?: UsageBalance;
  readAt?: number;
};
export type UsageGatewayStats = {
  period: 'today';
  calls: number;
  errors: number;
  totalTokens: number;
  costUsd?: number;
  credits?: number;
};
export type UsageAlternateSource = { kind: UsageSourceKind; label: string };
export type CodexUsage = {
  status: 'available' | 'unavailable';
  plan?: string;
  windows: (AgentUsageWindow & { windowDurationMins?: number })[];
  balance?: UsageBalance;
  accounts?: UsageAccountSummary[];
  gatewayStats?: UsageGatewayStats;
  notices?: string[];
  reason?: string;
  unavailableCode?: UsageUnavailableCode;
  source?: string;
  sourceMeta?: UsageSourceMeta;
  alternateSources?: UsageAlternateSource[];
  stale?: boolean;
  checkedAt: number;
  cacheTtlMs?: number;
};
export type AgentUsage = {
  status: 'available' | 'unavailable';
  plan?: string;
  windows: AgentUsageWindow[];
  balance?: UsageBalance;
  accounts?: UsageAccountSummary[];
  gatewayStats?: UsageGatewayStats;
  notices?: string[];
  reason?: string;
  unavailableCode?: UsageUnavailableCode;
  source?: string;
  sourceMeta?: UsageSourceMeta;
  alternateSources?: UsageAlternateSource[];
  stale?: boolean;
  checkedAt: number;
  cacheTtlMs?: number;
};
export type UsageQuotaParams = {
  agentId: string;
  model?: string;
  sessionId?: string;
  source?: 'auto' | UsageSourceKind;
  refresh?: boolean;
};
export type AgentModelsResult = { models: AgentModel[]; defaultModel?: string; reasoningEfforts: AgentModel[]; defaultReasoningEffort?: string; source?: 'acp' | 'cli' | 'agent'; warning?: string };
export type SkillReference = { name: string; description: string; path: string; source: 'workspace' | 'user' };
export type LarkAllowedUser = { openId: string; name: string };
export type LarkAllowlistCandidate = { openId: string; name: string; chatNames: string[] };
export type LarkAllowlistValidateEntryStatus = 'matched' | 'direct_open_id' | 'not_found' | 'ambiguous' | 'invalid';
export type LarkAllowlistValidateEntry = {
  input: string;
  status: LarkAllowlistValidateEntryStatus;
  user?: LarkAllowedUser;
  chatNames?: string[];
  candidates?: LarkAllowlistCandidate[];
  reason?: string;
};
export type LarkAllowlistValidateResult =
  | {
      ok: true;
      scannedChats: number;
      scannedMembers: number;
      truncatedChats: string[];
      entries: LarkAllowlistValidateEntry[];
    }
  | {
      ok: false;
      errorCode?: string;
      error: string;
      isPermissionError?: boolean;
      permissionUrl?: string;
    };
export type LarkVisibleMemberSearchResult = {
  users: Array<{ openId: string; name: string; chatNames: string[] }>;
  scannedChats?: number;
  scannedMembers?: number;
  truncatedChats?: string[];
  error?: string;
  errorCode?: string;
  isPermissionError?: boolean;
  permissionUrl?: string;
};
export type LarkTurnSyncSources = { supervision: boolean; web: boolean; schedule: boolean; maintenance: boolean };
export type LarkTurnSyncConfig = { enabled: boolean; sources: LarkTurnSyncSources; filterSilentSchedule: boolean };
export type LarkTurnSyncConfigInput = { enabled?: boolean; sources?: Partial<LarkTurnSyncSources>; filterSilentSchedule?: boolean };
export type LarkQueuedSteerMode = 'mid-turn' | 'interrupt';
export type LarkAuthMode = 'app_secret' | 'client_assertion';
export type LarkAssertionProviderType = 'private_key' | 'exec';
export type LarkJwtAlgorithm = 'RS256' | 'ES256';
export type PublicLarkClientAssertionConfig =
  | {
      type: 'private_key';
      privateKeyPath?: string;
      hasPrivateKeyPem: boolean;
      keyId?: string;
      algorithm?: LarkJwtAlgorithm;
      ttlSeconds?: number;
    }
  | {
      type: 'exec';
      command: string;
      args?: string[];
      timeoutMs?: number;
    };
export type LarkClientAssertionConfigInput =
  | {
      type: 'private_key';
      privateKeyPath?: string | null;
      privateKeyPem?: string | null;
      keyId?: string | null;
      algorithm?: LarkJwtAlgorithm | '' | null;
      ttlSeconds?: number | null;
    }
  | {
      type: 'exec';
      command?: string;
      args?: string[];
      timeoutMs?: number | null;
    };
export type LarkSessionRoute = 'isolated' | 'main';
export type LarkMainRouteFallback = 'isolated' | 'reject';
export type LarkGroupSessionScope = 'user' | 'chat' | 'per_turn';
export type LarkGroupMainReplyMode = 'direct' | 'thread';
export type LarkReactionConfirmTargetScope = 'pending_only' | 'bot_messages';
export type LarkReactionConfirmationConfig = {
  enabled: boolean;
  confirmEmojis: string[];
  rejectEmojis: string[];
  targetScope: LarkReactionConfirmTargetScope;
  ackReply: boolean;
};
export type LarkReactionConfirmationConfigInput = {
  enabled?: boolean;
  confirmEmojis?: string[];
  rejectEmojis?: string[];
  targetScope?: LarkReactionConfirmTargetScope;
  ackReply?: boolean;
};
export type LarkBotReactionTriggerConfig = {
  enabled: boolean;
  emojis: string[];
  route: LarkAvatarReactionRoute;
  replyEnabled: boolean;
  replyMode: 'reply' | 'thread';
  ignoreBots: boolean;
  targetScope: LarkAvatarReactionTargetScope;
  directed: boolean;
  multiBotMode: LarkAvatarReactionMultiBotMode;
  sessionScope: LarkAvatarReactionSessionScope;
};
export type LarkBotReactionTriggerConfigInput = {
  enabled?: boolean;
  emoji?: string;
  emojis?: string[];
  route?: LarkAvatarReactionRoute;
  replyEnabled?: boolean;
  replyMode?: 'reply' | 'thread';
  ignoreBots?: boolean;
  targetScope?: LarkAvatarReactionTargetScope;
  directed?: boolean;
  multiBotMode?: LarkAvatarReactionMultiBotMode;
  sessionScope?: LarkAvatarReactionSessionScope;
};
export type LarkReactionTriggerAuditEntry = {
  id: string;
  at: string;
  appId: string;
  botName?: string;
  operatorOpenId?: string;
  adminRole?: 'project_owner' | 'high_risk_admin' | 'app_owner' | 'web';
  channel: 'lark_command' | 'lark_card' | 'web_api';
  chatId?: string;
  action: string;
  outcome: 'applied' | 'denied' | 'rejected';
  detail?: string;
};
export type LarkBotConfig = { configured: true; appId: string; authMode?: LarkAuthMode; hasAppSecret?: boolean; clientAssertion?: PublicLarkClientAssertionConfig; domain?: string; oauthBaseUrl?: string; name: string; tabLabel: string; setupComplete: boolean; avatarUrl?: string; workspace?: string; projectRootDir?: string; projectOwnerOpenId?: string; webBaseUrl?: string; defaultAgentId?: string; defaultModel?: string; defaultReasoningEffort?: string; preInjectPrompt: string; listening: boolean; activeListening: boolean; groupToolsEnabled: boolean; groupToolsAllowSend: boolean; groupSessionScope: LarkGroupSessionScope; groupMainReplyMode?: LarkGroupMainReplyMode; sessionRoute?: LarkSessionRoute; mainRouteFallback?: LarkMainRouteFallback; pushIntervalMs: number; traceLimit?: number; hideTraceOnComplete: boolean; quietReply: boolean; soloGroupAutoWake?: boolean; reactionResponseEnabled?: boolean; ackReactionEnabled?: boolean; ackReactionEmoji?: string; reactionConfirmation?: LarkReactionConfirmationConfig; reactionTrigger?: LarkBotReactionTriggerConfig; reactionTriggerConfigured?: boolean; reactionTriggerSource?: 'bot' | 'legacy_fallback' | 'default'; showQueuedCard?: boolean; mentionOnProgressCard?: boolean; queuedSteerMode?: LarkQueuedSteerMode; queuedSteerFallbackToInterrupt?: boolean; turnSync: LarkTurnSyncConfig; superagent?: LarkSuperagentConfig; allowedUsers: LarkAllowedUser[]; allowedUserNames?: string[]; allowedEmails: string[]; allowedBots: LarkAllowedUser[]; allowedBotNames?: string[]; peerBotsAllowed: boolean; highRiskAllowedUsers: LarkAllowedUser[]; highRiskAllowedUserNames?: string[]; highRiskAllowedEmails: string[]; highRiskPattern: string; gateEnabled: boolean; softGateEnabled: boolean; hardGateEnabled: boolean; hookTrustConfirmed: boolean };
export type LarkGroupToolsMigrationNotice = {
  id: string;
  completedAt: string;
  migratedAppIds: string[];
  migratedNames: string[];
};
export type LarkConfig = {
  configured: boolean;
  bots: LarkBotConfig[];
  listeningDisabled: boolean;
  listeningDisabledSource?: StartupFlagSource;
  groupToolsMigrationNotice?: LarkGroupToolsMigrationNotice;
};
export type LarkChatProjectBinding = {
  appId: string;
  botName?: string;
  chatId: string;
  chatType: 'group' | 'p2p';
  chatName?: string;
  cwd: string;
  projectName: string;
  defaultAgentId?: string;
  syncWebTurns?: boolean;
  boundAt: string;
  boundByOpenId?: string;
};
export type LarkHookStatus = { agentId?: string; supported: boolean; installed: boolean; writable: boolean; trustRequired: boolean; hooksPath?: string; reason?: string; trustInstructions?: string };
export type LarkBotChatItem = { chatId: string; name: string; description?: string; avatar?: string; ownerId?: string; external?: boolean; chatMode?: string; chatStatus?: string };
export type LarkRegexReplyMode = 'thread' | 'main';
export type LarkRegexThreadTriggerPolicy = 'first_only' | 'every_match';
export type LarkRegexSenderPolicy = 'bot_allowlist' | 'all_members' | 'specific_members';
export type LarkRegexSenderBlockReason = 'bot_allowlist_blocked' | 'bot_allowlist_unverified' | 'specific_members_blocked';
export type LarkRegexTriggerRule = {
  id: string;
  name: string;
  enabled: boolean;
  botId: string;
  chatId: string;
  chatName: string;
  pattern: string;
  flags: string;
  replyMode: LarkRegexReplyMode;
  threadTriggerPolicy?: LarkRegexThreadTriggerPolicy;
  senderPolicy?: LarkRegexSenderPolicy;
  allowedSenderIds?: string[];
  allowedSenderNames?: Record<string, string>;
  rateLimitMaxPerMinute?: number;
  promptTemplate: string;
  presetId?: string;
  ignoreBotMessages: boolean;
  ignoredSenderIds?: string[];
  ignoredSenderNames?: Record<string, string>;
  createdAt: string;
  updatedAt: string;
  hitCount?: number;
  lastTriggeredAt?: string;
};
export type LarkRegexTriggerHit = {
  id: string;
  ruleId: string;
  botId: string;
  chatId: string;
  messageId: string;
  sessionId?: string;
  cardMessageId?: string;
  matchedText: string;
  senderName?: string;
  messagePreview?: string;
  triggerType: 'realtime' | 'backfill';
  status: 'triggered' | 'failed';
  error?: string;
  triggeredAt: string;
};
export type LarkRegexMatchSpan = { start: number; end: number; text: string };
export type LarkPreviewChatMessage = {
  messageId: string;
  chatId: string;
  threadId?: string;
  rootId?: string;
  parentId?: string;
  senderId?: string;
  senderName: string;
  senderType: string;
  text: string;
  msgType: string;
  createTime: string;
  createdAt: string;
  deleted?: boolean;
  mentions?: Array<{ key?: string; name?: string; id?: string }>;
};
export type LarkRegexPromptTemplate = {
  id: string;
  name: string;
  badge: string;
  description: string;
  suggestedPattern: string;
  suggestedFlags: string;
  suggestedReplyMode: LarkRegexReplyMode;
  promptTemplate: string;
};
export type LarkRegexTemplateVariable = { key: string; token: string; label: string; description: string };
export type LarkRegexTriggersResponse = {
  rules: LarkRegexTriggerRule[];
  templates: LarkRegexPromptTemplate[];
  variables: LarkRegexTemplateVariable[];
};

export type WatchMsgType =
  | 'text'
  | 'post'
  | 'interactive'
  | 'image'
  | 'file'
  | 'audio'
  | 'media'
  | 'video'
  | 'merge_forward';

export type WatchReplyPolicy = 'thread' | 'quiet' | 'none';
export type WatchCorrelationMode = 'per_message' | 'per_thread' | 'per_sender' | 'template' | 'fixed_session';
export type WatchWizardTemplateId = 'alert_triage' | 'tech_help_duty' | 'keyword_duty' | 'meeting_notice_extract';

export type WatchCondition =
  | { type: 'keyword'; keywords: string[]; mode?: 'any' | 'all'; caseSensitive?: boolean }
  | { type: 'regex'; pattern: string; flags?: string }
  | { type: 'sender'; senderIds?: string[]; senderNames?: string[]; exclude?: boolean }
  | { type: 'msgType'; msgTypes: WatchMsgType[] }
  | { type: 'cardField'; field: string; pattern: string; flags?: string }
  | { type: 'llm'; question: string; threshold?: number }
  | { type: 'all'; conditions: WatchCondition[] }
  | { type: 'any'; conditions: WatchCondition[] }
  | { type: 'not'; condition: WatchCondition };

export type WatchRuleSpec = {
  name: string;
  description?: string;
  enabled: boolean;
  botId: string;
  chatId: string;
  chatName?: string;
  match: WatchCondition;
  reply: WatchReplyPolicy;
  quietRecipientId?: string;
  ackEmoji?: string;
  correlation: WatchCorrelationMode;
  correlationTemplate?: string;
  fixedSessionId?: string;
  promptTemplate: string;
  contextMessages: number;
  contextMaxAgeMinutes?: number;
  allowBots: boolean;
  ignoredSenderIds?: string[];
  cooldownSeconds: number;
  maxNewCasesPerHour: number;
  maxTurnsPerCase: number;
  maxConcurrentWatchSessions: number;
  presetId?: string;
  source?: 'wizard' | 'advanced' | 'api';
};

export type WatchRuleWithStats = WatchRuleSpec & {
  id: string;
  createdAt: string;
  updatedAt: string;
  hitCount: number;
  lastTriggeredAt?: string;
};

export type WatchRuleHit = {
  id: string;
  ruleId: string;
  ruleName: string;
  botId: string;
  chatId: string;
  messageId: string;
  sessionId?: string;
  cardMessageId?: string;
  senderId?: string;
  senderName?: string;
  messagePreview: string;
  matchedSummary: string;
  llmReason?: string;
  llmConfidence?: number;
  injectedContextCount: number;
  ambientContextCount: number;
  oldestInjectedAgeSeconds: number | null;
  quotedParentExempt: boolean;
  replyPolicy: WatchReplyPolicy;
  status: 'triggered' | 'recorded_only' | 'suppressed' | 'failed';
  suppressReason?: string;
  error?: string;
  triggeredAt: string;
};

export type WatchWizardTemplateMeta = {
  id: WatchWizardTemplateId;
  name: string;
  nameEn: string;
  tagline: string;
  taglineEn: string;
  description: string;
  descriptionEn: string;
  defaultReply: WatchReplyPolicy;
  usesLlmWhenAvailable: boolean;
  examplePrompt: string;
  examplePromptEn: string;
  botNote?: string;
  botNoteEn?: string;
};

export type WatchDraftGuardrailSummary = {
  contextMessages: number;
  contextMaxAgeMinutes: number;
  allowBots: boolean;
  correlation: string;
  cooldownSeconds: number;
  maxNewCasesPerHour: number;
  maxTurnsPerCase: number;
  maxConcurrentWatchSessions: number;
  quietGroupNoFallback: true;
  quotedParentExempt: true;
};

export type WatchDraftResponse = {
  spec: WatchRuleSpec;
  mode: 'llm' | 'template' | 'template_fallback';
  llmConfigured: boolean;
  llmUsed: boolean;
  templateId?: WatchWizardTemplateId;
  explanation: string;
  degradedReason?: string;
  guardrails: WatchDraftGuardrailSummary;
  model?: string;
};

export type WatchSelectedContextMessage = {
  messageId: string;
  senderName: string;
  senderId?: string;
  senderType?: string;
  text: string;
  msgType?: string;
  createTimeMs?: number;
  ageSeconds: number | null;
  isQuotedParent?: boolean;
  exemptFromTimeWindow?: boolean;
};

export type WatchContextWindowStats = {
  limitMessages: number;
  maxAgeMinutes: number | null;
  injectedCount: number;
  ambientInjectedCount: number;
  quotedParentIncluded: boolean;
  quotedParentExempt: boolean;
  droppedByAgeCount: number;
  droppedByLimitCount: number;
  oldestInjectedAgeSeconds: number | null;
  oldestAmbientAgeSeconds: number | null;
  messages: WatchSelectedContextMessage[];
};

export type WatchLlmVerdict = {
  matched: boolean;
  confidence: number;
  reason: string;
  skipped?: 'unconfigured' | 'rate_limited' | 'timeout' | 'error';
  model?: string;
};

export type WatchRuleTestItem = {
  messageId: string;
  chatId: string;
  senderId?: string;
  senderName: string;
  senderType: string;
  msgType: string;
  text: string;
  createTime: string;
  createdAt: string;
  threadId?: string;
  rootId?: string;
  parentId?: string;
  deleted?: boolean;
  skippedReason?: 'bot_ignored' | 'sender_ignored' | 'deleted';
  cheapMatched: boolean;
  cheapReasons: string[];
  llmVerdict?: WatchLlmVerdict;
  matched: boolean;
  contextWindow?: WatchContextWindowStats;
};

export type WatchRuleTestResult = {
  ruleId?: string;
  ruleName: string;
  botId: string;
  chatId: string;
  evaluation: {
    sampleLimit: number;
    scannedCount: number;
    matchedCount: number;
    cheapMatchedCount: number;
    llmEvaluatedCount: number;
    hitRate: number;
    highHitRateWarning: boolean;
    llmUsed: boolean;
    llmConfigured: boolean;
    source: 'live_chat' | 'provided_messages';
  };
  contextWindowPolicy: {
    contextMessages: number;
    contextMaxAgeMinutes: number | null;
    quietGroupNoFallback: true;
    quotedParentExempt: true;
  };
  injectedWindowSummary: {
    matchedWithContextCount: number;
    zeroContextMatchedCount: number;
    avgInjectedCount: number;
    maxInjectedCount: number;
    maxOldestAgeSeconds: number | null;
    quotedParentExemptCount: number;
  };
  items: WatchRuleTestItem[];
};

export type WatchTestInputMessage = {
  messageId: string;
  chatId?: string;
  senderId?: string;
  senderName?: string;
  senderType?: string;
  msgType?: string;
  text: string;
  rawContent?: string;
  createTime?: string | number;
  createdAt?: string;
  threadId?: string;
  rootId?: string;
  parentId?: string;
  deleted?: boolean;
};
export type LarkChatMessagesPreviewResponse = {
  botId: string;
  chatId: string;
  items: LarkPreviewChatMessage[];
  hasMore: boolean;
  pageToken?: string;
  hitsByMessageId: Record<string, LarkRegexTriggerHit[]>;
};
export type LarkRegexPreviewResponse = {
  valid: boolean;
  error?: string;
  normalizedFlags: string;
  totalCount: number;
  matchedCount: number;
  blockedBySenderPolicyCount?: number;
  results: Array<{
    messageId: string;
    matched: boolean;
    skippedBot?: boolean;
    skippedIgnoredSender?: boolean;
    blockedBySenderPolicy?: boolean;
    senderBlockReason?: LarkRegexSenderBlockReason;
    matches: LarkRegexMatchSpan[];
  }>;
  messages?: LarkPreviewChatMessage[];
};
export type LarkRegexBackfillItemResult = {
  messageId: string;
  status: 'triggered' | 'skipped' | 'failed';
  sessionId?: string;
  cardMessageId?: string;
  matchedText?: string;
  alreadyTriggered?: boolean;
  reason?: string;
};
export type LarkRegexBackfillResponse = {
  ruleId: string;
  botId: string;
  chatId: string;
  replyMode: LarkRegexReplyMode;
  triggeredCount: number;
  skippedCount: number;
  failedCount: number;
  results: LarkRegexBackfillItemResult[];
};
export type SaveLarkRegexTriggerBody = {
  name?: string;
  enabled?: boolean;
  botId?: string;
  chatId?: string;
  chatName?: string;
  pattern?: string;
  flags?: string;
  replyMode?: LarkRegexReplyMode;
  threadTriggerPolicy?: LarkRegexThreadTriggerPolicy;
  senderPolicy?: LarkRegexSenderPolicy;
  allowedSenderIds?: string[];
  allowedSenderNames?: Record<string, string>;
  rateLimitMaxPerMinute?: number | null;
  promptTemplate?: string;
  presetId?: string | null;
  ignoreBotMessages?: boolean;
  ignoredSenderIds?: string[];
  ignoredSenderNames?: Record<string, string>;
};
export type LarkAvatarRegion = 'feishu' | 'lark';
export type LarkAvatarAccount = { userId: string; name: string; avatarUrl?: string; email?: string };
export type LarkAvatarRetentionStatus = { inboxMaxItems: number; inboxCleanupWarnThreshold: number; inboxCount: number; shouldWarnCleanup: boolean };
export type LarkAvatarCleanupResult = { ok: true; deleted: number; remaining: number; keepLatest: number };
export type LarkAvatarConnectionState = 'disconnected' | 'connecting' | 'connected' | 'reconnecting' | 'expired';
export type LarkAvatarStatus = { configured: boolean; connected: boolean; live?: boolean; listening: boolean; listeningDisabled?: boolean; listeningDisabledSource?: StartupFlagSource; state: 'disconnected' | 'connecting' | 'connected' | 'expired'; connectionState?: LarkAvatarConnectionState; syncLoopActive?: boolean; account?: LarkAvatarAccount; region: LarkAvatarRegion; listenChats: string[]; lastError?: string; lastSyncedAt?: string; syncIntervalSeconds: number; counts: { inbox: number; action: number; pendingDrafts: number }; retention?: LarkAvatarRetentionStatus };
export type LarkAvatarReactionRoute = 'ask' | 'main' | 'independent';
export type LarkAvatarReactionTargetScope = 'all_messages' | 'own_bot_messages';
export type LarkAvatarReactionMultiBotMode = 'ask' | 'first';
export type LarkAvatarReactionSessionScope = 'chat' | 'thread' | 'message';
export type LarkAvatarReplyForwardMode = 'all' | 'final_only' | 'none';
export type LarkAvatarWakeCommandKind = 'prefix' | 'mention';
export type LarkAvatarWakeSessionScope = 'chat' | 'thread' | 'message';
export type LarkAvatarWakeCommand = {
  id: string;
  kind: LarkAvatarWakeCommandKind;
  token: string;
  label?: string;
  enabled: boolean;
  agentId?: string;
  model?: string;
  reasoningEffort?: string;
  workspace?: string;
  agentTimeoutSeconds?: number;
  contextMessages?: number;
  contextScope?: 'anchor' | 'chat';
  messageRoute?: 'avatar' | 'main';
  sessionScope?: LarkAvatarWakeSessionScope;
  replyMode?: 'direct' | 'quote' | 'thread';
  replyInTopic?: boolean;
  replyForwardMode?: LarkAvatarReplyForwardMode;
  replySignature?: string;
};
export type LarkAvatarConfigRecord = { id: string; config: { region: LarkAvatarRegion; triggerPrefix: string; contextMessages: number; contextScope: 'anchor' | 'chat'; replyInTopic: boolean; replyMode: 'direct' | 'quote' | 'thread'; replyForwardMode?: LarkAvatarReplyForwardMode; emojiReactions: boolean; ackReactionEmoji?: string; messageRoute?: 'avatar' | 'main'; reactionTriggerEnabled: boolean; reactionTriggerEmoji: string; reactionTriggerEmojis?: string[]; reactionTriggerRoute: LarkAvatarReactionRoute; reactionTriggerIgnoreBots: boolean; reactionTriggerBotAppIds?: string[]; reactionTriggerTargetScope?: LarkAvatarReactionTargetScope; reactionTriggerDirected?: boolean; reactionTriggerMultiBotMode?: LarkAvatarReactionMultiBotMode; reactionSessionScope?: LarkAvatarReactionSessionScope; reactionReplyEnabled?: boolean; reactionReplyMode?: 'reply' | 'thread'; replySignature: string; agentTimeoutSeconds: number; listening: boolean; listenChats: string[]; inboxMaxItems?: number; inboxCleanupWarnThreshold?: number; allowedSenders: string[]; agentId: string; model: string; reasoningEffort: string; workspace: string; wakeCommandsVersion?: number; wakeCommands?: LarkAvatarWakeCommand[] }; account?: LarkAvatarAccount; state: 'disconnected' | 'connecting' | 'connected' | 'expired'; lastError?: string; createdAt: string; updatedAt: string };
export type LarkAvatarReactionTrigger = { key: string; messageId: string; chatId?: string; operatorId?: string; operatorType?: string; emoji: string; route: LarkAvatarReactionRoute; state: 'pending' | 'dispatching' | 'awaiting_route' | 'dispatched' | 'ignored' | 'failed'; actionTime?: string; reason?: string; sessionId?: string; taskId?: string; createdAt: string; updatedAt: string };
export type LarkAvatarReactionAppAttempt = { appId: string; botName?: string; outcome: string; detail?: string; at: string };
export type LarkAvatarReactionDiagnosticEvent = { at: string; messageId: string; emojiType: string; operatorId?: string; operatorType?: string; appId?: string; botName?: string; actionTime?: string; chatId?: string; route?: LarkAvatarReactionRoute; outcome: string; detail?: string; sessionId?: string; taskId?: string; appAttempts?: LarkAvatarReactionAppAttempt[] };
export type LarkAvatarReactionBindingState = 'bound_ready' | 'bound_offline' | 'bound_reaction_disabled' | 'bound_missing' | 'auto_single' | 'auto_multi' | 'no_bot';
export type LarkAvatarReactionBotCoverage = {
  appId: string;
  name?: string;
  listening: boolean;
  activeListening: boolean;
  reactionResponseEnabled: boolean;
  reactionTriggerEnabled?: boolean;
  reactionTriggerEmojis?: string[];
  reactionTriggerRoute?: LarkAvatarReactionRoute;
  reactionReplyEnabled?: boolean;
  reactionTriggerSource?: 'bot' | 'legacy_fallback' | 'default';
  wsState?: 'online' | 'connecting' | 'offline' | 'disabled';
  permissionState?: 'ready' | 'permission_denied' | 'unknown';
  lastEvent?: { at: string; messageId: string; emojiType: string; outcome: string; detail?: string };
  bound: boolean;
  chatCount?: number;
  chats?: Array<{ chatId: string; name?: string }>;
  chatListError?: string;
};
export type LarkAvatarReactionSourceStatus = { botConfigured: boolean; botEnabled: number; botAppIds: string[]; listenerActive: boolean; activeAppIds: string[]; listenerDisabled: boolean; listenerDisabledSource?: StartupFlagSource; boundBotAppIds?: string[]; bindingState?: LarkAvatarReactionBindingState; bots?: LarkAvatarReactionBotCoverage[]; uncoveredListenChats?: Array<{ chatId: string; name?: string }> };
export type LarkAvatarReactionDiagnostics = {
  lastEvent?: LarkAvatarReactionDiagnosticEvent;
  recentEvents?: LarkAvatarReactionDiagnosticEvent[];
  triggers: LarkAvatarReactionTrigger[];
  avatarReady?: boolean;
  avatarState?: 'disconnected' | 'connecting' | 'connected' | 'expired';
  source?: LarkAvatarReactionSourceStatus;
  lastOutboundReaction?: { at: string; messageId: string; picked: string[]; succeeded: Array<{ emoji: string; count: number }>; failed: Array<{ emoji: string; error: string }> };
};
export type LarkAvatarChatSummary = { id: string; name: string; type: 'p2p' | 'group' | 'topic' | 'unknown'; avatarUrl?: string; memberCount?: number; lastMessageAt?: string };
export type LarkAvatarLoginState = 'idle' | 'starting' | 'waiting' | 'scanned' | 'success' | 'failed' | 'expired';
export type LarkAvatarLoginSnapshot = { state: LarkAvatarLoginState; message: string; region: LarkAvatarRegion; qrContent?: string; attempt: number; expiresAt?: string };
export type LarkAvatarInboxItem = { id: string; threadKey: string; chatId: string; chatType: string; chatName?: string; chatAvatarUrl?: string; senderId?: string; senderName?: string; senderAvatarUrl?: string; title: string; summary?: string; tier: 'action' | 'fyi' | 'noise'; state: 'new' | 'handled'; occurredAt: string; receivedAt: string; payload?: Record<string, unknown> };
export type LarkAvatarDraft = { id: string; itemId?: string; threadKey?: string; target: string; replyRootId?: string; replyQuote?: boolean; replyThreadChat?: boolean; body: string; state: 'pending' | 'sent' | 'failed' | 'discarded'; sentMessageId?: string; attempts: number; lastError?: string; createdAt: string; updatedAt: string; sentAt?: string };
export type Session = { id: string; agentId: string; state: string; interruptIntent?: 'user' | 'agent_cancelled' | 'daemon_restart'; error?: string; cwd: string; model?: string; reasoningEffort?: string; permissionMode?: 'full-trust'; source?: string; sourceId?: string; sshHost?: string; archivedAt?: string; protocol?: Exclude<Protocol, 'auto'>; engine?: ExecutionEngineId; engineMeta?: SessionEngineMeta | null; engineCapabilities?: EngineCapabilities; runId: string; createdAt: string; updatedAt: string; /** 最后一次对话时间；旧数据为空，排序需回退 updatedAt。 */ lastMessageAt?: string | null; systemPrompt?: string; /** 列表摘要模式下 systemPrompt 仅保留前缀；详情与弹窗按需拉取完整会话。 */ systemPromptTruncated?: boolean; title?: string; titleSource?: 'user' | 'agent' | 'prompt'; customTitle?: string | null; agentTitle?: string | null; /** 非空即置顶；只影响「时间」视图。 */ pinnedAt?: string | null; /** 会话级 XML 询问卡片覆写：null/undefined = 跟随全局默认（向后兼容）。 */ askUserQuestionEnabled?: boolean | null; /** 会话级纯 XML 交互插件覆写映射：缺失或 null = 跟随全局默认。 */ outputPlugins?: Record<string, boolean | null>; /** 会话级 SuperAgent 编排开关（off/on/once）。 */ orchestratorMode?: SessionOrchestratorMode; /** 编排嵌套深度（0=普通/顶层，1=子工作会话）。 */ orchestrationDepth?: number; /** 最大允许派发子任务深度（默认 1）。 */ orchestratorMaxDepth?: number; /** 多节点联邦归属（本机会话缺省，远端会话带 nodeId / nodeName 及离线缓存标记）。 */ nodeId?: string; nodeName?: string; nodeStale?: boolean; nodeOffline?: boolean };
export type Project = {
  id: string;
  machineId?: string | null;
  name: string;
  cwd: string;
  description?: string | null;
  defaultAgentId?: string | null;
  autoSummarize?: boolean | null;
  pinnedAt?: string | null;
  exists: boolean;
  summaryStatus?: 'idle' | 'generating' | 'error';
  summarySource?: 'llm' | 'acp' | 'heuristic';
  summaryHeadline?: string;
  summaryStage?: string;
  summaryUpdatedAt?: string;
  createdAt: string;
  updatedAt: string;
};
export type ProjectSummaryWorkItem = { title: string; status: 'running' | 'waiting' | 'idle' | 'blocked'; agentId?: string; sessionId?: string; summary: string; updatedAt?: string };
export type ProjectSummaryBlocker = { level: 'urgent' | 'warn'; title: string; reason: string; sessionId?: string; agentId?: string; suggestedAction?: string };
export type ProjectSummaryCompletedItem = { title: string; outcome: string; sessionId?: string; agentId?: string; completedAt?: string };
export type ProjectSummaryPayload = {
  headline: string;
  stage?: string;
  activeWork: ProjectSummaryWorkItem[];
  blockers: ProjectSummaryBlocker[];
  recentCompleted: ProjectSummaryCompletedItem[];
  keyDecisions: string[];
  nextSteps: string[];
};
export type ProjectSummaryRecord = {
  projectId: string;
  cwd: string;
  revision: number;
  status: 'idle' | 'generating' | 'error';
  source: 'llm' | 'acp' | 'heuristic';
  modelUsed?: string | null;
  watermarkTaskUpdatedAt?: string | null;
  gitHeadSha?: string | null;
  summary: ProjectSummaryPayload;
  error?: string | null;
  generatedAt?: string | null;
  createdAt: string;
  updatedAt: string;
};
export type ProjectRepoPulse = {
  isGitRepo: boolean;
  branch?: string;
  headSha?: string;
  dirtyCount: number;
  dirtyFiles: string[];
  recentCommits: Array<{ sha: string; message: string; date?: string }>;
};
export type ProjectSummaryBoardResponse = {
  project: Project;
  summary: ProjectSummaryRecord;
  repoPulse: ProjectRepoPulse;
  stats: {
    totalSessions: number;
    activeSessions: number;
    runningSessions: number;
    waitingPermissionSessions: number;
    failedSessions: number;
    totalTasks: number;
    completedTasks: number;
    agentBreakdown: Array<{ agentId: string; sessions: number; running: number }>;
  };
  usage: {
    turns: number;
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens: number;
    cacheWriteTokens: number;
    thoughtTokens: number;
    totalTokens: number;
    costUsd: number;
  };
  liveAlerts: Array<{
    level: 'urgent' | 'warn';
    kind: 'permission' | 'failed' | 'interrupted';
    sessionId: string;
    sessionTitle: string;
    agentId: string;
    detail: string;
    updatedAt: string;
  }>;
  llmConfigured: boolean;
  summaryPref?: {
    agentId?: string;
    model?: string;
    reasoningEffort?: string;
  };
};
export type FsDirsResponse = {
  path: string;
  parent: string | null;
  home: string;
  entries: Array<{ name: string; path: string; isGitRepo: boolean }>;
};
export type RegisterProjectResult = { project: Project; created: boolean };
export type RemoveProjectResult = { removed: boolean; cwd: string; archivedSessions: Session[] };
export type AutostartStatus = { supported: boolean; enabled: boolean; reason?: string; plistPath?: string; entrypoint?: string };
export type KeepAwakeStatus = { supported: boolean; enabled: boolean; keepDisplay: boolean; reason?: string };
export type {
  AutoUpdateLastAction,
  AutoUpdatePolicy,
  AutoUpdatePolicyInput,
  AutoUpdateRuntimeState,
  AutoUpdateSkipReason,
  AutoUpdateWindow,
  AutoUpdateWorkloadSnapshot
};
export type SelfUpdateStatus = {
  currentVersion: string;
  distTag: string;
  latestVersion?: string;
  updateAvailable: boolean;
  canUpdate: boolean;
  updating: boolean;
  runtime?: 'daemon' | 'desktop' | 'foreground';
  lastError?: string;
  checkedAt?: number;
  checkError?: string;
  policy?: AutoUpdatePolicy;
  autoUpdate?: AutoUpdateRuntimeState;
};
export type ShareLinkKind = 'hostname' | 'lan-v4' | 'lan-v6' | 'public';
export type ShareLinkUrl = { kind: ShareLinkKind; label: string; url: string };
export type ShareLinkResult = { sessionId?: string; expiresAt: number; urls: ShareLinkUrl[]; publicUrl?: string; publicUrlSource?: 'env' | 'config'; lanEnabled: boolean; localOnlySource?: StartupFlagSource };
export type ShareSettings = { publicUrl?: string; publicUrlSource?: 'env' | 'config'; envLocked: boolean };
export type SideChatTargetMode = 'follow_current' | 'custom_agent';
export type SideChatOpenMode = 'side_pane' | 'switch_session';
export type BtwSessionReuseMode = 'new_session' | 'reuse_latest';
export type SideChatConfig = {
  targetMode: SideChatTargetMode;
  agentId?: string;
  model?: string;
  reasoningEffort?: string;
  openMode: SideChatOpenMode;
  btwEnabled: boolean;
  triggerPrefix: string;
  btwSessionReuse: BtwSessionReuseMode;
};
export type SideChatConfigState = { configured: boolean; config: SideChatConfig };
export type ExternalSession = { sessionId: string; cwd: string; title?: string; updatedAt?: string };
export type ScheduleDelivery = 'new_session' | 'append';
export type Schedule = HydratedScheduleRecord;
export type ScheduleRun = { id: string; scheduleId: string; fireAt: string; status: 'delivered' | 'skipped' | 'failed'; reason?: string | null; sessionId?: string | null; taskId?: string | null; createdAt: string };
export type ScheduleTemplate = { agentId: string; cwd: string; model?: string; reasoningEffort?: string };
export type UpdateScheduleInput = { name?: string; prompt?: string; delivery?: ScheduleDelivery; sessionId?: string | null; followMain?: boolean; template?: ScheduleTemplate; cron?: string | null; runAt?: string | null; intervalMinutes?: number | null; timezone?: string };
export type CreateScheduleInput = { sessionId?: string; followMain?: boolean; template?: ScheduleTemplate; prompt: string; name?: string; delivery?: ScheduleDelivery; cron?: string; runAt?: string; intervalMinutes?: number; timezone?: string };
export type ExternalSessionsResult = { agentId: string; agentName: string; supported: boolean; sessions: ExternalSession[]; nextCursor?: string };
export type SshHost = { alias: string; hostName?: string; user?: string; port?: number; identityFile?: string; proxy?: boolean; source: string };
export type SshHostsResult = { configPath: string; configExists: boolean; hosts: SshHost[]; error?: string };
export type SshProbeResult = { host: string; ok: boolean; latencyMs: number; platform?: string; nodeVersion?: string; npx?: boolean; home?: string; agents: { claude: boolean; codex: boolean }; detail?: string };
export type DockEvent = { id: string; sequence: number; type: string; timestamp: string; data: any; raw?: string };
export type FsListEntry = { name: string; type: 'file' | 'dir'; size: number; mtime: string };
export type FsListResult = { cwd: string; path: string; entries: FsListEntry[] };
export type FsDirectoryEntry = { name: string; path: string; kind: 'directory' | 'file'; size: number; mtime: string };
export type FsReadFileResult = { kind?: 'file'; cwd: string; path: string; size: number; mtime?: string; content: string };
export type FsStatResult = { kind: 'file' | 'directory'; path: string; size: number; mtime: string; mtimeMs: number; version: string };
export type FsReadDirectoryResult = {
  kind: 'directory';
  cwd: string;
  path: string;
  absolutePath: string;
  parentPath: string | null;
  entries: FsDirectoryEntry[];
  totalCount: number;
  truncated: boolean;
  hiddenCount: number;
  includeHidden: boolean;
};
export type FsReadResult = FsReadFileResult | FsReadDirectoryResult;
export type Task = { id: string; sessionId: string; prompt: string; sentPrompt?: string | null; finalText?: string | null; status: string; origin?: string | null; createdAt: string; updatedAt: string };
export type AssistantTaskState = 'running' | 'review' | 'needs_user' | 'closed';
export type AssistantTask = {
  id: string; title: string; stageTitle?: string; notes: string; /** slim 态下长备注按需截断，展开便签时由详情接口补全。 */ notesTruncated?: boolean; doneWhen: string[]; expectMinutes?: number;
  state: AssistantTaskState; round: number; sessionId?: string; agentId?: string; cwd?: string; inheritCwd?: boolean;
  model?: string; reasoningEffort?: string;
  plan: boolean; adopted?: boolean; adoptedAt?: string; outcome?: 'accepted' | 'cancelled'; createdAt: string; updatedAt: string; closedAt?: string;
  /** 第一次开工 / 当前这一轮开工 / 最近一次执行结束的时间。旧服务端没有这些字段。 */
  startedAt?: string; runStartedAt?: string; completedAt?: string;
  /** 已结束各轮的执行时长之和，不含排队、验收等待和返工间隔。 */
  activeMs?: number;
  /** 已关闭便签被折叠进归档区：只读、可取出，不是删除。 */
  archivedAt?: string; archiveBatchId?: string; restoredAt?: string;
  /** 用户主动停止的累计次数与原因；用于在界面上区分停止、失败和被动中断。 */
  stopCount?: number; lastStopReason?: 'user_stopped' | 'failed' | 'interrupted' | 'timeout';
  lastStoppedAt?: string; lastResumedAt?: string; resumedStopCount?: number;
  /** needs_user 或未开工 plan 的等待起点、累计时长与是否超期。 */
  staleNotifiedAt?: string; waitingSince?: string; waitingForMs?: number; stale?: boolean;
  /** 关闭时的取代事项或外部追踪链接。 */
  supersededBy?: TaskSupersession; externalRef?: string;
  /** 命中模型路由策略时的规则 ID（--profile <id> 或 defaultRouteId）。 */
  routeId?: string;
  /** 派发该任务的调度会话 ID（主会话或开启 SuperAgent 模式的普通会话）。 */
  ownerSessionId?: string;
  /** 跨节点派发归属（本机任务缺省；远端任务记录目标节点 ID 与显示名称）。 */
  nodeId?: string;
  nodeName?: string;
  /** 来源渠道异步回推上下文（如飞书 chatId/messageId/threadId）。 */
  replyContext?: ChannelReplyContext;
};
export type AssistantWatch = {
  id: string; ownerSessionId: string; name: string; command: string; cwd?: string;
  intervalSeconds: number; timeoutSeconds: number; mode: 'once' | 'repeat'; cooldownSeconds: number;
  state: 'active' | 'paused' | 'fired' | 'expired'; lastRunAt?: string; lastExitCode?: number;
  lastOutput?: string; failCount: number; fireCount: number; expiresAt?: string; createdAt: string; updatedAt: string;
};
export type AssistantDraft = {
  id: string; taskId?: string; channel: 'github_comment' | 'lark_reply'; target: string; body: string;
  state: 'pending' | 'sent' | 'failed' | 'discarded'; idempotencyKey: string; attempts: number;
  lastError?: string; createdBy?: string; createdAt: string; sentAt?: string;
};
/** 主会话在界面上的形象：认领回家的小猫。旧服务端没有这个字段。 */
export type AssistantCompanion = { name: string; adoptedAt: string };
export type AssistantCompanionPet = {
  id: string;
  name: string;
  source: 'builtin' | 'custom';
  description?: string;
  spriteUrl?: string;
  previewUrl?: string;
  columns: number;
  rows: number;
  cellWidth?: number;
  cellHeight?: number;
  frameCounts: number[];
  importedAt?: string;
};
export type AssistantBrandLogoMode = 'default' | 'follow' | 'pet';
export type AssistantBrandLogoPet = {
  mode: AssistantBrandLogoMode;
  petId?: string;
  pet: AssistantCompanionPet | null;
};
export type AssistantReview = {
  id: string; taskId: string; verdict: 'accepted' | 'rework' | 'needs_user' | 'cancelled';
  checks: Array<{ criterion: string; met: boolean; evidence?: string }>; note?: string; createdAt: string;
};
export type AssistantState = {
  mainSessionId: string | null; mainSession: Session | null; companion?: AssistantCompanion | null;
  /** 当前主会话形象；旧服务端没有该字段时回退内置小猫。 */
  pet?: AssistantCompanionPet | null;
  /** 侧栏左上角品牌 Logo 图形偏好；旧服务端或默认态回退官方 KittenMark。 */
  brandLogo?: AssistantBrandLogoPet | null;
  tasks: AssistantTask[]; watches: AssistantWatch[]; drafts: AssistantDraft[];
  /** slim 模式下直接返回已归档便签总数与关联会话 ID，避免每 2.5s 下发数百条历史归档全量数据。 */
  archivedTaskCount?: number;
  archivedTaskSessionIds?: string[];
  /** 小猫的一生（代数、阶段、交接提议、整理轮次）。旧服务端没有这个字段。 */
  lifecycle?: AssistantLifecycleLight | null;
};

/* ---------- 小猫的一生：老化、整理轮次、交接仪式（契约实现见 apps/server/src/assistant/lifecycle.ts） ---------- */
export type LifeStage = 'kitten' | 'adult' | 'senior' | 'elder';
export type LifecycleLevel = 'ok' | 'tidy' | 'handoff';
export type LifecycleMetricKey = 'rounds' | 'compactions' | 'events' | 'contextPercent' | 'openNotes' | 'closedNotes' | 'archivedNotes' | 'uptimeDays';
export type LifecycleReason = { metric: LifecycleMetricKey; level: LifecycleLevel; value: number; threshold: number };
export type LifecycleMetrics = { rounds: number; compactions: number; events: number; contextPercent?: number; openNotes: number; closedNotes: number; archivedNotes: number; uptimeDays: number; computedAt: string };
export type LifecycleThreshold = { tidy?: number; handoff?: number };
export type LifecycleConfig = {
  autoMaintenance: boolean;
  autoProposeHandoff: boolean;
  autoFoldClosedNotes?: boolean;
  foldClosedAfterHours: number;
  maxAutoRunsPerDay: number;
  staleWaitingSignal?: boolean;
  staleWaitingAfterHours?: number;
  thresholds: Record<LifecycleMetricKey, LifecycleThreshold>;
};
export type LifecycleConfigPatch = {
  autoMaintenance?: boolean;
  autoProposeHandoff?: boolean;
  autoFoldClosedNotes?: boolean;
  foldClosedAfterHours?: number;
  maxAutoRunsPerDay?: number;
  staleWaitingSignal?: boolean;
  staleWaitingAfterHours?: number;
  set?: Record<string, number | null>;
};
export type CatState = 'active' | 'retired' | 'released' | 'aborted';
export type CatRecord = {
  id: string; familyId: string; generation: number; sessionId: string; name: string; agentId?: string; model?: string; reasoningEffort?: string; cwd?: string;
  state: CatState; lifeStage: LifeStage; peakAgeScore: number; rounds: number; adoptedAt: string; retiredAt?: string; retiredReason?: string;
  predecessorId?: string; successorId?: string; handoffId?: string; createdAt: string; updatedAt: string;
};
export type HandoffState = 'proposed' | 'confirmed' | 'packing' | 'spawning' | 'transferring' | 'switching' | 'retiring' | 'briefing' | 'done' | 'rolling_back' | 'rolled_back' | 'cancelled';
export type HandoffOutcome = 'succeeded' | 'partial' | 'needs_confirmation';
export type HandoffSuccessorConfig = { agentId?: string; model?: string; reasoningEffort?: string; cwd?: string };
export type HandoffSummary = {
  id: string; state: HandoffState; outcome: HandoffOutcome | null; trigger: 'user' | 'threshold' | 'agent'; reason: string | null; reasons: LifecycleReason[];
  fromSessionId: string; toSessionId: string | null; successorName: string | null; successorConfig?: HandoffSuccessorConfig | null;
  error: string | null; createdAt: string; confirmedAt: string | null; completedAt: string | null;
};
export type HandoffTransfer = { id: string; handoffId: string; kind: 'task' | 'watch' | 'draft' | 'lark_handover'; itemId: string; title: string; status: 'transferred' | 'needs_confirmation' | 'failed' | 'reverted'; detail?: string; createdAt: string; updatedAt: string };
export type HandoffStepRecord = { step: string; at: string; ok: boolean; detail?: string };
export type HandoffPackageView = { successor: { name: string; generation: number }; predecessor: { generation: number; name: string; sessionId: string; lifeStage: LifeStage }; openTasks: Array<{ id: string; title: string }>; watches: Array<{ id: string; name: string }>; pendingDrafts: Array<{ id: string; target: string }>; closedNotes: { archived: number; batchId?: string } };
export type HandoffView = HandoffSummary & {
  steps: HandoffStepRecord[]; archiveBatchId: string | null; briefingTaskId: string | null; metrics: Partial<LifecycleMetrics>;
  fromCat: CatRecord | null; toCat: CatRecord | null; transfers: HandoffTransfer[]; package: HandoffPackageView | null;
};
/** 主会话托管时，飞书机器人要显示的当前小猫。 */
export type HandoverKitten = { isMain: true; name: string; generation: number; avatarUrl: string; catId: string; sessionId: string };
/** 同步机器人资料的结果；ok=false 时 message 是给用户看的手动处理说明。 */
export type HandoverBotProfile = {
  ok: boolean; supported: boolean; updated: boolean; name?: string; generation?: number; avatarUpdated?: boolean;
  reason?: string; message: string; appId?: string; chatId?: string;
};
export type ArchiveBatch = { id: string; source: 'handoff' | 'maintenance' | 'manual' | 'ttl'; reason?: string; handoffId?: string; runId?: string; taskIds: string[]; createdAt: string; undoneAt?: string };
export type MaintenanceRun = {
  id: string; trigger: 'auto' | 'manual'; state: 'running' | 'completed' | 'failed' | 'interrupted'; reason?: string; reasons: LifecycleReason[];
  sessionId: string; catId?: string; runtimeTaskId?: string; summary?: string; error?: string; archiveBatchId?: string; createdAt: string; updatedAt: string; completedAt?: string;
  /** 这一轮折叠出来的归档批次（张数、是否已撤销）。 */
  batch?: { count: number; undoneAt?: string } | null;
};
export type AssistantLifecycleLight = {
  cat: { id: string; familyId: string; generation: number; name: string; lifeStage: LifeStage; peakAgeScore: number; rounds: number; adoptedAt: string; predecessor?: { name: string; generation: number; sessionId: string } } | null;
  level: LifecycleLevel;
  handoff: HandoffSummary | null;
  lastHandoff: HandoffSummary | null;
  maintenance: { id: string; trigger: 'auto' | 'manual'; createdAt: string; reasons: LifecycleReason[] } | null;
  ancestorSessionIds: string[];
};
export type AssistantLifecycle = {
  cat: (CatRecord & { stageLabel: string; ageScore: number; stageProgress: number }) | null;
  predecessor: CatRecord | null;
  metrics: LifecycleMetrics | null;
  levels: Record<LifecycleMetricKey, LifecycleLevel> | null;
  level: LifecycleLevel;
  reasons: LifecycleReason[];
  config: LifecycleConfig;
  policy: { maintenanceCooldownHours: number; handoffRemindHours: number | null; selfDescription: string } | null;
  handoff: HandoffView | null;
  handoffs: HandoffSummary[];
  maintenance: MaintenanceRun | null;
  maintenanceRuns: MaintenanceRun[];
  lineage: CatRecord[];
  ancestorSessionIds: string[];
};
/** `events` 只是一页（最近若干条）；总行数与是否被截断由 eventTotal / eventsTruncated 明说。 */
export type SessionRecord = { session: Session; tasks: Task[]; events: DockEvent[]; eventTotal?: number; eventsTruncated?: boolean };
export type TimelineEventsPage = {
  events: DockEvent[];
  hasMore: boolean;
  hasMoreBefore: boolean;
  hasMoreAfter: boolean;
  oldestSequence: number | null;
  newestSequence: number | null;
  totalEvents: number;
  totalTurns: number;
  anchorTurnId?: string;
  anchorSequence?: number;
};
export type TimelinePageQuery = {
  tailTurns?: number;
  before?: number;
  after?: number;
  aroundTurn?: string;
  aroundSeq?: number;
  radiusTurns?: number;
};
/** 一轮事件的边界：startSequence 是这一轮的提问锚点，endSequence 是下一轮锚点（末轮为最大序号 + 1）。 */
export type TurnRange = { taskId: string; startSequence: number; endSequence: number; segments: number };
/** 一轮事件的一页。truncated 为真时用 nextAfter 继续取——限行数也限字节，两者谁先到谁生效。 */
export type TurnEventsPage = { taskId: string; after: number; before: number; events: DockEvent[]; nextAfter: number; truncated: boolean };
/** 平台拿模型能力的唯一来源：一个 Base URL + 一把 Key + 一种线格式 + 一个模型名。密钥不下发。 */
export type LlmFormatOption = { value: LlmFormat; label: string; baseUrlPlaceholder: string };
export type LlmEndpointState = {
  configured: boolean;
  format?: LlmFormat;
  baseUrl?: string;
  model?: string;
  auth?: LlmAuthType;
  /** 只报「有没有配密钥」——服务端永不回传密钥本身。 */
  apiKeySet?: boolean;
  systemPrompt?: string;
  maxTokens?: number;
  temperature?: number;
  timeoutMs?: number;
  formats: LlmFormatOption[];
  authTypes?: Array<{ value: LlmAuthType; label: string }>;
};
export type LlmRunResult = { format: LlmFormat; model: string; baseUrl: string; text: string; truncated?: boolean };
export const llmAssistModes = ['prompt_write', 'prompt_optimize', 'message_polish', 'title_generate', 'regex_generate', 'description_polish'] as const;
export type LlmAssistMode = (typeof llmAssistModes)[number];
export const llmAssistActions = ['write', 'optimize', 'concise', 'structure', 'generate'] as const;
export type LlmAssistAction = (typeof llmAssistActions)[number];
export type LlmAssistContext = {
  field?: string;
  purpose?: string;
  variables?: string[];
  cwd?: string;
  agentName?: string;
  model?: string;
  sessionTitle?: string;
  recentMessages?: Array<{ role?: string; text: string }>;
  botContext?: string;
  groupName?: string;
  sampleMessages?: string[];
  negativeSamples?: string[];
  boardName?: string;
  columnName?: string;
  cards?: string[];
  scheduleSummary?: string;
  maxChars?: number;
  extra?: string;
  [key: string]: unknown;
};
export type LlmAssistInput = {
  mode: LlmAssistMode;
  text?: string;
  instruction?: string;
  action?: LlmAssistAction;
  context?: LlmAssistContext;
  timeoutMs?: number;
};
export type LlmAssistResult = LlmRunResult & {
  mode: LlmAssistMode;
  pattern?: string;
  flags?: string;
  explanation?: string;
};
/** 从本机 Agent 配置探测到的候选端点；永远不含密钥。 */
export type DetectedLlmEndpoint = {
  id: string;
  source: 'claude-code' | 'codex' | 'openai';
  label: string;
  format: LlmFormat;
  baseUrl: string;
  model: string;
  auth?: LlmAuthType;
  keySet: boolean;
};
/** 普通控制与列表接口默认超时（30s），避免后端卡死时前端无限挂起（#26）。 */
export const DEFAULT_API_TIMEOUT_MS = 30_000;
/** 明确耗时较长的交互式选择器 / 主题生成 / 外部探测接口超时上限。 */
export const LONG_API_TIMEOUT_MS = 120_000;

export type ApiRequestInit = RequestInit & { timeoutMs?: number };

export class ApiRequestTimeoutError extends Error {
  readonly code = 'REQUEST_TIMEOUT';
  constructor(readonly timeoutMs: number, url: string) {
    super(`Request timed out after ${Math.max(1, Math.round(timeoutMs / 1000))}s (${url})`);
    this.name = 'ApiRequestTimeoutError';
  }
}

/** 本地 Web 访问门拒绝（401 凭证缺失/过期、403 会话 token 越权）。 */
export class WebAccessDeniedError extends Error {
  constructor(public readonly status: number, message: string) { super(message); this.name = 'WebAccessDeniedError'; }
}

export const json = async <T,>(url: string, init?: ApiRequestInit, quietDenied = false): Promise<T> => {
  const { timeoutMs = DEFAULT_API_TIMEOUT_MS, signal: callerSignal, ...restInit } = init ?? {};
  let controller: AbortController | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  let onCallerAbort: (() => void) | undefined;

  if (timeoutMs > 0 && typeof AbortController !== 'undefined') {
    controller = new AbortController();
    if (callerSignal) {
      if (callerSignal.aborted) {
        controller.abort(callerSignal.reason);
      } else {
        onCallerAbort = () => controller?.abort(callerSignal.reason);
        callerSignal.addEventListener('abort', onCallerAbort, { once: true });
      }
    }
    timer = setTimeout(() => {
      timedOut = true;
      controller?.abort();
    }, timeoutMs);
  }

  let response: Response;
  try {
    response = await fetch(url, {
      ...restInit,
      ...(controller ? { signal: controller.signal } : callerSignal ? { signal: callerSignal } : {})
    });
  } catch (error) {
    if (timedOut) throw new ApiRequestTimeoutError(timeoutMs, url);
    throw error;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (callerSignal && onCallerAbort) callerSignal.removeEventListener('abort', onCallerAbort);
  }
  const data = await response.json();
  if (response.status === 401 || response.status === 403) {
    const denied = new WebAccessDeniedError(response.status, data.error?.message ?? response.statusText);
    // SPA 壳本身公开、数据全走 API：任一查询被访问门拦下即通知 UI 渲染过期提示，避免各页面白屏。
    if (!quietDenied && typeof window !== 'undefined') window.dispatchEvent(new CustomEvent('agentdock:web-access-denied', { detail: denied }));
    throw denied;
  }
  // 带上状态码与可能附带的最新模型目录：调用方需要区分接口错误、模型切换失败并同步刷新陈旧目录。
  if (!response.ok) {
    throw Object.assign(new Error(data.error?.message ?? response.statusText), {
      status: response.status,
      ...(typeof data.error?.code === 'string' ? { code: data.error.code } : {}),
      ...(data.discoveredModels ? { discoveredModels: data.discoveredModels as AgentModelsResult } : {})
    });
  }
  return data;
};

const ETAG_CACHE_MAX_ENTRIES = 64;
const etagResponseCache = new Map<string, { etag: string; data: unknown }>();
/** 文件预览/目录列表专用 ETag 缓存：与全局 sessions/tasks 池隔离，避免大文本文件挤出轮询缓存。 */
const FS_ETAG_CACHE_MAX_ENTRIES = 16;
const fsEtagResponseCache = new Map<string, { etag: string; data: unknown }>();

function setEtagCacheEntry(
  cache: Map<string, { etag: string; data: unknown }>,
  maxEntries: number,
  url: string,
  etag: string,
  data: unknown
) {
  if (cache.has(url)) {
    cache.delete(url);
  } else if (cache.size >= maxEntries) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(url, { etag, data });
}

/** 清理文件预览/列表的条件请求 ETag 缓存，确保显式重载或强制刷新时不复用旧响应。 */
export function clearFsEtagCache(sessionId?: string, path?: string): void {
  if (!sessionId) {
    fsEtagResponseCache.clear();
    return;
  }
  const encodedSession = encodeURIComponent(sessionId);
  for (const key of [...fsEtagResponseCache.keys()]) {
    if (!key.includes(`/sessions/${encodedSession}/fs/`)) continue;
    if (path !== undefined) {
      try {
        const parsed = new URL(key, 'http://agent-dock.local');
        if (parsed.searchParams.get('path') !== path) continue;
      } catch {
        continue;
      }
    }
    fsEtagResponseCache.delete(key);
  }
}

async function fetchJsonWithEtag<T>(
  cache: Map<string, { etag: string; data: unknown }>,
  maxEntries: number,
  url: string,
  init?: ApiRequestInit,
  quietDenied = false
): Promise<T> {
  const { timeoutMs = DEFAULT_API_TIMEOUT_MS, signal: callerSignal, headers: callerHeaders, ...restInit } = init ?? {};
  const cached = cache.get(url);
  const headers = new Headers(callerHeaders);
  if (cached?.etag) headers.set('If-None-Match', cached.etag);

  let controller: AbortController | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  let onCallerAbort: (() => void) | undefined;

  if (timeoutMs > 0 && typeof AbortController !== 'undefined') {
    controller = new AbortController();
    if (callerSignal) {
      if (callerSignal.aborted) {
        controller.abort(callerSignal.reason);
      } else {
        onCallerAbort = () => controller?.abort(callerSignal.reason);
        callerSignal.addEventListener('abort', onCallerAbort, { once: true });
      }
    }
    timer = setTimeout(() => {
      timedOut = true;
      controller?.abort();
    }, timeoutMs);
  }

  let response: Response;
  try {
    response = await fetch(url, {
      ...restInit,
      headers,
      ...(controller ? { signal: controller.signal } : callerSignal ? { signal: callerSignal } : {})
    });
  } catch (error) {
    if (timedOut) throw new ApiRequestTimeoutError(timeoutMs, url);
    throw error;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (callerSignal && onCallerAbort) callerSignal.removeEventListener('abort', onCallerAbort);
  }

  if (response.status === 304 && cached) {
    return cached.data as T;
  }
  if (response.status === 401 || response.status === 403) {
    cache.delete(url);
    const data = await response.json().catch(() => ({})) as { error?: { message?: string } };
    const denied = new WebAccessDeniedError(response.status, data.error?.message ?? response.statusText);
    if (!quietDenied && typeof window !== 'undefined') window.dispatchEvent(new CustomEvent('agentdock:web-access-denied', { detail: denied }));
    throw denied;
  }
  const data = await response.json();
  if (!response.ok) {
    cache.delete(url);
    throw Object.assign(new Error(data.error?.message ?? response.statusText), {
      status: response.status,
      ...(typeof data.error?.code === 'string' ? { code: data.error.code } : {}),
      ...(data.discoveredModels ? { discoveredModels: data.discoveredModels as AgentModelsResult } : {})
    });
  }
  const nextEtag = response.headers.get('etag');
  if (nextEtag) setEtagCacheEntry(cache, maxEntries, url, nextEtag, data);
  return data as T;
}

/**
 * 带条件请求（If-None-Match / 304）的 JSON GET 封装：
 * 命中 304 时直接复用上次解析后的对象引用（0 传输字节、0 JSON.parse、0 React Query 深比较）。
 */
export const jsonWithEtag = async <T,>(url: string, init?: ApiRequestInit, quietDenied = false): Promise<T> =>
  fetchJsonWithEtag<T>(etagResponseCache, ETAG_CACHE_MAX_ENTRIES, url, init, quietDenied);
/**
 * 读一条 SSE 响应体。按事件块缓冲——一个 chunk 可能落在事件块中间，
 * 凑齐 `\n\n` 才解析，绝不能对半个 JSON 调 parse（与服务端 llm/sse.ts 同一套规则）。
 */
async function readEventStream(body: ReadableStream<Uint8Array>, onEvent: (event: string, data: unknown) => void): Promise<void> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      // stream:true 是必须的：一个汉字可能被切在两个 chunk 边界上。
      buffer += decoder.decode(value, { stream: true });
      let boundary = buffer.indexOf('\n\n');
      while (boundary >= 0) {
        const block = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        let event = 'message';
        const data: string[] = [];
        for (const line of block.split('\n')) {
          const clean = line.endsWith('\r') ? line.slice(0, -1) : line;
          if (!clean || clean.startsWith(':')) continue;
          const colon = clean.indexOf(':');
          const field = colon < 0 ? clean : clean.slice(0, colon);
          const value = colon < 0 ? '' : clean.slice(colon + 1).replace(/^ /, '');
          if (field === 'event') event = value;
          else if (field === 'data') data.push(value);
        }
        if (data.length) {
          try { onEvent(event, JSON.parse(data.join('\n'))); } catch { /* 坏掉的一条不该毁掉整段回答 */ }
        }
        boundary = buffer.indexOf('\n\n');
      }
    }
  } finally { reader.releaseLock(); }
}

export type SessionLarkBindingKind = 'handover' | 'lark-group' | 'lark-p2p';

export interface SessionLarkBinding {
  kind: SessionLarkBindingKind;
  appId: string;
  botName: string;
  chatId: string;
  chatType: 'group' | 'p2p';
  name: string;
  url?: string;
  turnSync?: LarkTurnSyncConfig;
  effectiveTurnSync: LarkTurnSyncConfig;
}

export interface SessionHandoverResponse {
  handover: { appId: string; botName: string; chatId: string; name: string; url: string; turnSync?: LarkTurnSyncConfig; effectiveTurnSync?: LarkTurnSyncConfig } | null;
  larkBinding?: SessionLarkBinding | null;
  kitten?: HandoverKitten | null;
}

export type NotificationEventKind = 'completed' | 'failed' | 'waiting_approval' | 'notify';
export type NotificationRuleEventKind = 'completed' | 'failed' | 'waiting_approval';
export type ScheduledNotifyMode = 'all' | 'failed_only' | 'off';
export type LarkNotifyTargetMode = 'auto_handover_then_fallback' | 'direct_user' | 'chat';
export type WebhookPreset = 'generic' | 'lark_webhook' | 'dingtalk' | 'wecom' | 'bark' | 'ntfy' | 'slack' | 'discord';

export interface NotificationWebhookHeader {
  key: string;
  value: string;
  masked?: boolean;
}

export interface NotificationWebhookConfig {
  id: string;
  name: string;
  enabled: boolean;
  preset: WebhookPreset;
  url: string;
  headers: NotificationWebhookHeader[];
  hasSecret?: boolean;
  /** 仅编辑/保存时填写：未改动时可传 '__AGENTDOCK_KEEP_SECRET__' 保留后端密文；空串表示清除。 */
  secret?: string;
  timeoutSec: number;
  events?: NotificationRuleEventKind[];
}

export interface NotificationServerConfig {
  enabled: boolean;
  events: {
    completed: boolean;
    failed: boolean;
    waitingApproval: boolean;
  };
  antiSpam: {
    minDurationSec: number;
    coalesceWindowMs: number;
    remoteOnlyWhenAway: boolean;
    awayAfterSec: number;
  };
  scopes: {
    normalSessions: boolean;
    assistantSubtasks: boolean;
    scheduledSessions: ScheduledNotifyMode;
  };
  lark: {
    enabled: boolean;
    appId?: string;
    mode: LarkNotifyTargetMode;
    fallbackReceiveId?: string;
    fallbackReceiveIdType: 'open_id' | 'chat_id';
    skipOriginalLarkChat: boolean;
    includeSummary: boolean;
  };
  webhooks: NotificationWebhookConfig[];
  commandHook: {
    enabled: boolean;
    command: string;
    timeoutSec: number;
    trustConfirmed: boolean;
  };
}

export interface NotificationChannelDeliveryStatus {
  ok: boolean;
  at: string;
  durationMs: number;
  statusCode?: number;
  detail?: string;
  error?: string;
}

export interface NotificationConfigState {
  configured: boolean;
  config: NotificationServerConfig;
  lastDelivery: Record<string, NotificationChannelDeliveryStatus>;
}

export interface NotificationTestResult {
  channel: string;
  ok: boolean;
  durationMs: number;
  statusCode?: number;
  detail?: string;
  error?: string;
  consoleUrl?: string;
}

export interface NotificationStreamPayload {
  id: string;
  kind: NotificationEventKind;
  sessionId: string;
  taskId?: string;
  agentId: string;
  sessionTitle: string;
  sessionSource?: string;
  sessionSourceId?: string;
  durationMs?: number;
  summary: string;
  error?: string;
  urgent?: boolean;
  ask?: boolean;
  batchCount?: number;
  sessionUrl?: string;
  timestamp: string;
}

export interface UsageTotals {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  thoughtTokens: number;
  totalTokens: number;
  totalInputTokens?: number;
  cacheHitRate?: number | null;
  costUsd: number;
  turnCount: number;
  sessionCount: number;
  totalGenerationMs: number;
  totalDurationMs: number;
  avgTps: number | null;
  lastTps?: number | null;
}

export interface UsageDailyPoint {
  date: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  thoughtTokens: number;
  totalTokens: number;
  totalInputTokens?: number;
  cacheHitRate?: number | null;
  costUsd: number;
  turnCount: number;
  avgTps: number | null;
}

export interface UsageSummary {
  from?: string;
  to?: string;
  totals: UsageTotals;
  daily: UsageDailyPoint[];
}

export type UsageBreakdownGroup = 'project' | 'agent' | 'session' | 'model';

export interface UsageBreakdownItem {
  key: string;
  label: string;
  sublabel?: string;
  agentId?: string;
  cwd?: string;
  sessionId?: string;
  model?: string;
  lastActiveAt?: string;
  totals: UsageTotals;
}

export interface UsageBreakdown {
  groupBy: UsageBreakdownGroup;
  from?: string;
  to?: string;
  items: UsageBreakdownItem[];
}

export interface SessionUsageTurn {
  id: string;
  taskId?: string | null;
  model?: string | null;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  thoughtTokens: number;
  totalTokens: number;
  totalInputTokens?: number;
  cacheHitRate?: number | null;
  costUsd?: number | null;
  durationMs?: number | null;
  generationMs?: number | null;
  ttftMs?: number | null;
  tps: number | null;
  createdAt: string;
}

export interface SessionUsageDetail {
  sessionId: string;
  agentId?: string;
  cwd?: string;
  model?: string | null;
  totals: UsageTotals;
  turns: SessionUsageTurn[];
}

export interface UsageQueryParams {
  from?: string;
  to?: string;
  agentId?: string;
  project?: string;
  sessionId?: string;
  model?: string;
  limit?: number;
}

const buildUsageQuery = (params?: UsageQueryParams, extra?: Record<string, string | undefined>) => {
  const qs = new URLSearchParams();
  if (params?.from) qs.set('from', params.from);
  if (params?.to) qs.set('to', params.to);
  if (params?.agentId) qs.set('agentId', params.agentId);
  if (params?.project) qs.set('project', params.project);
  if (params?.sessionId) qs.set('sessionId', params.sessionId);
  if (params?.model) qs.set('model', params.model);
  if (params?.limit) qs.set('limit', String(params.limit));
  if (extra) {
    for (const [k, v] of Object.entries(extra)) {
      if (v) qs.set(k, v);
    }
  }
  const s = qs.toString();
  return s ? `?${s}` : '';
};

const agentModelsUrl = (id: string, model?: string, refresh = false, sshHost?: string, engine?: ExecutionEngineId, nodeId?: string) => {
  const query = new URLSearchParams();
  if (model) query.set('model', model);
  if (refresh) query.set('refresh', '1');
  if (sshHost) query.set('sshHost', sshHost);
  if (engine) query.set('engine', engine);
  const suffix = query.toString();
  return `${buildNodeProxyPrefix(nodeId)}/api/agents/${encodeURIComponent(id)}/models${suffix ? `?${suffix}` : ''}`;
};
const buildQuotaQuery = (params: UsageQuotaParams) => {
  const qs = new URLSearchParams();
  qs.set('agentId', params.agentId);
  if (params.model) qs.set('model', params.model);
  if (params.sessionId) qs.set('sessionId', params.sessionId);
  if (params.source && params.source !== 'auto') qs.set('source', params.source);
  if (params.refresh) qs.set('refresh', '1');
  return `?${qs.toString()}`;
};
export interface RescanAgentConflict {
  id: string;
  builtinName: string;
  existingName: string;
  reason: string;
}

export interface RescanAgentsResult {
  agents: Agent[];
  added: Agent[];
  updated: Agent[];
  conflicts: RescanAgentConflict[];
}

/** 记录不支持 `compact=timeline` / `turns-index` 的旧版远端 Spoke 作用域，自动降级到 `compact=thinking`。 */
const legacyCompactTimelineScopes = new Set<string>();

function resolveTimelineApiScope(sessionId: string): string {
  const url = buildSessionApiUrl(sessionId, '/events');
  const remoteMatch = url.match(/^(\/api\/nodes\/[^/]+)\//);
  return remoteMatch ? remoteMatch[1]! : 'local';
}

function wrapLegacyEventsAsTimelinePage(events: DockEvent[]): TimelineEventsPage {
  return {
    events,
    hasMore: false,
    hasMoreBefore: false,
    hasMoreAfter: false,
    oldestSequence: events[0]?.sequence ?? null,
    newestSequence: events[events.length - 1]?.sequence ?? null,
    totalEvents: events.length,
    totalTurns: 0
  };
}

/** 仅供单测重置旧远端 Spoke 兼容降级状态。 */
export function resetLegacyTimelineCompatibilityState(): void {
  legacyCompactTimelineScopes.clear();
}

export const api = {
  codexUsage: (refresh = false) => json<CodexUsage>(`/api/codex/usage${refresh ? '?refresh=1' : ''}`, undefined, true),
  claudeUsage: (refresh = false) => json<AgentUsage>(`/api/claude/usage${refresh ? '?refresh=1' : ''}`, undefined, true),
  cursorUsage: (refresh = false) => json<AgentUsage>(`/api/cursor/usage${refresh ? '?refresh=1' : ''}`, undefined, true),
  antigravityUsage: (refresh = false) => json<AgentUsage>(`/api/antigravity/usage${refresh ? '?refresh=1' : ''}`, undefined, true),
  agentQuota: (params: UsageQuotaParams) => json<AgentUsage>(`/api/usage/quota${buildQuotaQuery(params)}`, undefined, true),
  usageSummary: (params?: UsageQueryParams) => json<UsageSummary>(`/api/usage/summary${buildUsageQuery(params)}`, undefined, true),
  usageBreakdown: (groupBy: UsageBreakdownGroup, params?: UsageQueryParams) => json<UsageBreakdown>(`/api/usage/breakdown${buildUsageQuery(params, { groupBy })}`, undefined, true),
  sessionUsage: (sessionId: string) => json<SessionUsageDetail>(buildSessionApiUrl(sessionId, '/usage'), undefined, true),
  agents: (includeDisabled = false) => json<Agent[]>(`/api/agents${includeDisabled ? '?includeDisabled=1' : ''}`),
  agentsForNode: (nodeId?: string, includeDisabled = false) => json<Agent[]>(buildNodeApiUrl(`/api/agents${includeDisabled ? '?includeDisabled=1' : ''}`, nodeId), undefined, true),
  projectsForNode: (nodeId?: string) => json<Project[]>(buildNodeApiUrl('/api/projects', nodeId), undefined, true),
  systemCapabilitiesForNode: (nodeId?: string) => json<{
    platform: string;
    directoryPicker: boolean;
    filePicker: boolean;
    workingDirectory: string;
    homeDirectory: string;
    accessKind?: 'master' | 'session';
    paperReading?: boolean;
  }>(buildNodeApiUrl('/api/system/capabilities', nodeId), undefined, true),
  rescanAgents: () => json<RescanAgentsResult>('/api/agents/rescan', { method: 'POST' }, true),
  createAgent: (body: unknown) => json<Agent>('/api/agents', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
  updateAgent: (id: string, body: unknown) => json<Agent>(`/api/agents/${encodeURIComponent(id)}`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
  addAgentExtraModel: (id: string, model: string) => json<Agent>(`/api/agents/${encodeURIComponent(id)}/extra-models`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model }) }),
  deleteAgent: (id: string) => json<{ disabled: boolean }>(`/api/agents/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  /** 启用/停用。不能走 updateAgent——那条接口有意忽略 disabled，停用了就启不回来。 */
  setAgentDisabled: (id: string, disabled: boolean) => json<Agent>(`/api/agents/${encodeURIComponent(id)}/disabled`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ disabled }) }),
  externalSessions: (agentId: string, options: { cursor?: string; cwd?: string; sshHost?: string } = {}) => { const query = new URLSearchParams(); if (options.cursor) query.set('cursor', options.cursor); if (options.cwd) query.set('cwd', options.cwd); if (options.sshHost) query.set('sshHost', options.sshHost); const suffix = query.size ? `?${query.toString()}` : ''; return json<ExternalSessionsResult>(`/api/agents/${encodeURIComponent(agentId)}/external-sessions${suffix}`, { timeoutMs: 45_000 }); },
  sshHosts: () => json<SshHostsResult>('/api/ssh/hosts'),
  probeSshHost: (host: string) => json<SshProbeResult>('/api/ssh/probe', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ host }), timeoutMs: 45_000 }),
  llm: () => json<LlmEndpointState>('/api/llm'),
  /** apiKey 留空表示沿用已存的那把——只改模型名时不必重新粘贴密钥。 */
  saveLlm: (body: { format: LlmFormat; baseUrl: string; model: string; apiKey?: string; auth?: LlmAuthType; systemPrompt?: string; maxTokens?: number; timeoutMs?: number }) => json<LlmEndpointState>('/api/llm', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
  clearLlm: () => json<LlmEndpointState>('/api/llm', { method: 'DELETE' }),
  /** 全站统一的结构化 AI 文本辅助接口（写/优化 Prompt、润色消息、自动标题、生成正则、优化描述）。 */
  assistLlm: (body: LlmAssistInput, options: { signal?: AbortSignal } = {}) => json<LlmAssistResult>('/api/llm/assist', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), ...(options.signal ? { signal: options.signal } : {}) }, true),
  /** 平台功能的一次性补全；prompt 由功能自己构造。 */
  completeLlm: (prompt: string, timeoutMs?: number, options: { signal?: AbortSignal } = {}) => json<LlmRunResult>('/api/llm/complete', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ prompt, ...(timeoutMs ? { timeoutMs } : {}) }), ...(options.signal ? { signal: options.signal } : {}) }, true),
  detectLlm: () => json<{ candidates: DetectedLlmEndpoint[] }>('/api/llm/detect', undefined, true),
  /** 应用探测到的端点；密钥不经过浏览器。 */
  applyDetectedLlm: (id: string) => json<LlmEndpointState>('/api/llm/detect/apply', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id }) }, true),
  testLlm: (prompt?: string) => json<LlmRunResult>('/api/llm/test', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(prompt ? { prompt } : {}) }),
  /**
   * 流式试跑。不能用 EventSource（它只支持 GET，而这里要带 prompt），用 fetch + 手动读流。
   * 帧格式与服务端的会话流一致：event: delta / done / failed。返回一个中止函数。
   */
  testLlmStream: (handlers: { onDelta(text: string): void; onDone(result: LlmRunResult): void; onFailed(error: { code: string; message: string }): void }, prompt?: string) => {
    const controller = new AbortController();
    void (async () => {
      try {
        const response = await fetch('/api/llm/test/stream', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(prompt ? { prompt } : {}),
          signal: controller.signal
        });
        if (!response.ok || !response.body) {
          // 走到这里说明连流都没开起来（访问门拒绝、路由不存在），按失败处理。
          const data = await response.json().catch(() => ({}));
          handlers.onFailed({ code: data.error?.code ?? 'LLM_STREAM_FAILED', message: data.error?.message ?? response.statusText });
          return;
        }
        await readEventStream(response.body, (event, data) => {
          if (event === 'delta') handlers.onDelta(String((data as { text?: string })?.text ?? ''));
          else if (event === 'done') handlers.onDone(data as LlmRunResult);
          else if (event === 'failed') handlers.onFailed(data as { code: string; message: string });
        });
      } catch (error) {
        // 用户主动中止不算失败。
        if (!controller.signal.aborted) handlers.onFailed({ code: 'LLM_STREAM_FAILED', message: error instanceof Error ? error.message : String(error) });
      }
    })();
    return () => controller.abort();
  },
  agentModels: (id: string, model?: string, refresh = false, sshHost?: string, engine?: ExecutionEngineId, nodeId?: string) => json<AgentModelsResult>(agentModelsUrl(id, model, refresh, sshHost, engine, nodeId), { timeoutMs: 45_000 }, isRemoteNodeId(nodeId)),
  sessions: () => jsonWithEtag<Session[]>('/api/sessions?view=summary'),
  session: (id: string) => json<Session>(buildSessionApiUrl(id, '')),
  projects: () => json<Project[]>('/api/projects'),
  importProject: (path: string, meta?: { name?: string | null; description?: string | null; defaultAgentId?: string | null; autoSummarize?: boolean }, nodeId?: string) => json<RegisterProjectResult>(buildNodeApiUrl('/api/projects', nodeId), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ path, ...meta }) }, isRemoteNodeId(nodeId)),
  updateProjectMeta: (cwd: string, patch: { name?: string | null; description?: string | null; defaultAgentId?: string | null; autoSummarize?: boolean }, nodeId?: string) => json<Project>(buildNodeApiUrl('/api/projects/meta', nodeId), { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ cwd, ...patch }) }, isRemoteNodeId(nodeId)),
  projectSummary: (cwd: string, nodeId?: string) => json<ProjectSummaryBoardResponse>(buildNodeApiUrl(`/api/projects/summary?cwd=${encodeURIComponent(cwd)}`, nodeId), undefined, isRemoteNodeId(nodeId)),
  refreshProjectSummary: (cwd: string, options?: { force?: boolean; mode?: 'auto' | 'llm' | 'acp' | 'heuristic'; agentId?: string; model?: string; reasoningEffort?: string; saveAsDefault?: boolean }, nodeId?: string) => json<ProjectSummaryBoardResponse>(buildNodeApiUrl('/api/projects/summary/refresh', nodeId), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ cwd, ...options }), timeoutMs: 120_000 }, isRemoteNodeId(nodeId)),
  saveProjectSummaryPref: (body: { cwd: string; agentId?: string; model?: string; reasoningEffort?: string; scope?: 'project' | 'global' }, nodeId?: string) => json<{ summaryPref: { agentId?: string; model?: string; reasoningEffort?: string } }>(buildNodeApiUrl('/api/projects/summary/prefs', nodeId), { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }, isRemoteNodeId(nodeId)),
  listDirs: (path?: string, hidden = false, nodeId?: string) => {
    const qs = new URLSearchParams();
    if (path) qs.set('path', path);
    if (hidden) qs.set('hidden', '1');
    const query = qs.toString();
    // quietDenied=true：敏感目录拦截或远端节点离线/受限会返回 403，应在目录选择器内联展示错误，不能把整页打成「访问被拒」。
    return json<FsDirsResponse>(buildNodeApiUrl(`/api/fs/dirs${query ? `?${query}` : ''}`, nodeId), undefined, true);
  },
  setProjectPinned: (cwd: string, pinned: boolean, nodeId?: string) => json<Project>(buildNodeApiUrl('/api/projects/pin', nodeId), { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ cwd, pinned }) }, isRemoteNodeId(nodeId)),
  removeProject: (cwd: string, archiveSessions = false, nodeId?: string) => json<RemoveProjectResult>(buildNodeApiUrl('/api/projects', nodeId), { method: 'DELETE', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ cwd, archiveSessions }) }, isRemoteNodeId(nodeId)),
  setSessionPinned: (id: string, pinned: boolean) => json<Session>(buildSessionApiUrl(id, '/pin'), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ pinned }) }),
  events: (id: string, after?: number, signal?: AbortSignal) => json<DockEvent[]>(
    buildSessionApiUrl(id, `/events?compact=thinking${after ? `&after=${after}` : ''}`),
    signal ? { signal } : undefined
  ),
  /** 主时间线紧凑增量拉取（合并 thinking 与连续 assistant text，省略 raw；旧版远端 Spoke 不识 compact=timeline 时自动降级回 compact=thinking）。 */
  eventsTimeline: async (id: string, after?: number, signal?: AbortSignal): Promise<DockEvent[]> => {
    const scope = resolveTimelineApiScope(id);
    if (legacyCompactTimelineScopes.has(scope)) {
      return api.events(id, after, signal);
    }
    const result = await json<DockEvent[]>(
      buildSessionApiUrl(id, `/events?compact=timeline${after ? `&after=${after}` : ''}`),
      signal ? { signal } : undefined
    );
    // 旧版服务端遇到未知 compact=timeline 会落入原始事件流（带 raw 信封），命中即记录并让后续请求改走 compact=thinking。
    if (Array.isArray(result) && result.some(event => event.raw !== undefined)) {
      legacyCompactTimelineScopes.add(scope);
    }
    return result;
  },
  /** 主时间线尾部分页 / 双向翻页 / 居中跳窗拉取（向下兼容旧版远端节点：若返回裸数组或不支持分页/compact=timeline 时自动降级到 compact=thinking）。 */
  eventsTimelinePage: async (id: string, options: TimelinePageQuery = {}, signal?: AbortSignal): Promise<TimelineEventsPage> => {
    const scope = resolveTimelineApiScope(id);
    if (legacyCompactTimelineScopes.has(scope)) {
      const legacyEvents = await api.events(id, undefined, signal);
      return wrapLegacyEventsAsTimelinePage(legacyEvents);
    }
    const query = new URLSearchParams({ compact: 'timeline' });
    if (options.aroundTurn !== undefined) {
      query.set('aroundTurn', options.aroundTurn);
      if (options.radiusTurns !== undefined) query.set('radiusTurns', String(options.radiusTurns));
    } else if (options.aroundSeq !== undefined) {
      query.set('aroundSeq', String(options.aroundSeq));
      if (options.radiusTurns !== undefined) query.set('radiusTurns', String(options.radiusTurns));
    } else {
      query.set('tailTurns', String(options.tailTurns ?? 30));
      if (options.before !== undefined) query.set('before', String(options.before));
      if (options.after !== undefined) query.set('after', String(options.after));
    }
    let response: TimelineEventsPage | DockEvent[];
    try {
      response = await json<TimelineEventsPage | DockEvent[]>(
        buildSessionApiUrl(id, `/events?${query}`),
        signal ? { signal } : undefined
      );
    } catch (error) {
      const err = error as { status?: number; code?: string } | null;
      const isUnsupportedEndpoint = err?.status === 405 || err?.status === 501;
      if (isUnsupportedEndpoint) {
        legacyCompactTimelineScopes.add(scope);
        const legacyEvents = await api.events(id, undefined, signal);
        return wrapLegacyEventsAsTimelinePage(legacyEvents);
      }
      throw error;
    }
    if (Array.isArray(response)) {
      // 旧版 Spoke 不识 compact=timeline & tailTurns，退回全量原始数组；标记该节点以便后续增量拉取降级到 compact=thinking。
      legacyCompactTimelineScopes.add(scope);
      return wrapLegacyEventsAsTimelinePage(response);
    }
    const hasMoreBefore = typeof response.hasMoreBefore === 'boolean' ? response.hasMoreBefore : Boolean(response.hasMore);
    const hasMoreAfter = typeof response.hasMoreAfter === 'boolean' ? response.hasMoreAfter : false;
    const newestSequence = response.newestSequence !== undefined
      ? response.newestSequence
      : (response.events[response.events.length - 1]?.sequence ?? null);
    return {
      ...response,
      hasMore: hasMoreBefore,
      hasMoreBefore,
      hasMoreAfter,
      newestSequence
    };
  },
  /** 全量轻量轮次索引（旧版服务端无该接口返回 404/405/501 时静默返回 null，并标记降级回 v1 + compact=thinking）。 */
  turnsIndex: async (id: string, signal?: AbortSignal): Promise<SessionTurnsIndex | null> => {
    const scope = resolveTimelineApiScope(id);
    if (legacyCompactTimelineScopes.has(scope)) return null;
    try {
      const response = await json<SessionTurnsIndex>(
        buildSessionApiUrl(id, '/turns-index'),
        signal ? { signal } : undefined
      );
      if (!response || !Array.isArray(response.turns)) return null;
      return response;
    } catch (error) {
      const err = error as { status?: number; code?: string } | null;
      if (err?.status === 404 || err?.status === 405 || err?.status === 501) {
        // 区分旧版无路由的 404 与新版「会话不存在」404，避免把新节点误标成旧节点。
        if (err.code !== 'SESSION_NOT_FOUND') {
          legacyCompactTimelineScopes.add(scope);
        }
        return null;
      }
      throw error;
    }
  },
  /** 批量按需轮次预览摘要（hover 懒拉目标及相邻预览，单次上限 16；旧版服务端 404/405/501 返回空数组）。 */
  turnsPreview: async (id: string, turnIds: readonly string[], signal?: AbortSignal): Promise<SessionTurnPreview[]> => {
    if (!turnIds.length) return [];
    const query = new URLSearchParams({ turnIds: turnIds.slice(0, 16).join(',') });
    try {
      const response = await json<{ previews?: SessionTurnPreview[] }>(
        buildSessionApiUrl(id, `/turns-preview?${query}`),
        signal ? { signal } : undefined
      );
      return Array.isArray(response?.previews) ? response.previews : [];
    } catch (error) {
      const status = (error as { status?: number } | null)?.status;
      if (status === 404 || status === 405 || status === 501) return [];
      throw error;
    }
  },
  rawEvents: (id: string, before?: number) => json<DockEvent[]>(buildSessionApiUrl(id, `/events?limit=200${before ? `&before=${before}` : ''}`)),
  tasks: (id: string) => jsonWithEtag<Task[]>(buildSessionApiUrl(id, '/tasks')),
  sessionRecord: (id: string) => json<SessionRecord>(buildSessionApiUrl(id, '/record')),
  /** 轮次锚点图：只回边界与过程条数，不回事件体。面板整个生命周期只请求一次。 */
  sessionTurns: (id: string) => json<{ turns: TurnRange[] }>(buildSessionApiUrl(id, '/turns')),
  /** 单轮事件体（已合并分片）。带上 after/before 可以免掉服务端那一次锚点扫描。 */
  turnEvents: (id: string, taskId: string, range: { after: number; before?: number; limit?: number }) => {
    const query = new URLSearchParams({ after: String(range.after) });
    if (range.before !== undefined) query.set('before', String(range.before));
    if (range.limit !== undefined) query.set('limit', String(range.limit));
    return json<TurnEventsPage>(buildSessionApiUrl(id, `/turns/${encodeURIComponent(taskId)}/events?${query}`));
  },
  /** 下载执行 Trace（默认全量脱敏，支持按需选择规则或导出原文；仅本地下载，绝不自动上传或发送）。 */
  downloadSessionTrace: async (input: {
    sessionId: string;
    scope?: 'session' | 'task';
    taskId?: string;
    format: 'md' | 'json';
    lang: 'zh' | 'en';
    redact?: boolean;
    redactRules?: readonly ('tokens' | 'headers' | 'urls' | 'fields')[];
  }): Promise<{ blob: Blob; filename: string; schemaVersion?: string; redacted: boolean }> => {
    const scope = input.scope ?? 'session';
    const params = new URLSearchParams({
      scope,
      format: input.format,
      lang: input.lang
    });
    if (scope === 'task' && input.taskId) params.set('taskId', input.taskId);
    if (input.redact === false) {
      params.set('redact', 'false');
    } else if (input.redactRules !== undefined) {
      if (input.redactRules.length === 0) {
        params.set('redact', 'false');
      } else if (input.redactRules.length < 4) {
        params.set('redactRules', input.redactRules.join(','));
      }
    }
    const response = await fetch(buildSessionApiUrl(input.sessionId, `/trace/export?${params.toString()}`), {
      credentials: 'same-origin'
    });
    if (!response.ok) {
      let message = `HTTP ${response.status}`;
      try {
        const body = await response.json() as { error?: { message?: string } };
        if (body?.error?.message) message = body.error.message;
      } catch { /* ignore non-JSON error body */ }
      throw new Error(message);
    }
    const disposition = response.headers.get('content-disposition');
    const starMatch = disposition?.match(/filename\*\s*=\s*UTF-8''([^;]+)/i);
    const quotedMatch = disposition?.match(/filename\s*=\s*"([^"]+)"/i);
    const bareMatch = disposition?.match(/filename\s*=\s*([^;\s]+)/i);
    const ext = input.format === 'json' ? 'json' : 'md';
    const rawSuffix = input.redact === false || input.redactRules?.length === 0 ? '-raw' : '';
    const fallbackName = scope === 'task' && input.taskId
      ? `agent-dock-trace-${input.sessionId}-${input.taskId}${rawSuffix}.${ext}`
      : `agent-dock-trace-${input.sessionId}${rawSuffix}.${ext}`;
    let filename = fallbackName;
    if (starMatch?.[1]) {
      try { filename = decodeURIComponent(starMatch[1].trim()) || fallbackName; } catch { /* ignore */ }
    } else if (quotedMatch?.[1]?.trim()) {
      filename = quotedMatch[1].trim();
    } else if (bareMatch?.[1]?.trim()) {
      filename = bareMatch[1].trim();
    }
    const blob = await response.blob();
    const schemaVersion = response.headers.get('x-agentdock-trace-schema') ?? undefined;
    const redactedHeader = response.headers.get('x-agentdock-trace-redacted');
    const redacted = redactedHeader !== null
      ? redactedHeader !== 'false'
      : input.redact !== false && (input.redactRules === undefined || input.redactRules.length > 0);
    return { blob, filename, ...(schemaVersion ? { schemaVersion } : {}), redacted };
  },
  // quietDenied：会话 token 没有升级权限，查不到就不显示入口，不能把整页打成「访问被拒」。
  selfUpdateStatus: (refresh = false) => json<SelfUpdateStatus>(`/api/system/update${refresh ? '?refresh=1' : ''}`, undefined, true),
  startSelfUpdate: () => json<SelfUpdateStatus>('/api/system/update', { method: 'POST' }),
  saveAutoUpdatePolicy: (patch: AutoUpdatePolicyInput) => json<SelfUpdateStatus>('/api/system/update/policy', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(patch)
  }),
  /** 扫码链接（控制台级）。quietDenied：普通会话令牌没有生成新令牌的权限，不能把整页打成「访问被拒」。 */
  shareLink: (sessionId?: string) => json<ShareLinkResult>(`/api/system/share-link${sessionId ? `?sessionId=${encodeURIComponent(sessionId)}` : ''}`, undefined, true),
  saveShareSettings: (publicUrl: string) => json<ShareSettings>('/api/system/share-settings', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ publicUrl }) }),
  create: async (body: any, nodeTarget?: { nodeId?: string; nodeName?: string }): Promise<Session & { initialTask?: Task }> => {
    const targetNodeId = nodeTarget?.nodeId;
    const created = await json<Session & { initialTask?: Task }>(buildNodeApiUrl('/api/sessions', targetNodeId), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body)
    });
    if (isRemoteNodeId(targetNodeId)) {
      const nodeName = nodeTarget?.nodeName || targetNodeId;
      registerSessionNode(created.id, { nodeId: targetNodeId, nodeName, nodeStatus: 'online', stale: false });
      return { ...created, nodeId: targetNodeId, nodeName, nodeStale: false, nodeOffline: false };
    }
    return created;
  },
  importSession: (body: { agentId: string; externalSessionId: string; cwd?: string; mode?: 'full' | 'session'; model?: string; reasoningEffort?: string; sshHost?: string }) => json<Session>('/api/sessions/import', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
  /**
   * clientMessageId 由「一次用户提交」生成，不在重试时换新：网络层把 POST 原样重放时
   * 服务端凭它认出是同一轮，返回同一个 task，而不是再跑一轮。
   */
  send: (id: string, prompt: string, mode: 'queue' | 'interrupt' = 'queue', origin?: string, clientMessageId?: string) => json<{ accepted: true; task: Task }>(buildSessionApiUrl(id, '/send'), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ prompt, mode, ...(origin ? { origin } : {}), ...(clientMessageId ? { clientMessageId } : {}) }) }),
  setSessionModel: (id: string, model: string) => json<Session & { discoveredModels?: AgentModelsResult; sessionRebuilt?: boolean }>(buildSessionApiUrl(id, '/config'), { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model }) }),
  setSessionReasoningEffort: (id: string, reasoningEffort: string) => json<Session & { discoveredModels?: AgentModelsResult }>(buildSessionApiUrl(id, '/config'), { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ reasoningEffort }) }),
  // 传 null 表示恢复跟随全局默认；纯元数据极速切换，不触发 CLI 冷启动。
  setSessionAskUserQuestionEnabled: (id: string, askUserQuestionEnabled: boolean | null) => json<Session>(buildSessionApiUrl(id, '/config'), { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ askUserQuestionEnabled }) }),
  setSessionOutputPlugins: (id: string, outputPlugins: Record<string, boolean | null>) => json<Session>(buildSessionApiUrl(id, '/config'), { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ outputPlugins }) }),
  setSessionOrchestrator: (id: string, body: { orchestratorMode?: SessionOrchestratorMode | null; orchestratorMaxDepth?: number | null }) => json<Session>(buildSessionApiUrl(id, '/config'), { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
  // 传 null / 空串表示「恢复自动命名」，由服务端回落到 Agent 名或首条 prompt 摘要。
  setSessionTitle: (id: string, title: string | null) => json<Session>(buildSessionApiUrl(id, '/title'), { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ title }) }),
  cancelQueued: (id: string, taskId: string) => json<Task>(buildSessionApiUrl(id, `/queue/${encodeURIComponent(taskId)}`), { method: 'DELETE' }),
  updateQueued: (id: string, taskId: string, prompt: string) => json<Task>(buildSessionApiUrl(id, `/queue/${encodeURIComponent(taskId)}`), { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ prompt }) }),
  steerQueued: (id: string, taskId: string, options?: { mode?: 'interrupt' | 'mid-turn'; fallbackToInterrupt?: boolean }) =>
    json<Task & { steerOutcome?: string }>(
      buildSessionApiUrl(id, `/queue/${encodeURIComponent(taskId)}/steer`),
      options ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(options) } : { method: 'POST' }
    ),
  larkConfig: () => json<LarkConfig>('/api/lark/config'),
  larkConfigForNode: (nodeId?: string) => json<LarkConfig>(buildNodeApiUrl('/api/lark/config', nodeId), undefined, isRemoteNodeId(nodeId)),
  ackLarkGroupToolsMigrationNotice: (id: string) => json<{ ok: boolean }>('/api/lark/config/group-tools-migration-notice/ack', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id }) }),
  inspectLarkBot: (body: { originalAppId?: string; appId: string; authMode?: LarkAuthMode; appSecret?: string; clientAssertion?: LarkClientAssertionConfigInput | null; domain?: string | null; oauthBaseUrl?: string | null }) => json<{ appName: string; openId: string; avatarUrl?: string; activateStatus?: number }>('/api/lark/bot/inspect', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
  syncLarkBotProfile: (appId: string) => json<{ botInfo: { appName: string; openId: string; avatarUrl?: string; activateStatus?: number }; config: LarkConfig }>('/api/lark/bot/sync', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ appId }) }),
  saveLarkConfig: (body: { stage: 'lark' | 'agent'; originalAppId?: string; appId?: string; authMode?: LarkAuthMode; appSecret?: string; clearAppSecret?: boolean; clientAssertion?: LarkClientAssertionConfigInput | null; domain?: string | null; oauthBaseUrl?: string | null; workspace?: string; projectRootDir?: string; projectOwnerOpenId?: string; webBaseUrl?: string; defaultAgentId?: string; defaultModel?: string; defaultReasoningEffort?: string; preInjectPrompt?: string; listening?: boolean; groupToolsEnabled?: boolean; groupToolsAllowSend?: boolean; groupSessionScope?: LarkGroupSessionScope; groupMainReplyMode?: LarkGroupMainReplyMode; sessionRoute?: LarkSessionRoute; mainRouteFallback?: LarkMainRouteFallback; pushIntervalMs?: number; traceLimit?: number | null; quietReply?: boolean; soloGroupAutoWake?: boolean; reactionResponseEnabled?: boolean; ackReactionEnabled?: boolean; ackReactionEmoji?: string; reactionConfirmation?: LarkReactionConfirmationConfigInput; reactionTrigger?: LarkBotReactionTriggerConfigInput; showQueuedCard?: boolean; mentionOnProgressCard?: boolean; queuedSteerMode?: LarkQueuedSteerMode; queuedSteerFallbackToInterrupt?: boolean; turnSync?: LarkTurnSyncConfigInput; superagent?: LarkSuperagentConfigInput; allowedUsers?: LarkAllowedUser[]; allowedUserNames?: string[]; allowedEmails?: string[]; allowedBots?: LarkAllowedUser[]; allowedBotNames?: string[]; peerBotsAllowed?: boolean; highRiskAllowedUsers?: LarkAllowedUser[]; highRiskAllowedUserNames?: string[]; highRiskAllowedEmails?: string[]; highRiskPattern?: string; gateEnabled?: boolean; softGateEnabled?: boolean; hardGateEnabled?: boolean; hookTrustConfirmed?: boolean }) => json<LarkConfig>('/api/lark/config', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
  saveLarkBotReactionTrigger: (appId: string, body: LarkBotReactionTriggerConfigInput) => json<{ ok: true; bot?: LarkBotConfig; config: LarkConfig }>(`/api/lark/bots/${encodeURIComponent(appId)}/reaction-trigger`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
  applyLarkReactionTriggerToAll: (body: { sourceAppId?: string; reactionTrigger?: LarkBotReactionTriggerConfigInput; targetAppIds?: string[] }) => json<{ ok: true; updatedAppIds: string[]; appliedConfig: LarkBotReactionTriggerConfig; config: LarkConfig }>('/api/lark/reaction-trigger/apply-all', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
  recoverLarkBotListener: (appId: string, body: { enableListening?: boolean; enableReactionResponse?: boolean; listening?: boolean } = {}) => json<{ ok: true; appId: string; config: LarkConfig; source: LarkAvatarReactionSourceStatus }>(`/api/lark/bots/${encodeURIComponent(appId)}/listener/recover`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
  larkReactionTriggerAudit: (limit = 20) => json<{ entries: LarkReactionTriggerAuditEntry[] }>(`/api/lark/reaction-trigger/audit?limit=${Math.min(100, Math.max(1, Math.floor(limit)))}`, { cache: 'no-store' }),
  deleteLarkConfig: (appId: string) => json<LarkConfig>(`/api/lark/config/${encodeURIComponent(appId)}`, { method: 'DELETE' }),
  larkProjectBindings: (params?: { appId?: string; cwd?: string }, nodeId?: string) => {
    const query = new URLSearchParams();
    if (params?.appId) query.set('appId', params.appId);
    if (params?.cwd) query.set('cwd', params.cwd);
    const qs = query.toString();
    return json<{ bindings: LarkChatProjectBinding[] }>(buildNodeApiUrl(`/api/lark/project-bindings${qs ? `?${qs}` : ''}`, nodeId), undefined, isRemoteNodeId(nodeId));
  },
  bindLarkProject: (body: { appId: string; chatId: string; chatType?: 'group' | 'p2p'; chatName?: string; cwd?: string; projectName?: string; createIfMissing?: boolean; defaultAgentId?: string; syncWebTurns?: boolean; description?: string }, nodeId?: string) =>
    json<{ binding: LarkChatProjectBinding; project: Project; created: boolean; hookNote?: string }>(buildNodeApiUrl('/api/lark/project-bindings', nodeId), { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }, isRemoteNodeId(nodeId)),
  updateLarkProjectSyncWebTurns: (body: { appId: string; chatId: string; syncWebTurns: boolean | null }, nodeId?: string) =>
    json<{ binding: LarkChatProjectBinding }>(buildNodeApiUrl('/api/lark/project-bindings', nodeId), { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }, isRemoteNodeId(nodeId)),
  unbindLarkProject: (appId: string, chatId: string, nodeId?: string) =>
    json<{ removed: boolean }>(buildNodeApiUrl(`/api/lark/project-bindings?appId=${encodeURIComponent(appId)}&chatId=${encodeURIComponent(chatId)}`, nodeId), { method: 'DELETE' }, isRemoteNodeId(nodeId)),
  larkHookStatus: (appId: string) => json<LarkHookStatus>(`/api/lark/hooks/status?appId=${encodeURIComponent(appId)}`),
  installLarkHook: (appId: string, highRiskPattern: string) => json<LarkHookStatus>('/api/lark/hooks/install', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ appId, highRiskPattern }) }),
  larkAvatarStatus: () => json<LarkAvatarStatus>('/api/lark-avatar/status'),
  larkAvatarConfig: () => json<LarkAvatarConfigRecord | null>('/api/lark-avatar/config'),
  larkAvatarChats: () => json<LarkAvatarChatSummary[]>('/api/lark-avatar/chats'),
  // 排障页每 10 秒轮询一次；明确禁用 HTTP 缓存，手动刷新才能拿到新账本。
  larkAvatarReactionDiagnostics: (limit = 10) => json<LarkAvatarReactionDiagnostics>(`/api/lark-avatar/reaction-diagnostics?limit=${Math.min(100, Math.max(1, Math.floor(limit)))}`, { cache: 'no-store' }),
  saveLarkAvatarConfig: (body: { region?: LarkAvatarRegion; triggerPrefix?: string; contextMessages?: number; contextScope?: 'anchor' | 'chat'; replyInTopic?: boolean; replyMode?: 'direct' | 'quote' | 'thread'; replyForwardMode?: LarkAvatarReplyForwardMode; emojiReactions?: boolean; ackReactionEmoji?: string; messageRoute?: 'avatar' | 'main'; reactionTriggerEnabled?: boolean; reactionTriggerEmoji?: string; reactionTriggerEmojis?: string[]; reactionTriggerRoute?: LarkAvatarReactionRoute; reactionTriggerIgnoreBots?: boolean; reactionTriggerBotAppIds?: string[]; reactionTriggerTargetScope?: LarkAvatarReactionTargetScope; reactionTriggerDirected?: boolean; reactionTriggerMultiBotMode?: LarkAvatarReactionMultiBotMode; reactionSessionScope?: LarkAvatarReactionSessionScope; reactionReplyEnabled?: boolean; reactionReplyMode?: 'reply' | 'thread'; replySignature?: string; agentTimeoutSeconds?: number; listening?: boolean; listenChats?: string[]; inboxMaxItems?: number; inboxCleanupWarnThreshold?: number; allowedSenders?: string[]; agentId?: string; model?: string; reasoningEffort?: string; workspace?: string; wakeCommands?: LarkAvatarWakeCommand[] }) => json<LarkAvatarConfigRecord>('/api/lark-avatar/config', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
  startLarkAvatarLogin: (region: LarkAvatarRegion) => json<LarkAvatarLoginSnapshot>('/api/lark-avatar/login/qr', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ region }) }),
  larkAvatarLoginStatus: () => json<LarkAvatarLoginSnapshot>('/api/lark-avatar/login/status'),
  pollLarkAvatarLogin: () => json<LarkAvatarLoginSnapshot>('/api/lark-avatar/login/poll', { method: 'POST' }),
  cancelLarkAvatarLogin: () => json<LarkAvatarLoginSnapshot>('/api/lark-avatar/login', { method: 'DELETE' }),
  importLarkAvatarCookie: (body: { cookie: string; region: LarkAvatarRegion }) => json<{ connected: boolean; account?: LarkAvatarAccount }>('/api/lark-avatar/login/cookie', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
  disconnectLarkAvatar: () => json<{ ok: boolean }>('/api/lark-avatar/disconnect', { method: 'POST' }),
  pollLarkAvatar: () => json<{ created: number; dispatched: number }>('/api/lark-avatar/poll', { method: 'POST' }),
  reconnectLarkAvatar: () => json<LarkAvatarStatus>('/api/lark-avatar/reconnect', { method: 'POST' }),
  setLarkAvatarListening: (enabled: boolean) => json<{ ok: boolean; listening: boolean }>('/api/lark-avatar/listening', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ enabled }) }),
  larkAvatarInbox: (query: { state?: string; tier?: string; limit?: number } = {}) => {
    const search = new URLSearchParams();
    if (query.state) search.set('state', query.state);
    if (query.tier) search.set('tier', query.tier);
    if (query.limit && query.limit > 0) search.set('limit', String(Math.floor(query.limit)));
    return json<LarkAvatarInboxItem[]>(`/api/lark-avatar/inbox?${search}`);
  },
  cleanupLarkAvatarInbox: (body: { keepLatest?: number } = {}) => json<LarkAvatarCleanupResult>('/api/lark-avatar/inbox/cleanup', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
  larkAvatarDrafts: (state?: string) => json<LarkAvatarDraft[]>(`/api/lark-avatar/drafts${state ? `?state=${encodeURIComponent(state)}` : ''}`),
  draftLarkAvatarInboxItem: (id: string, regenerate = false) => json<LarkAvatarDraft>(`/api/lark-avatar/inbox/${encodeURIComponent(id)}/draft`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ regenerate }) }),
  createLarkAvatarDraft: (body: { itemId?: string; target?: string; body?: string; threadKey?: string; replyRootId?: string }) => json<LarkAvatarDraft>('/api/lark-avatar/drafts', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
  updateLarkAvatarDraft: (id: string, body: string) => json<LarkAvatarDraft>(`/api/lark-avatar/drafts/${encodeURIComponent(id)}`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ body }) }),
  sendLarkAvatarDraft: (id: string, body?: string) => json<LarkAvatarDraft>(`/api/lark-avatar/drafts/${encodeURIComponent(id)}/send`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body === undefined ? {} : { body }) }),
  discardLarkAvatarDraft: (id: string) => json<LarkAvatarDraft>(`/api/lark-avatar/drafts/${encodeURIComponent(id)}/discard`, { method: 'POST' }),
  // quietDenied：飞书卡片打开的会话级令牌没有主会话权限，查不到就不显示小猫，不能把整页打成「访问被拒」。
  assistantState: () => jsonWithEtag<AssistantState>('/api/assistant/state?view=slim', undefined, true),
  assistantSetMain: (body: { sessionId?: string; agentId?: string; cwd?: string; model?: string; reasoningEffort?: string; name?: string }) => json<{ session: Session; companion?: AssistantCompanion | null }>('/api/assistant/main', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
  assistantRenameCompanion: (name: string) => json<{ companion: AssistantCompanion }>('/api/assistant/companion', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name }) }),
  assistantCompanionPets: () => json<{ active: AssistantCompanionPet; pets: AssistantCompanionPet[]; brandLogo?: AssistantBrandLogoPet | null }>('/api/assistant/companion/pets'),
  assistantImportCompanionPet: (file: Blob) => json<{ active: AssistantCompanionPet; pet: AssistantCompanionPet; warnings: string[]; brandLogo?: AssistantBrandLogoPet | null }>('/api/assistant/companion/pets', {
    method: 'POST',
    headers: { 'content-type': 'application/zip', 'x-upload-filename': encodeURIComponent((file as File).name || 'pet.zip') },
    body: file
  }),
  assistantActivateCompanionPet: (id: string | null) => json<{ active: AssistantCompanionPet; pets: AssistantCompanionPet[]; brandLogo?: AssistantBrandLogoPet | null }>('/api/assistant/companion/pets/active', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ id })
  }),
  assistantSetBrandLogoPet: (body: { mode?: AssistantBrandLogoMode; id?: string | null }) => json<{ active: AssistantCompanionPet; pets: AssistantCompanionPet[]; brandLogo: AssistantBrandLogoPet }>('/api/assistant/companion/pets/brand-logo', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body)
  }),
  assistantRemoveCompanionPet: (id: string) => json<{ active: AssistantCompanionPet; pets: AssistantCompanionPet[]; brandLogo?: AssistantBrandLogoPet | null; removed: boolean }>(`/api/assistant/companion/pets/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  assistantTask: (id: string) => json<{
    task: AssistantTask;
    reviews?: AssistantReview[];
    supersededByTask?: { id: string; title: string; stageTitle?: string; state: AssistantTaskState; sessionId?: string };
  }>(`/api/assistant/tasks/${encodeURIComponent(id)}`, undefined, true),
  assistantUpdateTask: (id: string, body: { title?: string; stageTitle?: string | null }) => json<{ task: AssistantTask }>(`/api/assistant/tasks/${encodeURIComponent(id)}`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
  assistantClearMain: () => json<{ ok: boolean }>('/api/assistant/main', { method: 'DELETE' }),
  assistantStartTask: (body: { title: string; notes?: string; doneWhen: string[]; expectMinutes?: number; profileId?: string; agentId?: string; cwd?: string; inheritCwd?: boolean; model?: string; reasoningEffort?: string; nodeId?: string; plan?: boolean }) => json<{ task: AssistantTask; warnings?: TaskCwdMismatchWarning[] }>('/api/assistant/tasks', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
  assistantAdoptSession: (body: { sessionId: string; title?: string; notes?: string; doneWhen?: string[]; expectMinutes?: number }) => json<{ task: AssistantTask; session: Session; pendingInteraction?: unknown }>('/api/assistant/tasks/adopt', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
  assistantReleaseTask: (id: string) => json<{ released: true; task: AssistantTask; sessionId: string }>(`/api/assistant/tasks/${encodeURIComponent(id)}/release`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }),
  assistantStartPlanned: (id: string, body?: { profileId?: string; agentId?: string; cwd?: string; inheritCwd?: boolean; model?: string; reasoningEffort?: string; nodeId?: string }) => json<{ task: AssistantTask; warnings?: TaskCwdMismatchWarning[] }>(`/api/assistant/tasks/${encodeURIComponent(id)}/start`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body ?? {}) }),
  assistantRoutingPolicy: (refresh = false) => json<AssistantRoutingPolicyState>(refresh ? '/api/assistant/routing-policy?refresh=1' : '/api/assistant/routing-policy', undefined, true),
  saveAssistantRoutingPolicy: (policy: AssistantRoutingPolicy) => json<AssistantRoutingPolicyState>('/api/assistant/routing-policy', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(policy) }),
  resetAssistantRoutingPolicy: () => json<AssistantRoutingPolicyState>('/api/assistant/routing-policy', { method: 'DELETE' }),
  resetAssistantRoutingBreakers: (filter?: { agentId?: string; model?: string }) => json<{ cleared: number; state: AssistantRoutingPolicyState }>('/api/assistant/routing-policy/breaker/reset', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(filter ?? {}) }),
  assistantCwdPolicy: () => json<AssistantCwdPolicyState>('/api/assistant/cwd-policy', undefined, true),
  saveAssistantCwdPolicy: (policy: AssistantCwdPolicy) => json<AssistantCwdPolicyState>('/api/assistant/cwd-policy', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(policy) }),
  resetAssistantCwdPolicy: () => json<AssistantCwdPolicyState>('/api/assistant/cwd-policy', { method: 'DELETE' }),
  assistantReviewTask: (id: string, body: { verdict: 'accepted' | 'rework' | 'needs_user' | 'cancelled'; checks?: Array<{ criterion: string; met: boolean; evidence?: string }>; note?: string; supersededBy?: TaskSupersession | string; externalRef?: string }) => json<{ task: AssistantTask }>(`/api/assistant/tasks/${encodeURIComponent(id)}/review`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
  assistantCancelTask: (id: string, reason?: string, closure?: { supersededBy?: TaskSupersession | string; externalRef?: string }) => json<{ task: AssistantTask }>(`/api/assistant/tasks/${encodeURIComponent(id)}/cancel`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ reason, ...(closure ?? {}) }) }),
  assistantAddWatch: (body: { name: string; command: string; cwd?: string; every?: string; timeout?: string; mode?: 'once' | 'repeat'; cooldown?: string; expires?: string }) => json<{ watch: AssistantWatch }>('/api/assistant/watches', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
  assistantWatchAction: (id: string, action: 'pause' | 'resume' | 'run') => json<{ watch: AssistantWatch }>(`/api/assistant/watches/${encodeURIComponent(id)}/${action}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }),
  assistantRemoveWatch: (id: string) => json<{ deleted: boolean; id: string }>(`/api/assistant/watches/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  assistantCreateDraft: (body: { channel: 'github_comment' | 'lark_reply'; target: string; body: string; taskId?: string }) => json<{ draft: AssistantDraft }>('/api/assistant/drafts', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
  assistantSendDraft: (id: string) => json<{ draft: AssistantDraft }>(`/api/assistant/drafts/${encodeURIComponent(id)}/send`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }),
  assistantDiscardDraft: (id: string) => json<{ draft: AssistantDraft }>(`/api/assistant/drafts/${encodeURIComponent(id)}/discard`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }),
  assistantNotify: (body: { text: string; ask?: boolean; urgent?: boolean }) => json<{ id: string; sent?: boolean }>('/api/assistant/notify', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
  assistantLifecycle: () => json<AssistantLifecycle>('/api/assistant/lifecycle', undefined, true),
  assistantHandoff: (id: string) => json<{ handoff: HandoffView }>(`/api/assistant/handoff/${encodeURIComponent(id)}`),
  assistantProposeHandoff: (body: { reason?: string; name?: string; agentId?: string; model?: string; reasoningEffort?: string; cwd?: string } = {}) => json<{ handoff: HandoffView }>('/api/assistant/handoff', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
  /** 网页调用不带 from：确认只能由用户本人做，服务端对带 from 的确认一律 403。 */
  assistantConfirmHandoff: (id: string, body: { name?: string; agentId?: string; model?: string; reasoningEffort?: string; cwd?: string } = {}) => json<{ handoff: HandoffView }>(`/api/assistant/handoff/${encodeURIComponent(id)}/confirm`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
  assistantCancelHandoff: (id: string) => json<{ handoff: HandoffView }>(`/api/assistant/handoff/${encodeURIComponent(id)}/cancel`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }),
  assistantResendHandoff: (id: string) => json<{ handoff: HandoffView }>(`/api/assistant/handoff/${encodeURIComponent(id)}/resend`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }),
  assistantRunMaintenance: (body: { reason?: string } = {}) => json<{ run: MaintenanceRun }>('/api/assistant/maintenance/run', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
  assistantSaveLifecycleConfig: (patch: LifecycleConfigPatch) => json<{ config: LifecycleConfig }>('/api/assistant/maintenance/config', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(patch) }),
  assistantNotesArchive: () => json<{ batches: ArchiveBatch[]; tasks: AssistantTask[] }>('/api/assistant/notes/archive', undefined, true),
  assistantArchiveNotes: (body: { taskIds?: string[]; closedBeforeHours?: number; reason?: string }) => json<{ batch: ArchiveBatch | null; archived: number }>('/api/assistant/notes/archive', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
  assistantUnarchiveNotes: (body: { batchId?: string; taskIds?: string[] }) => json<{ restored: string[]; batch?: ArchiveBatch }>('/api/assistant/notes/unarchive', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
  /** 旧版本误归档主会话后的恢复：解除归档并重新启动。 */
  assistantRestoreMain: (sessionId?: string) => json<{ session: Session; restored: boolean }>('/api/assistant/main/restore', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(sessionId ? { sessionId } : {}) }),
  // 登录接口不走 json()：密码错误是普通失败，不能触发全局「访问被拒」事件。
  authStatus: async (): Promise<{ passwordEnabled: boolean }> => {
    const response = await fetch('/api/auth/status');
    if (!response.ok) return { passwordEnabled: false };
    return response.json();
  },
  login: async (password: string): Promise<void> => {
    const response = await fetch('/api/auth/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password }) });
    if (response.ok) return;
    const data = await response.json().catch(() => ({}));
    throw new Error(data.error?.message ?? (typeof document !== 'undefined' && document.documentElement.lang === 'en-US' ? 'Sign in failed' : '登录失败'));
  },
  autostartStatus: () => json<AutostartStatus>('/api/system/autostart', undefined, true),
  setAutostart: (enabled: boolean) => json<AutostartStatus>('/api/system/autostart', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ enabled }) }),
  keepAwakeStatus: () => json<KeepAwakeStatus>('/api/system/keep-awake', undefined, true),
  setKeepAwake: (body: { enabled?: boolean; keepDisplay?: boolean }) => json<KeepAwakeStatus>('/api/system/keep-awake', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
  systemLocale: () => json<LocaleStateSnapshot>('/api/system/locale', undefined, true),
  setSystemLocale: (body: { preference: LocalePreference; locale?: Locale }) =>
    json<LocaleStateSnapshot>('/api/system/locale', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
  sideChatConfig: () => json<SideChatConfigState>('/api/side-chat/config', undefined, true),
  saveSideChatConfig: (body: SideChatConfig) => json<SideChatConfigState>('/api/side-chat/config', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
  resetSideChatConfig: () => json<SideChatConfigState>('/api/side-chat/config', { method: 'DELETE' }),
  outputPlugins: () => json<OutputPluginsCatalogSnapshot>('/api/output-plugins', undefined, true),
  saveOutputPluginsConfig: (plugins: Record<string, boolean>) => json<OutputPluginsCatalogSnapshot>('/api/output-plugins/config', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ plugins }) }),
  reloadOutputPlugins: () => json<OutputPluginsCatalogSnapshot>('/api/output-plugins/reload', { method: 'POST' }),
  sessionOutputPluginInteractions: (sessionId: string) =>
    json<{ items: Array<{ pluginId: string; instanceId: string; payload: unknown }> }>(buildSessionApiUrl(sessionId, '/output-plugins/interactions')),
  interactOutputPlugin: async (
    sessionId: string,
    pluginId: string,
    body: {
      instanceId: string;
      title?: string;
      answers?: AskUserQuestionAnswerItem[];
      skip?: boolean;
      decision?: ConfirmActionDecision;
      decisionLabel?: string;
      risk?: ConfirmActionRisk;
      comment?: string;
      actionValue?: string;
      actionLabel?: string;
      fields?: DeclarativeInteractionField[];
      note?: string;
      mode?: 'queue' | 'interrupt';
      clientMessageId?: string;
    }
  ): Promise<
    | { accepted: true; skipped?: boolean; pluginId: string; instanceId: string; payload: unknown; task?: Task & { queuedAhead?: number } }
    | { alreadySubmitted: true; existing: unknown }
  > => {
    const response = await fetch(buildSessionApiUrl(sessionId, `/output-plugins/${encodeURIComponent(pluginId)}/interact`), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body)
    });
    const data = await response.json().catch(() => ({}));
    if (response.status === 409 && (data?.alreadySubmitted || data?.alreadyAnswered) && data?.existing) {
      return { alreadySubmitted: true, existing: data.existing };
    }
    if (!response.ok) {
      throw new Error(data?.error?.message ?? (typeof document !== 'undefined' && document.documentElement.lang === 'en-US' ? `Failed to submit interaction (HTTP ${response.status})` : `交互提交失败（HTTP ${response.status}）`));
    }
    return data as { accepted: true; skipped?: boolean; pluginId: string; instanceId: string; payload: unknown; task?: Task & { queuedAhead?: number } };
  },
  askUserQuestionConfig: () => json<{ configured: boolean; config: AskUserQuestionConfig }>('/api/ask-user-question/config', undefined, true),
  decisionInbox: (sessionId: string) => json<DecisionInboxSnapshot>(buildSessionApiUrl(sessionId, '/decision-inbox')),
  globalDecisionInbox: () => json<DecisionInboxSnapshot>('/api/copilot-hub/decision-inbox'),
  dismissDecisionCard: (sessionId: string, pluginId: string, instanceId: string, title?: string) =>
    json<{ dismissed: true }>(buildSessionApiUrl(sessionId, `/decision-inbox/${encodeURIComponent(pluginId)}/${encodeURIComponent(instanceId)}/dismiss`), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(title ? { title } : {}) }),
  restoreDecisionCard: (sessionId: string, pluginId: string, instanceId: string) =>
    json<{ restored: true }>(buildSessionApiUrl(sessionId, `/decision-inbox/${encodeURIComponent(pluginId)}/${encodeURIComponent(instanceId)}/restore`), { method: 'POST' }),
  batchInteract: (sessionId: string, body: { items: BatchInteractionItemInput[]; note?: string; mode?: 'queue' | 'interrupt'; clientMessageId?: string }) =>
    json<BatchInteractionResult>(buildSessionApiUrl(sessionId, '/output-plugins/batch-interact'), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
  workstreams: () => json<WorkstreamsSnapshot>('/api/copilot-hub/workstreams'),
  stewardQueryWorkstreams: (filter: StewardWorkstreamFilter = {}) => {
    const params = new URLSearchParams();
    if (filter.status) params.set('status', filter.status);
    if (filter.balls?.length) params.set('balls', filter.balls.join(','));
    if (filter.minInactiveHours !== undefined) params.set('minInactiveHours', String(filter.minInactiveHours));
    if (filter.maxInactiveHours !== undefined) params.set('maxInactiveHours', String(filter.maxInactiveHours));
    if (filter.excludeUnmerged !== undefined) params.set('excludeUnmerged', String(filter.excludeUnmerged));
    if (filter.unmergedOnly !== undefined) params.set('unmergedOnly', String(filter.unmergedOnly));
    if (filter.excludeActive !== undefined) params.set('excludeActive', String(filter.excludeActive));
    if (filter.excludePinned !== undefined) params.set('excludePinned', String(filter.excludePinned));
    if (filter.titleIncludes?.length) params.set('titleIncludes', filter.titleIncludes.join(','));
    if (filter.excludeTitleIncludes?.length) params.set('excludeTitleIncludes', filter.excludeTitleIncludes.join(','));
    if (filter.cwdIncludes?.length) params.set('cwdIncludes', filter.cwdIncludes.join(','));
    if (filter.excludeCwdIncludes?.length) params.set('excludeCwdIncludes', filter.excludeCwdIncludes.join(','));
    if (filter.limit !== undefined) params.set('limit', String(filter.limit));
    if (filter.offset !== undefined) params.set('offset', String(filter.offset));
    const qs = params.toString();
    return json<StewardWorkstreamsQueryResult>(`/api/copilot-hub/workstreams/query${qs ? `?${qs}` : ''}`);
  },
  stewardUpdateConfig: (patch: StewardConfigPatch) => json<WorkstreamsSnapshot>('/api/copilot-hub/steward/config', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(patch) }),
  stewardSync: () => json<WorkstreamsSnapshot>('/api/copilot-hub/steward/sync', { method: 'POST', timeoutMs: 120_000 }),
  stewardStop: () => json<WorkstreamsSnapshot>('/api/copilot-hub/steward/stop', { method: 'POST' }),
  stewardChat: (message: string) => json<WorkstreamsSnapshot>('/api/copilot-hub/steward/chat', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ message }), timeoutMs: 120_000 }),
  stewardRegenerate: () => json<WorkstreamsSnapshot>('/api/copilot-hub/steward/regenerate', { method: 'POST' }),
  stewardSetMode: (mode: StewardTriggerMode) => json<WorkstreamsSnapshot>('/api/copilot-hub/steward/mode', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ mode }) }),
  stewardAddPref: (text: string) => json<WorkstreamsSnapshot>('/api/copilot-hub/steward/prefs', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text }) }),
  stewardDeletePref: (prefId: string) => json<WorkstreamsSnapshot>(`/api/copilot-hub/steward/prefs/${encodeURIComponent(prefId)}`, { method: 'DELETE' }),
  stewardProposeByFilter: (input: StewardProposalByFilterInput) => json<WorkstreamsSnapshot>(
    '/api/copilot-hub/steward/proposals/by-filter',
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(input)
    }
  ),
  stewardApplyProposal: (proposalId: string, input: boolean | StewardApplyProposalInput = false) => {
    const body: StewardApplyProposalInput = typeof input === 'boolean' ? { force: input } : input;
    return json<WorkstreamsSnapshot>(`/api/copilot-hub/steward/proposals/${encodeURIComponent(proposalId)}/apply`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body)
    });
  },
  stewardDismissProposal: (proposalId: string, comment?: string) => json<WorkstreamsSnapshot>(
    `/api/copilot-hub/steward/proposals/${encodeURIComponent(proposalId)}/dismiss`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(comment?.trim() ? { comment: comment.trim() } : {})
    }
  ),
  stewardRestoreProposal: (proposalId: string) => json<WorkstreamsSnapshot>(
    `/api/copilot-hub/steward/proposals/${encodeURIComponent(proposalId)}/restore`,
    { method: 'POST' }
  ),
  stewardToggleLog: (logId: string) => json<WorkstreamsSnapshot>(`/api/copilot-hub/steward/logs/${encodeURIComponent(logId)}/toggle`, { method: 'POST' }),
  updateWorkstream: (wsId: string, patch: { title?: string; pinned?: boolean }) => json<WorkstreamsSnapshot>(`/api/copilot-hub/workstreams/${encodeURIComponent(wsId)}`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify(patch) }),
  closeWorkstream: (wsId: string, force = false) => json<WorkstreamsSnapshot>(`/api/copilot-hub/workstreams/${encodeURIComponent(wsId)}/close`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ force }) }),
  reopenWorkstream: (wsId: string) => json<WorkstreamsSnapshot>(`/api/copilot-hub/workstreams/${encodeURIComponent(wsId)}/reopen`, { method: 'POST' }),
  reworkWorkstream: (wsId: string, body: WorkstreamReworkInput) => json<WorkstreamsSnapshot>(`/api/copilot-hub/workstreams/${encodeURIComponent(wsId)}/rework`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
  saveAskUserQuestionConfig: (body: AskUserQuestionConfig) => json<{ configured: boolean; config: AskUserQuestionConfig }>('/api/ask-user-question/config', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
  answerAskUserQuestion: async (
    sessionId: string,
    body: {
      questionId: string;
      title?: string;
      answers: AskUserQuestionAnswerItem[];
      mode?: 'queue' | 'interrupt';
      clientMessageId?: string;
    }
  ): Promise<
    | { accepted: true; payload: AskUserQuestionAnswerPayload; task: Task & { queuedAhead?: number } }
    | { alreadyAnswered: true; existing: AskUserQuestionAnswerPayload }
  > => {
    const response = await fetch(buildSessionApiUrl(sessionId, '/ask-user-question/answer'), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body)
    });
    const data = await response.json().catch(() => ({}));
    if (response.status === 409 && data?.alreadyAnswered && data?.existing) {
      return { alreadyAnswered: true, existing: data.existing as AskUserQuestionAnswerPayload };
    }
    if (!response.ok) {
      throw new Error(data?.error?.message ?? (typeof document !== 'undefined' && document.documentElement.lang === 'en-US' ? `Failed to submit answer (HTTP ${response.status})` : `提交回答失败（HTTP ${response.status}）`));
    }
    return data as { accepted: true; payload: AskUserQuestionAnswerPayload; task: Task & { queuedAhead?: number } };
  },
  notificationsConfig: () => json<NotificationConfigState>('/api/notifications/config', undefined, true),
  saveNotificationsConfig: (body: NotificationServerConfig) => json<NotificationConfigState>('/api/notifications/config', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
  testNotificationChannel: (body: { channel: 'lark' | 'webhook' | 'command'; webhookId?: string; draftConfig?: NotificationServerConfig }) => json<NotificationTestResult>('/api/notifications/test', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
  reportNotificationPresence: (body: { clientId: string; focused: boolean; activeSessionId?: string }) => fetch('/api/notifications/presence', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), keepalive: true }).catch(() => undefined),
  larkBotChats: (appId: string, options?: { all?: boolean; refresh?: boolean; pageToken?: string }, nodeId?: string) => {
    const query = new URLSearchParams();
    if (options?.all) query.set('all', '1');
    if (options?.refresh) query.set('refresh', '1');
    if (options?.pageToken) query.set('pageToken', options.pageToken);
    const qs = query.toString();
    return json<{ items: LarkBotChatItem[]; hasMore: boolean; pageToken?: string }>(buildNodeApiUrl(`/api/lark/bots/${encodeURIComponent(appId)}/chats${qs ? `?${qs}` : ''}`, nodeId), undefined, isRemoteNodeId(nodeId));
  },
  larkBotChatMessages: (appId: string, chatId: string, options?: { limit?: number; pageToken?: string; ruleId?: string }) => {
    const query = new URLSearchParams();
    if (options?.limit) query.set('limit', String(options.limit));
    if (options?.pageToken) query.set('pageToken', options.pageToken);
    if (options?.ruleId) query.set('ruleId', options.ruleId);
    const qs = query.toString();
    return json<LarkChatMessagesPreviewResponse>(`/api/lark/bots/${encodeURIComponent(appId)}/chats/${encodeURIComponent(chatId)}/messages${qs ? `?${qs}` : ''}`);
  },
  larkRegexTriggers: () => json<LarkRegexTriggersResponse>('/api/lark/regex-triggers'),
  createLarkRegexTrigger: (body: SaveLarkRegexTriggerBody) => json<{ rule: LarkRegexTriggerRule }>('/api/lark/regex-triggers', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
  updateLarkRegexTrigger: (id: string, body: SaveLarkRegexTriggerBody) => json<{ rule: LarkRegexTriggerRule }>(`/api/lark/regex-triggers/${encodeURIComponent(id)}`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
  deleteLarkRegexTrigger: (id: string) => json<{ deleted: boolean; id: string }>(`/api/lark/regex-triggers/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  previewLarkRegexTrigger: (body: { pattern: string; flags?: string; ignoreBotMessages?: boolean; ignoredSenderIds?: string[]; senderPolicy?: LarkRegexSenderPolicy; allowedSenderIds?: string[]; messages?: Array<{ messageId: string; text: string; senderId?: string; senderType?: string }>; botId?: string; chatId?: string; limit?: number }, options?: { signal?: AbortSignal }) =>
    json<LarkRegexPreviewResponse>('/api/lark/regex-triggers/preview', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), ...(options?.signal ? { signal: options.signal } : {}) }),
  backfillLarkRegexTrigger: (body: { ruleId?: string; ruleName?: string; botId: string; chatId: string; chatName?: string; pattern: string; flags?: string; replyMode: LarkRegexReplyMode; promptTemplate?: string; ignoreBotMessages?: boolean; ignoredSenderIds?: string[]; force?: boolean; messages: Array<{ messageId: string; text: string; senderId?: string; senderName?: string; senderType?: string; threadId?: string; rootId?: string; parentId?: string; msgType?: string; createTime?: string; createdAt?: string }> }) =>
    json<LarkRegexBackfillResponse>('/api/lark/regex-triggers/backfill', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
  larkWatchTemplates: () => json<{ templates: WatchWizardTemplateMeta[]; defaults: WatchDraftGuardrailSummary; llmConfigured: boolean }>('/api/lark/watch/templates'),
  generateLarkWatchDraft: (body: { botId: string; chatId: string; chatName?: string; templateId?: WatchWizardTemplateId; description?: string; preferredReply?: WatchReplyPolicy; sampleMessages?: string[]; templateOnly?: boolean }) =>
    json<WatchDraftResponse>('/api/lark/watch/draft', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), timeoutMs: 35_000 }),
  larkWatchRules: () => json<{ rules: WatchRuleWithStats[]; llmConfigured: boolean }>('/api/lark/watch/rules'),
  createLarkWatchRule: (body: WatchRuleSpec) =>
    json<{ rule: WatchRuleWithStats }>('/api/lark/watch/rules', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
  updateLarkWatchRule: (id: string, body: Partial<Omit<WatchRuleSpec, 'contextMaxAgeMinutes'>> & { contextMaxAgeMinutes?: number | null }) =>
    json<{ rule: WatchRuleWithStats }>(`/api/lark/watch/rules/${encodeURIComponent(id)}`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
  setLarkWatchRuleEnabled: (id: string, enabled: boolean) =>
    json<{ rule: WatchRuleWithStats }>(`/api/lark/watch/rules/${encodeURIComponent(id)}/enabled`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ enabled }) }),
  deleteLarkWatchRule: (id: string) =>
    json<{ deleted: boolean; id: string }>(`/api/lark/watch/rules/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  larkWatchHits: (params?: { ruleId?: string; botId?: string; chatId?: string; limit?: number }) => {
    const query = new URLSearchParams();
    if (params?.ruleId) query.set('ruleId', params.ruleId);
    if (params?.botId) query.set('botId', params.botId);
    if (params?.chatId) query.set('chatId', params.chatId);
    if (params?.limit) query.set('limit', String(params.limit));
    const qs = query.toString();
    return json<{ hits: WatchRuleHit[] }>(`/api/lark/watch/hits${qs ? `?${qs}` : ''}`);
  },
  testLarkWatchRule: (body: { ruleId?: string; spec?: WatchRuleSpec; limit?: number; withLlm?: boolean; messages?: WatchTestInputMessage[] }) =>
    json<WatchRuleTestResult>('/api/lark/watch/test', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), timeoutMs: 45_000 }),
  systemCapabilities: () => json<{
    platform: string;
    directoryPicker: boolean;
    filePicker: boolean;
    workingDirectory: string;
    homeDirectory: string;
    /** master：控制台；session：会话分享链接。缺省按 master 处理。 */
    accessKind?: 'master' | 'session';
    /** 分享访客为 false：不能打开阅读模式。 */
    paperReading?: boolean;
  }>('/api/system/capabilities'),
  skills: (cwd?: string, nodeId?: string) => json<SkillReference[]>(buildNodeApiUrl(`/api/system/skills${cwd ? `?cwd=${encodeURIComponent(cwd)}` : ''}`, nodeId)),
  systemOpeners: (refresh = false) => json<SystemOpenersResponse>(`/api/system/openers${refresh ? '?refresh=1' : ''}`, undefined, true),
  openPath: (body: OpenPathRequest) => json<OpenPathResponse>('/api/system/open-path', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body)
  }, true),
  selectDirectory: () => json<{ path: string }>('/api/system/select-directory', { method: 'POST', timeoutMs: LONG_API_TIMEOUT_MS }),
  selectFile: () => json<{ path: string }>('/api/system/select-file', { method: 'POST', timeoutMs: LONG_API_TIMEOUT_MS }),
  archive: (id: string) => json<Session>(buildSessionApiUrl(id, '/archive'), { method: 'POST' }),
  schedules: (sessionId?: string, nodeId?: string) => json<Schedule[]>(buildNodeApiUrl(`/api/schedules${sessionId ? `?sessionId=${encodeURIComponent(sessionId)}` : ''}`, nodeId), undefined, isRemoteNodeId(nodeId)),
  scheduleRuns: (id: string) => json<ScheduleRun[]>(`/api/schedules/${encodeURIComponent(id)}/runs?limit=20`),
  recentScheduleRuns: (sessionId?: string) => json<ScheduleRun[]>(`/api/schedule-runs?limit=60${sessionId ? `&sessionId=${encodeURIComponent(sessionId)}` : ''}`),
  createSchedule: (body: CreateScheduleInput) => json<Schedule>('/api/schedules', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
  updateSchedule: (id: string, body: UpdateScheduleInput) => json<Schedule>(`/api/schedules/${encodeURIComponent(id)}`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
  pauseSchedule: (id: string) => json<Schedule>(`/api/schedules/${encodeURIComponent(id)}/pause`, { method: 'POST' }),
  resumeSchedule: (id: string) => json<Schedule>(`/api/schedules/${encodeURIComponent(id)}/resume`, { method: 'POST' }),
  runSchedule: (id: string) => json<ScheduleRun>(`/api/schedules/${encodeURIComponent(id)}/run`, { method: 'POST' }),
  deleteSchedule: (id: string) => json<{ deleted: boolean; id: string }>(`/api/schedules/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  syncExternal: (id: string) => json<{ added: number; skipped: number }>(buildSessionApiUrl(id, '/sync-external'), { method: 'POST' }),
  larkUserProfiles: (appId: string, openIds: string[]) => json<{ users: { openId: string; name: string; avatarUrl?: string }[] }>(`/api/lark/user-profiles?appId=${encodeURIComponent(appId)}&openIds=${encodeURIComponent(openIds.join(','))}`),
  larkAppOwner: (appId: string) => json<{ owner: { openId: string; name: string; ownerType?: string; avatarUrl?: string } | null }>(`/api/lark/app-owner?appId=${encodeURIComponent(appId)}`),
  larkMemberSearch: (appId: string, q: string) => json<{ users: { openId: string; name: string }[]; error?: string }>(`/api/lark/member-search?appId=${encodeURIComponent(appId)}&q=${encodeURIComponent(q)}`),
  larkVisibleMembers: (appId: string, options: { q?: string; memberType?: 'user' | 'bot' } = {}) => {
    const params = new URLSearchParams({ appId, mode: 'contains', memberType: options.memberType ?? 'user' });
    if (options.q?.trim()) params.set('q', options.q.trim());
    return json<LarkVisibleMemberSearchResult>(`/api/lark/member-search?${params.toString()}`);
  },
  larkAllowlistValidate: (body: { appId: string; entries: string[]; memberType?: 'user' | 'bot' }) =>
    json<LarkAllowlistValidateResult>('/api/lark/allowlist/validate', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body)
    }),
  larkChatMembers: (appId: string, chatId: string) => json<{ users: { openId: string; name: string }[] }>(`/api/lark/chat-members?appId=${encodeURIComponent(appId)}&chatId=${encodeURIComponent(chatId)}`),
  sessionHandover: (id: string) => json<SessionHandoverResponse>(buildSessionApiUrl(id, '/handover')),
  handoverSession: (id: string, body: { appId: string; name?: string; memberOpenIds?: string[]; syncBotProfile?: boolean; turnSync?: LarkTurnSyncConfigInput }) => json<{ sessionId: string; appId: string; chatId: string; name: string; url: string; turnSync?: LarkTurnSyncConfig; effectiveTurnSync?: LarkTurnSyncConfig; kitten?: HandoverKitten | null; botProfile?: HandoverBotProfile | null }>(buildSessionApiUrl(id, '/handover'), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
  updateSessionHandover: (id: string, body: { turnSync?: LarkTurnSyncConfigInput | null }) => json<SessionHandoverResponse>(buildSessionApiUrl(id, '/handover'), { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
  handoverSyncBot: (sessionId?: string) => json<HandoverBotProfile>('/api/lark/handover/sync-bot', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(sessionId ? { sessionId } : {}) }),
  action: (id: string, action: string) => json(buildSessionApiUrl(id, `/${encodeURIComponent(action)}`), { method: 'POST' }),
  permission: (id: string, permissionId: string, approved: boolean) => json(buildSessionApiUrl(id, `/permissions/${encodeURIComponent(permissionId)}`), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ approved }) }),
  fsList: (id: string, path = '') => fetchJsonWithEtag<FsListResult>(
    fsEtagResponseCache,
    FS_ETAG_CACHE_MAX_ENTRIES,
    buildSessionApiUrl(id, `/fs/list?path=${encodeURIComponent(path)}`),
    { cache: 'no-cache' },
    true
  ),
  fsStat: (id: string, path: string) => fetchJsonWithEtag<FsStatResult>(
    fsEtagResponseCache,
    FS_ETAG_CACHE_MAX_ENTRIES,
    buildSessionApiUrl(id, `/fs/stat?path=${encodeURIComponent(path)}`),
    { cache: 'no-cache' },
    true
  ),
  fsReadText: (id: string, path: string, options?: { format?: 'text'; hidden?: boolean }) => {
    const query = new URLSearchParams({ path });
    if (options?.format) query.set('format', options.format);
    if (options?.hidden) query.set('hidden', '1');
    // quietDenied=true：敏感文件黑名单或目录越界会返回 403，应在文件面板内联展示错误，不能把整页打成「访问被拒」。
    return fetchJsonWithEtag<FsReadResult>(
      fsEtagResponseCache,
      FS_ETAG_CACHE_MAX_ENTRIES,
      buildSessionApiUrl(id, `/fs/read?${query.toString()}`),
      { cache: 'no-cache' },
      true
    );
  },
  /** 图片/SVG/PDF/音视频不走 JSON：直接给 <img>/<iframe>/<video>/<audio> 用的同源 URL；refreshVersion 非零时附带 &v= 击穿浏览器缓存。 */
  fsReadUrl: (id: string, path: string, refreshVersion?: number | string) => {
    const versionSuffix = refreshVersion !== undefined && refreshVersion !== '' && refreshVersion !== 0
      ? `&v=${encodeURIComponent(String(refreshVersion))}`
      : '';
    return buildSessionApiUrl(id, `/fs/read?path=${encodeURIComponent(path)}${versionSuffix}`);
  },
  fsDownloadUrl: (id: string, path: string) => buildSessionApiUrl(id, `/fs/read?path=${encodeURIComponent(path)}&download=1`),
  /** HTML 隔离沙箱直出路由（响应头强制 CSP sandbox 且不含 allow-same-origin），供新标签页安全打开。 */
  fsHtmlPreviewUrl: (id: string, path: string, options?: { allowScripts?: boolean }) => {
    const query = new URLSearchParams({ path });
    if (options?.allowScripts === false) query.set('scripts', '0');
    return buildSessionApiUrl(id, `/fs/preview-html?${query.toString()}`);
  },

  // ---- 看板（Kanban） ----
  boards: (includeArchived = false) => json<{ boards: BoardRecord[]; defaultBoardId: string | null }>(`/api/boards${includeArchived ? '?includeArchived=1' : ''}`, undefined, true),
  board: (boardId = 'default') => json<HydratedBoard>(`/api/boards/${encodeURIComponent(boardId)}`, undefined, true),
  createBoard: (body: { name: string; description?: string; template?: BoardTemplate; viewMode?: BoardViewMode; density?: BoardDensity; isDefault?: boolean; clientMutationId?: string }) =>
    json<HydratedBoard>('/api/boards', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
  updateBoard: (boardId: string, body: { name?: string; description?: string; viewMode?: BoardViewMode; density?: BoardDensity; isDefault?: boolean; archived?: boolean; clientMutationId?: string }) =>
    json<{ board: BoardRecord }>(`/api/boards/${encodeURIComponent(boardId)}`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
  useBoard: (boardId: string, clientMutationId?: string) =>
    json<{ board: BoardRecord }>(`/api/boards/${encodeURIComponent(boardId)}/use`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(clientMutationId ? { clientMutationId } : {}) }),
  deleteBoard: (boardId: string, archive = false) =>
    json<{ ok: boolean; archived?: boolean; deleted?: boolean }>(`/api/boards/${encodeURIComponent(boardId)}${archive ? '?archive=1' : ''}`, { method: 'DELETE' }),
  addBoardColumn: (boardId: string, body: { name: string; color?: BoardColumnColor; wipLimit?: number | null; collapsed?: boolean; rule?: BoardColumnRule | null; onDropAction?: BoardDropAction; beforeColumnId?: string; afterColumnId?: string; clientMutationId?: string }) =>
    json<{ column: BoardColumnRecord; board: HydratedBoard }>(`/api/boards/${encodeURIComponent(boardId)}/columns`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
  updateBoardColumn: (colId: string, body: { name?: string; color?: BoardColumnColor; wipLimit?: number | null; collapsed?: boolean; rule?: BoardColumnRule | null; onDropAction?: BoardDropAction; clientMutationId?: string }) =>
    json<{ column: BoardColumnRecord; board: HydratedBoard }>(`/api/boards/columns/${encodeURIComponent(colId)}`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
  moveBoardColumn: (colId: string, body: { beforeColumnId?: string; afterColumnId?: string; index?: number; clientMutationId?: string }) =>
    json<{ column: BoardColumnRecord; board: HydratedBoard }>(`/api/boards/columns/${encodeURIComponent(colId)}/move`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
  deleteBoardColumn: (colId: string, moveCardsTo?: string) =>
    json<{ deleted: boolean; board: HydratedBoard }>(`/api/boards/columns/${encodeURIComponent(colId)}${moveCardsTo ? `?moveCardsTo=${encodeURIComponent(moveCardsTo)}` : ''}`, { method: 'DELETE' }),
  addBoardItem: (boardId: string, body: { columnId: string; entityKind: BoardEntityKind; entityId?: string; title?: string; userNote?: string; kittenNote?: string; tags?: string[]; pinned?: boolean; placement?: 'top' | 'bottom'; beforeItemId?: string; afterItemId?: string; clientMutationId?: string }) =>
    json<{ item: BoardItemRecord; board: HydratedBoard }>(`/api/boards/${encodeURIComponent(boardId)}/items`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
  moveBoardItem: (boardId: string, itemId: string, body: { toColumnId: string; beforeItemId?: string; afterItemId?: string; placement?: 'top' | 'bottom'; applyAction?: boolean; clientMutationId?: string }) =>
    json<{ item: BoardItemRecord; board: HydratedBoard }>(`/api/boards/${encodeURIComponent(boardId)}/items/${encodeURIComponent(itemId)}/move`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
  batchMoveBoardItems: (boardId: string, body: { itemIds: string[]; toColumnId: string; pin?: boolean; applyAction?: boolean; clientMutationId?: string }) =>
    json<{ moved: BoardItemRecord[]; board: HydratedBoard }>(`/api/boards/${encodeURIComponent(boardId)}/items/batch`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
  updateBoardItem: (boardId: string, itemId: string, body: { userNote?: string | null; kittenNote?: string | null; pinned?: boolean; tags?: string[]; addTags?: string[]; removeTags?: string[]; manualOverride?: boolean; clientMutationId?: string }) =>
    json<{ item: BoardItemRecord; board: HydratedBoard }>(`/api/boards/${encodeURIComponent(boardId)}/items/${encodeURIComponent(itemId)}`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
  removeBoardItem: (boardId: string, itemId: string) =>
    json<{ removed: boolean; board?: HydratedBoard }>(`/api/boards/${encodeURIComponent(boardId)}/items/${encodeURIComponent(itemId)}`, { method: 'DELETE' }),
  askBoardKitten: (boardId: string, body: { itemIds?: string[]; prompt: string }) =>
    json<{ ok: boolean; sessionId: string; cardCount: number; message: string }>(`/api/boards/${encodeURIComponent(boardId)}/ask-kitten`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
  exportBoard: (boardId: string, includeItems = false) =>
    json<BoardTemplatePayload>(`/api/boards/${encodeURIComponent(boardId)}/export${includeItems ? '?includeItems=1' : ''}`),
  importBoard: (body: { template: BoardTemplatePayload; name?: string; isDefault?: boolean }) =>
    json<HydratedBoard>('/api/boards/import', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),

  // ---- 自定义主题配色与 VS Code 导入 ----
  themes: () => json<ThemesStateSnapshot>('/api/themes', undefined, true),
  saveTheme: (body: { id?: string; name: string; description?: string; mode: CustomThemeMode; source?: Exclude<CustomThemeSource, 'builtin'>; vscodeMeta?: VsCodeThemeMeta; tokens: Partial<CustomThemeTokens>; apply?: boolean }) =>
    json<{ theme: CustomTheme; adjustments: ThemeContrastAdjustment[]; report: ThemeContrastReport; state: ThemesStateSnapshot }>('/api/themes', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
  updateTheme: (id: string, body: { name?: string; description?: string; mode?: CustomThemeMode; tokens?: Partial<CustomThemeTokens>; apply?: boolean }) =>
    json<{ theme: CustomTheme; adjustments: ThemeContrastAdjustment[]; report: ThemeContrastReport; state: ThemesStateSnapshot }>(`/api/themes/${encodeURIComponent(id)}`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
  deleteTheme: (id: string) =>
    json<{ deleted: true; id: string; state: ThemesStateSnapshot }>(`/api/themes/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  activateTheme: (body: { themeId?: string; modePreference?: ThemePreferenceMode; preserveModePreference?: boolean; reset?: boolean }) =>
    json<ThemesStateSnapshot>('/api/themes/active', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
  generateTheme: (body: { prompt: string; mode?: 'auto' | CustomThemeMode; save?: boolean; apply?: boolean; timeoutMs?: number }, options: { signal?: AbortSignal } = {}) =>
    json<GenerateThemeResponse>('/api/themes/generate', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), timeoutMs: Math.max(LONG_API_TIMEOUT_MS, (body.timeoutMs ?? 0) + 5_000), ...(options.signal ? { signal: options.signal } : {}) }, true),
  importVsCodeTheme: (body: { source?: string; fileBase64?: string; fileName?: string; jsonText?: string; variant?: string; all?: boolean; previewOnly?: boolean; apply?: boolean }) =>
    json<ImportVsCodeThemeResponse>('/api/themes/import-vscode', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), timeoutMs: LONG_API_TIMEOUT_MS }, true),

  // ---- 普通会话任务中断自动恢复 ----
  taskRecoveryConfig: () => json<{ config: TaskRecoveryConfig }>('/api/task-recovery/config', undefined, true),
  saveTaskRecoveryConfig: (body: TaskRecoveryConfigInput) =>
    json<{ config: TaskRecoveryConfig }>('/api/task-recovery/config', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
  taskRecoveryRecords: (params?: { sessionId?: string; status?: TaskRecoveryStatus; limit?: number }) => {
    const query = new URLSearchParams();
    if (params?.sessionId) query.set('sessionId', params.sessionId);
    if (params?.status) query.set('status', params.status);
    if (params?.limit) query.set('limit', String(params.limit));
    const qs = query.toString();
    return json<{ items: TaskRecoveryRecord[] }>(`/api/task-recovery/records${qs ? `?${qs}` : ''}`, undefined, true);
  },
  sessionRecoveries: (id: string) =>
    json<{ items: TaskRecoveryRecord[] }>(buildSessionApiUrl(id, '/recoveries'), undefined, true),
  decideSessionRecovery: (id: string, recoveryId: string, decision: 'resume' | 'dismiss') =>
    json<{ record: TaskRecoveryRecord; alreadyDecided: boolean; dispatchedTaskId?: string }>(
      buildSessionApiUrl(id, `/recoveries/${encodeURIComponent(recoveryId)}/decide`),
      { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ decision }) }
    ),

  // ---- 双执行引擎（ACPX / Herdr） ----
  executionEngines: (refresh = false) =>
    json<ExecutionEngineOverview>(`/api/execution-engines${refresh ? '?refresh=1' : ''}`, undefined, true),
  updateExecutionEngines: (body: { defaultEngine?: ExecutionEngineId; herder?: Partial<HerdrEngineSettings> }) =>
    json<ExecutionEngineOverview>('/api/execution-engines', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
  probeHerder: () =>
    json<{ herderStatus: HerdrProbeStatus; supportedClis: HerdrCliSupportInfo[] }>('/api/execution-engines/herder/probe', { method: 'POST' }),
  installHerder: (body?: { force?: boolean; startDaemon?: boolean }) =>
    json<{
      installState: HerdrInstallState;
      result: {
        installedPath: string;
        version: string;
        releaseVersion: string;
        alreadyInstalled: boolean;
        sha256?: string;
        verifiedSha256: boolean;
      };
      herderStatus: HerdrProbeStatus;
      supportedClis: HerdrCliSupportInfo[];
      daemonStarted: boolean;
      daemonError?: string;
    }>('/api/execution-engines/herder/install', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body ?? {})
    }),
  herderInstallStatus: () =>
    json<{
      installState: HerdrInstallState;
      canAutoInstall: boolean;
      managedBinaryPath: string;
      autoInstallReason?: string;
    }>('/api/execution-engines/herder/install/status', undefined, true),
  sendHerderKeys: (sessionId: string, keys: string[]) =>
    json<{ ok: true; keys: string[] }>(buildSessionApiUrl(sessionId, '/herder/keys'), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ keys }) }),

  // ---- 论文伴读（PDF 文献库 + Zotero 风格持久化标注） ----
  papers: (sessionId: string) =>
    json<{ items: PaperCandidateItem[] }>(buildSessionApiUrl(sessionId, '/papers'), undefined, true),
  paperOpen: (sessionId: string, body: { path?: string; paperId?: string; title?: string }) =>
    json<{ paper: PaperDocumentRecord; fileUrl: string }>(buildSessionApiUrl(sessionId, '/papers/open'), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body)
    }),
  paperGet: (sessionId: string, paperId: string) =>
    json<{ paper: PaperDocumentRecord; fileUrl: string }>(buildSessionApiUrl(sessionId, `/papers/${encodeURIComponent(paperId)}`), undefined, true),
  paperUpdateState: (sessionId: string, paperId: string, body: { lastPage?: number; zoom?: number; darkMode?: boolean; pageCount?: number; title?: string }) =>
    json<{ paper: PaperDocumentRecord }>(buildSessionApiUrl(sessionId, `/papers/${encodeURIComponent(paperId)}/state`), {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body)
    }),
  paperCreateAnnotation: (sessionId: string, paperId: string, body: {
    kind?: PaperAnnotationKind;
    color?: PaperAnnotationColor;
    page: number;
    quote?: string;
    comment?: string;
    tags?: string[];
    rects?: PaperNormalizedRect[];
    textOffset?: { start: number; end: number };
  }) =>
    json<{ annotation: PaperAnnotation; paper: PaperDocumentRecord }>(buildSessionApiUrl(sessionId, `/papers/${encodeURIComponent(paperId)}/annotations`), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body)
    }),
  paperUpdateAnnotation: (sessionId: string, paperId: string, annotationId: string, body: {
    kind?: PaperAnnotationKind;
    color?: PaperAnnotationColor;
    comment?: string;
    tags?: string[];
    rects?: PaperNormalizedRect[];
  }) =>
    json<{ annotation: PaperAnnotation; paper: PaperDocumentRecord }>(buildSessionApiUrl(sessionId, `/papers/${encodeURIComponent(paperId)}/annotations/${encodeURIComponent(annotationId)}`), {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body)
    }),
  paperDeleteAnnotation: (sessionId: string, paperId: string, annotationId: string) =>
    json<{ deleted: boolean; paper: PaperDocumentRecord }>(buildSessionApiUrl(sessionId, `/papers/${encodeURIComponent(paperId)}/annotations/${encodeURIComponent(annotationId)}`), {
      method: 'DELETE'
    }),
  paperExportPdfUrl: (sessionId: string, paperId: string) =>
    buildSessionApiUrl(sessionId, `/papers/${encodeURIComponent(paperId)}/export-pdf`),
  paperPruneCache: (sessionId: string) =>
    json<{
      removedCount: number;
      freedBytes: number;
      skippedCount: number;
      remainingBytes: number;
      maxBytes: number;
    }>(buildSessionApiUrl(sessionId, '/papers/cache/prune'), {
      method: 'POST'
    }),
  paperTranslateStream: (
    sessionId: string,
    body: { text: string; title?: string; page?: number },
    handlers: {
      onDelta: (text: string) => void;
      onDone: (result: { text: string; model?: string }) => void;
      onFailed: (error: { code: string; message: string }) => void;
    }
  ): (() => void) => {
    const controller = new AbortController();
    void (async () => {
      try {
        const response = await fetch(buildSessionApiUrl(sessionId, '/papers/translate/stream'), {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
          signal: controller.signal
        });
        if (!response.ok || !response.body) {
          const data = await response.json().catch(() => ({}));
          handlers.onFailed({
            code: data.error?.code ?? 'TRANSLATE_FAILED',
            message: data.error?.message ?? response.statusText
          });
          return;
        }
        await readEventStream(response.body, (event, data) => {
          if (event === 'delta') handlers.onDelta(String((data as { text?: string })?.text ?? ''));
          else if (event === 'done') handlers.onDone(data as { text: string; model?: string });
          else if (event === 'failed') handlers.onFailed(data as { code: string; message: string });
        });
      } catch (error) {
        if (!controller.signal.aborted) {
          handlers.onFailed({
            code: 'TRANSLATE_FAILED',
            message: error instanceof Error ? error.message : String(error)
          });
        }
      }
    })();
    return () => controller.abort();
  },

  // ---- 多节点互联（Federation） ----
  nodes: () => json<{ self: NodeSelfIdentity; nodes: NodeDescriptor[] }>('/api/nodes', undefined, true),
  nodeDetail: (nodeId: string) => json<{ node: NodeDescriptor; cachedSessions: NodeSessionSummary[] }>(`/api/nodes/${encodeURIComponent(nodeId)}`, undefined, true),
  nodesSessions: (options?: { nodeId?: string; includeArchived?: boolean }) => {
    const query = new URLSearchParams();
    if (options?.nodeId) query.set('nodeId', options.nodeId);
    if (options?.includeArchived) query.set('includeArchived', '1');
    const suffix = query.toString();
    return json<AggregatedSessionsResponse>(`/api/nodes/sessions${suffix ? `?${suffix}` : ''}`, undefined, true);
  },
  nodesAgents: () => json<{ nodes: NodeAgentsEntry[] }>('/api/nodes/agents', undefined, true),
  createNodePairing: (body: { name?: string; ttlMinutes?: number; hubUrl?: string; bidirectional?: boolean } = {}) =>
    json<NodePairingInfo>('/api/nodes/pair', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
  nodePairings: () => json<{ pairings: NodePairingRecord[] }>('/api/nodes/pairings', undefined, true),
  revokeNodePairing: (pairId: string) =>
    json<{ revoked: boolean; pairId: string }>(`/api/nodes/pairings/${encodeURIComponent(pairId)}`, { method: 'DELETE' }),
  addDirectNode: (body: { url: string; token: string; name?: string; tags?: string[]; mutual?: boolean; selfUrl?: string }) =>
    json<{ node: NodeDescriptor; mutual?: NodeMutualDirectResult }>('/api/nodes/direct', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
  updateNode: (nodeId: string, body: { name?: string; tags?: string[]; bidirectional?: boolean }) =>
    json<{ node: NodeDescriptor }>(`/api/nodes/${encodeURIComponent(nodeId)}`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
  testNode: (nodeId: string) =>
    json<NodeTestResult>(`/api/nodes/${encodeURIComponent(nodeId)}/test`, { method: 'POST' }),
  revokeNode: (nodeId: string) =>
    json<{ ok: boolean; node: NodeDescriptor }>(`/api/nodes/${encodeURIComponent(nodeId)}/revoke`, { method: 'POST' }),
  removeNode: (nodeId: string) =>
    json<{ removed: boolean; id: string }>(`/api/nodes/${encodeURIComponent(nodeId)}`, { method: 'DELETE' }),
  nodeInboundPeers: () => json<{ peers: NodeInboundPeer[] }>('/api/nodes/inbound-peers', undefined, true),
  nodeAccessTokens: () => json<{ tokens: NodeAccessTokenRecord[] }>('/api/nodes/access-tokens', undefined, true),
  createNodeAccessToken: (body: { name?: string } = {}) =>
    json<NodeAccessTokenCreated>('/api/nodes/access-tokens', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
  revokeNodeAccessToken: (id: string) =>
    json<{ revoked: boolean; id: string }>(`/api/nodes/access-tokens/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  nodeHubLinks: () => json<{ links: SpokeHubLinkStatus[] }>('/api/nodes/hub-links', undefined, true),
  joinNodeHub: (body: { hubUrl: string; pairToken: string; name?: string; bidirectional?: boolean }) =>
    json<{ link: SpokeHubLinkStatus }>('/api/nodes/hub-links/join', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
  leaveNodeHub: (body: { target?: string; all?: boolean } = {}) =>
    json<{ removed: number; links: SpokeHubLinkStatus[] }>('/api/nodes/hub-links/leave', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
};
