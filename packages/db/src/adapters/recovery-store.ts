/**
 * Drizzle implementation of the engine's `RecoveryStore` port.
 *
 * Two queries feeding the crons that close the gaps a fulfilment run cannot:
 *
 *   - items the provider left PENDING, which only resolve by polling
 *   - items stuck in `sending`, meaning a worker died mid-call
 *
 * Both are age-gated. Without that, the sweeps would pick up work the live run
 * is still doing and race it — the age window is what makes "nobody is
 * currently handling this" a safe inference.
 */

import { and, asc, eq, inArray, isNotNull, isNull, lt, notInArray, sql } from 'drizzle-orm';
import { parseUsd, type ProviderName, type UsdTenK } from '@levelup/provider';
import type {
  BalanceHeldOrder,
  BalanceRecoveryStore,
  ExpiryStore,
  OverduePayment,
  RecoveryStore,
  StalledItem,
  StuckGatewayPayment,
  StuckPaymentStore,
} from '@levelup/engine';
import type { Database } from '../index.js';
import { auditLog, orderItems, orders, payments } from '../schema.js';
import { DrizzleFulfillmentStore } from './fulfillment-store.js';

/** Orders nobody should be spending money on, whatever their items say. */
const ABANDONED = ['cancelled', 'payment_expired', 'refund_required'] as const;

interface SweepRow {
  itemId: string;
  orderId: string;
  orderNumber: string;
  provider: ProviderName;
  providerReference: string | null;
  costUsd: string | null;
  walletBeforeUsd: string | null;
  attemptCount: number;
  ageMs: string | number;
}

function toStalledItem(row: SweepRow): StalledItem {
  return {
    orderId: row.orderId,
    orderNumber: row.orderNumber,
    itemId: row.itemId,
    provider: row.provider,
    providerReference: row.providerReference,
    // Guaranteed non-null by the query — see the note on each `where` clause.
    costUsd: parseUsd(row.costUsd!),
    walletBeforeUsd: row.walletBeforeUsd === null ? null : parseUsd(row.walletBeforeUsd),
    attemptCount: row.attemptCount,
    ageMs: Math.round(Number(row.ageMs)),
  };
}

export class DrizzleRecoveryStore
  extends DrizzleFulfillmentStore
  implements RecoveryStore, ExpiryStore, StuckPaymentStore, BalanceRecoveryStore
{
  constructor(private readonly database: Database) {
    super(database);
  }

  /**
   * Items the provider accepted but has not finished.
   *
   * Age is measured from `settled_at` — the moment we recorded PENDING — so a
   * call made seconds ago is left alone to resolve on its own.
   */
  async findPendingProviderItems(olderThanMs: number, limit: number): Promise<StalledItem[]> {
    const rows = await this.database
      .select({
        itemId: orderItems.id,
        orderId: orders.id,
        orderNumber: orders.orderNumber,
        provider: orderItems.provider,
        providerReference: orderItems.providerReference,
        costUsd: orderItems.costUsd,
        walletBeforeUsd: orderItems.walletBeforeUsd,
        attemptCount: orderItems.attemptCount,
        ageMs: sql<string>`EXTRACT(EPOCH FROM (now() - ${orderItems.settledAt})) * 1000`,
      })
      .from(orderItems)
      .innerJoin(orders, eq(orders.id, orderItems.orderId))
      .where(
        and(
          eq(orderItems.status, 'provider_pending'),
          // Without a cost there is nothing to reconcile against; `loadOrder`
          // raises that as an un-synced catalog rather than a provider fault.
          isNotNull(orderItems.costUsd),
          isNotNull(orderItems.settledAt),
          sql`${orderItems.settledAt} < now() - make_interval(secs => ${olderThanMs / 1000})`,
          notInArray(orders.status, [...ABANDONED]),
        ),
      )
      // Oldest first: the ones closest to escalation matter most.
      .orderBy(asc(orderItems.settledAt))
      .limit(limit);

    return rows.map(toStalledItem);
  }

  /**
   * Items left mid-flight by a dead worker.
   *
   * The `sending` row was committed before the HTTP request went out precisely
   * so this query can find it. Age is measured from `sent_at`.
   */
  async findStalledSendingItems(olderThanMs: number, limit: number): Promise<StalledItem[]> {
    const rows = await this.database
      .select({
        itemId: orderItems.id,
        orderId: orders.id,
        orderNumber: orders.orderNumber,
        provider: orderItems.provider,
        providerReference: orderItems.providerReference,
        costUsd: orderItems.costUsd,
        walletBeforeUsd: orderItems.walletBeforeUsd,
        attemptCount: orderItems.attemptCount,
        ageMs: sql<string>`EXTRACT(EPOCH FROM (now() - ${orderItems.sentAt})) * 1000`,
      })
      .from(orderItems)
      .innerJoin(orders, eq(orders.id, orderItems.orderId))
      .where(
        and(
          eq(orderItems.status, 'sending'),
          isNotNull(orderItems.costUsd),
          isNotNull(orderItems.sentAt),
          sql`${orderItems.sentAt} < now() - make_interval(secs => ${olderThanMs / 1000})`,
          notInArray(orders.status, [...ABANDONED]),
        ),
      )
      .orderBy(asc(orderItems.sentAt))
      .limit(limit);

    return rows.map(toStalledItem);
  }

  /**
   * Unpaid orders past their deadline.
   *
   * Three conditions, and every one of them is load-bearing:
   *
   *   - `payments.status = 'pending'` — the moment a comprobante is uploaded
   *     this becomes `under_review`, which means somebody has already sent real
   *     money. Expiring one of those would cancel a paid order.
   *   - `orders.status = 'pending_payment'` — belt and braces on the same idea.
   *   - a deadline that has actually passed. Rows written before payments had
   *     deadlines have a null `expires_at` and are left alone rather than
   *     treated as infinitely overdue.
   */
  async findOverduePayments(now: Date, limit: number): Promise<OverduePayment[]> {
    return this.database
      .select({
        orderId: orders.id,
        paymentId: payments.id,
        orderNumber: orders.orderNumber,
      })
      .from(payments)
      .innerJoin(orders, eq(orders.id, payments.orderId))
      .where(
        and(
          eq(payments.status, 'pending'),
          eq(orders.status, 'pending_payment'),
          isNotNull(payments.expiresAt),
          lt(payments.expiresAt, now),
        ),
      )
      .orderBy(asc(payments.expiresAt))
      .limit(limit);
  }

  /** Mirrors `DrizzlePaymentStore.expirePayment`; the sweep needs it here. */
  async expirePayment(input: { orderId: string; paymentId: string }): Promise<void> {
    await this.database.transaction(async (tx) => {
      // Mirrors `DrizzlePaymentStore.expirePayment`'s guard: `findOverduePayments`
      // reads a snapshot, and by the time the sweep's loop reaches this row the
      // payment may already have been approved (a webhook, an admin tap). The
      // WHERE clause is what stops that just-confirmed payment from being
      // silently overwritten back to `expired`.
      const updated = await tx
        .update(payments)
        .set({ status: 'expired' })
        .where(and(eq(payments.id, input.paymentId), eq(payments.status, 'pending')))
        .returning({ id: payments.id });

      if (updated.length === 0) {
        throw new Error(
          `Payment ${input.paymentId} was no longer pending when this expiry landed — not expiring it.`,
        );
      }

      await tx
        .update(orders)
        .set({ status: 'payment_expired', updatedAt: new Date() })
        .where(eq(orders.id, input.orderId));
    });
  }

  /**
   * Stripe/Mercado Pago OXXO/SPEI payments sitting `pending` for an unusually
   * long time, never yet alerted on.
   *
   * `gateway IN ('stripe', 'mercadopago')` is what actually restricts this to
   * a real gateway charge — `method IN ('oxxo','spei')` alone is not enough,
   * since those are also valid `PaymentMethod` values in principle and
   * nothing enforces they only ever appear on a gateway row. Mercado Pago's
   * OXXO channel is the same PPRO settlement path that motivated this sweep
   * in the first place, so it gets the same watch as Stripe's.
   * `stuck_alert_sent_at IS NULL` is the once-only gate: a payment that
   * already got its warning does not get another one every sweep until it
   * finally resolves or expires.
   */
  async findStuckGatewayPayments(olderThan: Date, limit: number): Promise<StuckGatewayPayment[]> {
    const rows = await this.database
      .select({
        orderId: orders.id,
        paymentId: payments.id,
        orderNumber: orders.orderNumber,
        gateway: payments.gateway,
        method: payments.method,
        amountExpectedCents: payments.amountExpectedCents,
        pendingHours: sql<number>`floor(extract(epoch from (now() - ${payments.createdAt})) / 3600)`,
      })
      .from(payments)
      .innerJoin(orders, eq(orders.id, payments.orderId))
      .where(
        and(
          eq(payments.status, 'pending'),
          inArray(payments.gateway, ['stripe', 'mercadopago']),
          inArray(payments.method, ['oxxo', 'spei']),
          isNull(payments.stuckAlertSentAt),
          lt(payments.createdAt, olderThan),
        ),
      )
      .orderBy(asc(payments.createdAt))
      .limit(limit);

    // gateway is never null here — the where clause's inArray already excludes it.
    return rows.map((r) => ({ ...r, gateway: r.gateway!, pendingHours: Number(r.pendingHours) }));
  }

  async markStuckAlertSent(paymentId: string): Promise<void> {
    await this.database
      .update(payments)
      .set({ stuckAlertSentAt: new Date() })
      .where(eq(payments.id, paymentId));
  }

  /**
   * Orders the balance pre-check paused — see `balance-recovery.ts`'s own doc
   * comment for why "every item still queued, zero attempts" is the one
   * reliable fingerprint of that path and no other.
   */
  async listBalanceHeldOrders(): Promise<BalanceHeldOrder[]> {
    const rows = await this.database.execute<{
      id: string;
      order_number: string;
      provider: ProviderName;
      cost_usd: string | null;
    }>(sql`
      SELECT o.id, o.order_number, oi.provider, oi.cost_usd
        FROM orders o
        JOIN order_items oi ON oi.order_id = o.id
       WHERE o.status = 'needs_review'
         AND o.order_type = 'diamonds'
         AND NOT EXISTS (
           SELECT 1 FROM order_items oi2
            WHERE oi2.order_id = o.id
              AND (oi2.status <> 'queued' OR oi2.attempt_count <> 0)
         )
       ORDER BY o.created_at ASC
    `);

    const byOrder = new Map<string, BalanceHeldOrder>();
    for (const row of rows) {
      // Guarded the same way `toOrderItemRecord` is — an un-synced catalog
      // row with no cost has nothing for this sweep to add up either.
      if (row.cost_usd === null) continue;

      let order = byOrder.get(row.id);
      if (!order) {
        order = { id: row.id, orderNumber: row.order_number, costByProvider: {} };
        byOrder.set(row.id, order);
      }
      const prior = order.costByProvider[row.provider] ?? (0 as UsdTenK);
      order.costByProvider[row.provider] = (prior + parseUsd(row.cost_usd)) as UsdTenK;
    }
    return [...byOrder.values()];
  }

  async resumeBalanceHeldOrder(orderId: string): Promise<boolean> {
    return this.database.transaction(async (tx) => {
      const [moved] = await tx
        .update(orders)
        .set({ status: 'payment_confirmed', updatedAt: new Date() })
        .where(and(eq(orders.id, orderId), eq(orders.status, 'needs_review')))
        .returning({ orderNumber: orders.orderNumber });

      if (!moved) return false;

      await tx.insert(auditLog).values({
        adminUserId: null,
        action: 'review.auto_resumed_balance',
        entityType: 'order',
        entityId: orderId,
        detail: { orderNumber: moved.orderNumber, from: 'needs_review', to: 'payment_confirmed' },
      });
      return true;
    });
  }
}
