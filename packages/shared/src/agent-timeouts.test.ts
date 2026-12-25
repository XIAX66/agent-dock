import { describe, expect, it } from 'vitest';
import {
  AGENT_TIMEOUT_ENV_KEYS,
  AGENT_TIMEOUT_MAX_SECONDS,
  AGENT_TIMEOUT_MIN_SECONDS,
  DEFAULT_AGENT_MODEL_TIMEOUT_SECONDS,
  DEFAULT_AGENT_TOOL_TIMEOUT_SECONDS,
  agentConfigSchema,
  agentModelTimeoutSchema,
  agentToolTimeoutSchema,
  formatAgentTimeoutDuration,
  isValidAgentTimeoutSeconds,
  parseAgentTimeoutEnvOverrides
} from './index.js';

describe('agent-timeouts shared helpers & schema (Issue #193)', () => {
  it('validates bounds [30, 86400] integer seconds and normalizes null to undefined', () => {
    expect(isValidAgentTimeoutSeconds(AGENT_TIMEOUT_MIN_SECONDS)).toBe(true);
    expect(isValidAgentTimeoutSeconds(AGENT_TIMEOUT_MAX_SECONDS)).toBe(true);
    expect(isValidAgentTimeoutSeconds(DEFAULT_AGENT_MODEL_TIMEOUT_SECONDS)).toBe(true);
    expect(isValidAgentTimeoutSeconds(DEFAULT_AGENT_TOOL_TIMEOUT_SECONDS)).toBe(true);

    expect(isValidAgentTimeoutSeconds(29)).toBe(false);
    expect(isValidAgentTimeoutSeconds(0)).toBe(false);
    expect(isValidAgentTimeoutSeconds(-10)).toBe(false);
    expect(isValidAgentTimeoutSeconds(86_401)).toBe(false);
    expect(isValidAgentTimeoutSeconds(60.5)).toBe(false);
    expect(isValidAgentTimeoutSeconds(Number.NaN)).toBe(false);

    expect(agentModelTimeoutSchema.parse(1200)).toBe(1200);
    expect(agentModelTimeoutSchema.parse(null)).toBeUndefined();
    expect(agentToolTimeoutSchema.parse(3600)).toBe(3600);
    expect(agentToolTimeoutSchema.parse(null)).toBeUndefined();

    expect(() => agentModelTimeoutSchema.parse(10)).toThrow(/30–86400/);
    expect(() => agentModelTimeoutSchema.parse(90_000)).toThrow(/30–86400/);
    expect(() => agentModelTimeoutSchema.parse(120.5)).toThrow(/整数秒/);
    expect(() => agentToolTimeoutSchema.parse(0)).toThrow(/30–86400/);
    expect(() => agentToolTimeoutSchema.parse(100_000)).toThrow(/30–86400/);
  });

  it('integrates modelTimeout and toolTimeout into agentConfigSchema cleanly', () => {
    const parsed = agentConfigSchema.parse({
      id: 'codex',
      name: 'Codex',
      command: 'codex',
      modelTimeout: 1200,
      toolTimeout: 3600
    });
    expect(parsed.modelTimeout).toBe(1200);
    expect(parsed.toolTimeout).toBe(3600);

    const cleared = agentConfigSchema.parse({
      id: 'codex',
      name: 'Codex',
      command: 'codex',
      modelTimeout: null,
      toolTimeout: null
    });
    expect(cleared.modelTimeout).toBeUndefined();
    expect(cleared.toolTimeout).toBeUndefined();

    const rejected = agentConfigSchema.safeParse({
      id: 'codex',
      name: 'Codex',
      command: 'codex',
      modelTimeout: 5
    });
    expect(rejected.success).toBe(false);
  });

  it('parses environment overrides with ms > seconds precedence', () => {
    expect(parseAgentTimeoutEnvOverrides({})).toEqual({});
    expect(parseAgentTimeoutEnvOverrides({
      [AGENT_TIMEOUT_ENV_KEYS.modelTimeoutSeconds]: '1200',
      [AGENT_TIMEOUT_ENV_KEYS.toolTimeoutSeconds]: '3600'
    })).toEqual({
      modelTimeoutSeconds: 1200,
      toolTimeoutSeconds: 3600
    });
    expect(parseAgentTimeoutEnvOverrides({
      [AGENT_TIMEOUT_ENV_KEYS.modelIdleMs]: '900000',
      [AGENT_TIMEOUT_ENV_KEYS.modelTimeoutSeconds]: '1200',
      [AGENT_TIMEOUT_ENV_KEYS.toolIdleMs]: '2400000',
      [AGENT_TIMEOUT_ENV_KEYS.toolTimeoutSeconds]: '3600'
    })).toEqual({
      modelTimeoutSeconds: 900,
      toolTimeoutSeconds: 2400
    });
    expect(parseAgentTimeoutEnvOverrides({
      [AGENT_TIMEOUT_ENV_KEYS.modelTimeoutSeconds]: 'invalid',
      [AGENT_TIMEOUT_ENV_KEYS.toolTimeoutSeconds]: '-5'
    })).toEqual({});
  });

  it('formats durations cleanly in zh-CN and en-US', () => {
    expect(formatAgentTimeoutDuration(45, 'zh-CN')).toBe('45 秒');
    expect(formatAgentTimeoutDuration(45, 'en-US')).toBe('45s');
    expect(formatAgentTimeoutDuration(600, 'zh-CN')).toBe('10 分钟');
    expect(formatAgentTimeoutDuration(600, 'en-US')).toBe('10m');
    expect(formatAgentTimeoutDuration(750, 'zh-CN')).toBe('12 分 30 秒');
    expect(formatAgentTimeoutDuration(750, 'en-US')).toBe('12m 30s');
    expect(formatAgentTimeoutDuration(3600, 'zh-CN')).toBe('1 小时');
    expect(formatAgentTimeoutDuration(3600, 'en-US')).toBe('1h');
    expect(formatAgentTimeoutDuration(5400, 'zh-CN')).toBe('1 小时 30 分');
    expect(formatAgentTimeoutDuration(5400, 'en-US')).toBe('1h 30m');
  });
});
