import { describe, expect, it } from 'vitest';
import {
  agentExtraModelsSchema,
  areAgentExtraModelsEqual,
  isValidAgentExtraModelId,
  normalizeAgentExtraModels,
  parseAgentExtraModelsInput
} from './agent-extra-models.js';

describe('agent-extra-models helpers and schema', () => {
  it('validates model IDs and rejects empty or control-character values', () => {
    expect(isValidAgentExtraModelId('provider-a/model-x')).toBe(true);
    expect(isValidAgentExtraModelId('  workbuddy/claude-opus-4-6[1m]  ')).toBe(true);
    expect(isValidAgentExtraModelId('')).toBe(false);
    expect(isValidAgentExtraModelId('   ')).toBe(false);
    expect(isValidAgentExtraModelId('bad\0model')).toBe(false);
    expect(isValidAgentExtraModelId('bad\nmodel')).toBe(false);
  });

  it('normalizes arrays by trimming, skipping blanks, and deduplicating in order', () => {
    expect(normalizeAgentExtraModels([
      '  provider-a/model-x  ',
      '',
      '   ',
      'provider-b/model-y',
      'provider-a/model-x',
      'provider-c/model-z'
    ])).toEqual([
      'provider-a/model-x',
      'provider-b/model-y',
      'provider-c/model-z'
    ]);
    expect(normalizeAgentExtraModels(undefined)).toEqual([]);
  });

  it('parses newline, comma, and semicolon separated bulk input with deduplication', () => {
    const parsed = parseAgentExtraModelsInput(
      'provider-a/model-x, provider-b/model-y\nprovider-c/model-z；provider-a/model-x，provider-d/model-w; \n\n'
    );
    expect(parsed).toEqual([
      'provider-a/model-x',
      'provider-b/model-y',
      'provider-c/model-z',
      'provider-d/model-w'
    ]);
    expect(parseAgentExtraModelsInput('  \n , ;  ')).toEqual([]);
  });

  it('preserves commas inside bracketed opaque JSON array model IDs when splitting bulk input', () => {
    const raw = '["magpie","workbuddy/deepseek-v4.1-flash"], provider-a/model-x\n["deepseek","deepseek-chat"]';
    expect(parseAgentExtraModelsInput(raw)).toEqual([
      '["magpie","workbuddy/deepseek-v4.1-flash"]',
      'provider-a/model-x',
      '["deepseek","deepseek-chat"]'
    ]);
  });

  it('compares normalized extraModels lists accurately', () => {
    expect(areAgentExtraModelsEqual(['a', 'b'], [' a ', 'b', 'a'])).toBe(true);
    expect(areAgentExtraModelsEqual(['a', 'b'], ['b', 'a'])).toBe(false);
    expect(areAgentExtraModelsEqual(undefined, [])).toBe(true);
  });

  it('parses and validates via agentExtraModelsSchema', () => {
    expect(agentExtraModelsSchema.parse(['  m1 ', 'm2', 'm1', ''])).toEqual(['m1', 'm2']);
    expect(agentExtraModelsSchema.safeParse(['ok-model', 'bad\0id']).success).toBe(false);
    expect(agentExtraModelsSchema.safeParse(['line1\nline2']).success).toBe(false);
  });
});
