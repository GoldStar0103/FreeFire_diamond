/**
 * `DrizzleSixoffCatalogStore` against real Postgres.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import postgres from 'postgres';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import { eq, sql as raw } from 'drizzle-orm';
import { createDb, type Database } from '../index.js';
import { itemCatalog, itemStock } from '../schema.js';
import { DrizzleSixoffCatalogStore } from './sixoff-catalog-store.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const MIGRATIONS = join(HERE, '..', '..', 'migrations');
const BASE_URL = process.env.TEST_PG_URL ?? 'postgres://levelup@127.0.0.1:54329';
const TEST_DB = 'levelup_sixoff_catalog_test';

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
  await db.execute(raw`TRUNCATE item_catalog, item_stock RESTART IDENTITY CASCADE`);
});

const store = () => new DrizzleSixoffCatalogStore(db);

describe.skipIf(!PG_AVAILABLE)('upsertCatalog', () => {
  it('creates a new SKU with no stock rows, region not required, USD cost', async () => {
    const syncedAt = new Date('2026-12-30T14:00:00Z');
    await store().upsertCatalog(
      [{ sku: '76828', name: 'Pase Booyah', kind: 'gift', priceUsd: 1.002, maxQuantity: 1, available: true }],
      syncedAt,
    );

    const [row] = await db.select().from(itemCatalog).where(eq(itemCatalog.sku, '76828'));
    expect(row).toMatchObject({
      sku: '76828',
      vendor: 'sixoff',
      displayName: 'Pase Booyah',
      vendorItemName: 'Pase Booyah',
      kind: 'gift',
      vendorCostAmount: '1.0020',
      vendorCostCurrency: 'USD',
      maxQuantity: 1,
      active: true,
      vendorAvailable: true,
      regionRequired: false,
    });

    expect(await db.select().from(itemStock).where(eq(itemStock.itemCatalogId, row!.id))).toHaveLength(0);
  });

  it('creates a membership item the same way, still with no stock rows', async () => {
    await store().upsertCatalog(
      [{ sku: '3752', name: 'Tarjeta Mensual', kind: 'membership', priceUsd: 7.3, maxQuantity: 1, available: true }],
      new Date(),
    );

    const [row] = await db.select().from(itemCatalog).where(eq(itemCatalog.sku, '3752'));
    expect(row).toMatchObject({ kind: 'membership', vendor: 'sixoff', regionRequired: false });
    expect(await db.select().from(itemStock)).toHaveLength(0);
  });

  it('updates price/availability on a re-sync, but never touches an edited display name', async () => {
    await store().upsertCatalog(
      [{ sku: '17729', name: 'Fragmento Universal', kind: 'gift', priceUsd: 0.0334, maxQuantity: 2000, available: true }],
      new Date('2026-12-30T14:00:00Z'),
    );

    // Jose renames it for the storefront — a sync must never overwrite this.
    await db.update(itemCatalog).set({ displayName: 'Evo Shard' }).where(eq(itemCatalog.sku, '17729'));

    await store().upsertCatalog(
      [{ sku: '17729', name: 'Fragmento Universal', kind: 'gift', priceUsd: 0.04, maxQuantity: 2000, available: false }],
      new Date('2026-12-30T15:00:00Z'),
    );

    const [row] = await db.select().from(itemCatalog).where(eq(itemCatalog.sku, '17729'));
    expect(row).toMatchObject({ displayName: 'Evo Shard', vendorCostAmount: '0.0400', vendorAvailable: false });
  });

  it('leaves the admin-set `active` switch alone on every sync', async () => {
    await store().upsertCatalog(
      [{ sku: '76828', name: 'Pase Booyah', kind: 'gift', priceUsd: 1.0, maxQuantity: 1, available: true }],
      new Date(),
    );
    await db.update(itemCatalog).set({ active: false }).where(eq(itemCatalog.sku, '76828'));

    await store().upsertCatalog(
      [{ sku: '76828', name: 'Pase Booyah', kind: 'gift', priceUsd: 1.0, maxQuantity: 1, available: true }],
      new Date(),
    );

    const [row] = await db.select().from(itemCatalog).where(eq(itemCatalog.sku, '76828'));
    expect(row?.active).toBe(false);
  });
});
