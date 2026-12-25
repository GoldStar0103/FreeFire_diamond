/**
 * Card-gateway bookkeeping against real Postgres.
 *
 * The claims worth a real database: the webhook dedupe really is the unique
 * index, a half-processed delivery really is retried, and a session can only
 * attach to a payment nobody has acted on.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import postgres from 'postgres';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import { eq, sql as raw } from 'drizzle-orm';
import { createOrder, settleGatewayCharge } from '@levelup/engine';
import { createDb, type Database } from '../index.js';
import { adminUsers, baseProducts, campaigns, comboItems, combos, orders, paymentEvents, payments } from '../schema.js';
import { DrizzleOrderingStore } from './ordering-store.js';
import { DrizzlePaymentStore } from './payment-store.js';
import {
  attachGatewayCharge,
  extendPaymentDeadline,
  findGatewayPayment,
  findPaymentByOrderId,
  findPaymentByOrderNumber,
  listPendingGatewayPayments,
  listUnresolvedGatewayPayments,
  markPaymentEventProcessed,
  recordPaymentEvent,
  resolveGatewayPaymentAlert,
} from './gateway-payments.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const MIGRATIONS = join(HERE, '..', '..', 'migrations');
const BASE_URL = process.env.TEST_PG_URL ?? 'postgres://levelup@127.0.0.1:54329';
const TEST_DB = 'levelup_gateway_test';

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
    raw`TRUNCATE orders, order_items, payments, payment_events, combo_items, combos, campaigns, base_products, audit_log, admin_users RESTART IDENTITY CASCADE`,
  );

  const [product] = await db
    .insert(baseProducts)
    .values({
      providerProductId: '351',
      endpointKind: 'pins_recharge',
      name: 'Free Fire 100',
      diamondsBase: 100,
      costUsd: '0.7000',
      canValidate: true,
    })
    .returning();
  const [campaign] = await db
    .insert(campaigns)
    .values({ key: 'mega_oferta', name: 'MEGA OFERTA', permanent: true })
    .returning();
  const [combo] = await db
    .insert(combos)
    .values({
      campaignId: campaign!.id,
      key: 'mega_10',
      name: 'Mega Oferta 110',
      priceMxnCents: 1_000,
      advertisedDiamonds: 110,
      maxPerPlayer: 1,
    })
    .returning();
  await db.insert(comboItems).values({ comboId: combo!.id, baseProductId: product!.id, sequence: 0 });
});

async function cardOrder(playerId = '7288567050') {
  const result = await createOrder(
    { store: new DrizzleOrderingStore(db) },
    { comboKey: 'mega_10', playerId, paymentMethod: 'card', source: 'storefront' },
  );
  if (!result.ok) throw new Error(result.failure.code);
  return result.order;
}

describe.skipIf(!PG_AVAILABLE)('attaching a session', () => {
  it('links the session and pulls the deadline in to the session’s own', async () => {
    const order = await cardOrder();
    const expiresAt = new Date(Date.now() + 90 * 60_000);

    expect(
      await attachGatewayCharge(db, {
        orderId: order.id,
        gateway: 'stripe',
        gatewayChargeId: 'cs_1',
        expiresAt,
      }),
    ).toBe(true);

    const found = await findGatewayPayment(db, 'stripe', 'cs_1');
    expect(found).toMatchObject({
      orderId: order.id,
      orderNumber: order.orderNumber,
      paymentStatus: 'pending',
      method: 'card',
    });
    expect(found?.expiresAt?.getTime()).toBe(expiresAt.getTime());
  });

  it('refuses to attach to a payment that has already moved on', async () => {
    const order = await cardOrder();
    await db.update(payments).set({ status: 'paid' }).where(eq(payments.orderId, order.id));

    expect(
      await attachGatewayCharge(db, { orderId: order.id, gateway: 'stripe', gatewayChargeId: 'cs_1', expiresAt: null }),
    ).toBe(false);
    expect(await findGatewayPayment(db, 'stripe', 'cs_1')).toBeNull();
  });

  it('does not find a session under another gateway’s name', async () => {
    const order = await cardOrder();
    await attachGatewayCharge(db, { orderId: order.id, gateway: 'stripe', gatewayChargeId: 'cs_1', expiresAt: null });
    expect(await findGatewayPayment(db, 'conekta', 'cs_1')).toBeNull();
  });
});

describe.skipIf(!PG_AVAILABLE)('finding a payment by order number', () => {
  it('finds it even with no gateway charge attached yet', async () => {
    const order = await cardOrder();
    const found = await findPaymentByOrderNumber(db, order.orderNumber);
    expect(found).toMatchObject({ orderId: order.id, paymentStatus: 'pending', gateway: null, gatewayChargeId: null });
  });

  it('reports the gateway charge it is actually linked to right now', async () => {
    const order = await cardOrder();
    await attachGatewayCharge(db, {
      orderId: order.id,
      gateway: 'mercadopago-embedded',
      gatewayChargeId: 'ORD_CARD',
      expiresAt: null,
    });

    const found = await findPaymentByOrderNumber(db, order.orderNumber);
    expect(found).toMatchObject({ gateway: 'mercadopago-embedded', gatewayChargeId: 'ORD_CARD' });
  });

  it('returns null for an order number that does not exist', async () => {
    expect(await findPaymentByOrderNumber(db, 'LU-NOPE-0000')).toBeNull();
  });
});

describe.skipIf(!PG_AVAILABLE)('finding a payment by order id', () => {
  it('reports the gateway charge it is actually linked to right now', async () => {
    const order = await cardOrder();
    await attachGatewayCharge(db, {
      orderId: order.id,
      gateway: 'mercadopago-embedded',
      gatewayChargeId: 'ORD_CARD',
      expiresAt: null,
    });

    const found = await findPaymentByOrderId(db, order.id);
    expect(found).toMatchObject({ orderId: order.id, gateway: 'mercadopago-embedded', gatewayChargeId: 'ORD_CARD' });
  });

  it('returns null for an order id that does not exist', async () => {
    expect(await findPaymentByOrderId(db, '00000000-0000-0000-0000-000000000000')).toBeNull();
  });
});

describe.skipIf(!PG_AVAILABLE)('OXXO voucher deadline', () => {
  it('extends a pending payment, and never shortens one', async () => {
    const order = await cardOrder();
    const [payment] = await db.select().from(payments).where(eq(payments.orderId, order.id));
    const later = new Date(Date.now() + 4 * 86_400_000);

    await extendPaymentDeadline(db, payment!.id, later);
    await extendPaymentDeadline(db, payment!.id, new Date(Date.now() + 60_000));

    const [after] = await db.select().from(payments).where(eq(payments.id, payment!.id));
    expect(after?.expiresAt?.getTime()).toBe(later.getTime());
  });
});

describe.skipIf(!PG_AVAILABLE)('webhook event log', () => {
  const event = { gateway: 'stripe', eventId: 'evt_1', eventType: 'checkout.session.completed', payload: { id: 'evt_1' } };

  it('records a delivery once, however often it arrives', async () => {
    const first = await recordPaymentEvent(db, event);
    const second = await recordPaymentEvent(db, event);

    expect(second.id).toBe(first.id);
    expect(await db.select().from(paymentEvents)).toHaveLength(1);
  });

  it('retries a delivery that was recorded but never finished', async () => {
    // The failure this guards against: record, crash, and every redelivery
    // after that dropped as a duplicate — a paid customer who never gets served.
    const first = await recordPaymentEvent(db, event);
    expect(first.alreadyProcessed).toBe(false);
    expect((await recordPaymentEvent(db, event)).alreadyProcessed).toBe(false);

    await markPaymentEventProcessed(db, first.id, null);
    expect((await recordPaymentEvent(db, event)).alreadyProcessed).toBe(true);
  });
});

describe.skipIf(!PG_AVAILABLE)('a card payment end to end', () => {
  it('enqueues the order exactly once across redelivered webhooks', async () => {
    const order = await cardOrder();
    await attachGatewayCharge(db, { orderId: order.id, gateway: 'stripe', gatewayChargeId: 'cs_1', expiresAt: null });
    const deps = { store: new DrizzlePaymentStore(db) };
    const report = { orderId: order.id, state: 'paid' as const, amountReceivedCents: 1_000, reference: 'pi_1' };

    const results = await Promise.all([
      settleGatewayCharge(deps, report),
      settleGatewayCharge(deps, report).catch((err: unknown) => ({ action: 'raced', err })),
    ]);

    // One wins; the other either sees it already paid or loses the guarded
    // update and throws — never a second enqueue.
    expect(results.filter((r) => r.action === 'approved')).toHaveLength(1);
    const [row] = await db.select().from(orders).where(eq(orders.id, order.id));
    expect(row?.status).toBe('payment_confirmed');
    const [payment] = await db.select().from(payments).where(eq(payments.orderId, order.id));
    expect(payment).toMatchObject({ status: 'paid', amountReceivedCents: 1_000, reference: 'pi_1' });
  });

  it('frees the Mega Oferta slot when the checkout is abandoned', async () => {
    const order = await cardOrder();
    await settleGatewayCharge(
      { store: new DrizzlePaymentStore(db) },
      { orderId: order.id, state: 'expired', amountReceivedCents: null, reference: null },
    );

    // The same player can try again — the one-per-player index ignores
    // expired orders.
    await expect(cardOrder()).resolves.toBeDefined();
  });
});

describe.skipIf(!PG_AVAILABLE)('listPendingGatewayPayments', () => {
  // Built 2026-11-26 for the worker's own reconcile sweep — see that
  // function's own doc comment for the real incident behind it.
  it('finds a pending payment on the given gateway, past the minimum age', async () => {
    const order = await cardOrder();
    await attachGatewayCharge(db, {
      orderId: order.id,
      gateway: 'mercadopago',
      gatewayChargeId: order.orderNumber,
      expiresAt: null,
    });
    await db
      .update(payments)
      .set({ createdAt: new Date(Date.now() - 60_000) })
      .where(eq(payments.orderId, order.id));

    const found = await listPendingGatewayPayments(db, { gateway: 'mercadopago', olderThanMs: 30_000, limit: 25 });

    expect(found).toEqual([
      {
        paymentId: expect.any(String),
        orderId: order.id,
        orderNumber: order.orderNumber,
        gatewayChargeId: order.orderNumber,
      },
    ]);
  });

  it('ignores a payment younger than the minimum age — still mid-checkout', async () => {
    const order = await cardOrder();
    await attachGatewayCharge(db, {
      orderId: order.id,
      gateway: 'mercadopago',
      gatewayChargeId: order.orderNumber,
      expiresAt: null,
    });

    const found = await listPendingGatewayPayments(db, { gateway: 'mercadopago', olderThanMs: 30_000, limit: 25 });
    expect(found).toEqual([]);
  });

  it('ignores a different gateway, and a payment already settled', async () => {
    const stripeOrder = await cardOrder('7288567051');
    await attachGatewayCharge(db, { orderId: stripeOrder.id, gateway: 'stripe', gatewayChargeId: 'cs_1', expiresAt: null });

    const paidOrder = await cardOrder('7288567052');
    await attachGatewayCharge(db, { orderId: paidOrder.id, gateway: 'mercadopago', gatewayChargeId: paidOrder.orderNumber, expiresAt: null });
    await db.update(payments).set({ status: 'paid', createdAt: new Date(Date.now() - 60_000) }).where(eq(payments.orderId, paidOrder.id));
    await db.update(payments).set({ createdAt: new Date(Date.now() - 60_000) }).where(eq(payments.orderId, stripeOrder.id));

    const found = await listPendingGatewayPayments(db, { gateway: 'mercadopago', olderThanMs: 30_000, limit: 25 });
    expect(found).toEqual([]);
  });
});

describe.skipIf(!PG_AVAILABLE)('attaching a freshly-issued SPEI charge', () => {
  // The real fix behind `LU-261221-ZG1H` (2026-12-22): persisting the CLABE
  // locally is what lets a resumed checkout hand it straight back without a
  // live gateway call that can silently fall through to minting a second one.
  it('persists the clabe/reference so a later resume can read them back', async () => {
    const order = await cardOrder();

    await attachGatewayCharge(db, {
      orderId: order.id,
      gateway: 'mercadopago-embedded',
      gatewayChargeId: 'ORD_SPEI',
      expiresAt: null,
      clabe: '722969906118194004',
      reference: '000jckyu8w',
    });

    const [row] = await db.select().from(payments).where(eq(payments.orderId, order.id));
    expect(row).toMatchObject({ clabe: '722969906118194004', reference: '000jckyu8w' });
  });

  it('leaves clabe/reference untouched when the caller omits them (a card attach)', async () => {
    const order = await cardOrder();
    await attachGatewayCharge(db, {
      orderId: order.id,
      gateway: 'mercadopago-embedded',
      gatewayChargeId: 'ORD_SPEI',
      expiresAt: null,
      clabe: '722969906118194004',
      reference: '000jckyu8w',
    });

    await attachGatewayCharge(db, {
      orderId: order.id,
      gateway: 'mercadopago-embedded',
      gatewayChargeId: 'ORD_CARD',
      expiresAt: null,
    });

    const [row] = await db.select().from(payments).where(eq(payments.orderId, order.id));
    expect(row).toMatchObject({ clabe: '722969906118194004', reference: '000jckyu8w' });
  });
});

describe.skipIf(!PG_AVAILABLE)('unresolved gateway payments', () => {
  async function admin() {
    const [row] = await db
      .insert(adminUsers)
      .values({ email: `admin-${Math.random()}@test.com`, passwordHash: 'x' })
      .returning();
    return row!.id;
  }

  it('surfaces an event marked unresolved, and only while it stays unresolved', async () => {
    const recorded = await recordPaymentEvent(db, {
      gateway: 'mercadopago-embedded',
      eventId: 'evt_dup_1',
      eventType: 'order.processed',
      payload: { id: 'evt_dup_1' },
    });
    await markPaymentEventProcessed(db, recorded.id, null, 'duplicate_payment');

    const listed = await listUnresolvedGatewayPayments(db);
    expect(listed).toEqual([
      expect.objectContaining({
        id: recorded.id,
        gateway: 'mercadopago-embedded',
        gatewayEventId: 'evt_dup_1',
        unresolvedReason: 'duplicate_payment',
      }),
    ]);

    const adminId = await admin();
    expect(await resolveGatewayPaymentAlert(db, recorded.id, adminId, 'Reembolsado por Mercado Pago a mano')).toBe(
      true,
    );
    expect(await listUnresolvedGatewayPayments(db)).toEqual([]);
  });

  it('never surfaces an event with no unresolved reason', async () => {
    const order = await cardOrder();
    const [payment] = await db.select().from(payments).where(eq(payments.orderId, order.id));

    const recorded = await recordPaymentEvent(db, {
      gateway: 'stripe',
      eventId: 'evt_ok_1',
      eventType: 'checkout.session.completed',
      payload: { id: 'evt_ok_1' },
    });
    await markPaymentEventProcessed(db, recorded.id, payment!.id);

    expect(await listUnresolvedGatewayPayments(db)).toEqual([]);
  });

  it('refuses to resolve the same event twice', async () => {
    const recorded = await recordPaymentEvent(db, {
      gateway: 'mercadopago-embedded',
      eventId: 'evt_dup_2',
      eventType: 'order.processed',
      payload: { id: 'evt_dup_2' },
    });
    await markPaymentEventProcessed(db, recorded.id, null, 'no_order_found');
    const adminId = await admin();

    expect(await resolveGatewayPaymentAlert(db, recorded.id, adminId, 'Primera nota')).toBe(true);
    expect(await resolveGatewayPaymentAlert(db, recorded.id, adminId, 'Segunda nota')).toBe(false);
  });
});
