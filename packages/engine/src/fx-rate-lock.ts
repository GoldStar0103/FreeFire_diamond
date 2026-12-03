/**
 * Resolving which USD/MXN rate applies to a given order's completion date.
 *
 * Deliberately a pure function with no store dependency, same spirit as
 * `ticketsForLp`/`decideLevelPassOutcome`: the DB adapter
 * (`fx-rate-locks.ts`) is only responsible for persistence and the overlap
 * query, this is only responsible for picking the right lock once the
 * candidates for a range are already in hand.
 */

export interface FxRateLock {
  periodStart: Date;
  periodEnd: Date;
  rate: number;
}

/**
 * `date` falls in at most one daily lock and at most one weekly lock (a day
 * is never closed twice, nor is a week — `fx-rate-locks.ts`'s unique index
 * enforces that), but a day can fall inside both a daily lock AND the weekly
 * lock that contains it. The daily one wins — it's the more specific record
 * of what actually happened that day. Falls back to `liveRate` when no lock
 * covers `date` at all, i.e. the period hasn't been closed yet.
 */
export function resolveFxRateForDate(locks: FxRateLock[], date: Date, liveRate: number): number {
  let best: FxRateLock | null = null;
  for (const lock of locks) {
    if (date < lock.periodStart || date >= lock.periodEnd) continue;
    const isNarrower =
      best === null || lock.periodEnd.getTime() - lock.periodStart.getTime() < best.periodEnd.getTime() - best.periodStart.getTime();
    if (isNarrower) best = lock;
  }
  return best?.rate ?? liveRate;
}
