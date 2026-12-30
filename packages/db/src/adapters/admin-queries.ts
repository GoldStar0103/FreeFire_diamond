/**
 * Read models for the admin panel.
 *
 * Kept out of the Next.js app so they can be tested against a real database
 * rather than only exercised by clicking. Each function returns a shape a
 * screen renders directly — no joining or formatting left for the component.
 *
 * Money crosses this boundary as integer centavos and provider cost as a
 * decimal string; formatting is the UI's job, never arithmetic.
 */

import { and, count, desc, eq, gte, inArray, isNull, lt, notInArray, sql } from 'drizzle-orm';
import type { Database } from '../index.js';
import { baseProducts, campaigns, combos, itemOrderDetails, orderItems, orders, payments } from '../schema.js';
import { mexicoCityDayRange } from './mexico-city-time.js';
import { getSalesTotals } from './accounting-queries.js';

// ── the approval queue ────────────────────────────────────────────────────────

export interface PendingApproval {
  orderId: string;
  orderNumber: string;
  playerId: string;
  playerNickname: string | null;
  contactWhatsapp: string | null;
  comboName: string;
  advertisedDiamonds: number;
  priceMxnCents: number;
  method: string;
  paymentId: string;
  paymentStatus: string;
  /** True when a receipt is on file. Fetched by payment id, never by path. */
  hasComprobante: boolean;
  amountReceivedCents: number | null;
  /** Set when the customer paid a different amount — needs a human decision. */
  mismatch: boolean;
  createdAt: Date;
  expiresAt: Date | null;
}

/**
 * Orders waiting on someone to confirm the money arrived.
 *
 * This is the screen that replaces the manual WhatsApp back-and-forth: the
 * customer sends a comprobante, an admin taps approve, fulfilment runs itself.
 * Oldest first — a customer who has been waiting longest is the most annoyed.
 *
 * Every Stripe-routed method — card, and now OXXO/SPEI too — is deliberately
 * EXCLUDED — there is no comprobante to check, Stripe's webhook confirms the
 * payment on its own. One of these sits here identically to a stalled manual
 * transfer while the customer is still mid-checkout on Stripe's page (or
 * waiting on their bank/OXXO to report the deposit back to Stripe, which can
 * take hours), and an admin working through this queue by habit has no way to
 * tell the difference — which is exactly how a real, successfully-paid card
 * order got rejected as "sin comprobante" 22 seconds after checkout started,
 * before Stripe's own confirmation could land (real incident, 2026-09-18,
 * order LU-260918-0RTQ — the customer's $750 MXN charge succeeded in Stripe
 * but the order was already cancelled here). This filter used to just be
 * `method != 'card'`, back when every Stripe order really was recorded as
 * 'card' regardless of which method actually settled it — once OXXO/SPEI
 * checkouts started recording their real method, that filter silently
 * stopped covering them, and they started appearing here exactly like a
 * stalled manual order (real incident, 2026-09-23 — two paid OXXO vouchers
 * sitting in Aprobaciones for hours, Stripe just hadn't reported the deposit
 * back yet). Rejecting one now is also blocked at the engine level
 * (`rejectPayment` in packages/engine/src/payments.ts), but keeping it off
 * this list in the first place is what stops the mistake from being
 * tempting to make.
 */
export async function listPendingApprovals(
  db: Database,
  limit = 50,
): Promise<PendingApproval[]> {
  const rows = await db
    .select({
      orderId: orders.id,
      orderNumber: orders.orderNumber,
      playerId: orders.playerId,
      playerNickname: orders.playerNickname,
      contactWhatsapp: orders.contactWhatsapp,
      comboSnapshot: orders.comboSnapshot,
      priceMxnCents: orders.priceMxnCents,
      createdAt: orders.createdAt,
      method: payments.method,
      paymentId: payments.id,
      comprobanteKey: payments.comprobanteAssetUrl,
      paymentStatus: payments.status,
      amountReceivedCents: payments.amountReceivedCents,
      amountExpectedCents: payments.amountExpectedCents,
      expiresAt: payments.expiresAt,
    })
    .from(orders)
    .innerJoin(payments, eq(payments.orderId, orders.id))
    .where(
      and(
        eq(orders.status, 'pending_payment'),
        inArray(payments.status, ['pending', 'under_review', 'amount_mismatch']),
        notInArray(payments.method, ['card', 'oxxo', 'spei']),
      ),
    )
    .orderBy(orders.createdAt)
    .limit(limit);

  return rows.map((r) => {
    const snapshot = r.comboSnapshot as { name?: string; advertisedDiamonds?: number };
    return {
      orderId: r.orderId,
      orderNumber: r.orderNumber,
      playerId: r.playerId,
      playerNickname: r.playerNickname,
      contactWhatsapp: r.contactWhatsapp,
      comboName: snapshot.name ?? '(combo desconocido)',
      advertisedDiamonds: snapshot.advertisedDiamonds ?? 0,
      priceMxnCents: r.priceMxnCents,
      method: r.method,
      paymentId: r.paymentId,
      paymentStatus: r.paymentStatus,
      hasComprobante: r.comprobanteKey !== null,
      amountReceivedCents: r.amountReceivedCents,
      mismatch:
        r.amountReceivedCents !== null && r.amountReceivedCents !== r.amountExpectedCents,
      createdAt: r.createdAt,
      expiresAt: r.expiresAt,
    };
  });
}

// ── stuck gateway OXXO/SPEI payments ────────────────────────────────────────────

export interface StuckGatewayPaymentSummary {
  paymentId: string;
  orderNumber: string;
  gateway: string;
  method: string;
  pendingHours: number;
}

/**
 * Stripe/Mercado Pago OXXO/SPEI payments still unconfirmed after
 * `olderThanHours` — read-only, for the Inicio dashboard so the client can see
 * this themselves instead of asking whether a given order is a real system
 * problem.
 *
 * Real incident, 2026-09-23/24: several real OXXO/SPEI deposits sat
 * unconfirmed for hours (Stripe's own settlement via PPRO, not this
 * codebase), and the only way anyone found out was the client noticing one
 * customer's order and asking. `alertStuckGatewayPayments` (the worker sweep)
 * tells a human via Telegram once per payment; this is the client's own way
 * to check the current list at any time, not just when an alert fires.
 *
 * `gateway IN ('stripe', 'mercadopago')` — the same PPRO-settlement delay that
 * motivated this covers Mercado Pago's own OXXO channel too, not just
 * Stripe's.
 *
 * Deliberately excludes `stuck_alert_sent_at` from the filter — unlike the
 * sweep, which must not repeat itself, this always reflects what is
 * currently stuck, whether or not it has already been alerted on.
 *
 * Does exclude `dashboard_dismissed_at` — that one is this list's own
 * "I already checked this, stop showing it" gate, set by
 * `dismissStuckGatewayPayment` once the client has looked at a row. Separate
 * from `stuck_alert_sent_at` on purpose: dismissing a dashboard row must not
 * silence a future Telegram alert if the same payment is somehow still stuck
 * later, and an alert firing must not dismiss the dashboard row.
 */
export async function listStuckGatewayPayments(
  db: Database,
  olderThanHours = 6,
  limit = 25,
): Promise<StuckGatewayPaymentSummary[]> {
  const cutoff = new Date(Date.now() - olderThanHours * 3_600_000);

  const rows = await db
    .select({
      paymentId: payments.id,
      orderNumber: orders.orderNumber,
      gateway: payments.gateway,
      method: payments.method,
      pendingHours: sql<number>`floor(extract(epoch from (now() - ${payments.createdAt})) / 3600)`,
    })
    .from(payments)
    .innerJoin(orders, eq(orders.id, payments.orderId))
    .where(
      and(
        eq(payments.status, 'pending'),
        inArray(payments.gateway, ['stripe', 'mercadopago']),
        inArray(payments.method, ['oxxo', 'spei']),
        lt(payments.createdAt, cutoff),
        isNull(payments.dashboardDismissedAt),
      ),
    )
    .orderBy(payments.createdAt)
    .limit(limit);

  // gateway is never null here — the where clause's inArray already excludes it.
  return rows.map((r) => ({ ...r, gateway: r.gateway!, pendingHours: Number(r.pendingHours) }));
}

/** The client has looked at this stuck payment and doesn't need to see it on Inicio again. */
export async function dismissStuckGatewayPayment(db: Database, paymentId: string): Promise<void> {
  await db.update(payments).set({ dashboardDismissedAt: new Date() }).where(eq(payments.id, paymentId));
}

// ── deliveries resolved by wallet balance, not a clean response ─────────────────

export interface WalletResolvedDelivery {
  orderItemId: string;
  orderNumber: string;
  playerId: string;
  diamondsBase: number;
  costUsd: string | null;
  settledAt: Date | null;
}

/**
 * Recharges marked delivered off a wallet-balance comparison rather than a
 * clean provider response — for the Inicio dashboard, so the client can spot
 * these and confirm with the customer instead of only finding out when one
 * complains.
 *
 * Real incident, 2026-09-25: the provider returned a 502 mid-recharge, the
 * wallet balance dropped by exactly the expected cost, and `fulfillment.ts`'s
 * own reconciliation (deliberately conservative — retrying an ambiguous call
 * risks double-delivering diamonds that can never be clawed back) recorded it
 * as delivered. That assumption — "the provider charged us, so it must have
 * completed the recharge too" — is usually right, but a 502 specifically
 * means their infrastructure broke mid-request, which is exactly the case
 * where their ledger and their actual delivery step can end up out of sync.
 * This one wasn't: the customer never received the diamonds. The existing
 * Telegram alert (`alerter.send('warn', 'Ambiguous call resolved as
 * delivered', ...)`) already fires when this happens, but a 'warn' can
 * scroll past unnoticed — this list is the same durable-visibility pattern
 * already used for stuck gateway payments, so nobody has to rely on either
 * catching that message or a customer reporting it.
 *
 * Windowed by age (`sinceDays`) AND excludes anything the client has already
 * dismissed via `dismissWalletResolvedDelivery` — unlike a stuck payment,
 * this state never changes on its own, so once a human has confirmed a row
 * one way or the other there is nothing left for the age window to keep
 * showing.
 */
export async function listWalletResolvedDeliveries(
  db: Database,
  sinceDays = 7,
  limit = 25,
): Promise<WalletResolvedDelivery[]> {
  const cutoff = new Date(Date.now() - sinceDays * 24 * 3_600_000);

  return db
    .select({
      orderItemId: orderItems.id,
      orderNumber: orders.orderNumber,
      playerId: orders.playerId,
      diamondsBase: orderItems.diamondsBase,
      costUsd: orderItems.costUsd,
      settledAt: orderItems.settledAt,
    })
    .from(orderItems)
    .innerJoin(orders, eq(orders.id, orderItems.orderId))
    .where(
      and(
        eq(orderItems.status, 'succeeded'),
        eq(orderItems.resolvedBy, 'wallet_delta'),
        gte(orderItems.settledAt, cutoff),
        isNull(orderItems.dashboardDismissedAt),
      ),
    )
    .orderBy(desc(orderItems.settledAt))
    .limit(limit);
}

/** The client has confirmed this delivery one way or the other and doesn't need to see it on Inicio again. */
export async function dismissWalletResolvedDelivery(db: Database, orderItemId: string): Promise<void> {
  await db
    .update(orderItems)
    .set({ dashboardDismissedAt: new Date() })
    .where(eq(orderItems.id, orderItemId));
}

// ── the orders list ───────────────────────────────────────────────────────────

export type OrderFilter =
  | 'all'
  | 'needs_attention'
  | 'pending_payment'
  | 'processing'
  | 'completed';

export interface OrderListRow {
  orderId: string;
  orderNumber: string;
  playerId: string;
  playerNickname: string | null;
  contactWhatsapp: string | null;
  comboName: string;
  priceMxnCents: number;
  status: string;
  itemsTotal: number;
  itemsDelivered: number;
  createdAt: Date;
  completedAt: Date | null;
}

/** Statuses a human has to look at. The default view of the orders screen. */
const NEEDS_ATTENTION = ['needs_review', 'refund_required', 'partially_delivered'] as const;

export async function listOrders(
  db: Database,
  options: { filter?: OrderFilter; search?: string; limit?: number; offset?: number } = {},
): Promise<{ rows: OrderListRow[]; total: number }> {
  const { filter = 'all', search, limit = 50, offset = 0 } = options;

  const conditions = [];
  if (filter === 'needs_attention') conditions.push(inArray(orders.status, [...NEEDS_ATTENTION]));
  else if (filter !== 'all') conditions.push(eq(orders.status, filter));

  // Match either the order number or the Free Fire ID — the two things a
  // customer actually quotes over WhatsApp.
  if (search) {
    conditions.push(
      sql`(${orders.orderNumber} ILIKE ${'%' + search + '%'} OR ${orders.playerId} LIKE ${'%' + search + '%'})`,
    );
  }

  const where = conditions.length > 0 ? and(...conditions) : undefined;

  const rows = await db
    .select({
      orderId: orders.id,
      orderNumber: orders.orderNumber,
      playerId: orders.playerId,
      playerNickname: orders.playerNickname,
      contactWhatsapp: orders.contactWhatsapp,
      comboSnapshot: orders.comboSnapshot,
      priceMxnCents: orders.priceMxnCents,
      status: orders.status,
      createdAt: orders.createdAt,
      completedAt: orders.completedAt,
    })
    .from(orders)
    .where(where)
    .orderBy(desc(orders.createdAt))
    .limit(limit)
    .offset(offset);

  const [totalRow] = await db.select({ value: count() }).from(orders).where(where);

  // Counted in a second grouped query rather than a correlated subquery —
  // one extra round trip, and the SQL is obvious at a glance.
  const counts = new Map<string, { total: number; delivered: number }>();
  if (rows.length > 0) {
    const countRows = await db
      .select({
        orderId: orderItems.orderId,
        total: count(),
        delivered: sql<string>`COUNT(*) FILTER (WHERE ${orderItems.status} = 'succeeded')::text`,
      })
      .from(orderItems)
      .where(inArray(orderItems.orderId, rows.map((r) => r.orderId)))
      .groupBy(orderItems.orderId);

    for (const c of countRows) {
      counts.set(c.orderId, { total: c.total, delivered: Number(c.delivered) });
    }
  }

  return {
    rows: rows.map((r) => {
      const c = counts.get(r.orderId);
      return {
        orderId: r.orderId,
        orderNumber: r.orderNumber,
        playerId: r.playerId,
        playerNickname: r.playerNickname,
        contactWhatsapp: r.contactWhatsapp,
        comboName: (r.comboSnapshot as { name?: string }).name ?? '(combo desconocido)',
        priceMxnCents: r.priceMxnCents,
        status: r.status,
        itemsTotal: c?.total ?? 0,
        itemsDelivered: c?.delivered ?? 0,
        createdAt: r.createdAt,
        completedAt: r.completedAt,
      };
    }),
    total: totalRow?.value ?? 0,
  };
}

// ── order detail ──────────────────────────────────────────────────────────────

export interface OrderItemDetail {
  itemId: string;
  sequence: number;
  provider: string;
  providerProductId: string;
  diamondsBase: number;
  status: string;
  attemptCount: number;
  errorCode: string | null;
  /** How the outcome was established — 'wallet_delta' is the interesting one. */
  resolvedBy: string | null;
  providerTransactionId: string | null;
  providerReference: string | null;
  costUsd: string | null;
  walletBeforeUsd: string | null;
  walletAfterUsd: string | null;
  requestPayload: unknown;
  responsePayload: unknown;
  sentAt: Date | null;
  settledAt: Date | null;
}

export interface OrderDetail {
  orderId: string;
  orderNumber: string;
  playerId: string;
  playerNickname: string | null;
  serverId: string | null;
  contactWhatsapp: string | null;
  status: string;
  priceMxnCents: number;
  comboSnapshot: unknown;
  createdAt: Date;
  paidAt: Date | null;
  completedAt: Date | null;
  payment: {
    paymentId: string;
    method: string;
    /** null for the manual comprobante flow — schema.ts's own comment on that column. */
    gateway: string | null;
    status: string;
    amountExpectedCents: number;
    amountReceivedCents: number | null;
    /** Served through the authenticated route by payment id, never by path. */
    hasComprobante: boolean;
    reference: string | null;
    expiresAt: Date | null;
    paidAt: Date | null;
    /**
     * The real gateway-side charge id — for the embedded Mercado Pago
     * adapter this IS the order id `getCharge` needs (unlike the Checkout
     * Pro adapter, which looks itself up by `orderNumber` instead — see
     * that adapter's own comment on why).
     */
    gatewayChargeId: string | null;
  } | null;
  items: OrderItemDetail[];
  /** Diamonds actually delivered so far, against what was promised. */
  progress: { delivered: number; total: number; pct: number };
  orderType: 'diamonds' | 'item';
  /** Only set when `orderType === 'item'`. */
  itemDetail: {
    vendor: 'rocketpass' | 'sixoff';
    sku: string;
    nameSnapshot: string;
    quantity: number;
    region: string | null;
    unitPriceSnapshotCents: number;
    unitCostCentsSnapshot: number;
    vendorOrderId: string | null;
    fulfillmentStatus: string;
    attemptCount: number;
  } | null;
}

/**
 * Everything about one order, including the raw provider request and response
 * for each call.
 *
 * The raw payloads matter: when a customer disputes a recharge, this screen is
 * the evidence. It is also what shows a sceptical reader that an ambiguous call
 * was resolved by wallet comparison rather than by guessing.
 */
export async function getOrderDetail(db: Database, orderId: string): Promise<OrderDetail | null> {
  const [order] = await db.select().from(orders).where(eq(orders.id, orderId)).limit(1);
  if (!order) return null;

  const [payment] = await db
    .select()
    .from(payments)
    .where(eq(payments.orderId, orderId))
    .orderBy(desc(payments.createdAt))
    .limit(1);

  const items = await db
    .select()
    .from(orderItems)
    .where(eq(orderItems.orderId, orderId))
    .orderBy(orderItems.sequence);

  const [itemDetailRow] =
    order.orderType === 'item'
      ? await db.select().from(itemOrderDetails).where(eq(itemOrderDetails.orderId, orderId)).limit(1)
      : [];

  const bonusPct = 10;
  const delivered = items
    .filter((i) => i.status === 'succeeded')
    .reduce((sum, i) => sum + (i.diamondsBase * (100 + bonusPct)) / 100, 0);
  const total = items.reduce((sum, i) => sum + (i.diamondsBase * (100 + bonusPct)) / 100, 0);

  return {
    orderId: order.id,
    orderNumber: order.orderNumber,
    playerId: order.playerId,
    playerNickname: order.playerNickname,
    serverId: order.serverId,
    contactWhatsapp: order.contactWhatsapp,
    status: order.status,
    priceMxnCents: order.priceMxnCents,
    comboSnapshot: order.comboSnapshot,
    createdAt: order.createdAt,
    paidAt: order.paidAt,
    completedAt: order.completedAt,
    payment: payment
      ? {
          paymentId: payment.id,
          method: payment.method,
          gateway: payment.gateway,
          status: payment.status,
          amountExpectedCents: payment.amountExpectedCents,
          amountReceivedCents: payment.amountReceivedCents,
          hasComprobante: payment.comprobanteAssetUrl !== null,
          reference: payment.reference,
          expiresAt: payment.expiresAt,
          paidAt: payment.paidAt,
          gatewayChargeId: payment.gatewayChargeId,
        }
      : null,
    items: items.map((i) => ({
      itemId: i.id,
      sequence: i.sequence,
      provider: i.provider,
      providerProductId: i.providerProductId,
      diamondsBase: i.diamondsBase,
      status: i.status,
      attemptCount: i.attemptCount,
      errorCode: i.errorCode,
      resolvedBy: i.resolvedBy,
      providerTransactionId: i.providerTransactionId,
      providerReference: i.providerReference,
      costUsd: i.costUsd,
      walletBeforeUsd: i.walletBeforeUsd,
      walletAfterUsd: i.walletAfterUsd,
      requestPayload: i.requestPayload,
      responsePayload: i.responsePayload,
      sentAt: i.sentAt,
      settledAt: i.settledAt,
    })),
    progress: { delivered, total, pct: total === 0 ? 0 : (delivered / total) * 100 },
    orderType: order.orderType,
    itemDetail: itemDetailRow
      ? {
          vendor: itemDetailRow.vendor,
          sku: itemDetailRow.itemSku,
          nameSnapshot: itemDetailRow.itemNameSnapshot,
          quantity: itemDetailRow.quantity,
          region: itemDetailRow.region,
          unitPriceSnapshotCents: itemDetailRow.unitPriceSnapshotCents,
          unitCostCentsSnapshot: itemDetailRow.unitCostCentsSnapshot,
          vendorOrderId: itemDetailRow.vendorOrderId,
          fulfillmentStatus: itemDetailRow.fulfillmentStatus,
          attemptCount: itemDetailRow.attemptCount,
        }
      : null,
  };
}

// ── dashboard ─────────────────────────────────────────────────────────────────

export interface DashboardStats {
  awaitingApproval: number;
  processing: number;
  needsReview: number;
  completedToday: number;
  revenueTodayCents: number;
  /**
   * Gross revenue minus recharge cost minus the estimated payment-platform
   * fee — same figure the Contabilidad report calls `netSalesCents` for the
   * same day, via the shared `getSalesTotals` (see its doc comment).
   */
  netRevenueTodayCents: number;
  /** Combos blocked from sale because their recipe under-delivers. */
  inactiveCombos: Array<{ key: string; name: string }>;
  /** Denominations with no active provider product — combos using them will fail. */
  missingProducts: number[];
}

export async function getDashboardStats(db: Database, now = new Date()): Promise<DashboardStats> {
  // Mexico City calendar day, not the container's own UTC day — a sale at
  // 7pm local time is "today" to the owner reading this at 9am the next UTC
  // day. See mexico-city-time.ts's doc comment for why this isn't `new
  // Date().setHours(0,0,0,0)` (that reads the host's own clock, and only
  // ever agreed with Mexico City by coincidence).
  const { start: startOfDay, end: endOfDay } = mexicoCityDayRange(now);

  const statusRows = await db
    .select({ status: orders.status, n: count() })
    .from(orders)
    .groupBy(orders.status);

  const byStatus = Object.fromEntries(statusRows.map((r) => [r.status, r.n]));

  const [today] = await db
    .select({
      n: count(),
      revenue: sql<string>`COALESCE(SUM(${orders.priceMxnCents}), 0)::text`,
    })
    .from(orders)
    .where(
      and(
        eq(orders.status, 'completed'),
        gte(orders.completedAt, startOfDay),
        lt(orders.completedAt, endOfDay),
      ),
    );

  // Same query the Contabilidad report runs for "Hoy" — reused rather than
  // reimplemented so the two screens can never quietly disagree.
  const { netSalesCents } = await getSalesTotals(db, { start: startOfDay, end: endOfDay });

  const inactive = await db
    .select({ key: combos.key, name: combos.name })
    .from(combos)
    .where(eq(combos.active, false));

  // Which of the six base denominations currently have no sellable product.
  const active = await db
    .select({ diamondsBase: baseProducts.diamondsBase })
    .from(baseProducts)
    .where(eq(baseProducts.active, true));
  const have = new Set(active.map((p) => p.diamondsBase));
  const missingProducts = [100, 310, 520, 1060, 2180, 5600].filter((d) => !have.has(d));

  return {
    awaitingApproval: byStatus['pending_payment'] ?? 0,
    processing: (byStatus['processing'] ?? 0) + (byStatus['partially_delivered'] ?? 0),
    needsReview: byStatus['needs_review'] ?? 0,
    completedToday: today?.n ?? 0,
    revenueTodayCents: Number(today?.revenue ?? 0),
    netRevenueTodayCents: netSalesCents,
    inactiveCombos: inactive,
    missingProducts,
  };
}

// ── combo catalog ─────────────────────────────────────────────────────────────

export interface ComboAdminRow {
  comboId: string;
  key: string;
  name: string;
  campaignName: string;
  campaignActive: boolean;
  priceMxnCents: number;
  advertisedDiamonds: number;
  deliveredDiamonds: number;
  /** Negative means the flyer promises more than the recipe delivers. */
  gap: number;
  callCount: number;
  costUsd: string | null;
  active: boolean;
  maxPerPlayer: number | null;
}

/**
 * The combo catalog with its recipe maths already done.
 *
 * `gap` is the number the client needs to see every month when they rotate
 * flyers — three of the nineteen September combos were negative.
 */
export async function listCombosForAdmin(db: Database): Promise<ComboAdminRow[]> {
  const rows = await db.execute<{
    combo_id: string;
    key: string;
    name: string;
    campaign_name: string;
    campaign_active: boolean;
    price_mxn_cents: number;
    advertised_diamonds: number;
    delivered_diamonds: string;
    call_count: string;
    cost_usd: string | null;
    active: boolean;
    max_per_player: number | null;
  }>(sql`
    SELECT c.id AS combo_id,
           c.key,
           c.name,
           ca.name       AS campaign_name,
           ca.active     AS campaign_active,
           c.price_mxn_cents,
           c.advertised_diamonds,
           c.active,
           c.max_per_player,
           COALESCE(SUM(bp.diamonds_base * (100 + bp.bonus_pct) / 100), 0)::text AS delivered_diamonds,
           COUNT(ci.id)::text                                                    AS call_count,
           CASE WHEN COUNT(ci.id) = 0 OR BOOL_OR(bp.cost_usd IS NULL) THEN NULL
                ELSE SUM(bp.cost_usd)::text END                                  AS cost_usd
      FROM combos c
      JOIN campaigns ca   ON ca.id = c.campaign_id
 LEFT JOIN combo_items ci ON ci.combo_id = c.id
 LEFT JOIN base_products bp ON bp.id = ci.base_product_id
  GROUP BY c.id, c.key, c.name, ca.name, ca.active, c.price_mxn_cents,
           c.advertised_diamonds, c.active, c.max_per_player, c.sort_order
  ORDER BY ca.name, c.sort_order
  `);

  return rows.map((r) => {
    const deliveredDiamonds = Number(r.delivered_diamonds);
    return {
      comboId: r.combo_id,
      key: r.key,
      name: r.name,
      campaignName: r.campaign_name,
      campaignActive: r.campaign_active,
      priceMxnCents: r.price_mxn_cents,
      advertisedDiamonds: r.advertised_diamonds,
      deliveredDiamonds,
      gap: deliveredDiamonds - r.advertised_diamonds,
      callCount: Number(r.call_count),
      costUsd: r.cost_usd,
      active: r.active,
      maxPerPlayer: r.max_per_player,
    };
  });
}
