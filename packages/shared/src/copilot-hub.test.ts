import { describe, expect, it } from 'vitest';
import { isAgentIdentityLeakAsModel, sanitizeStewardModel, type StewardAgentOption } from './copilot-hub.js';

const AGENTS: StewardAgentOption[] = [
  { id: 'antigravity', name: 'Google Antigravity' },
  { id: 'codex', name: 'Codex', model: 'gpt-5.4' },
  { id: 'claude', name: 'Claude Code' }
];

describe('copilot-hub steward model sanitization (Issue #133)', () => {
  it('detects agent display names and agent IDs leaked into steward.model (case-insensitive)', () => {
    expect(isAgentIdentityLeakAsModel('Google Antigravity', AGENTS)).toBe(true);
    expect(isAgentIdentityLeakAsModel('  google antigravity  ', AGENTS)).toBe(true);
    expect(isAgentIdentityLeakAsModel('antigravity', AGENTS)).toBe(true);
    expect(isAgentIdentityLeakAsModel('Codex', AGENTS)).toBe(true);
    expect(isAgentIdentityLeakAsModel('codex', AGENTS)).toBe(true);
    expect(isAgentIdentityLeakAsModel('Claude Code', AGENTS)).toBe(true);
    expect(isAgentIdentityLeakAsModel('claude', AGENTS)).toBe(true);

    expect(isAgentIdentityLeakAsModel('gemini-4-neon', AGENTS)).toBe(false);
    expect(isAgentIdentityLeakAsModel('gpt-5.4', AGENTS)).toBe(false);
    expect(isAgentIdentityLeakAsModel('rules', AGENTS)).toBe(false);
    expect(isAgentIdentityLeakAsModel('', AGENTS)).toBe(false);
    expect(isAgentIdentityLeakAsModel(undefined, AGENTS)).toBe(false);
  });

  it('sanitizes rules, blank strings, and leaked agent names/IDs to undefined while keeping real model IDs', () => {
    expect(sanitizeStewardModel('Google Antigravity', AGENTS)).toBeUndefined();
    expect(sanitizeStewardModel('antigravity', AGENTS)).toBeUndefined();
    expect(sanitizeStewardModel('rules', AGENTS)).toBeUndefined();
    expect(sanitizeStewardModel('   ', AGENTS)).toBeUndefined();
    expect(sanitizeStewardModel(undefined, AGENTS)).toBeUndefined();

    expect(sanitizeStewardModel('  gemini-4-neon  ', AGENTS)).toBe('gemini-4-neon');
    expect(sanitizeStewardModel('claude-opus-5-5', AGENTS)).toBe('claude-opus-5-5');
    expect(sanitizeStewardModel('gpt-5.4', AGENTS)).toBe('gpt-5.4');
  });

  it('allows a model ID that explicitly exists in validModelIds even if it coincides with an agent ID/name', () => {
    const validIds = new Set(['codex', 'gpt-5.4']);
    expect(isAgentIdentityLeakAsModel('codex', AGENTS, validIds)).toBe(false);
    expect(sanitizeStewardModel('codex', AGENTS, validIds)).toBe('codex');
    // Still rejects display names absent from validModelIds
    expect(isAgentIdentityLeakAsModel('Google Antigravity', AGENTS, validIds)).toBe(true);
    expect(sanitizeStewardModel('Google Antigravity', AGENTS, validIds)).toBeUndefined();
  });
});
