/**
 * `DrizzleSixoffFulfillmentStore` against real Postgres.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import postgres from 'postgres';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import { eq, sql as raw } from 'drizzle-orm';
import { createDb, type Database } from '../index.js';
import { itemOrderDetails, notifications, orders, playerProfiles } from '../schema.js';
import { DrizzleSixoffFulfillmentStore } from './item-fulfillment-sixoff-store.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const MIGRATIONS = join(HERE, '..', '..', 'migrations');
const BASE_URL = process.env.TEST_PG_URL ?? 'postgres://levelup@127.0.0.1:54329';
const TEST_DB = 'levelup_item_fulfillment_sixoff_test';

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
  await db.execute(
    raw`TRUNCATE orders, order_items, item_order_details, player_profiles, notifications RESTART IDENTITY CASCADE`,
  );
});

async function seedProfile(playerId = '100001') {
  const [profile] = await db
    .insert(playerProfiles)
    .values({ playerId, email: `${playerId}@test.levelup` })
    .returning();
  return profile!;
}

async function seedItemOrder(opts: {
  orderNumber: string;
  orderStatus?: 'payment_confirmed' | 'processing' | 'completed' | 'needs_review';
  fulfillmentStatus?: 'pending' | 'processing' | 'delivered' | 'failed' | 'awaiting_stock';
  vendorOrderId?: string | null;
  playerProfileId?: string | null;
  ageSeconds?: number;
  sku?: string;
  vendor?: 'rocketpass' | 'sixoff';
}) {
  const [order] = await db
    .insert(orders)
    .values({
      orderNumber: opts.orderNumber,
      playerId: '7288567050',
      playerProfileId: opts.playerProfileId ?? null,
      orderType: 'item',
      comboKey: null,
      comboSnapshot: {},
      priceMxnCents: 10_000,
      status: opts.orderStatus ?? 'payment_confirmed',
      createdAt: raw`now() - make_interval(secs => ${opts.ageSeconds ?? 0})`,
      updatedAt: raw`now() - make_interval(secs => ${opts.ageSeconds ?? 0})`,
    })
    .returning();

  await db.insert(itemOrderDetails).values({
    orderId: order!.id,
    vendor: opts.vendor ?? 'sixoff',
    itemSku: opts.sku ?? '76828',
    itemNameSnapshot: 'Pase Booyah',
    quantity: 1,
    region: null,
    unitPriceSnapshotCents: 10_000,
    fulfillmentStatus: opts.fulfillmentStatus ?? 'pending',
    vendorOrderId: opts.vendorOrderId ?? null,
    createdAt: raw`now() - make_interval(secs => ${opts.ageSeconds ?? 0})`,
    updatedAt: raw`now() - make_interval(secs => ${opts.ageSeconds ?? 0})`,
  });

  return order!;
}

describe.skipIf(!PG_AVAILABLE)('DrizzleSixoffFulfillmentStore.claimNext', () => {
  it('claims a pending SixoFF item order and marks the order processing', async () => {
    const order = await seedItemOrder({ orderNumber: 'LU-1' });
    const claimed = await new DrizzleSixoffFulfillmentStore(db).claimNext(300_000);

    expect(claimed?.orderNumber).toBe('LU-1');
    const [row] = await db.select().from(orders).where(eq(orders.id, order.id));
    expect(row?.status).toBe('processing');
  });

  it('claims an awaiting_stock item too — that is the whole retry mechanism', async () => {
    await seedItemOrder({ orderNumber: 'LU-1', fulfillmentStatus: 'awaiting_stock' });
    expect((await new DrizzleSixoffFulfillmentStore(db).claimNext(300_000))?.orderNumber).toBe('LU-1');
  });

  it('never claims a RocketPass item order — that belongs to DrizzleItemOrderQueue', async () => {
    await seedItemOrder({ orderNumber: 'LU-1', vendor: 'rocketpass' });
    expect(await new DrizzleSixoffFulfillmentStore(db).claimNext(300_000)).toBeNull();
  });

  it('never reclaims a stale processing order that already has a vendor_order_id — that belongs to the poller', async () => {
    await seedItemOrder({
      orderNumber: 'LU-1',
      orderStatus: 'processing',
      fulfillmentStatus: 'processing',
      vendorOrderId: 'ord-already-placed',
      ageSeconds: 9999,
    });
    expect(await new DrizzleSixoffFulfillmentStore(db).claimNext(300_000)).toBeNull();
  });

  it('recovers a stale processing order that crashed before getting a vendor_order_id', async () => {
    await seedItemOrder({
      orderNumber: 'LU-1',
      orderStatus: 'processing',
      fulfillmentStatus: 'processing',
      vendorOrderId: null,
      ageSeconds: 9999,
    });
    const claimed = await new DrizzleSixoffFulfillmentStore(db).claimNext(300_000);
    expect(claimed).toMatchObject({ orderNumber: 'LU-1', recovered: true });
  });

  it('leaves a fresh (not yet stale) processing order with no id alone', async () => {
    await seedItemOrder({
      orderNumber: 'LU-1',
      orderStatus: 'processing',
      fulfillmentStatus: 'processing',
      vendorOrderId: null,
      ageSeconds: 5,
    });
    expect(await new DrizzleSixoffFulfillmentStore(db).claimNext(300_000)).toBeNull();
  });

  it('never hands the same order to two workers', async () => {
    await seedItemOrder({ orderNumber: 'LU-1' });
    const [a, b] = await Promise.all([
      new DrizzleSixoffFulfillmentStore(db).claimNext(300_000),
      new DrizzleSixoffFulfillmentStore(db).claimNext(300_000),
    ]);
    expect([a, b].filter(Boolean)).toHaveLength(1);
  });
});

describe.skipIf(!PG_AVAILABLE)('DrizzleSixoffFulfillmentStore', () => {
  it('loadSixoffItemOrder maps the join correctly, productId kept as the sku string', async () => {
    const order = await seedItemOrder({ orderNumber: 'LU-1', sku: '17729' });
    const loaded = await new DrizzleSixoffFulfillmentStore(db).loadSixoffItemOrder(order.id);
    expect(loaded).toMatchObject({
      orderNumber: 'LU-1',
      playerId: '7288567050',
      productId: '17729',
      fulfillmentStatus: 'pending',
      vendorOrderId: null,
      attemptCount: 0,
    });
  });

  it('loadSixoffItemOrder returns null for a RocketPass item order', async () => {
    const order = await seedItemOrder({ orderNumber: 'LU-1', vendor: 'rocketpass' });
    expect(await new DrizzleSixoffFulfillmentStore(db).loadSixoffItemOrder(order.id)).toBeNull();
  });

  it('markSending bumps the attempt count and moves the item to processing', async () => {
    const order = await seedItemOrder({ orderNumber: 'LU-1' });
    await new DrizzleSixoffFulfillmentStore(db).markSending(order.id);

    const [row] = await db.select().from(itemOrderDetails).where(eq(itemOrderDetails.orderId, order.id));
    expect(row).toMatchObject({ fulfillmentStatus: 'processing', attemptCount: 1 });
  });

  it('applyDecision with a completed decision moves the order to completed, stamps completedAt, and notifies', async () => {
    const profile = await seedProfile();
    const order = await seedItemOrder({ orderNumber: 'LU-1', playerProfileId: profile.id });

    await new DrizzleSixoffFulfillmentStore(db).applyDecision(order.id, {
      itemStatus: 'delivered',
      orderStatus: 'completed',
      vendorOrderId: 'ord-1',
      alert: null,
    });

    const [item] = await db.select().from(itemOrderDetails).where(eq(itemOrderDetails.orderId, order.id));
    expect(item).toMatchObject({ fulfillmentStatus: 'delivered', vendorOrderId: 'ord-1' });

    const [row] = await db.select().from(orders).where(eq(orders.id, order.id));
    expect(row?.status).toBe('completed');
    expect(row?.completedAt).toBeInstanceOf(Date);

    const [notif] = await db.select().from(notifications).where(eq(notifications.orderId, order.id));
    expect(notif).toMatchObject({ type: 'order_delivered', playerProfileId: profile.id });
  });

  it('applyDecision with a needs_review decision notifies order_failed, and stays silent for a guest order', async () => {
    const order = await seedItemOrder({ orderNumber: 'LU-1' }); // no account

    await new DrizzleSixoffFulfillmentStore(db).applyDecision(order.id, {
      itemStatus: 'failed',
      orderStatus: 'needs_review',
      vendorOrderId: null,
      alert: null,
    });

    const [row] = await db.select().from(orders).where(eq(orders.id, order.id));
    expect(row?.status).toBe('needs_review');
    expect(await db.select().from(notifications)).toHaveLength(0);
  });

  it('applyDecision with no orderStatus change leaves orders.status alone', async () => {
    const order = await seedItemOrder({ orderNumber: 'LU-1', orderStatus: 'processing' });

    await new DrizzleSixoffFulfillmentStore(db).applyDecision(order.id, {
      itemStatus: 'awaiting_stock',
      orderStatus: null,
      vendorOrderId: null,
      alert: null,
    });

    const [row] = await db.select().from(orders).where(eq(orders.id, order.id));
    expect(row?.status).toBe('processing');
    const [item] = await db.select().from(itemOrderDetails).where(eq(itemOrderDetails.orderId, order.id));
    expect(item?.fulfillmentStatus).toBe('awaiting_stock');
  });

  it('listPendingSixoffItemOrders finds a stale processing order with a SixoFF id on file', async () => {
    const order = await seedItemOrder({
      orderNumber: 'LU-1',
      orderStatus: 'processing',
      fulfillmentStatus: 'processing',
      vendorOrderId: 'ord-1',
      ageSeconds: 120,
    });

    const found = await new DrizzleSixoffFulfillmentStore(db).listPendingSixoffItemOrders({ olderThanMs: 30_000, limit: 10 });
    expect(found).toEqual([{ orderId: order.id, orderNumber: 'LU-1', vendorOrderId: 'ord-1', attemptCount: 0 }]);
  });

  it('listPendingSixoffItemOrders ignores a RocketPass order even if stuck processing with an id', async () => {
    await seedItemOrder({
      orderNumber: 'LU-1',
      orderStatus: 'processing',
      fulfillmentStatus: 'processing',
      vendorOrderId: 'rp-1',
      ageSeconds: 120,
      vendor: 'rocketpass',
    });

    expect(await new DrizzleSixoffFulfillmentStore(db).listPendingSixoffItemOrders({ olderThanMs: 30_000, limit: 10 })).toEqual([]);
  });

  it('listPendingSixoffItemOrders skips an order too fresh to ask about yet', async () => {
    await seedItemOrder({
      orderNumber: 'LU-1',
      orderStatus: 'processing',
      fulfillmentStatus: 'processing',
      vendorOrderId: 'ord-1',
      ageSeconds: 5,
    });

    expect(await new DrizzleSixoffFulfillmentStore(db).listPendingSixoffItemOrders({ olderThanMs: 30_000, limit: 10 })).toEqual([]);
  });
});
