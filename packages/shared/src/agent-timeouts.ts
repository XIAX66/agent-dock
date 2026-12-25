import { z } from 'zod';
import type { Locale } from './i18n/index.js';

/** 默认等待模型响应无输出超时（秒）：10 分钟。 */
export const DEFAULT_AGENT_MODEL_TIMEOUT_SECONDS = 600;
/** 默认高思考深度（high）自动放宽后的模型等待超时（秒）：12.5 分钟。 */
export const DEFAULT_AGENT_MODEL_TIMEOUT_HIGH_EFFORT_SECONDS = 750;
/** 默认超高思考深度（xhigh / max / ultra）自动放宽后的模型等待超时（秒）：15 分钟。 */
export const DEFAULT_AGENT_MODEL_TIMEOUT_XHIGH_EFFORT_SECONDS = 900;
/** 默认工具执行中无活动超时（秒）：30 分钟。 */
export const DEFAULT_AGENT_TOOL_TIMEOUT_SECONDS = 1800;

/** 允许配置的超时合法下界与上界（秒）：30 秒 – 24 小时（远低于 Node 32 位定时器上限）。 */
export const AGENT_TIMEOUT_MIN_SECONDS = 30;
export const AGENT_TIMEOUT_MAX_SECONDS = 86_400;

/** 设置页常用快捷时长档位（秒）。 */
export const AGENT_MODEL_TIMEOUT_PRESETS = [600, 900, 1200, 1800, 3600] as const;
export const AGENT_TOOL_TIMEOUT_PRESETS = [900, 1800, 3600, 7200] as const;

/** 支持通过环境变量覆写模型等待 / 工具执行无活动超时的键名。 */
export const AGENT_TIMEOUT_ENV_KEYS = {
  modelIdleMs: 'AGENTDOCK_MODEL_IDLE_TIMEOUT_MS',
  toolIdleMs: 'AGENTDOCK_TOOL_IDLE_TIMEOUT_MS',
  modelTimeoutSeconds: 'AGENTDOCK_MODEL_TIMEOUT_SECONDS',
  toolTimeoutSeconds: 'AGENTDOCK_TOOL_TIMEOUT_SECONDS'
} as const;

export function isValidAgentTimeoutSeconds(value: unknown): value is number {
  return typeof value === 'number'
    && Number.isInteger(value)
    && value >= AGENT_TIMEOUT_MIN_SECONDS
    && value <= AGENT_TIMEOUT_MAX_SECONDS;
}

function createAgentTimeoutOverrideSchema(label: string) {
  return z.union([z.number(), z.null()]).superRefine((raw, ctx) => {
    if (raw === null) return;
    if (!Number.isFinite(raw) || !Number.isInteger(raw)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `${label}需为整数秒（${AGENT_TIMEOUT_MIN_SECONDS}–${AGENT_TIMEOUT_MAX_SECONDS}）`
      });
      return;
    }
    if (raw < AGENT_TIMEOUT_MIN_SECONDS || raw > AGENT_TIMEOUT_MAX_SECONDS) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `${label}需在 ${AGENT_TIMEOUT_MIN_SECONDS}–${AGENT_TIMEOUT_MAX_SECONDS} 秒之间`
      });
    }
  }).transform(raw => (raw === null ? undefined : raw));
}

/**
 * Agent 等待模型响应超时覆写 Schema：
 * - 允许传 `null` 或省略以清空自定义覆写，恢复自动策略（含思考深度自动放宽与环境变量回退）；
 * - 显式传值需为 30–86400 之间的整数秒。
 */
export const agentModelTimeoutSchema = createAgentTimeoutOverrideSchema('等待模型响应超时');

/**
 * Agent 工具执行超时覆写 Schema：
 * - 允许传 `null` 或省略以清空自定义覆写，恢复自动策略（默认不低于 1800 秒与模型等待超时）；
 * - 显式传值需为 30–86400 之间的整数秒。
 */
export const agentToolTimeoutSchema = createAgentTimeoutOverrideSchema('工具执行超时');

export interface AgentTimeoutEnvOverrides {
  modelTimeoutSeconds?: number;
  toolTimeoutSeconds?: number;
}

function parsePositiveEnvSeconds(
  env: Record<string, string | undefined> | undefined,
  msKey: string,
  secondsKey: string
): number | undefined {
  if (!env) return undefined;
  const rawMs = env[msKey]?.trim();
  if (rawMs) {
    const parsedMs = Number(rawMs);
    if (Number.isFinite(parsedMs) && parsedMs > 0) {
      return Math.max(1, Math.round(parsedMs / 1_000));
    }
  }
  const rawSeconds = env[secondsKey]?.trim();
  if (rawSeconds) {
    const parsedSeconds = Number(rawSeconds);
    if (Number.isFinite(parsedSeconds) && parsedSeconds > 0) {
      return Math.max(1, Math.round(parsedSeconds));
    }
  }
  return undefined;
}

/** 解析环境变量中生效的模型/工具超时覆写（秒），优先级与运行时一致：*_IDLE_TIMEOUT_MS > *_TIMEOUT_SECONDS。 */
export function parseAgentTimeoutEnvOverrides(
  env?: Record<string, string | undefined>
): AgentTimeoutEnvOverrides {
  const modelTimeoutSeconds = parsePositiveEnvSeconds(
    env,
    AGENT_TIMEOUT_ENV_KEYS.modelIdleMs,
    AGENT_TIMEOUT_ENV_KEYS.modelTimeoutSeconds
  );
  const toolTimeoutSeconds = parsePositiveEnvSeconds(
    env,
    AGENT_TIMEOUT_ENV_KEYS.toolIdleMs,
    AGENT_TIMEOUT_ENV_KEYS.toolTimeoutSeconds
  );
  return {
    ...(modelTimeoutSeconds !== undefined ? { modelTimeoutSeconds } : {}),
    ...(toolTimeoutSeconds !== undefined ? { toolTimeoutSeconds } : {})
  };
}

/** 将秒数格式化为简洁自然的中英文时长（用于摘要芯片与辅助标签）。 */
export function formatAgentTimeoutDuration(seconds: number, locale: Locale = 'zh-CN'): string {
  const safe = Math.max(0, Math.round(seconds));
  if (safe >= 3600 && safe % 3600 === 0) {
    const hours = safe / 3600;
    return locale === 'en-US' ? `${hours}h` : `${hours} 小时`;
  }
  if (safe >= 3600 && safe % 60 === 0) {
    const hours = Math.floor(safe / 3600);
    const mins = (safe % 3600) / 60;
    return locale === 'en-US' ? `${hours}h ${mins}m` : `${hours} 小时 ${mins} 分`;
  }
  if (safe >= 60 && safe % 60 === 0) {
    const mins = safe / 60;
    return locale === 'en-US' ? `${mins}m` : `${mins} 分钟`;
  }
  if (safe >= 60) {
    const mins = Math.floor(safe / 60);
    const secs = safe % 60;
    return locale === 'en-US' ? `${mins}m ${secs}s` : `${mins} 分 ${secs} 秒`;
  }
  return locale === 'en-US' ? `${safe}s` : `${safe} 秒`;
}
