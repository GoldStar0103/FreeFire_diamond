/**
 * Public read models for the storefront.
 *
 * Two boundaries are deliberate and load-bearing:
 *
 *   1. The recipe never crosses this line. LevelUp's whole differentiator is
 *      that customers see combos while competitors sell the six commodity
 *      denominations. Leaking that "Pack Insano" is 5,600 + 1,060 would hand a
 *      competitor the pricing model and let a customer price the parts.
 *      Provider costs obviously never leave either.
 *
 *   2. Order lookup requires the order number AND the player ID together.
 *      Order numbers are short enough to guess at; pairing them with the Free
 *      Fire ID means knowing one is not enough to read someone else's order.
 *
 * Everything here returns a shape a page renders directly.
 */

import { and, asc, desc, eq, gte, isNull, lt, lte, or, sql } from 'drizzle-orm';
import type { Database } from '../index.js';
import { campaigns, combos, itemOrderDetails, orderItems, orders, payments } from '../schema.js';
import { mexicoCityDayRange } from './mexico-city-time.js';

// ── catalog ───────────────────────────────────────────────────────────────────

export interface StorefrontCombo {
  key: string;
  name: string;
  priceMxnCents: number;
  /** What the flyer promises. The recipe behind it is not exposed. */
  advertisedDiamonds: number;
  maxPerPlayer: number | null;
}

export interface StorefrontCampaign {
  key: string;
  name: string;
  flyerAssetUrl: string | null;
  badge: string | null;
  permanent: boolean;
  combos: StorefrontCombo[];
}

/** Active now: the combo and its campaign both on, and both inside their window. */
export function liveConditions(now: Date) {
  return [
    eq(combos.active, true),
    eq(campaigns.active, true),
    or(isNull(combos.startsAt), lte(combos.startsAt, now)),
    or(isNull(combos.endsAt), gte(combos.endsAt, now)),
    or(isNull(campaigns.startsAt), lte(campaigns.startsAt, now)),
    or(isNull(campaigns.endsAt), gte(campaigns.endsAt, now)),
  ];
}

/**
 * Everything on sale right now, grouped by campaign.
 *
 * Permanent campaigns first — the $10 Mega Oferta is the entry offer for
 * distrustful first-time buyers and has to lead.
 */
export async function listStorefront(
  db: Database,
  now = new Date(),
): Promise<StorefrontCampaign[]> {
  const rows = await db
    .select({
      campaignKey: campaigns.key,
      campaignName: campaigns.name,
      flyerAssetUrl: campaigns.flyerAssetUrl,
      badge: campaigns.badge,
      permanent: campaigns.permanent,
      campaignSort: campaigns.sortOrder,
      comboKey: combos.key,
      comboName: combos.name,
      priceMxnCents: combos.priceMxnCents,
      advertisedDiamonds: combos.advertisedDiamonds,
      maxPerPlayer: combos.maxPerPlayer,
      comboSort: combos.sortOrder,
    })
    .from(combos)
    .innerJoin(campaigns, eq(campaigns.id, combos.campaignId))
    .where(and(...liveConditions(now)))
    .orderBy(
      // Permanent (the $10 hook) leads, then the client's own ordering.
      sql`${campaigns.permanent} DESC`,
      asc(campaigns.sortOrder),
      asc(combos.sortOrder),
    );

  const byCampaign = new Map<string, StorefrontCampaign>();
  for (const r of rows) {
    let campaign = byCampaign.get(r.campaignKey);
    if (!campaign) {
      campaign = {
        key: r.campaignKey,
        name: r.campaignName,
        flyerAssetUrl: r.flyerAssetUrl,
        badge: r.badge,
        permanent: r.permanent,
        combos: [],
      };
      byCampaign.set(r.campaignKey, campaign);
    }
    campaign.combos.push({
      key: r.comboKey,
      name: r.comboName,
      priceMxnCents: r.priceMxnCents,
      advertisedDiamonds: r.advertisedDiamonds,
      maxPerPlayer: r.maxPerPlayer,
    });
  }

  return [...byCampaign.values()];
}

/**
 * One campaign with its combos, for its own promotion page.
 *
 * A dedicated query rather than filtering `listStorefront`'s result: the
 * homepage now only ever needs a campaign's flyer and key, so fetching every
 * other campaign's combos just to throw them away on every promotion-page
 * request would be pure waste for a page that gets exactly this on every hit.
 */
export async function getStorefrontCampaign(
  db: Database,
  campaignKey: string,
  now = new Date(),
): Promise<StorefrontCampaign | null> {
  const rows = await db
    .select({
      campaignKey: campaigns.key,
      campaignName: campaigns.name,
      flyerAssetUrl: campaigns.flyerAssetUrl,
      badge: campaigns.badge,
      permanent: campaigns.permanent,
      comboKey: combos.key,
      comboName: combos.name,
      priceMxnCents: combos.priceMxnCents,
      advertisedDiamonds: combos.advertisedDiamonds,
      maxPerPlayer: combos.maxPerPlayer,
    })
    .from(combos)
    .innerJoin(campaigns, eq(campaigns.id, combos.campaignId))
    .where(and(eq(campaigns.key, campaignKey), ...liveConditions(now)))
    .orderBy(asc(combos.sortOrder));

  const first = rows[0];
  if (!first) return null;

  return {
    key: first.campaignKey,
    name: first.campaignName,
    flyerAssetUrl: first.flyerAssetUrl,
    badge: first.badge,
    permanent: first.permanent,
    combos: rows.map((r) => ({
      key: r.comboKey,
      name: r.comboName,
      priceMxnCents: r.priceMxnCents,
      advertisedDiamonds: r.advertisedDiamonds,
      maxPerPlayer: r.maxPerPlayer,
    })),
  };
}

/** One combo, for the checkout page. Null when it is not currently on sale. */
export async function getStorefrontCombo(
  db: Database,
  comboKey: string,
  now = new Date(),
): Promise<(StorefrontCombo & { campaignName: string; flyerAssetUrl: string | null }) | null> {
  const [row] = await db
    .select({
      key: combos.key,
      name: combos.name,
      priceMxnCents: combos.priceMxnCents,
      advertisedDiamonds: combos.advertisedDiamonds,
      maxPerPlayer: combos.maxPerPlayer,
      campaignName: campaigns.name,
      flyerAssetUrl: campaigns.flyerAssetUrl,
    })
    .from(combos)
    .innerJoin(campaigns, eq(campaigns.id, combos.campaignId))
    .where(and(eq(combos.key, comboKey), ...liveConditions(now)))
    .limit(1);

  return row ?? null;
}

// ── order tracking ────────────────────────────────────────────────────────────

/** What the customer is shown. Deliberately coarse — see below. */
export type CustomerOrderStatus =
  | 'esperando_pago'
  | 'pago_en_revision'
  | 'procesando'
  | 'completado'
  | 'con_problema'
  | 'cancelado';

export interface CustomerOrder {
  orderNumber: string;
  comboName: string;
  playerId: string;
  playerNickname: string | null;
  priceMxnCents: number;
  advertisedDiamonds: number;
  status: CustomerOrderStatus;
  /** Diamonds in the player's account so far. */
  deliveredDiamonds: number;
  createdAt: Date;
  completedAt: Date | null;
  /** True once an admin needs to intervene — the only time support is offered. */
  needsSupport: boolean;
  /**
   * How they chose to pay. Decides what "esperando pago" asks of them — a
   * comprobante upload makes no sense to someone who paid by card.
   */
  paymentMethod: string | null;
  /**
   * The card gateway's session, for the page to re-check with the gateway on
   * return. Server-side only: the page uses it and never renders it.
   */
  gateway: string | null;
  gatewayChargeId: string | null;
  /** Shared by the browser Pixel's Purchase and the server-side CAPI event. */
  eventId: string;
  /** The public combo key — already in the storefront URL, so nothing new leaks. Null for an item order. */
  comboKey: string | null;
  /** Why a cancelled order was rejected, in the admin's own words — null for any other status. */
  cancelReason: string | null;
  /** For the browser Purchase pixel's Advanced Matching — same number the server-side CAPI event already hashes. */
  contactWhatsapp: string | null;
  orderType: 'diamonds' | 'item';
  /** Only set when `orderType === 'item'`. */
  item: {
    sku: string;
    name: string;
    quantity: number;
    region: string | null;
    fulfillmentStatus: string;
  } | null;
}

/**
 * Collapse internal state into what the customer should see.
 *
 * The customer bought one thing, so they see one thing. Exposing that their
 * order is eight provider calls, three of which succeeded, would undo the
 * single-purchase experience the whole product is built around — and invite
 * questions about mechanics they have no way to act on.
 *
 * `needs_review` becomes "con problema" rather than anything alarming: an admin
 * is already on it, and the alert fired before the customer ever refreshed.
 */
function toCustomerStatus(orderStatus: string, paymentUnderReview: boolean): CustomerOrderStatus {
  switch (orderStatus) {
    case 'pending_payment':
      return paymentUnderReview ? 'pago_en_revision' : 'esperando_pago';
    case 'payment_confirmed':
    case 'processing':
    case 'partially_delivered':
      return 'procesando';
    case 'completed':
      return 'completado';
    case 'needs_review':
    case 'refund_required':
      return 'con_problema';
    // A delivered order reversed afterwards. Shown as cancelled rather than
    // given a status of its own: from the customer's side the purchase is
    // undone and their money is back, and the admin's reason is rendered
    // underneath, which is the part that actually explains it. Listed
    // explicitly rather than left to the default so this is a decision.
    case 'refunded':
      return 'cancelado';
    default:
      return 'cancelado';
  }
}

/**
 * Look up one order for its owner.
 *
 * Requires both the order number and the player ID. There are no accounts —
 * this pairing is the whole authorisation model, so it must never be relaxed
 * to just the order number.
 */
export async function findCustomerOrder(
  db: Database,
  orderNumber: string,
  playerId: string,
): Promise<CustomerOrder | null> {
  const [row] = await db
    .select({
      id: orders.id,
      orderNumber: orders.orderNumber,
      playerId: orders.playerId,
      playerNickname: orders.playerNickname,
      priceMxnCents: orders.priceMxnCents,
      comboSnapshot: orders.comboSnapshot,
      status: orders.status,
      eventId: orders.eventId,
      comboKey: orders.comboKey,
      createdAt: orders.createdAt,
      completedAt: orders.completedAt,
      cancelReason: orders.cancelReason,
      contactWhatsapp: orders.contactWhatsapp,
      orderType: orders.orderType,
    })
    .from(orders)
    .where(
      and(
        eq(orders.orderNumber, orderNumber.trim().toUpperCase()),
        eq(orders.playerId, playerId.trim()),
      ),
    )
    .limit(1);

  if (!row) return null;

  const [items, [payment], [itemDetail]] = await Promise.all([
    db
      .select({ status: orderItems.status, diamondsBase: orderItems.diamondsBase })
      .from(orderItems)
      .where(eq(orderItems.orderId, row.id)),
    // The latest attempt is the live one, as in `DrizzlePaymentStore.findPayable`.
    db
      .select({
        method: payments.method,
        status: payments.status,
        gateway: payments.gateway,
        gatewayChargeId: payments.gatewayChargeId,
      })
      .from(payments)
      .where(eq(payments.orderId, row.id))
      .orderBy(desc(payments.createdAt))
      .limit(1),
    row.orderType === 'item'
      ? db
          .select({
            itemSku: itemOrderDetails.itemSku,
            itemNameSnapshot: itemOrderDetails.itemNameSnapshot,
            quantity: itemOrderDetails.quantity,
            region: itemOrderDetails.region,
            fulfillmentStatus: itemOrderDetails.fulfillmentStatus,
          })
          .from(itemOrderDetails)
          .where(eq(itemOrderDetails.orderId, row.id))
          .limit(1)
      : Promise.resolve([]),
  ]);

  const deliveredDiamonds = items
    .filter((i) => i.status === 'succeeded')
    .reduce((sum, i) => sum + (i.diamondsBase * 110) / 100, 0);

  const snapshot = row.comboSnapshot as { name?: string; advertisedDiamonds?: number };
  // This used to pass a hardcoded `false`, so a customer who had already sent
  // their comprobante was told to send it — to someone who has just paid and
  // is refreshing to see whether we got it, the one message guaranteed to
  // make them think the money vanished.
  const status = toCustomerStatus(row.status, payment?.status === 'under_review');

  return {
    orderNumber: row.orderNumber,
    comboName: snapshot.name ?? 'Recarga',
    playerId: row.playerId,
    playerNickname: row.playerNickname,
    priceMxnCents: row.priceMxnCents,
    advertisedDiamonds: snapshot.advertisedDiamonds ?? 0,
    status,
    deliveredDiamonds,
    createdAt: row.createdAt,
    completedAt: row.completedAt,
    // Support is surfaced only here — the client does not want a floating
    // WhatsApp button for a market full of curious children.
    needsSupport: status === 'con_problema',
    paymentMethod: payment?.method ?? null,
    gateway: payment?.gateway ?? null,
    gatewayChargeId: payment?.gatewayChargeId ?? null,
    eventId: row.eventId,
    comboKey: row.comboKey,
    cancelReason: status === 'cancelado' ? row.cancelReason : null,
    contactWhatsapp: row.contactWhatsapp,
    orderType: row.orderType,
    item: itemDetail
      ? {
          sku: itemDetail.itemSku,
          name: itemDetail.itemNameSnapshot,
          quantity: itemDetail.quantity,
          region: itemDetail.region,
          fulfillmentStatus: itemDetail.fulfillmentStatus,
        }
      : null,
  };
}

/**
 * The one live payment row behind a pending order, keyed the same way
 * `findCustomerOrder` is (order number + player ID is the whole authorisation
 * model) — for the "Continuar pago" / "Cancelar" actions on the order page
 * and the account page's order list. Deliberately returns the raw
 * `orders.status`/`payments.status` rather than `CustomerOrderStatus`: those
 * actions need to tell a gateway-pending payment apart from a manual one and
 * check its real expiry, which the coarse customer-facing status collapses.
 */
export interface PendingOrderForAction {
  id: string;
  orderNumber: string;
  comboKey: string | null;
  comboName: string;
  priceMxnCents: number;
  advertisedDiamonds: number;
  contactWhatsapp: string | null;
  paymentMethod: string | null;
  gateway: string | null;
  /** The charge already attached to this payment, if any — see `ResumableOrder`'s own doc comment for why this matters. */
  gatewayChargeId: string | null;
  orderStatus: string;
  paymentStatus: string | null;
  expiresAt: Date | null;
}

export async function findPendingOrderForAction(
  db: Database,
  orderNumber: string,
  playerId: string,
): Promise<PendingOrderForAction | null> {
  const [row] = await db
    .select({
      id: orders.id,
      orderNumber: orders.orderNumber,
      comboKey: orders.comboKey,
      comboSnapshot: orders.comboSnapshot,
      priceMxnCents: orders.priceMxnCents,
      contactWhatsapp: orders.contactWhatsapp,
      status: orders.status,
    })
    .from(orders)
    .where(
      and(
        eq(orders.orderNumber, orderNumber.trim().toUpperCase()),
        eq(orders.playerId, playerId.trim()),
      ),
    )
    .limit(1);

  if (!row) return null;

  // The latest attempt is the live one, as in `DrizzlePaymentStore.findPayable`.
  const [payment] = await db
    .select({
      method: payments.method,
      status: payments.status,
      gateway: payments.gateway,
      gatewayChargeId: payments.gatewayChargeId,
      expiresAt: payments.expiresAt,
    })
    .from(payments)
    .where(eq(payments.orderId, row.id))
    .orderBy(desc(payments.createdAt))
    .limit(1);

  const snapshot = row.comboSnapshot as { name?: string; advertisedDiamonds?: number };

  return {
    id: row.id,
    orderNumber: row.orderNumber,
    comboKey: row.comboKey,
    comboName: snapshot.name ?? 'Recarga',
    priceMxnCents: row.priceMxnCents,
    advertisedDiamonds: snapshot.advertisedDiamonds ?? 0,
    contactWhatsapp: row.contactWhatsapp,
    paymentMethod: payment?.method ?? null,
    gateway: payment?.gateway ?? null,
    gatewayChargeId: payment?.gatewayChargeId ?? null,
    orderStatus: row.status,
    paymentStatus: payment?.status ?? null,
    expiresAt: payment?.expiresAt ?? null,
  };
}

/**
 * The player's own still-genuinely-untouched pending order for this exact
 * combo — one whose payment nobody has acted on at all yet (`status`
 * still `'pending'`: no comprobante sent for review, no gateway session ever
 * completed). Reusing it instead of letting checkout insert a new row is
 * what stops a re-submitted/retried checkout from leaving two pending orders
 * for the same combo — the gap `createOrder`'s own doc comment flags.
 *
 * Deliberately excludes `'under_review'`/`'amount_mismatch'`: once a human or
 * a gateway webhook is already looking at a payment, starting a second one on
 * the same order risks it being paid for twice. Those rare cases fall back to
 * today's behaviour (a second order), which is not a regression.
 */
export interface ResumableOrder {
  id: string;
  orderNumber: string;
  priceMxnCents: number;
  comboName: string;
  advertisedDiamonds: number;
  contactWhatsapp: string | null;
  paymentMethod: string | null;
  gateway: string | null;
  /**
   * The charge already attached to this order's pending payment, if any —
   * lets a caller re-fetch and re-display an existing SPEI CLABE instead of
   * minting a second one on resume. A second mint doesn't fail (each charge
   * gets its own fresh idempotency key), it just silently abandons the first
   * — and a customer who already transferred to it has their money land on
   * a charge this system stopped tracking. Confirmed in production
   * 2026-11-24, two real SPEI payments stuck this exact way.
   */
  gatewayChargeId: string | null;
  /**
   * A still-valid SPEI CLABE/reference already on file for this order's
   * current charge, if any — lets a caller hand it straight back to the
   * customer without ever calling the gateway. Only ever populated alongside
   * a `gatewayChargeId` whose payment is confirmed `pending` and unexpired
   * (this function's own guard below), so a caller can trust it outright
   * instead of re-verifying against a live, occasionally-flaky gateway call —
   * see `payWithEmbeddedMethod`'s own doc comment for the incident
   * (`LU-261221-ZG1H`, 2026-12-22) this exists to stop.
   */
  clabe: string | null;
  reference: string | null;
}

export async function findResumableOrder(
  db: Database,
  input: { playerId: string; comboKey: string },
): Promise<ResumableOrder | null> {
  const [row] = await db
    .select({
      id: orders.id,
      orderNumber: orders.orderNumber,
      priceMxnCents: orders.priceMxnCents,
      comboSnapshot: orders.comboSnapshot,
      contactWhatsapp: orders.contactWhatsapp,
    })
    .from(orders)
    .where(
      and(
        eq(orders.playerId, input.playerId.trim()),
        eq(orders.comboKey, input.comboKey),
        eq(orders.status, 'pending_payment'),
      ),
    )
    .orderBy(desc(orders.createdAt))
    .limit(1);

  if (!row) return null;

  const [payment] = await db
    .select({
      method: payments.method,
      status: payments.status,
      gateway: payments.gateway,
      gatewayChargeId: payments.gatewayChargeId,
      expiresAt: payments.expiresAt,
      clabe: payments.clabe,
      reference: payments.reference,
    })
    .from(payments)
    .where(eq(payments.orderId, row.id))
    .orderBy(desc(payments.createdAt))
    .limit(1);

  if (!payment || payment.status !== 'pending') return null;
  if (payment.expiresAt && payment.expiresAt < new Date()) return null;

  const snapshot = row.comboSnapshot as { name?: string; advertisedDiamonds?: number };
  return {
    id: row.id,
    orderNumber: row.orderNumber,
    priceMxnCents: row.priceMxnCents,
    comboName: snapshot.name ?? 'Recarga',
    advertisedDiamonds: snapshot.advertisedDiamonds ?? 0,
    contactWhatsapp: row.contactWhatsapp,
    paymentMethod: payment.method,
    gateway: payment.gateway,
    gatewayChargeId: payment.gatewayChargeId,
    clabe: payment.clabe,
    reference: payment.reference,
  };
}

/** Delivered-orders counter for the trust page. */
export async function countCompletedOrders(db: Database): Promise<number> {
  const [row] = await db
    .select({ n: sql<string>`COUNT(*)::text` })
    .from(orders)
    .where(eq(orders.status, 'completed'));
  return Number(row?.n ?? 0);
}

/**
 * Distinct players who have completed at least one order — "how many
 * customers trust us", as opposed to `countCompletedOrders`'s "how many
 * recharges". A real number rather than a marketing round figure, for the
 * same reason the testimonials only ever show real quotes.
 */
export async function countUniqueCustomers(db: Database): Promise<number> {
  const [row] = await db
    .select({ n: sql<string>`COUNT(DISTINCT ${orders.playerId})::text` })
    .from(orders)
    .where(eq(orders.status, 'completed'));
  return Number(row?.n ?? 0);
}

/**
 * Recharges completed today — the home page's "live" urgency strip, as
 * opposed to `countCompletedOrders`'s all-time total. "Today" is the Mexico
 * City civil day (see mexico-city-time.ts): completedAt is the instant that
 * matters, not createdAt, since an order placed late one day can complete
 * the next.
 */
export async function countCompletedOrdersToday(db: Database): Promise<number> {
  const { start, end } = mexicoCityDayRange();
  const [row] = await db
    .select({ n: sql<string>`COUNT(*)::text` })
    .from(orders)
    .where(and(eq(orders.status, 'completed'), gte(orders.completedAt, start), lt(orders.completedAt, end)));
  return Number(row?.n ?? 0);
}
