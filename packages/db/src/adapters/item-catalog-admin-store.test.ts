/**
 * `DrizzleItemCatalogAdminStore` against real Postgres.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import postgres from 'postgres';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import { sql as raw } from 'drizzle-orm';
import { createDb, type Database } from '../index.js';
import { itemCatalog, itemStock } from '../schema.js';
import { DrizzleItemCatalogAdminStore } from './item-catalog-admin-store.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const MIGRATIONS = join(HERE, '..', '..', 'migrations');
const BASE_URL = process.env.TEST_PG_URL ?? 'postgres://levelup@127.0.0.1:54329';
const TEST_DB = 'levelup_item_catalog_admin_test';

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

const store = () => new DrizzleItemCatalogAdminStore(db);

async function seedCrate() {
  const [row] = await db
    .insert(itemCatalog)
    .values({
      sku: 'crate',
      vendor: 'rocketpass',
      displayName: 'Universal Evo Token Crate',
      vendorItemName: 'Universal Evo Token Crate',
      kind: 'gift',
      vendorCostAmount: '1000.00',
      vendorCostCurrency: 'ARS',
      maxQuantity: 10,
      regionRequired: true,
    })
    .returning();
  await db.insert(itemStock).values({ itemCatalogId: row!.id, region: 'US', quantity: 5 });
  return row!;
}

describe.skipIf(!PG_AVAILABLE)('DrizzleItemCatalogAdminStore', () => {
  it('lists every item regardless of active/available, with stock per region', async () => {
    await seedCrate();
    const items = await store().listItemsForAdmin();
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      sku: 'crate',
      vendor: 'rocketpass',
      displayName: 'Universal Evo Token Crate',
      vendorCostAmount: 1000,
      vendorCostCurrency: 'ARS',
      stockByRegion: { US: 5 },
    });
  });

  it('setItemActive flips the admin switch without touching vendorAvailable', async () => {
    await seedCrate();
    await store().setItemActive('crate', false, 'admin-1');
    const [item] = await store().listItemsForAdmin();
    expect(item?.active).toBe(false);
    expect(item?.vendorAvailable).toBe(true);
  });

  it('setItemDisplayName renames the marketing name', async () => {
    await seedCrate();
    await store().setItemDisplayName('crate', 'Evo Crate', 'admin-1');
    const [item] = await store().listItemsForAdmin();
    expect(item?.displayName).toBe('Evo Crate');
    // The vendor's own name is kept, untouched, for reference.
    expect(item?.vendorItemName).toBe('Universal Evo Token Crate');
  });

  it('a freshly synced item has no price set yet', async () => {
    await seedCrate();
    const [item] = await store().listItemsForAdmin();
    expect(item?.priceMxnCents).toBeNull();
  });

  it('setItemPriceMxnCents sets the admin-typed sale price', async () => {
    await seedCrate();
    await store().setItemPriceMxnCents('crate', 2100, 'admin-1');
    const [item] = await store().listItemsForAdmin();
    expect(item?.priceMxnCents).toBe(2100);
  });

  it('setItemMinQuantity sets the admin-typed minimum when it fits under maxQuantity', async () => {
    await seedCrate();
    const result = await store().setItemMinQuantity('crate', 5, 'admin-1');
    expect(result).toEqual({ ok: true });
    const [item] = await store().listItemsForAdmin();
    expect(item?.minQuantity).toBe(5);
  });

  it('setItemMinQuantity refuses a minimum above RocketPass\'s own maxQuantity, leaving it unchanged', async () => {
    await seedCrate(); // maxQuantity: 10
    const result = await store().setItemMinQuantity('crate', 20, 'admin-1');
    expect(result).toEqual({ ok: false, reason: 'EXCEEDS_MAX_QUANTITY', maxQuantity: 10 });
    const [item] = await store().listItemsForAdmin();
    expect(item?.minQuantity).toBe(1);
  });
});
