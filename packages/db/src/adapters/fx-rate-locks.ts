/**
 * Jose's "close the books" feature: locking the USD/MXN rate for a day or
 * week once it has fully elapsed, so a later change to the live rate
 * (`payment-settings.ts`'s `fx_usd_mxn`) never retroactively restates that
 * period's recharge cost. See `fx_rate_locks`'s own schema comment for why
 * this is the only thing a report needs to freeze.
 */

import { and, eq, gt, lt } from 'drizzle-orm';
import type { Database } from '../index.js';
import { fxRateLocks } from '../schema.js';
import { getFxRate } from './payment-settings.js';
import type { DateRange } from './mexico-city-time.js';

export type FxRateLockPeriod = 'daily' | 'weekly';

export interface FxRateLockRow {
  id: string;
  periodType: FxRateLockPeriod;
  periodStart: Date;
  periodEnd: Date;
  rate: number;
  closedByAdminId: string;
  createdAt: Date;
}

export type CloseFxPeriodResult =
  | { ok: true; rate: number }
  | { ok: false; reason: 'not_elapsed' }
  | { ok: false; reason: 'already_closed' };

/**
 * Locks today's live rate in for `[periodStart, periodEnd)`. Refuses a
 * period that has not fully elapsed yet — closing "today" before it's over
 * would freeze a rate for recharges that haven't happened yet. Permanent
 * once written: a second close attempt on the same `(periodType,
 * periodStart)` finds the unique index already occupied and reports
 * `already_closed` rather than throwing or overwriting.
 */
export async function closeFxPeriod(
  db: Database,
  input: { periodType: FxRateLockPeriod; periodStart: Date; periodEnd: Date },
  adminUserId: string,
  now: Date = new Date(),
): Promise<CloseFxPeriodResult> {
  if (input.periodEnd > now) return { ok: false, reason: 'not_elapsed' };

  const rate = await getFxRate(db);

  const [row] = await db
    .insert(fxRateLocks)
    .values({
      periodType: input.periodType,
      periodStart: input.periodStart,
      periodEnd: input.periodEnd,
      rate: String(rate),
      closedByAdminId: adminUserId,
    })
    .onConflictDoNothing({ target: [fxRateLocks.periodType, fxRateLocks.periodStart] })
    .returning({ id: fxRateLocks.id });

  if (!row) return { ok: false, reason: 'already_closed' };
  return { ok: true, rate };
}

/** Every lock whose span overlaps `range` — a handful of rows at most for any real report. */
export async function listFxRateLocksInRange(db: Database, range: DateRange): Promise<FxRateLockRow[]> {
  const rows = await db
    .select()
    .from(fxRateLocks)
    .where(and(lt(fxRateLocks.periodStart, range.end), gt(fxRateLocks.periodEnd, range.start)));

  return rows.map(toRow);
}

/** Exact lookup, for the admin page to show "already closed" state for the period on screen. */
export async function findFxRateLock(
  db: Database,
  periodType: FxRateLockPeriod,
  periodStart: Date,
): Promise<FxRateLockRow | null> {
  const [row] = await db
    .select()
    .from(fxRateLocks)
    .where(and(eq(fxRateLocks.periodType, periodType), eq(fxRateLocks.periodStart, periodStart)))
    .limit(1);

  return row ? toRow(row) : null;
}

function toRow(row: typeof fxRateLocks.$inferSelect): FxRateLockRow {
  return {
    id: row.id,
    periodType: row.periodType,
    periodStart: row.periodStart,
    periodEnd: row.periodEnd,
    rate: Number(row.rate),
    closedByAdminId: row.closedByAdminId,
    createdAt: row.createdAt,
  };
}
