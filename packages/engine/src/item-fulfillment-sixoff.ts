/**
 * Fulfilling a SixoFF vendor-item order (`orders.order_type = 'item'`,
 * `item_order_details.vendor = 'sixoff'`).
 *
 * Deliberately a separate, parallel module from `item-fulfillment.ts`, not a
 * merged one — SixoFF is a genuinely different wire protocol (its own error
 * vocabulary, a narrower `pending`/`completed`/`failed` status set, no
 * region on the order, no webhook at all) and this codebase's own precedent
 * (Stripe vs Mercado Pago, RecargasAmérica vs Central One) is to keep
 * different vendors' fulfillment logic in their own modules rather than
 * force two protocols through one shared abstraction. See the "SixoFF —
 * second vendor for the item shop" plan.
 *
 * Same durability discipline as RocketPass's module: `markSending` commits
 * BEFORE the HTTP call leaves the process, and the `Idempotency-Key` sent on
 * every attempt is this order's own id — confirmed live that reusing a key
 * with the same body is safe and reusing it with a different one is rejected
 * outright (`422 idempotency_key_reused`), never silently replayed. That one
 * case — a crash between SixoFF accepting the order and this process
 * recording its id — always escalates to a human, exactly like RocketPass's.
 *
 * No webhook counterpart here (unlike `applyRocketPassWebhookOrder`) — SixoFF
 * has no confirmed webhook scheme, so a status update only ever arrives via
 * `item-reconcile-sixoff.ts`'s poll, never a push.
 */

import { SixoffError, type CreateOrderInput } from '@levelup/sixoff';
import type { ItemFulfillmentStatus } from './item-fulfillment.js';
import type { Alerter, AlertLevel } from './ports.js';

export type SixoffOrderStatus = 'pending' | 'completed' | 'failed';

export interface SixoffItemOrderRecord {
  id: string;
  orderNumber: string;
  /** Free Fire UID — SixoFF's `player_ids[0]`. */
  playerId: string;
  /** SixoFF's opaque product id (a numeric-looking string, not a number). */
  productId: string;
  itemName: string;
  quantity: number;
  fulfillmentStatus: ItemFulfillmentStatus;
  vendorOrderId: string | null;
  attemptCount: number;
}

/** What `SixoffClient.createOrder` reported, reduced to what a decision needs. */
export type SixoffCallResult =
  | { ok: true; vendorOrderId: string; status: SixoffOrderStatus }
  | { ok: false; code: string; retryable: boolean };

export interface SixoffFulfillmentDecision {
  itemStatus: ItemFulfillmentStatus;
  /** Null means "leave `orders.status` exactly as it is." */
  orderStatus: 'completed' | 'needs_review' | null;
  /** Set only when `vendor_order_id` should be (re)written. */
  vendorOrderId: string | null;
  alert: { level: AlertLevel; title: string; detail: Record<string, unknown> } | null;
}

/** Account/license-level problems — nothing to do with this specific item. */
const OPERATIONAL_CODES: ReadonlySet<string> = new Set([
  'missing_api_key',
  'invalid_api_key',
  'authentication_error',
  'item_not_allowed',
]);

/** The one case where a failure must never be trusted either way — see the module doc comment. */
const AMBIGUOUS_IDEMPOTENCY_CODES: ReadonlySet<string> = new Set(['idempotency_key_reused']);

/**
 * Decide what a SixoFF response/error means for this item order. Pure —
 * mirrors `decideItemFulfillment`'s shape exactly, over SixoFF's own
 * (narrower) status/error vocabulary.
 */
export function decideSixoffFulfillment(
  result: SixoffCallResult,
  attemptCount: number,
  maxAttempts: number,
): SixoffFulfillmentDecision {
  if (result.ok) {
    switch (result.status) {
      case 'completed':
        return {
          itemStatus: 'delivered',
          orderStatus: 'completed',
          vendorOrderId: result.vendorOrderId,
          alert: null,
        };
      case 'failed':
        return {
          itemStatus: 'failed',
          orderStatus: 'needs_review',
          vendorOrderId: result.vendorOrderId,
          alert: {
            level: 'critical',
            title: 'SixoFF order failed',
            detail: { vendorOrderId: result.vendorOrderId },
          },
        };
      case 'pending':
        // Not final — `item-reconcile-sixoff.ts`'s poll settles it from here.
        // `vendorOrderId` is recorded now regardless, so a retry never
        // re-places this order: once it exists, only polling follows up.
        return {
          itemStatus: 'processing',
          orderStatus: null,
          vendorOrderId: result.vendorOrderId,
          alert: null,
        };
    }
  }

  if (AMBIGUOUS_IDEMPOTENCY_CODES.has(result.code)) {
    return {
      itemStatus: 'processing',
      orderStatus: 'needs_review',
      vendorOrderId: null,
      alert: {
        level: 'critical',
        title: 'SixoFF order outcome unknown after a crash-retry',
        detail: {
          code: result.code,
          note:
            "This order's Idempotency-Key was already used with a different request, but no vendor_order_id " +
            'is on file. Check SixoFF\'s own order history before touching anything.',
        },
      },
    };
  }

  if (result.code === 'out_of_stock') {
    return {
      itemStatus: 'awaiting_stock',
      orderStatus: null,
      vendorOrderId: null,
      alert: { level: 'warn', title: 'SixoFF item out of stock', detail: { code: result.code } },
    };
  }

  if (OPERATIONAL_CODES.has(result.code)) {
    return {
      itemStatus: 'failed',
      orderStatus: 'needs_review',
      vendorOrderId: null,
      alert: { level: 'critical', title: 'SixoFF account/license problem', detail: { code: result.code } },
    };
  }

  if (result.retryable && attemptCount < maxAttempts) {
    // Stays `processing` — silently retried next sweep, same as RocketPass
    // doesn't alert on every transient provider hiccup.
    return { itemStatus: 'processing', orderStatus: null, vendorOrderId: null, alert: null };
  }

  return {
    itemStatus: 'failed',
    orderStatus: 'needs_review',
    vendorOrderId: null,
    alert: {
      level: 'critical',
      title: result.retryable ? 'SixoFF order failed after exhausting retries' : 'SixoFF refused this order',
      detail: { code: result.code, attemptCount },
    },
  };
}

export interface SixoffFulfillmentStore {
  loadSixoffItemOrder(orderId: string): Promise<SixoffItemOrderRecord | null>;
  /** CAS to `processing` + `attempt_count + 1`, committed before the HTTP call goes out. */
  markSending(orderId: string): Promise<void>;
  applyDecision(orderId: string, decision: SixoffFulfillmentDecision): Promise<void>;
}

/** Just the one method this needs — satisfied by the real `SixoffClient` as-is. */
export interface SixoffOrderClient {
  createOrder(input: CreateOrderInput): Promise<{ id: string; status: SixoffOrderStatus }>;
}

export interface SixoffFulfillmentDeps {
  store: SixoffFulfillmentStore;
  client: SixoffOrderClient;
  alerter: Alerter;
  config: { maxAttempts: number };
}

export type SixoffFulfillmentOutcome =
  | { kind: 'already_placed' }
  | { kind: 'applied'; decision: SixoffFulfillmentDecision };

/**
 * Place (or, if already placed, leave alone for the poller) one SixoFF item
 * order.
 */
export async function fulfillSixoffItemOrder(
  deps: SixoffFulfillmentDeps,
  orderId: string,
): Promise<SixoffFulfillmentOutcome> {
  const order = await deps.store.loadSixoffItemOrder(orderId);
  if (!order) throw new Error(`SixoFF item order ${orderId} not found`);

  // Already placed by an earlier attempt — never call `createOrder` a second
  // time for the same item order once SixoFF has confirmed an id for it.
  // What happens to it from here is the poller's job, not this one's.
  if (order.vendorOrderId) return { kind: 'already_placed' };

  await deps.store.markSending(orderId);

  let callResult: SixoffCallResult;
  try {
    const created = await deps.client.createOrder({
      productId: order.productId,
      playerId: order.playerId,
      quantity: order.quantity,
      idempotencyKey: order.id,
    });
    callResult = { ok: true, vendorOrderId: created.id, status: created.status };
  } catch (err) {
    callResult =
      err instanceof SixoffError
        ? { ok: false, code: err.code, retryable: err.retryable }
        : { ok: false, code: 'unreachable', retryable: true };
  }

  const decision = decideSixoffFulfillment(callResult, order.attemptCount + 1, deps.config.maxAttempts);
  await deps.store.applyDecision(orderId, decision);

  if (decision.alert) {
    await deps.alerter.send(decision.alert.level, decision.alert.title, {
      orderNumber: order.orderNumber,
      productId: order.productId,
      ...decision.alert.detail,
    });
  }

  return { kind: 'applied', decision };
}
