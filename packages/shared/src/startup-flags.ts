import type { Locale } from './i18n/index.js';

/**
 * 进程级禁用/限制配置的触发来源：
 * - `cli`: 仅通过命令行参数触发（`--no-lark-listen` / `--local-only`）
 * - `env`: 仅通过环境变量触发（`AGENTDOCK_DISABLE_LARK_LISTENER=true` / `AGENTDOCK_LOCAL_ONLY=true`）
 * - `both`: 命令行参数与环境变量同时生效
 */
export const startupFlagSources = ['cli', 'env', 'both'] as const;
export type StartupFlagSource = (typeof startupFlagSources)[number];

export function isStartupFlagSource(value: unknown): value is StartupFlagSource {
  return value === 'cli' || value === 'env' || value === 'both';
}

export function resolveStartupFlagSource(fromCli: boolean, fromEnv: boolean): StartupFlagSource | undefined {
  if (fromCli && fromEnv) return 'both';
  if (fromCli) return 'cli';
  if (fromEnv) return 'env';
  return undefined;
}

export type LarkListeningDisabledErrorReason =
  | 'set_listening'
  | 'reconnect'
  | 'poll'
  | 'bot_recover';

function larkListeningDisabledPrefixZh(source?: StartupFlagSource): string {
  switch (source) {
    case 'cli':
      return '当前进程已通过 --no-lark-listen 禁用飞书监听';
    case 'env':
      return '当前进程已通过环境变量 AGENTDOCK_DISABLE_LARK_LISTENER=true 禁用飞书监听';
    case 'both':
      return '当前进程已通过 --no-lark-listen 与环境变量 AGENTDOCK_DISABLE_LARK_LISTENER=true 禁用飞书监听';
    default:
      return '当前进程已禁用飞书监听（--no-lark-listen 或 AGENTDOCK_DISABLE_LARK_LISTENER=true）';
  }
}

function larkListeningDisabledPrefixEn(source?: StartupFlagSource): string {
  switch (source) {
    case 'cli':
      return 'Lark listening is disabled for this process via --no-lark-listen';
    case 'env':
      return 'Lark listening is disabled for this process via AGENTDOCK_DISABLE_LARK_LISTENER=true';
    case 'both':
      return 'Lark listening is disabled for this process via --no-lark-listen and AGENTDOCK_DISABLE_LARK_LISTENER=true';
    default:
      return 'Lark listening is disabled for this process (--no-lark-listen or AGENTDOCK_DISABLE_LARK_LISTENER=true)';
  }
}

function larkListeningDisabledTag(source?: StartupFlagSource): string {
  switch (source) {
    case 'cli':
      return '--no-lark-listen';
    case 'env':
      return 'AGENTDOCK_DISABLE_LARK_LISTENER=true';
    case 'both':
      return '--no-lark-listen / AGENTDOCK_DISABLE_LARK_LISTENER=true';
    default:
      return '--no-lark-listen / AGENTDOCK_DISABLE_LARK_LISTENER=true';
  }
}

/** 统一服务端飞书禁听 409 报错文案，确保飞书机器人接口与飞书替身接口口径一致。 */
export function formatLarkListeningDisabledError(
  reason: LarkListeningDisabledErrorReason,
  source?: StartupFlagSource
): string {
  const prefix = larkListeningDisabledPrefixZh(source);
  switch (reason) {
    case 'set_listening':
      return `${prefix}，保存配置不受影响`;
    case 'reconnect':
      return `${prefix}，无法建立长连接`;
    case 'poll':
      return prefix;
    case 'bot_recover':
      return `${prefix}，无法恢复机器人监听`;
  }
}

/** CLI `agent-dock lark avatar status` 禁听状态标签。 */
export function formatLarkListeningDisabledCliLabel(source?: StartupFlagSource): string {
  return `已禁听 (${larkListeningDisabledTag(source)})`;
}

export interface LarkListeningDisabledCopy {
  /** 飞书机器人配置页顶部流程条「谁来收」短提示 */
  botPipelineHint: string;
  /** 飞书机器人配置页「启用长连接监听」开关说明 */
  botToggleDescription: string;
  /** 飞书监听链路面板顶部禁听告警说明 */
  pipelineBannerDescription: string;
  /** 飞书表情触发面板禁听警告说明 */
  reactionTriggerBannerDescription: string;
  /** 飞书扫码创建机器人完成后的禁听提示 */
  registrationNotice: string;
  /** 飞书替身顶部禁听横幅说明 */
  avatarBannerText: string;
  /** 飞书替身设置页连接卡片说明 */
  avatarCardDescription: string;
  /** 飞书替身「实时长连接」字段标签 */
  avatarLiveLinkLabel: string;
  /** 飞书替身顶部流程条短提示 */
  avatarPipelineHint: string;
  /** 表情触发诊断事件通道详情 */
  reactionSourceDetail: string;
}

/** 统一前端中英双语飞书禁听文案：已知来源精准提示，未知来源回退到双口径说明。 */
export function formatLarkListeningDisabledCopy(
  source?: StartupFlagSource,
  locale: Locale = 'zh-CN'
): LarkListeningDisabledCopy {
  const tag = larkListeningDisabledTag(source);
  if (locale === 'en-US') {
    const prefix = larkListeningDisabledPrefixEn(source);
    const shortVia = source === 'cli'
      ? 'Disabled via --no-lark-listen'
      : source === 'env'
        ? 'Disabled via AGENTDOCK_DISABLE_LARK_LISTENER=true'
        : source === 'both'
          ? 'Disabled via --no-lark-listen & AGENTDOCK_DISABLE_LARK_LISTENER=true'
          : 'Disabled (--no-lark-listen / AGENTDOCK_DISABLE_LARK_LISTENER=true)';
    const removeHint = source === 'cli'
      ? 'Restart without --no-lark-listen and enable listening after setup to receive messages.'
      : source === 'env'
        ? 'Unset AGENTDOCK_DISABLE_LARK_LISTENER, restart, and enable listening after setup to receive messages.'
        : source === 'both'
          ? 'Remove --no-lark-listen, unset AGENTDOCK_DISABLE_LARK_LISTENER, restart, and enable listening to receive messages.'
          : 'Remove this restriction, restart, and enable listening after setup to receive messages.';
    return {
      botPipelineHint: shortVia,
      botToggleDescription: `${prefix}; saved preference is preserved`,
      pipelineBannerDescription: `${prefix}, so no bot WebSocket or reaction events will arrive.`,
      reactionTriggerBannerDescription: `${prefix}; inbound reaction events are paused. See Listener Pipeline for details.`,
      registrationNotice: `${prefix}. ${removeHint}`,
      avatarBannerText: `${prefix}. No WebSocket will connect; saved preferences are preserved.`,
      avatarCardDescription: `${prefix}; WebSocket and catch-up sync are inactive.`,
      avatarLiveLinkLabel: `Disabled (${tag})`,
      avatarPipelineHint: shortVia,
      reactionSourceDetail: `${prefix}; reaction events will not arrive`
    };
  }

  const prefix = larkListeningDisabledPrefixZh(source);
  const shortVia = source === 'cli'
    ? '--no-lark-listen 已禁用监听'
    : source === 'env'
      ? 'AGENTDOCK_DISABLE_LARK_LISTENER=true 已禁用监听'
      : source === 'both'
        ? '--no-lark-listen / AGENTDOCK_DISABLE_LARK_LISTENER=true 已禁用监听'
        : '进程已禁听（--no-lark-listen / AGENTDOCK_DISABLE_LARK_LISTENER=true）';
  const removeHint = source === 'cli'
    ? '去掉 --no-lark-listen 重启并开启监听后才能接收消息。'
    : source === 'env'
      ? '取消环境变量 AGENTDOCK_DISABLE_LARK_LISTENER 后重启并开启监听才能接收消息。'
      : source === 'both'
        ? '去掉 --no-lark-listen 并取消 AGENTDOCK_DISABLE_LARK_LISTENER 重启后，开启监听才能接收消息。'
        : '取消该禁听配置并重启后，开启监听才能接收消息。';
  return {
    botPipelineHint: shortVia,
    botToggleDescription: `${prefix}，保存值不受影响`,
    pipelineBannerDescription: `${prefix}，所有机器人的 WS 长连接与表情事件均不会接收。`,
    reactionTriggerBannerDescription: `${prefix}，所有入站表情事件暂不接收；可在监听链路面板查看详情。`,
    registrationNotice: `${prefix}；${removeHint}`,
    avatarBannerText: `${prefix}，不会建立 WebSocket 长连接；保存的监听偏好不受影响。`,
    avatarCardDescription: `${prefix}，长连接与定时补收均处于禁用状态。`,
    avatarLiveLinkLabel: `进程已禁听 (${tag})`,
    avatarPipelineHint: shortVia,
    reactionSourceDetail: `${prefix}，reaction 事件不会到达`
  };
}

export interface LocalOnlyCopy {
  /** 「在手机上打开」无可用局域网地址时的提示文案 */
  emptyReason: string;
  /** 「局域网访问」区域副标题（非桌面端） */
  hostNotice: string;
}

/** 统一前端中英双语本机回环限制提示文案。 */
export function formatLocalOnlyCopy(
  source?: StartupFlagSource,
  locale: Locale = 'zh-CN'
): LocalOnlyCopy {
  if (locale === 'en-US') {
    switch (source) {
      case 'cli':
        return {
          emptyReason: 'Service is listening on localhost only via --local-only. Remove --local-only and restart with agent-dock --host 0.0.0.0 to allow mobile access.',
          hostNotice: 'Listener host is restricted to localhost by --local-only.'
        };
      case 'env':
        return {
          emptyReason: 'Service is listening on localhost only via AGENTDOCK_LOCAL_ONLY=true. Unset AGENTDOCK_LOCAL_ONLY and restart with agent-dock --host 0.0.0.0 to allow mobile access.',
          hostNotice: 'Listener host is restricted to localhost by AGENTDOCK_LOCAL_ONLY=true.'
        };
      case 'both':
        return {
          emptyReason: 'Service is listening on localhost only via --local-only and AGENTDOCK_LOCAL_ONLY=true. Remove both and restart with agent-dock --host 0.0.0.0 to allow mobile access.',
          hostNotice: 'Listener host is restricted to localhost by --local-only and AGENTDOCK_LOCAL_ONLY=true.'
        };
      default:
        return {
          emptyReason: 'Service is listening on localhost only (--local-only, AGENTDOCK_LOCAL_ONLY=true, or a loopback host). Remove the local-only restriction and restart with agent-dock --host 0.0.0.0 to allow mobile access.',
          hostNotice: 'Listener host is controlled by server startup flags or environment variables.'
        };
    }
  }

  switch (source) {
    case 'cli':
      return {
        emptyReason: '当前服务已通过 --local-only 仅监听本机回环。去掉 --local-only 并用 agent-dock --host 0.0.0.0 重启后，手机才能访问。',
        hostNotice: '当前服务由启动参数（--local-only）限制为仅本机监听。'
      };
    case 'env':
      return {
        emptyReason: '当前服务已通过环境变量 AGENTDOCK_LOCAL_ONLY=true 仅监听本机回环。取消 AGENTDOCK_LOCAL_ONLY 并用 agent-dock --host 0.0.0.0 重启后，手机才能访问。',
        hostNotice: '当前服务由环境变量（AGENTDOCK_LOCAL_ONLY=true）限制为仅本机监听。'
      };
    case 'both':
      return {
        emptyReason: '当前服务同时通过 --local-only 与环境变量 AGENTDOCK_LOCAL_ONLY=true 仅监听本机回环。取消这两项限制并用 agent-dock --host 0.0.0.0 重启后，手机才能访问。',
        hostNotice: '当前服务由启动参数（--local-only）与环境变量（AGENTDOCK_LOCAL_ONLY=true）限制为仅本机监听。'
      };
    default:
      return {
        emptyReason: '当前服务仅监听本机回环（--local-only、AGENTDOCK_LOCAL_ONLY=true 或本机回环地址）。取消本机限制并用 agent-dock --host 0.0.0.0 重启后，手机才能访问。',
        hostNotice: '服务端监听设置由启动参数或环境变量决定。'
      };
  }
}
