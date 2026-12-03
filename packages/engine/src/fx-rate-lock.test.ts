import { describe, expect, it } from 'vitest';
import { resolveFxRateForDate, type FxRateLock } from './fx-rate-lock.js';

const day = (iso: string): FxRateLock => ({
  periodStart: new Date(iso),
  periodEnd: new Date(new Date(iso).getTime() + 24 * 60 * 60 * 1000),
  rate: 19.5,
});

describe('resolveFxRateForDate', () => {
  it('falls back to the live rate when no lock covers the date', () => {
    expect(resolveFxRateForDate([], new Date('2026-12-01T18:00:00Z'), 21.0)).toBe(21.0);
  });

  it('uses the locked rate for a date inside that lock', () => {
    const locks = [day('2026-12-01T06:00:00Z')];
    expect(resolveFxRateForDate(locks, new Date('2026-12-01T18:00:00Z'), 21.0)).toBe(19.5);
  });

  it('does not apply a lock to a date outside its span', () => {
    const locks = [day('2026-12-01T06:00:00Z')];
    expect(resolveFxRateForDate(locks, new Date('2026-12-02T18:00:00Z'), 21.0)).toBe(21.0);
  });

  it('prefers the narrower (daily) lock over an overlapping weekly one', () => {
    const dailyLock: FxRateLock = {
      periodStart: new Date('2026-12-01T06:00:00Z'),
      periodEnd: new Date('2026-12-02T06:00:00Z'),
      rate: 19.5,
    };
    const weeklyLock: FxRateLock = {
      periodStart: new Date('2026-12-01T06:00:00Z'),
      periodEnd: new Date('2026-12-08T06:00:00Z'),
      rate: 20.1,
    };
    const date = new Date('2026-12-01T18:00:00Z');

    expect(resolveFxRateForDate([weeklyLock, dailyLock], date, 21.0)).toBe(19.5);
    expect(resolveFxRateForDate([dailyLock, weeklyLock], date, 21.0)).toBe(19.5);
  });

  it('is exclusive of periodEnd — a date at the boundary belongs to the next period', () => {
    const locks = [day('2026-12-01T06:00:00Z')];
    expect(resolveFxRateForDate(locks, new Date('2026-12-02T06:00:00Z'), 21.0)).toBe(21.0);
  });
});
