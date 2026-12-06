/**
 * Order creation against real Postgres — the full path from a combo key to an
 * order the fulfilment worker can pick up.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import postgres from 'postgres';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import { asc, eq, sql as raw } from 'drizzle-orm';
import { createOrder, INSTANT_PAYMENT_TTL_MS, MANUAL_PAYMENT_TTL_MS } from '@levelup/engine';
import { createDb, type Database } from '../index.js';
import {
  baseProducts,
  campaigns,
  comboItems,
  combos,
  notifications,
  orderItems,
  orders,
  payments,
  playerProfiles,
  seasons,
  vaultEntitlements,
  vaultOffers,
} from '../schema.js';
import { DrizzleOrderingStore } from './ordering-store.js';
import { DrizzleOrderQueue } from './order-queue.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const MIGRATIONS = join(HERE, '..', '..', 'migrations');
const BASE_URL = process.env.TEST_PG_URL ?? 'postgres://levelup@127.0.0.1:54329';
const TEST_DB = 'levelup_ordering_test';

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
    raw`TRUNCATE orders, order_items, payments, combo_items, combos, campaigns, base_products,
        vault_offers, vault_entitlements, player_profiles, seasons RESTART IDENTITY CASCADE`,
  );
});

/** Seed a campaign, its base SKUs and one combo with the given recipe. */
async function seedCombo(options: {
  comboKey: string;
  advertised: number;
  priceMxn: number;
  recipe: number[];
  maxPerPlayer?: number | null;
  active?: boolean;
  campaignActive?: boolean;
  costUsd?: string | null;
}) {
  const [campaign] = await db
    .insert(campaigns)
    .values({
      key: 'sept',
      name: 'PACKS MEGA PRIME',
      active: options.campaignActive ?? true,
    })
    .returning();

  const products = new Map<number, string>();
  for (const denomination of new Set(options.recipe)) {
    const [product] = await db
      .insert(baseProducts)
      .values({
        providerProductId: `d${denomination}`,
        endpointKind: 'pins_recharge',
        name: `Free Fire ${denomination}`,
        diamondsBase: denomination,
        costUsd: options.costUsd === undefined ? (denomination / 200).toFixed(4) : options.costUsd,
      })
      .returning();
    products.set(denomination, product!.id);
  }

  const [combo] = await db
    .insert(combos)
    .values({
      campaignId: campaign!.id,
      key: options.comboKey,
      name: options.comboKey,
      priceMxnCents: options.priceMxn * 100,
      advertisedDiamonds: options.advertised,
      maxPerPlayer: options.maxPerPlayer ?? null,
      active: options.active ?? true,
    })
    .returning();

  await db.insert(comboItems).values(
    options.recipe.map((denomination, index) => ({
      comboId: combo!.id,
      baseProductId: products.get(denomination)!,
      sequence: index,
    })),
  );

  return combo!;
}

const store = () => new DrizzleOrderingStore(db);

const input = (overrides = {}) => ({
  comboKey: 'mega_prime_48k',
  playerId: '7288567050',
  paymentMethod: 'transfer_manual' as const,
  source: 'storefront' as const,
  ...overrides,
});

describe.skipIf(!PG_AVAILABLE)('createOrder end to end', () => {
  it('expands an 8-call combo into rows the worker can pick up', async () => {
    await seedCombo({
      comboKey: 'mega_prime_48k',
      advertised: 48_800,
      priceMxn: 5850,
      recipe: Array(8).fill(5600),
    });

    const result = await createOrder({ store: store() }, input());
    expect(result.ok).toBe(true);

    const [order] = await db.select().from(orders);
    expect(order?.status).toBe('pending_payment');
    expect(order?.priceMxnCents).toBe(585_000);

    const items = await db
      .select()
      .from(orderItems)
      .where(eq(orderItems.orderId, order!.id))
      .orderBy(asc(orderItems.sequence));

    expect(items).toHaveLength(8);
    expect(items.map((i) => i.sequence)).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
    expect(items.every((i) => i.status === 'queued')).toBe(true);
    // Cost is frozen per item so a later catalog re-sync cannot change what an
    // in-flight order expects to be charged.
    expect(items.every((i) => i.costUsd === '28.0000')).toBe(true);
  });

  it('creates the payment row in the same transaction', async () => {
    await seedCombo({ comboKey: 'mega_prime_48k', advertised: 6160, priceMxn: 750, recipe: [5600] });

    await createOrder({ store: store() }, input());

    const [payment] = await db.select().from(payments);
    expect(payment?.method).toBe('transfer_manual');
    expect(payment?.status).toBe('pending');
    expect(payment?.amountExpectedCents).toBe(75_000);
  });

  it('gives card and SPEI a 2-hour window, and transfer/OXXO 48 hours', async () => {
    await seedCombo({ comboKey: 'mega_prime_48k', advertised: 6160, priceMxn: 750, recipe: [5600] });

    const cases = [
      { method: 'card' as const, expectedMs: INSTANT_PAYMENT_TTL_MS },
      { method: 'spei' as const, expectedMs: INSTANT_PAYMENT_TTL_MS },
      { method: 'oxxo' as const, expectedMs: MANUAL_PAYMENT_TTL_MS },
      { method: 'transfer_manual' as const, expectedMs: MANUAL_PAYMENT_TTL_MS },
    ];

    for (const { method, expectedMs } of cases) {
      const before = Date.now();
      const playerId = `7${String(Math.floor(Math.random() * 1_000_000_000)).padStart(9, '0')}`;
      const result = await createOrder({ store: store() }, input({ paymentMethod: method, playerId }));
      expect(result.ok).toBe(true);

      const [payment] = await db
        .select({ expiresAt: payments.expiresAt })
        .from(payments)
        .innerJoin(orders, eq(orders.id, payments.orderId))
        .where(eq(orders.playerId, playerId));

      const actualMs = payment!.expiresAt!.getTime() - before;
      expect(actualMs).toBeGreaterThan(expectedMs - 5_000);
      expect(actualMs).toBeLessThan(expectedMs + 5_000);
    }
  });

  it('rings the bell for the account placing the order, and stays silent for a guest', async () => {
    await seedCombo({ comboKey: 'mega_prime_48k', advertised: 6160, priceMxn: 750, recipe: [5600] });
    const [profile] = await db
      .insert(playerProfiles)
      .values({ playerId: '7288567050', email: '7288567050@test.levelup' })
      .returning();

    const withAccount = await createOrder({ store: store() }, input({ buyerProfileId: profile!.id }));
    expect(withAccount.ok).toBe(true);
    const [notif] = await db
      .select()
      .from(notifications)
      .where(eq(notifications.orderId, (withAccount as { order: { id: string } }).order.id));
    expect(notif?.type).toBe('order_created');
    expect(notif?.playerProfileId).toBe(profile!.id);

    const guest = await createOrder({ store: store() }, input({ playerId: '7288567051' }));
    expect(guest.ok).toBe(true);
    expect(
      await db
        .select()
        .from(notifications)
        .where(eq(notifications.orderId, (guest as { order: { id: string } }).order.id)),
    ).toHaveLength(0);
  });

  it('writes nothing at all when the recipe under-delivers', async () => {
    // Pack Good: 2,180 + 1,060 delivers 3,564 against 3,600 advertised.
    await seedCombo({
      comboKey: 'mega_prime_48k',
      advertised: 3600,
      priceMxn: 455,
      recipe: [2180, 1060],
    });

    const result = await createOrder({ store: store() }, input());

    expect(result).toMatchObject({ failure: { code: 'RECIPE_UNDER_DELIVERS' } });
    expect(await db.select().from(orders)).toHaveLength(0);
    expect(await db.select().from(payments)).toHaveLength(0);
  });

  it('rolls the whole order back if any part fails', async () => {
    await seedCombo({ comboKey: 'mega_prime_48k', advertised: 6160, priceMxn: 750, recipe: [5600] });
    const first = await createOrder({ store: store() }, input());
    expect(first.ok).toBe(true);

    // Force a collision on the unique order number by reusing it explicitly.
    const reused = (first as { order: { orderNumber: string } }).order.orderNumber;
    await createOrder(
      { store: store(), generateOrderNumber: () => reused },
      input({ playerId: '9999999999' }),
    );

    // The retry allocates a fresh number rather than leaving a partial write.
    const all = await db.select().from(orders);
    expect(all).toHaveLength(2);
    expect(new Set(all.map((o) => o.orderNumber)).size).toBe(2);
    expect(await db.select().from(orderItems)).toHaveLength(2);
  });
});

describe.skipIf(!PG_AVAILABLE)('the Mega Oferta cap, end to end', () => {
  beforeEach(async () => {
    if (!PG_AVAILABLE) return;
    await seedCombo({
      comboKey: 'mega_10',
      advertised: 110,
      priceMxn: 10,
      recipe: [100],
      maxPerPlayer: 1,
    });
  });

  it('allows the first purchase', async () => {
    const result = await createOrder({ store: store() }, input({ comboKey: 'mega_10' }));
    expect(result.ok).toBe(true);
  });

  it('refuses the second for the same player', async () => {
    await createOrder({ store: store() }, input({ comboKey: 'mega_10' }));
    const second = await createOrder({ store: store() }, input({ comboKey: 'mega_10' }));

    expect(second).toMatchObject({ failure: { code: 'PLAYER_LIMIT_REACHED' } });
    expect(await db.select().from(orders)).toHaveLength(1);
  });

  it('allows a different player', async () => {
    await createOrder({ store: store() }, input({ comboKey: 'mega_10' }));
    const other = await createOrder(
      { store: store() },
      input({ comboKey: 'mega_10', playerId: '1234567890' }),
    );
    expect(other.ok).toBe(true);
  });

  it('frees the cap once the first order is cancelled', async () => {
    await createOrder({ store: store() }, input({ comboKey: 'mega_10' }));
    await db.update(orders).set({ status: 'cancelled' });

    const again = await createOrder({ store: store() }, input({ comboKey: 'mega_10' }));
    expect(again.ok).toBe(true);
  });

  it('frees the cap once the first order expires unpaid', async () => {
    // Regression: the index allowed this and the application check did not,
    // so the expiry sweep's whole purpose was defeated one layer up.
    await createOrder({ store: store() }, input({ comboKey: 'mega_10' }));
    await db.update(orders).set({ status: 'payment_expired' });

    const again = await createOrder({ store: store() }, input({ comboKey: 'mega_10' }));
    expect(again.ok).toBe(true);
  });

  it('still refuses while the first order is only awaiting payment', async () => {
    await createOrder({ store: store() }, input({ comboKey: 'mega_10' }));
    const again = await createOrder({ store: store() }, input({ comboKey: 'mega_10' }));
    expect(again).toMatchObject({ failure: { code: 'PLAYER_LIMIT_REACHED' } });
  });
});

describe.skipIf(!PG_AVAILABLE)('availability from the database', () => {
  it('refuses an inactive combo on the storefront', async () => {
    await seedCombo({
      comboKey: 'mega_prime_48k',
      advertised: 6160,
      priceMxn: 750,
      recipe: [5600],
      active: false,
    });

    expect(await createOrder({ store: store() }, input())).toMatchObject({
      failure: { code: 'COMBO_INACTIVE' },
    });
  });

  it('refuses when the whole campaign is switched off', async () => {
    await seedCombo({
      comboKey: 'mega_prime_48k',
      advertised: 6160,
      priceMxn: 750,
      recipe: [5600],
      campaignActive: false,
    });

    expect(await createOrder({ store: store() }, input())).toMatchObject({
      failure: { code: 'COMBO_INACTIVE' },
    });
  });

  it('still lets an admin place it', async () => {
    await seedCombo({
      comboKey: 'mega_prime_48k',
      advertised: 6160,
      priceMxn: 750,
      recipe: [5600],
      active: false,
    });

    expect((await createOrder({ store: store() }, input({ source: 'admin' }))).ok).toBe(true);
  });

  it('refuses when the catalog has no synced cost', async () => {
    await seedCombo({
      comboKey: 'mega_prime_48k',
      advertised: 6160,
      priceMxn: 750,
      recipe: [5600],
      costUsd: null,
    });

    expect(await createOrder({ store: store() }, input())).toMatchObject({
      failure: { code: 'CATALOG_NOT_SYNCED' },
    });
  });
});

describe.skipIf(!PG_AVAILABLE)('handover to the worker', () => {
  it('an order is invisible to the queue until it is paid', async () => {
    await seedCombo({ comboKey: 'mega_prime_48k', advertised: 6160, priceMxn: 750, recipe: [5600] });
    await createOrder({ store: store() }, input());

    // pending_payment must never be fulfilled — that is the whole point.
    expect(await new DrizzleOrderQueue(db).claimNext(300_000)).toBeNull();
  });

  it('becomes claimable once marked paid', async () => {
    await seedCombo({ comboKey: 'mega_prime_48k', advertised: 6160, priceMxn: 750, recipe: [5600] });
    await createOrder({ store: store() }, input());

    // What the comprobante approval will do.
    await db.update(orders).set({ status: 'payment_confirmed' });
    await db.update(payments).set({ status: 'paid', paidAt: new Date() });

    const claimed = await new DrizzleOrderQueue(db).claimNext(300_000);
    expect(claimed).not.toBeNull();
    expect(claimed?.recovered).toBe(false);
  });
});

describe.skipIf(!PG_AVAILABLE)('resolveVaultOffer / Vault purchase end to end', () => {
  async function seedEntitledPlayer(
    status: 'active' | 'expired' | 'permanent' = 'active',
    expiresAt?: Date | null,
  ) {
    const [profile] = await db
      .insert(playerProfiles)
      .values({ playerId: '7288567050', email: '7288567050@test.levelup' })
      .returning();
    const [season] = await db
      .insert(seasons)
      // Must be in the future relative to the real system clock (this suite
      // runs against a real `now()` inside the store, not an injectable one).
      .values({ seasonNumber: 1, startsAt: new Date('2026-09-01'), endsAt: new Date('2027-01-01'), status: 'active' })
      .returning();
    await db.insert(vaultEntitlements).values({
      seasonId: season!.id,
      playerProfileId: profile!.id,
      status,
      expiresAt: status === 'permanent' ? null : expiresAt ?? season!.endsAt,
    });
    return profile!;
  }

  it('resolves the discounted price when the offer, combo and entitlement all line up', async () => {
    const combo = await seedCombo({ comboKey: 'mega_prime_48k', advertised: 6160, priceMxn: 750, recipe: [5600] });
    const profile = await seedEntitledPlayer();
    const [offer] = await db.insert(vaultOffers).values({ comboId: combo.id, vaultPriceMxnCents: 50_000, active: true }).returning();

    const result = await store().resolveVaultOffer({
      vaultOfferId: offer!.id,
      comboKey: 'mega_prime_48k',
      playerProfileId: profile.id,
    });

    expect(result).toEqual({ vaultPriceMxnCents: 50_000 });
  });

  it('returns null when the offer wraps a different combo than the one being bought', async () => {
    const combo = await seedCombo({ comboKey: 'mega_prime_48k', advertised: 6160, priceMxn: 750, recipe: [5600] });
    const profile = await seedEntitledPlayer();
    const [offer] = await db.insert(vaultOffers).values({ comboId: combo.id, vaultPriceMxnCents: 50_000, active: true }).returning();

    const result = await store().resolveVaultOffer({
      vaultOfferId: offer!.id,
      comboKey: 'some_other_combo',
      playerProfileId: profile.id,
    });

    expect(result).toBeNull();
  });

  it('returns null for an inactive offer', async () => {
    const combo = await seedCombo({ comboKey: 'mega_prime_48k', advertised: 6160, priceMxn: 750, recipe: [5600] });
    const profile = await seedEntitledPlayer();
    const [offer] = await db.insert(vaultOffers).values({ comboId: combo.id, vaultPriceMxnCents: 50_000, active: false }).returning();

    expect(
      await store().resolveVaultOffer({ vaultOfferId: offer!.id, comboKey: 'mega_prime_48k', playerProfileId: profile.id }),
    ).toBeNull();
  });

  it('returns null when the player has no entitlement at all', async () => {
    const combo = await seedCombo({ comboKey: 'mega_prime_48k', advertised: 6160, priceMxn: 750, recipe: [5600] });
    const [offer] = await db.insert(vaultOffers).values({ comboId: combo.id, vaultPriceMxnCents: 50_000, active: true }).returning();
    const [profile] = await db.insert(playerProfiles).values({ playerId: '7288567050', email: '7288567050@test.levelup' }).returning();

    expect(
      await store().resolveVaultOffer({ vaultOfferId: offer!.id, comboKey: 'mega_prime_48k', playerProfileId: profile!.id }),
    ).toBeNull();
  });

  it('returns null for an expired entitlement even when its status has not caught up yet', async () => {
    const combo = await seedCombo({ comboKey: 'mega_prime_48k', advertised: 6160, priceMxn: 750, recipe: [5600] });
    // status still 'active' but expiresAt is in the past — the season-close
    // sweep hasn't run yet; the expiry check must still catch this.
    const profile = await seedEntitledPlayer('active', new Date('2020-01-01'));
    const [offer] = await db.insert(vaultOffers).values({ comboId: combo.id, vaultPriceMxnCents: 50_000, active: true }).returning();

    expect(
      await store().resolveVaultOffer({ vaultOfferId: offer!.id, comboKey: 'mega_prime_48k', playerProfileId: profile.id }),
    ).toBeNull();
  });

  it('resolves the discounted price for a PERMANENT entitlement with a null expiresAt', async () => {
    const combo = await seedCombo({ comboKey: 'mega_prime_48k', advertised: 6160, priceMxn: 750, recipe: [5600] });
    const profile = await seedEntitledPlayer('permanent');
    const [offer] = await db.insert(vaultOffers).values({ comboId: combo.id, vaultPriceMxnCents: 50_000, active: true }).returning();

    const result = await store().resolveVaultOffer({
      vaultOfferId: offer!.id,
      comboKey: 'mega_prime_48k',
      playerProfileId: profile.id,
    });

    expect(result).toEqual({ vaultPriceMxnCents: 50_000 });
  });

  it('returns null for an explicitly expired entitlement', async () => {
    const combo = await seedCombo({ comboKey: 'mega_prime_48k', advertised: 6160, priceMxn: 750, recipe: [5600] });
    const profile = await seedEntitledPlayer('expired');
    const [offer] = await db.insert(vaultOffers).values({ comboId: combo.id, vaultPriceMxnCents: 50_000, active: true }).returning();

    expect(
      await store().resolveVaultOffer({ vaultOfferId: offer!.id, comboKey: 'mega_prime_48k', playerProfileId: profile.id }),
    ).toBeNull();
  });

  it('createOrder charges the Vault price end to end, through the real store', async () => {
    const combo = await seedCombo({ comboKey: 'mega_prime_48k', advertised: 6160, priceMxn: 750, recipe: [5600] });
    const profile = await seedEntitledPlayer();
    const [offer] = await db.insert(vaultOffers).values({ comboId: combo.id, vaultPriceMxnCents: 50_000, active: true }).returning();

    const result = await createOrder(
      { store: store() },
      input({ vaultPurchase: { vaultOfferId: offer!.id, playerProfileId: profile.id } }),
    );

    expect(result.ok).toBe(true);
    const [order] = await db.select().from(orders);
    expect(order?.priceMxnCents).toBe(50_000);
    expect((order?.comboSnapshot as { priceMxnCents: number }).priceMxnCents).toBe(50_000);
  });

  it('createOrder refuses the purchase when the entitlement has expired, even mid-checkout', async () => {
    const combo = await seedCombo({ comboKey: 'mega_prime_48k', advertised: 6160, priceMxn: 750, recipe: [5600] });
    const profile = await seedEntitledPlayer('expired');
    const [offer] = await db.insert(vaultOffers).values({ comboId: combo.id, vaultPriceMxnCents: 50_000, active: true }).returning();

    const result = await createOrder(
      { store: store() },
      input({ vaultPurchase: { vaultOfferId: offer!.id, playerProfileId: profile.id } }),
    );

    expect(result).toMatchObject({ failure: { code: 'VAULT_OFFER_UNAVAILABLE' } });
    expect(await db.select().from(orders)).toHaveLength(0);
  });
});
