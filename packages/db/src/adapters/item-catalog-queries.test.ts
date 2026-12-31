/**
 * `listStorefrontItems`/`getStorefrontItem` against real Postgres.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import postgres from 'postgres';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import { sql as raw } from 'drizzle-orm';
import { createDb, type Database } from '../index.js';
import { catalogItems, itemCatalog, itemStock } from '../schema.js';
import { getStorefrontItem, listStorefrontItems } from './item-catalog-queries.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const MIGRATIONS = join(HERE, '..', '..', 'migrations');
const BASE_URL = process.env.TEST_PG_URL ?? 'postgres://levelup@127.0.0.1:54329';
const TEST_DB = 'levelup_item_catalog_queries_test';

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
  await db.execute(raw`TRUNCATE catalog_items, item_catalog, item_stock RESTART IDENTITY CASCADE`);
});

async function seedCrate(
  overrides: Partial<{ active: boolean; vendorAvailable: boolean; priceMxnCents: number | null }> = {},
) {
  const [canonical] = await db
    .insert(catalogItems)
    .values({
      canonicalKey: 'evo_crate',
      displayName: 'Evo Crate',
      kind: 'gift',
      priceMxnCents: overrides.priceMxnCents === undefined ? 2100 : overrides.priceMxnCents,
      active: overrides.active ?? true,
      activeVendor: 'rocketpass',
    })
    .returning();
  const [source] = await db
    .insert(itemCatalog)
    .values({
      sku: 'crate',
      vendor: 'rocketpass',
      catalogItemId: canonical!.id,
      vendorItemName: 'Universal Evo Token Crate',
      kind: 'gift',
      vendorCostAmount: '1000.00',
      vendorCostCurrency: 'ARS',
      maxQuantity: 10,
      vendorAvailable: overrides.vendorAvailable ?? true,
      regionRequired: true,
    })
    .returning();
  await db.insert(itemStock).values([
    { itemCatalogId: source!.id, region: 'US', quantity: 5 },
    { itemCatalogId: source!.id, region: 'SAC', quantity: 0 },
  ]);
  return { canonical: canonical!, source: source! };
}

describe.skipIf(!PG_AVAILABLE)('listStorefrontItems', () => {
  it('uses the admin-typed sale price, never leaking the vendor cost figure', async () => {
    await seedCrate();
    const items = await listStorefrontItems(db);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      canonicalKey: 'evo_crate',
      displayName: 'Evo Crate',
      vendor: 'rocketpass',
      salePriceMxnCents: 2100,
      stockByRegion: { US: 5, SAC: 0 },
    });
    expect(items[0]).not.toHaveProperty('vendorCostAmount');
  });

  it('excludes an item the admin turned off', async () => {
    await seedCrate({ active: false });
    expect(await listStorefrontItems(db)).toHaveLength(0);
  });

  it('excludes an item its active vendor source itself no longer reports available', async () => {
    await seedCrate({ vendorAvailable: false });
    expect(await listStorefrontItems(db)).toHaveLength(0);
  });

  it('excludes an item with no price set yet', async () => {
    await seedCrate({ priceMxnCents: null });
    expect(await listStorefrontItems(db)).toHaveLength(0);
  });
});

describe.skipIf(!PG_AVAILABLE)('getStorefrontItem', () => {
  it('returns null for an item that is off', async () => {
    await seedCrate({ active: false });
    expect(await getStorefrontItem(db, 'evo_crate')).toBeNull();
  });

  it('returns the item with per-region stock when sellable', async () => {
    await seedCrate();
    const item = await getStorefrontItem(db, 'evo_crate');
    expect(item?.stockByRegion).toEqual({ US: 5, SAC: 0 });
  });

  it('returns null for an item with no price set yet', async () => {
    await seedCrate({ priceMxnCents: null });
    expect(await getStorefrontItem(db, 'evo_crate')).toBeNull();
  });

  it('returns null for an unknown canonical key', async () => {
    expect(await getStorefrontItem(db, 'nope')).toBeNull();
  });
});
