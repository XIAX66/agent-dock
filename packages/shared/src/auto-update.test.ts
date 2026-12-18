import { describe, expect, it } from 'vitest';
import {
  DEFAULT_AUTO_UPDATE_POLICY,
  evaluateAutoUpdateWindow,
  isOvernightAutoUpdateWindow,
  normalizeAutoUpdateDistTag,
  normalizeAutoUpdatePolicy,
  normalizeAutoUpdateRegistry,
  parseAutoUpdatePolicyPatch,
  parseClockTimeMinutes,
  totalBusyWorkloadCount
} from './auto-update.js';

describe('auto-update shared policy & window evaluation', () => {
  it('defaults to strictly opt-in (autoCheck=false, autoInstall=false)', () => {
    expect(DEFAULT_AUTO_UPDATE_POLICY.autoCheck).toBe(false);
    expect(DEFAULT_AUTO_UPDATE_POLICY.autoInstall).toBe(false);
    expect(DEFAULT_AUTO_UPDATE_POLICY.onlyWhenIdle).toBe(true);
    expect(DEFAULT_AUTO_UPDATE_POLICY.window.enabled).toBe(false);
    expect(DEFAULT_AUTO_UPDATE_POLICY.distTag).toBeUndefined();
    expect(DEFAULT_AUTO_UPDATE_POLICY.registry).toBeUndefined();
  });

  it('validates and normalizes policy patches strictly', () => {
    // Enabling autoInstall automatically enables autoCheck
    const enabled = parseAutoUpdatePolicyPatch({ autoInstall: true });
    expect(enabled.policy.autoCheck).toBe(true);
    expect(enabled.policy.autoInstall).toBe(true);

    // Disabling autoCheck automatically disables autoInstall
    const disabled = parseAutoUpdatePolicyPatch({ autoCheck: false }, enabled.policy);
    expect(disabled.policy.autoCheck).toBe(false);
    expect(disabled.policy.autoInstall).toBe(false);

    // Explicit conflict is rejected
    expect(() => parseAutoUpdatePolicyPatch({ autoCheck: false, autoInstall: true })).toThrow(/requires autoCheck/i);

    // Invalid time / timezone / range / registry / distTag rejected
    expect(() => parseAutoUpdatePolicyPatch({ window: { start: '25:00' } })).toThrow(/HH:MM/);
    expect(() => parseAutoUpdatePolicyPatch({ window: { end: '3:00' } })).toThrow(/HH:MM/);
    expect(() => parseAutoUpdatePolicyPatch({ window: { timezone: 'Mars/Olympus' } })).toThrow(/timezone/i);
    expect(() => parseAutoUpdatePolicyPatch({ checkIntervalMinutes: 5 })).toThrow(/between 15 and 1440/);
    expect(() => parseAutoUpdatePolicyPatch({ idleMinutes: -1 })).toThrow(/between 0 and 120/);
    expect(() => parseAutoUpdatePolicyPatch({ maxDeferMinutes: 9999 })).toThrow(/between 0 and 1440/);
    expect(() => parseAutoUpdatePolicyPatch({ distTag: '0.4.30' })).toThrow(/dist-tag/i);
    expect(() => parseAutoUpdatePolicyPatch({ registry: 'ftp://example.com' })).toThrow(/http:\/\/ or https:\/\//);
    expect(() => parseAutoUpdatePolicyPatch({ registry: 'https://user:secret@bnpm.example.com' })).toThrow(/embedded credentials/i);

    // Valid custom bnpm registry & distTag & reset to auto
    const custom = parseAutoUpdatePolicyPatch({
      autoCheck: true,
      checkIntervalMinutes: 60,
      distTag: 'beta',
      registry: 'https://bnpm.internal.example.com/',
      window: { enabled: true, start: '23:00', end: '05:00', timezone: 'Asia/Singapore' },
      resetBackoff: true
    });
    expect(custom.resetBackoff).toBe(true);
    expect(custom.policy.distTag).toBe('beta');
    expect(custom.policy.registry).toBe('https://bnpm.internal.example.com');
    expect(custom.policy.window).toEqual({ enabled: true, start: '23:00', end: '05:00', timezone: 'Asia/Singapore' });

    const cleared = parseAutoUpdatePolicyPatch({ distTag: 'auto', registry: null, window: { timezone: '' } }, custom.policy);
    expect(cleared.policy.distTag).toBeUndefined();
    expect(cleared.policy.registry).toBeUndefined();
    expect(cleared.policy.window.timezone).toBeUndefined();
  });

  it('tolerates corrupted stored values during normalizeAutoUpdatePolicy', () => {
    const recovered = normalizeAutoUpdatePolicy({
      autoCheck: true,
      checkIntervalMinutes: 99999,
      idleMinutes: -5,
      window: { enabled: true, start: 'bad', end: '99:99', timezone: 'Invalid/Zone' },
      distTag: 'bad;tag',
      registry: 'not-a-url'
    });
    expect(recovered.autoCheck).toBe(true);
    expect(recovered.checkIntervalMinutes).toBe(1440);
    expect(recovered.idleMinutes).toBe(0);
    expect(recovered.window.start).toBe('03:00');
    expect(recovered.window.end).toBe('06:00');
    expect(recovered.window.timezone).toBeUndefined();
    expect(recovered.distTag).toBeUndefined();
    expect(recovered.registry).toBeUndefined();
  });

  it('evaluates same-day windows accurately in Asia/Singapore (UTC+8)', () => {
    const win = { enabled: true, start: '03:00', end: '06:00', timezone: 'Asia/Singapore' };
    // 2026-12-18 02:59 SGT == 2026-12-17T18:59:00Z
    const before = evaluateAutoUpdateWindow(Date.parse('2026-12-17T18:59:00Z'), win);
    expect(before.inWindow).toBe(false);
    expect(before.nextWindowStartAt).toBe(Date.parse('2026-12-17T19:00:00Z'));

    // 03:00 SGT (inclusive start)
    expect(evaluateAutoUpdateWindow(Date.parse('2026-12-17T19:00:00Z'), win).inWindow).toBe(true);
    // 05:59 SGT
    expect(evaluateAutoUpdateWindow(Date.parse('2026-12-17T21:59:00Z'), win).inWindow).toBe(true);
    // 06:00 SGT (exclusive end) -> next window is tomorrow 03:00 SGT
    const atEnd = evaluateAutoUpdateWindow(Date.parse('2026-12-17T22:00:00Z'), win);
    expect(atEnd.inWindow).toBe(false);
    expect(atEnd.nextWindowStartAt).toBe(Date.parse('2026-12-18T19:00:00Z'));
  });

  it('evaluates cross-midnight (overnight) windows accurately', () => {
    const win = { enabled: true, start: '23:00', end: '05:00', timezone: 'Asia/Singapore' };
    expect(isOvernightAutoUpdateWindow(win)).toBe(true);

    // 22:59 SGT == 14:59Z -> outside, opens at 23:00 SGT (15:00Z)
    const before = evaluateAutoUpdateWindow(Date.parse('2026-12-18T14:59:00Z'), win);
    expect(before.inWindow).toBe(false);
    expect(before.nextWindowStartAt).toBe(Date.parse('2026-12-18T15:00:00Z'));

    // 23:00 SGT -> inside
    expect(evaluateAutoUpdateWindow(Date.parse('2026-12-18T15:00:00Z'), win).inWindow).toBe(true);
    // 00:00 SGT -> inside
    expect(evaluateAutoUpdateWindow(Date.parse('2026-12-18T16:00:00Z'), win).inWindow).toBe(true);
    // 04:59 SGT -> inside
    expect(evaluateAutoUpdateWindow(Date.parse('2026-12-18T20:59:00Z'), win).inWindow).toBe(true);
    // 05:00 SGT -> outside, next opens same day 23:00 SGT (2026-12-19T15:00:00Z)
    const after = evaluateAutoUpdateWindow(Date.parse('2026-12-18T21:00:00Z'), win);
    expect(after.inWindow).toBe(false);
    expect(after.nextWindowStartAt).toBe(Date.parse('2026-12-19T15:00:00Z'));
  });

  it('respects different timezones and DST transitions for the same instant', () => {
    // 2026-03-08 is US Spring Forward (America/New_York skips 02:00->03:00 EST->EDT)
    const instant = Date.parse('2026-03-08T06:30:00Z'); // 01:30 EST in NY, 14:30 SGT in Singapore
    const ny = evaluateAutoUpdateWindow(instant, { enabled: true, start: '03:30', end: '05:00', timezone: 'America/New_York' });
    expect(ny.inWindow).toBe(false);
    // 03:30 EDT on 2026-03-08 is 07:30Z (1 hour after 01:30 EST because 02:00 is skipped!)
    expect(ny.nextWindowStartAt).toBe(Date.parse('2026-03-08T07:30:00Z'));

    const sg = evaluateAutoUpdateWindow(instant, { enabled: true, start: '14:00', end: '15:00', timezone: 'Asia/Singapore' });
    expect(sg.inWindow).toBe(true);
  });

  it('treats disabled or equal-bounds window as always open and computes busy totals safely', () => {
    expect(evaluateAutoUpdateWindow(Date.now(), { enabled: false, start: '03:00', end: '06:00' }).inWindow).toBe(true);
    expect(evaluateAutoUpdateWindow(Date.now(), { enabled: true, start: '03:00', end: '03:00', timezone: 'UTC' }).inWindow).toBe(true);
    expect(parseClockTimeMinutes('00:00')).toBe(0);
    expect(parseClockTimeMinutes('23:59')).toBe(1439);
    expect(parseClockTimeMinutes('24:00')).toBeUndefined();
    expect(normalizeAutoUpdateDistTag('  latest  ')).toBe('latest');
    expect(normalizeAutoUpdateRegistry('https://registry.npmjs.org///')).toBe('https://registry.npmjs.org');
    expect(totalBusyWorkloadCount({
      activeTurns: 1,
      activeTasks: 2,
      queuedTasks: 1,
      activeProcesses: 0,
      pendingPermissions: 1,
      activeLarkTurns: 1
    })).toBe(6);
  });
});
