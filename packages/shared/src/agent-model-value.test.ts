import { describe, expect, it } from 'vitest';
import {
  decodeOpaqueModelValue,
  formatModelDisplayId,
  isOpaqueModelValue,
  resolveAdvertisedModelValue
} from './agent-model-value.js';

describe('agent-model-value', () => {
  const DSH_FLASH = '["magpie","workbuddy/deepseek-v4.1-flash"]';
  const DSH_GLM = '["magpie","workbuddy/glm-5.4"]';
  const DSH_DIRECT_DS = '["deepseek","deepseek-chat"]';

  describe('decodeOpaqueModelValue & isOpaqueModelValue', () => {
    it('decodes valid 2-element string tuple JSON arrays', () => {
      expect(decodeOpaqueModelValue(DSH_FLASH)).toEqual({
        provider: 'magpie',
        model: 'workbuddy/deepseek-v4.1-flash'
      });
      expect(decodeOpaqueModelValue('  ["deepseek", "deepseek-chat"]  ')).toEqual({
        provider: 'deepseek',
        model: 'deepseek-chat'
      });
      expect(isOpaqueModelValue(DSH_FLASH)).toBe(true);
    });

    it('returns undefined for plain model IDs, slash-containing IDs, and malformed arrays', () => {
      for (const value of [
        '',
        'gpt-5.4',
        'openai/gpt-5.4',
        'workbuddy/deepseek-v4.1-flash',
        'anthropic/claude-opus-4-6[1m]',
        'grok-4.6[effort=high]',
        '[]',
        '["only-one"]',
        '["a","b","c"]',
        '["", "model"]',
        '["provider", ""]',
        '[1, "model"]',
        '["broken",',
        null,
        undefined,
        42
      ]) {
        expect(decodeOpaqueModelValue(value)).toBeUndefined();
        expect(isOpaqueModelValue(value)).toBe(false);
      }
    });
  });

  describe('formatModelDisplayId', () => {
    it('formats opaque tuple values as provider/model without duplicating provider prefix', () => {
      expect(formatModelDisplayId(DSH_FLASH)).toBe('magpie/workbuddy/deepseek-v4.1-flash');
      expect(formatModelDisplayId(DSH_DIRECT_DS)).toBe('deepseek/deepseek-chat');
      expect(formatModelDisplayId('["magpie","magpie/workbuddy/deepseek-v4.1-flash"]')).toBe(
        'magpie/workbuddy/deepseek-v4.1-flash'
      );
    });

    it('preserves non-opaque model IDs verbatim', () => {
      expect(formatModelDisplayId('gpt-5.4')).toBe('gpt-5.4');
      expect(formatModelDisplayId('openai/gpt-5.4')).toBe('openai/gpt-5.4');
      expect(formatModelDisplayId('workbuddy/deepseek-v4.1-flash[1m]')).toBe('workbuddy/deepseek-v4.1-flash[1m]');
      expect(formatModelDisplayId('foo[beta]')).toBe('foo[beta]');
    });
  });

  describe('resolveAdvertisedModelValue', () => {
    it('matches wire values, decoded display IDs, and unique suffix model IDs against opaque catalogs', () => {
      const catalog = [DSH_FLASH, DSH_GLM, DSH_DIRECT_DS];
      expect(resolveAdvertisedModelValue(DSH_FLASH, catalog)).toBe(DSH_FLASH);
      expect(resolveAdvertisedModelValue('magpie/workbuddy/deepseek-v4.1-flash', catalog)).toBe(DSH_FLASH);
      expect(resolveAdvertisedModelValue('MAGPIE/WORKBUDDY/GLM-5.4', catalog)).toBe(DSH_GLM);
      expect(resolveAdvertisedModelValue('workbuddy/deepseek-v4.1-flash', catalog)).toBe(DSH_FLASH);
      expect(resolveAdvertisedModelValue('deepseek-chat', catalog)).toBe(DSH_DIRECT_DS);
    });

    it('refuses ambiguous unprefixed suffix matches across multiple providers', () => {
      const ambiguous = [
        '["magpie","deepseek-chat"]',
        '["deepseek","deepseek-chat"]'
      ];
      expect(resolveAdvertisedModelValue('deepseek-chat', ambiguous)).toBeUndefined();
      expect(resolveAdvertisedModelValue('magpie/deepseek-chat', ambiguous)).toBe('["magpie","deepseek-chat"]');
      expect(resolveAdvertisedModelValue('deepseek/deepseek-chat', ambiguous)).toBe('["deepseek","deepseek-chat"]');
    });

    it('never fabricates JSON arrays and never mis-resolves non-dsh slash model IDs', () => {
      const nonDshCatalog = [
        'openai/gpt-5.4',
        'anthropic/claude-opus-4-6',
        'workbuddy/deepseek-v4.1-flash',
        'gemini-4-neon'
      ];
      expect(resolveAdvertisedModelValue('openai/gpt-5.4', nonDshCatalog)).toBe('openai/gpt-5.4');
      expect(resolveAdvertisedModelValue('OPENAI/GPT-5.4', nonDshCatalog)).toBe('openai/gpt-5.4');
      // Non-opaque catalog must NOT perform opaque suffix matching or fabricate arrays
      expect(resolveAdvertisedModelValue('gpt-5.4', nonDshCatalog)).toBeUndefined();
      expect(resolveAdvertisedModelValue('unknown/model-x', nonDshCatalog)).toBeUndefined();
      expect(resolveAdvertisedModelValue('unknown/model-x', [DSH_FLASH])).toBeUndefined();
    });
  });
});
