import { describe, expect, it } from 'vitest';
import { isPaperReadingAllowed } from './paper-access';

describe('isPaperReadingAllowed', () => {
  it('denies reading while capabilities are unknown', () => {
    expect(isPaperReadingAllowed(undefined)).toBe(false);
    expect(isPaperReadingAllowed(null)).toBe(false);
    expect(isPaperReadingAllowed({})).toBe(false);
  });

  it('blocks session share viewers and keeps master open', () => {
    expect(isPaperReadingAllowed({ accessKind: 'session', paperReading: false })).toBe(false);
    expect(isPaperReadingAllowed({ accessKind: 'session' })).toBe(false);
    expect(isPaperReadingAllowed({ accessKind: 'master', paperReading: true })).toBe(true);
    expect(isPaperReadingAllowed({ accessKind: 'master' })).toBe(true);
    expect(isPaperReadingAllowed({ paperReading: false })).toBe(false);
    expect(isPaperReadingAllowed({ paperReading: true })).toBe(true);
  });
});
