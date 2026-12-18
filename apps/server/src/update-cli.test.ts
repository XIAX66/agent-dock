import { describe, expect, it, vi } from 'vitest';
import { DEFAULT_AUTO_UPDATE_POLICY, type SelfUpdateStatus } from '@agent-dock/agent-dock-shared';
import {
  buildUpdatePolicyPatchFromCli,
  formatSelfUpdateStatusText,
  runUpdatePolicySet,
  runUpdatePolicyShow,
  runUpdateStatus
} from './update-cli.js';

const sampleStatus: SelfUpdateStatus = {
  currentVersion: '0.4.31',
  distTag: 'latest',
  latestVersion: '0.4.32',
  updateAvailable: true,
  canUpdate: true,
  updating: false,
  runtime: 'daemon',
  checkedAt: Date.parse('2026-12-18T10:00:00Z'),
  policy: {
    ...DEFAULT_AUTO_UPDATE_POLICY,
    autoCheck: true,
    autoInstall: true,
    window: { enabled: true, start: '23:00', end: '05:00', timezone: 'Asia/Singapore' }
  },
  autoUpdate: {
    schedulerActive: true,
    effectiveDistTag: 'latest',
    effectiveTimezone: 'Asia/Singapore',
    inWindow: false,
    nextCheckAt: Date.parse('2026-12-18T10:30:00Z'),
    nextAttemptAt: Date.parse('2026-12-18T15:00:00Z'),
    lastAction: 'deferred',
    lastSkipReason: 'outside_window',
    lastSkipDetail: 'outside install window 23:00-05:00 (Asia/Singapore)',
    deferTimedOut: false,
    consecutiveFailures: 0
  }
};

describe('update CLI helpers', () => {
  it('builds structured policy patches and rejects empty/non-integer options', () => {
    expect(() => buildUpdatePolicyPatchFromCli({})).toThrow(/至少提供/);
    expect(() => buildUpdatePolicyPatchFromCli({ checkInterval: 'abc' })).toThrow(/必须是整数/);

    const patch = buildUpdatePolicyPatchFromCli({
      autoCheck: true,
      autoInstall: true,
      notify: false,
      checkInterval: '60',
      onlyWhenIdle: true,
      idleMinutes: '10',
      maxDeferMinutes: '180',
      window: true,
      windowStart: '23:00',
      windowEnd: '05:00',
      timezone: 'Asia/Singapore',
      distTag: 'beta',
      registry: 'https://bnpm.internal.example.com',
      resetBackoff: true
    });
    expect(patch).toEqual({
      autoCheck: true,
      autoInstall: true,
      notifyOnAvailable: false,
      checkIntervalMinutes: 60,
      onlyWhenIdle: true,
      idleMinutes: 10,
      maxDeferMinutes: 180,
      window: { enabled: true, start: '23:00', end: '05:00', timezone: 'Asia/Singapore' },
      distTag: 'beta',
      registry: 'https://bnpm.internal.example.com',
      resetBackoff: true
    });

    const resetPatch = buildUpdatePolicyPatchFromCli({ distTag: 'auto', registry: '', timezone: '' });
    expect(resetPatch).toEqual({
      distTag: null,
      registry: null,
      window: { timezone: null }
    });
  });

  it('calls daemon endpoints for update status and policy show/set', async () => {
    const call = vi.fn(async () => sampleStatus);
    const statusJson = await runUpdateStatus({ refresh: true, json: true }, { call });
    expect(call).toHaveBeenCalledWith('/api/system/update?refresh=1', 'GET');
    expect(JSON.parse(statusJson)).toMatchObject({ ok: true, currentVersion: '0.4.31', latestVersion: '0.4.32' });

    const policyJson = await runUpdatePolicyShow({ json: true }, { call });
    expect(JSON.parse(policyJson)).toMatchObject({ ok: true, runtime: 'daemon', canUpdate: true });

    const setText = await runUpdatePolicySet({ autoCheck: true, idleMinutes: '15' }, { call });
    expect(call).toHaveBeenCalledWith('/api/system/update/policy', 'PUT', { autoCheck: true, idleMinutes: 15 });
    expect(setText).toContain('0.4.31');
    expect(setText).toContain('23:00–05:00');
    expect(formatSelfUpdateStatusText(sampleStatus)).toContain('outside_window');
  });
});
