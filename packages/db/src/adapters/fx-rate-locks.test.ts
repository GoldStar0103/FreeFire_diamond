/** Closing a day/week's FX rate, against real Postgres. */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import postgres from 'postgres';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import { sql as raw } from 'drizzle-orm';
import { createDb, type Database } from '../index.js';
import { adminUsers } from '../schema.js';
import { saveFxRate } from './payment-settings.js';
import { closeFxPeriod, findFxRateLock, listFxRateLocksInRange } from './fx-rate-locks.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const MIGRATIONS = join(HERE, '..', '..', 'migrations');
const BASE_URL = process.env.TEST_PG_URL ?? 'postgres://levelup@127.0.0.1:54329';
const TEST_DB = 'levelup_fx_rate_locks_test';

const PG_AVAILABLE = await (async () => {
  const probe = postgres(`${BASE_URL}/postgres`, { max: 1, connect_timeout: 3 });
  try {
    await probe`SELECT 1`;
    return true;
  } catch {
    return false;
  } finally {
    await probe.end({ timeout: 2 }).catch(() => undefined);
  }
})();

let db: Database;
let client: ReturnType<typeof createDb>['client'];
let adminId: string;

beforeAll(async () => {
  if (!PG_AVAILABLE) return;
  const admin = postgres(`${BASE_URL}/postgres`, { max: 1 });
  try {
    await admin.unsafe(`DROP DATABASE IF EXISTS ${TEST_DB} WITH (FORCE)`);
    await admin.unsafe(`CREATE DATABASE ${TEST_DB}`);
  } finally {
    await admin.end({ timeout: 5 });
  }
  ({ db, client } = createDb(`${BASE_URL}/${TEST_DB}`, { max: 5 }));
  await migrate(db, { migrationsFolder: MIGRATIONS });
}, 180_000);

afterAll(async () => {
  await client?.end({ timeout: 5 });
}, 30_000);

beforeEach(async () => {
  if (!PG_AVAILABLE) return;
  await db.execute(raw`TRUNCATE fx_rate_locks, admin_users RESTART IDENTITY CASCADE`);
  const [admin] = await db
    .insert(adminUsers)
    .values({ email: `admin-${Math.random()}@test.com`, passwordHash: 'x' })
    .returning();
  adminId = admin!.id;
  await saveFxRate(db, 19.5);
});

// A day comfortably in the past relative to the real clock, so "has this
// period elapsed" never depends on when the test suite happens to run.
const PAST_DAY_START = new Date('2026-01-05T06:00:00Z');
const PAST_DAY_END = new Date('2026-01-06T06:00:00Z');

describe.skipIf(!PG_AVAILABLE)('closeFxPeriod', () => {
  it('locks the current live rate for an elapsed period', async () => {
    const result = await closeFxPeriod(
      db,
      { periodType: 'daily', periodStart: PAST_DAY_START, periodEnd: PAST_DAY_END },
      adminId,
    );
    expect(result).toEqual({ ok: true, rate: 19.5 });

    const lock = await findFxRateLock(db, 'daily', PAST_DAY_START);
    expect(lock?.rate).toBe(19.5);
    expect(lock?.closedByAdminId).toBe(adminId);
  });

  it('refuses to close a period that has not fully elapsed yet', async () => {
    const future = new Date(Date.now() + 24 * 60 * 60 * 1000);
    const result = await closeFxPeriod(
      db,
      { periodType: 'daily', periodStart: new Date(), periodEnd: future },
      adminId,
    );
    expect(result).toEqual({ ok: false, reason: 'not_elapsed' });
    expect(await findFxRateLock(db, 'daily', new Date())).toBeNull();
  });

  it('refuses a second close of the same period — permanent once locked', async () => {
    await closeFxPeriod(db, { periodType: 'daily', periodStart: PAST_DAY_START, periodEnd: PAST_DAY_END }, adminId);

    // The live rate moves on; a double-close must not be able to overwrite
    // the already-locked value with this new one.
    await saveFxRate(db, 30);
    const result = await closeFxPeriod(
      db,
      { periodType: 'daily', periodStart: PAST_DAY_START, periodEnd: PAST_DAY_END },
      adminId,
    );

    expect(result).toEqual({ ok: false, reason: 'already_closed' });
    expect((await findFxRateLock(db, 'daily', PAST_DAY_START))?.rate).toBe(19.5);
  });

  it('treats daily and weekly as independent locks for the same start date', async () => {
    await closeFxPeriod(db, { periodType: 'daily', periodStart: PAST_DAY_START, periodEnd: PAST_DAY_END }, adminId);
    const weeklyEnd = new Date(PAST_DAY_START.getTime() + 7 * 24 * 60 * 60 * 1000);
    const result = await closeFxPeriod(
      db,
      { periodType: 'weekly', periodStart: PAST_DAY_START, periodEnd: weeklyEnd },
      adminId,
    );
    expect(result.ok).toBe(true);
  });
});

describe.skipIf(!PG_AVAILABLE)('listFxRateLocksInRange', () => {
  it('returns only locks whose span overlaps the requested range', async () => {
    await closeFxPeriod(db, { periodType: 'daily', periodStart: PAST_DAY_START, periodEnd: PAST_DAY_END }, adminId);

    const overlapping = await listFxRateLocksInRange(db, {
      start: new Date('2026-01-01T00:00:00Z'),
      end: new Date('2026-01-10T00:00:00Z'),
    });
    expect(overlapping).toHaveLength(1);

    const disjoint = await listFxRateLocksInRange(db, {
      start: new Date('2026-02-01T00:00:00Z'),
      end: new Date('2026-02-10T00:00:00Z'),
    });
    expect(disjoint).toHaveLength(0);
  });
});
