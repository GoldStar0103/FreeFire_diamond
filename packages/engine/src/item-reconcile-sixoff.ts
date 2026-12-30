/**
 * Poll SixoFF item orders to a final status — the *only* way a SixoFF order
 * ever settles past `processing`, since this integration is deliberately
 * polling-only for v1 (no confirmed webhook scheme — see
 * `item-fulfillment-sixoff.ts`'s module doc comment). Structurally identical
 * to `item-reconcile.ts`'s RocketPass reconcile, just without a webhook
 * counterpart to fall back from — this sweep step carries the entire burden
 * of ever moving a SixoFF order out of `processing`.
 *
 * Deliberately thin, same discipline as `reconcilePendingGatewayPayments`:
 * this never decides what a SixoFF order outcome means, it only asks SixoFF
 * and feeds the answer through the exact same
 * `decideSixoffFulfillment`/`applyDecision` a direct placement call does.
 */

import { decideSixoffFulfillment, type SixoffFulfillmentDecision, type SixoffOrderStatus } from './item-fulfillment-sixoff.js';
import type { Alerter } from './ports.js';

export interface PendingSixoffItemOrder {
  orderId: string;
  orderNumber: string;
  vendorOrderId: string;
  attemptCount: number;
}

export interface SixoffReconcileStore {
  listPendingSixoffItemOrders(input: { olderThanMs: number; limit: number }): Promise<PendingSixoffItemOrder[]>;
  applyDecision(orderId: string, decision: SixoffFulfillmentDecision): Promise<void>;
}

/** The one thing asked of SixoFF — matches `SixoffClient.getOrder` structurally, without this package depending on it. */
export interface SixoffOrderStatusCheck {
  getOrder(vendorOrderId: string): Promise<{ status: SixoffOrderStatus } | null>;
}

const NOT_FINAL: ReadonlySet<SixoffOrderStatus> = new Set(['pending']);

export interface SixoffReconcileDeps {
  store: SixoffReconcileStore;
  client: SixoffOrderStatusCheck;
  alerter: Alerter;
  config: { maxAttempts: number };
}

export interface SixoffReconcileOptions {
  olderThanMs: number;
  limit: number;
}

export interface SixoffReconcileResult {
  examined: number;
  /** Resolved one way or another — delivered or failed. */
  settled: number;
  stillPending: number;
  /** Checking or settling that one order threw — logged by the caller, not retried within this pass. */
  errored: number;
}

export async function reconcilePendingSixoffItemOrders(
  deps: SixoffReconcileDeps,
  options: SixoffReconcileOptions,
): Promise<SixoffReconcileResult> {
  const pending = await deps.store.listPendingSixoffItemOrders({
    olderThanMs: options.olderThanMs,
    limit: options.limit,
  });

  const result: SixoffReconcileResult = { examined: pending.length, settled: 0, stillPending: 0, errored: 0 };

  for (const order of pending) {
    try {
      const snapshot = await deps.client.getOrder(order.vendorOrderId);
      if (!snapshot || NOT_FINAL.has(snapshot.status)) {
        result.stillPending++;
        continue;
      }

      const decision = decideSixoffFulfillment(
        { ok: true, vendorOrderId: order.vendorOrderId, status: snapshot.status },
        order.attemptCount,
        deps.config.maxAttempts,
      );
      await deps.store.applyDecision(order.orderId, decision);

      if (decision.alert) {
        await deps.alerter.send(decision.alert.level, decision.alert.title, {
          orderId: order.orderId,
          orderNumber: order.orderNumber,
          ...decision.alert.detail,
        });
      }
      result.settled++;
    } catch {
      // One order's own error (a transient SixoFF timeout, say) must not
      // stop the rest of the batch — same reasoning as every other sweep
      // step in this codebase. Nothing here decides this order's fate on a
      // failed check, so it's simply tried again next sweep.
      result.errored++;
    }
  }

  return result;
}
