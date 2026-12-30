/**
 * Drizzle implementation of the engine's `SixoffFulfillmentStore`/
 * `SixoffReconcileStore` ports, plus the SixoFF-scoped equivalent of
 * `DrizzleItemOrderQueue.claimNext`.
 *
 * Kept standalone from `item-fulfillment-store.ts` rather than merged into
 * it — same reasoning as the engine-level split: SixoFF is a different wire
 * protocol with its own status vocabulary and no webhook, so its recovery
 * rules differ from RocketPass's own `claimNext` (there is no webhook gap to
 * leave room for; polling via `item-reconcile-sixoff.ts` is the *only* way a
 * SixoFF order ever settles past `processing`).
 */

import { and, asc, eq, isNotNull, lt, sql } from 'drizzle-orm';
import type {
  PendingSixoffItemOrder,
  SixoffFulfillmentDecision,
  SixoffFulfillmentStore,
  SixoffItemOrderRecord,
  SixoffReconcileStore,
} from '@levelup/engine';
import type { Database } from '../index.js';
import { itemOrderDetails, notifications, orders } from '../schema.js';

/** Item orders stuck `processing` with a SixoFF id on file but no settlement yet. Mirrors `listPendingItemOrders` exactly, scoped to `vendor = 'sixoff'`. */
export async function listPendingSixoffItemOrders(
  db: Database,
  input: { olderThanMs: number; limit: number },
): Promise<PendingSixoffItemOrder[]> {
  const cutoff = new Date(Date.now() - input.olderThanMs);
  const rows = await db
    .select({
      orderId: orders.id,
      orderNumber: orders.orderNumber,
      vendorOrderId: itemOrderDetails.vendorOrderId,
      attemptCount: itemOrderDetails.attemptCount,
    })
    .from(itemOrderDetails)
    .innerJoin(orders, eq(orders.id, itemOrderDetails.orderId))
    .where(
      and(
        eq(itemOrderDetails.vendor, 'sixoff'),
        eq(itemOrderDetails.fulfillmentStatus, 'processing'),
        isNotNull(itemOrderDetails.vendorOrderId),
        lt(itemOrderDetails.updatedAt, cutoff),
      ),
    )
    .orderBy(asc(itemOrderDetails.updatedAt))
    .limit(input.limit);

  return rows.map((r) => ({ ...r, vendorOrderId: r.vendorOrderId! }));
}

export interface ClaimedSixoffItemOrder {
  id: string;
  orderNumber: string;
  recovered: boolean;
}

export class DrizzleSixoffFulfillmentStore implements SixoffFulfillmentStore, SixoffReconcileStore {
  constructor(private readonly db: Database) {}

  /**
   * Same shape as `DrizzleItemOrderQueue.claimNext`, scoped to
   * `vendor = 'sixoff'`. The stale-`processing` recovery branch only ever
   * matches a row with no `vendor_order_id` yet — once SixoFF has confirmed
   * an id, only `item-reconcile-sixoff.ts`'s poll may touch it, since
   * re-claiming here would risk a second `POST /orders` for an order that
   * may already be settling.
   */
  async claimNext(staleAfterMs: number): Promise<ClaimedSixoffItemOrder | null> {
    const staleSeconds = staleAfterMs / 1000;

    const rows = await this.db.execute<{ id: string; order_number: string; prev_status: string }>(sql`
      WITH candidate AS (
        SELECT o.id, o.status AS prev_status
          FROM orders o
          JOIN item_order_details iod ON iod.order_id = o.id
         WHERE o.order_type = 'item'
           AND iod.vendor = 'sixoff'
           AND (
                (o.status IN ('payment_confirmed', 'partially_delivered')
                 AND iod.fulfillment_status IN ('pending', 'awaiting_stock'))
             OR (o.status = 'processing'
                 AND iod.fulfillment_status = 'processing'
                 AND iod.vendor_order_id IS NULL
                 AND o.updated_at < now() - make_interval(secs => ${staleSeconds}))
           )
         ORDER BY o.created_at ASC
         LIMIT 1
           FOR UPDATE SKIP LOCKED
      )
      UPDATE orders o
         SET status = 'processing', updated_at = now()
        FROM candidate c
       WHERE o.id = c.id
   RETURNING o.id, o.order_number, c.prev_status
    `);

    const row = rows[0];
    if (!row) return null;
    return { id: row.id, orderNumber: row.order_number, recovered: row.prev_status === 'processing' };
  }

  /** See `listPendingSixoffItemOrders`'s own doc comment above. */
  listPendingSixoffItemOrders(input: { olderThanMs: number; limit: number }): ReturnType<typeof listPendingSixoffItemOrders> {
    return listPendingSixoffItemOrders(this.db, input);
  }

  async loadSixoffItemOrder(orderId: string): Promise<SixoffItemOrderRecord | null> {
    const [row] = await this.db
      .select({
        id: orders.id,
        orderNumber: orders.orderNumber,
        playerId: orders.playerId,
        sku: itemOrderDetails.itemSku,
        itemName: itemOrderDetails.itemNameSnapshot,
        quantity: itemOrderDetails.quantity,
        fulfillmentStatus: itemOrderDetails.fulfillmentStatus,
        vendorOrderId: itemOrderDetails.vendorOrderId,
        attemptCount: itemOrderDetails.attemptCount,
      })
      .from(orders)
      .innerJoin(itemOrderDetails, eq(itemOrderDetails.orderId, orders.id))
      .where(and(eq(orders.id, orderId), eq(itemOrderDetails.vendor, 'sixoff')))
      .limit(1);

    if (!row) return null;
    const { sku, ...rest } = row;
    return { ...rest, productId: Number(sku) };
  }

  /** CAS-free by design: this is the worker's own loop claiming its own row via `DrizzleSixoffFulfillmentStore.claimNext`. */
  async markSending(orderId: string): Promise<void> {
    const updated = await this.db
      .update(itemOrderDetails)
      .set({
        fulfillmentStatus: 'processing',
        attemptCount: sql`${itemOrderDetails.attemptCount} + 1`,
        updatedAt: new Date(),
      })
      .where(eq(itemOrderDetails.orderId, orderId))
      .returning({ id: itemOrderDetails.id });

    if (updated.length === 0) {
      throw new Error(`No item_order_details row for order ${orderId}`);
    }
  }

  async applyDecision(orderId: string, decision: SixoffFulfillmentDecision): Promise<void> {
    await this.db.transaction(async (tx) => {
      await tx
        .update(itemOrderDetails)
        .set({
          fulfillmentStatus: decision.itemStatus,
          ...(decision.vendorOrderId ? { vendorOrderId: decision.vendorOrderId } : {}),
          updatedAt: new Date(),
        })
        .where(eq(itemOrderDetails.orderId, orderId));

      if (!decision.orderStatus) return;

      const now = new Date();
      const [order] = await tx
        .update(orders)
        .set({
          status: decision.orderStatus,
          updatedAt: now,
          ...(decision.orderStatus === 'completed' ? { completedAt: now } : {}),
        })
        .where(eq(orders.id, orderId))
        .returning({ orderNumber: orders.orderNumber, playerId: orders.playerId, playerProfileId: orders.playerProfileId });

      // Only accounts have a bell to ring — a guest checkout has no bell,
      // same gate `item-fulfillment-store.ts`'s own `applyDecision` uses.
      if (!order?.playerProfileId) return;

      if (decision.orderStatus === 'completed') {
        await tx
          .insert(notifications)
          .values({
            playerProfileId: order.playerProfileId,
            type: 'order_delivered',
            title: '¡Tu artículo ya llegó!',
            message: `Tu pedido ${order.orderNumber} fue entregado.`,
            targetUrl: `/pedido/${order.orderNumber}?id=${encodeURIComponent(order.playerId)}`,
            orderId,
          })
          .onConflictDoNothing({ target: [notifications.orderId, notifications.type] });
      } else if (decision.orderStatus === 'needs_review') {
        await tx
          .insert(notifications)
          .values({
            playerProfileId: order.playerProfileId,
            type: 'order_failed',
            title: 'Estamos revisando tu pedido',
            message: `Tu pedido ${order.orderNumber} necesita que lo revisemos a mano. Ya lo estamos atendiendo.`,
            targetUrl: `/pedido/${order.orderNumber}?id=${encodeURIComponent(order.playerId)}`,
            orderId,
          })
          .onConflictDoNothing({ target: [notifications.orderId, notifications.type] });
      }
    });
  }
}
