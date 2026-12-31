import { describe, expect, it } from 'vitest';
import { SixoffError, type CreateOrderInput } from '@levelup/sixoff';
import {
  decideSixoffFulfillment,
  fulfillSixoffItemOrder,
  type SixoffFulfillmentDeps,
  type SixoffFulfillmentStore,
  type SixoffItemOrderRecord,
  type SixoffOrderClient,
  type SixoffOrderStatus,
} from './item-fulfillment-sixoff.js';
import { MemoryAlerter } from './testing.js';

describe('decideSixoffFulfillment', () => {
  it('completed delivers the order', () => {
    const decision = decideSixoffFulfillment({ ok: true, vendorOrderId: 'ord_1', status: 'completed' }, 1, 3);
    expect(decision).toEqual({
      itemStatus: 'delivered',
      orderStatus: 'completed',
      vendorOrderId: 'ord_1',
      alert: null,
    });
  });

  it('failed escalates to review with a critical alert', () => {
    const decision = decideSixoffFulfillment({ ok: true, vendorOrderId: 'ord_1', status: 'failed' }, 1, 3);
    expect(decision.itemStatus).toBe('failed');
    expect(decision.orderStatus).toBe('needs_review');
    expect(decision.alert?.level).toBe('critical');
  });

  it('pending records the vendor id and leaves orders.status alone, no alert', () => {
    const decision = decideSixoffFulfillment({ ok: true, vendorOrderId: 'ord_1', status: 'pending' }, 1, 3);
    expect(decision).toEqual({
      itemStatus: 'processing',
      orderStatus: null,
      vendorOrderId: 'ord_1',
      alert: null,
    });
  });

  it('out_of_stock marks awaiting_stock without touching orders.status', () => {
    const decision = decideSixoffFulfillment({ ok: false, code: 'out_of_stock', retryable: false }, 1, 3);
    expect(decision.itemStatus).toBe('awaiting_stock');
    expect(decision.orderStatus).toBeNull();
    expect(decision.alert?.level).toBe('warn');
  });

  it('an account/license problem fails the item and alerts critically', () => {
    const decision = decideSixoffFulfillment({ ok: false, code: 'invalid_api_key', retryable: false }, 1, 3);
    expect(decision.itemStatus).toBe('failed');
    expect(decision.orderStatus).toBe('needs_review');
    expect(decision.alert).toMatchObject({ level: 'critical', title: 'SixoFF account/license problem' });
  });

  it('idempotency_key_reused never claims success or failure — escalates immediately, regardless of attempt count', () => {
    const decision = decideSixoffFulfillment({ ok: false, code: 'idempotency_key_reused', retryable: false }, 1, 3);
    expect(decision.itemStatus).toBe('processing');
    expect(decision.orderStatus).toBe('needs_review');
    expect(decision.vendorOrderId).toBeNull();
    expect(decision.alert?.level).toBe('critical');
  });

  it('a retryable error under the attempt cap stays processing, silently', () => {
    const decision = decideSixoffFulfillment({ ok: false, code: 'rate_limited', retryable: true }, 2, 3);
    expect(decision).toEqual({ itemStatus: 'processing', orderStatus: null, vendorOrderId: null, alert: null });
  });

  it('a retryable error at the attempt cap fails and alerts', () => {
    const decision = decideSixoffFulfillment({ ok: false, code: 'rate_limited', retryable: true }, 3, 3);
    expect(decision.itemStatus).toBe('failed');
    expect(decision.orderStatus).toBe('needs_review');
    expect(decision.alert?.title).toContain('exhausting retries');
  });

  it('a non-retryable, unrecognised code fails immediately on the first attempt', () => {
    const decision = decideSixoffFulfillment({ ok: false, code: 'validation_error', retryable: false }, 1, 3);
    expect(decision.itemStatus).toBe('failed');
    expect(decision.orderStatus).toBe('needs_review');
    expect(decision.alert?.title).toBe('SixoFF refused this order');
  });
});

function fakeOrder(overrides: Partial<SixoffItemOrderRecord> = {}): SixoffItemOrderRecord {
  return {
    id: 'order-uuid-1',
    orderNumber: 'LU-260101-AAAA',
    playerId: '7288567050',
    productId: '76828',
    itemName: 'Pase Booyah',
    quantity: 1,
    fulfillmentStatus: 'pending',
    vendorOrderId: null,
    attemptCount: 0,
    ...overrides,
  };
}

function harness(
  order: SixoffItemOrderRecord,
  respond: (input: CreateOrderInput) => Promise<{ id: string; status: SixoffOrderStatus }>,
) {
  const applied: Array<{ orderId: string; decision: unknown }> = [];
  const sent: string[] = [];
  const store: SixoffFulfillmentStore = {
    loadSixoffItemOrder: async (id) => (id === order.id ? order : null),
    markSending: async (id) => {
      sent.push(id);
    },
    applyDecision: async (id, decision) => {
      applied.push({ orderId: id, decision });
    },
  };
  const alerter = new MemoryAlerter();
  const client: SixoffOrderClient = { createOrder: respond };
  const deps: SixoffFulfillmentDeps = { store, client, alerter, config: { maxAttempts: 3 } };
  return { deps, applied, sent, alerter };
}

describe('fulfillSixoffItemOrder', () => {
  it('skips the call entirely once SixoFF already has an id for this order', async () => {
    const order = fakeOrder({ vendorOrderId: 'ord-already-placed' });
    let called = false;
    const { deps, applied, sent } = harness(order, async () => {
      called = true;
      throw new Error('must not be called');
    });

    const outcome = await fulfillSixoffItemOrder(deps, order.id);
    expect(outcome).toEqual({ kind: 'already_placed' });
    expect(called).toBe(false);
    expect(sent).toHaveLength(0);
    expect(applied).toHaveLength(0);
  });

  it('marks sending before calling SixoFF, sends the right idempotency key, no region anywhere', async () => {
    const order = fakeOrder();
    const calls: unknown[] = [];
    const { deps, sent, applied } = harness(order, async (input: unknown) => {
      calls.push(input);
      return { id: 'ord_1', status: 'completed' };
    });

    await fulfillSixoffItemOrder(deps, order.id);

    expect(sent).toEqual([order.id]);
    expect(calls[0]).toMatchObject({
      productId: '76828',
      playerId: '7288567050',
      quantity: 1,
      idempotencyKey: 'order-uuid-1',
    });
    expect(calls[0]).not.toHaveProperty('region');
    expect(applied[0]).toMatchObject({ orderId: order.id, decision: { itemStatus: 'delivered', orderStatus: 'completed' } });
  });

  it('converts a thrown SixoffError into the right decision and sends the alert', async () => {
    const order = fakeOrder();
    const { deps, applied, alerter } = harness(order, async () => {
      throw new SixoffError('sin stock', 'out_of_stock', 409, false);
    });

    await fulfillSixoffItemOrder(deps, order.id);

    expect(applied[0]).toMatchObject({ decision: { itemStatus: 'awaiting_stock' } });
    expect(alerter.has('warn')).toBe(true);
  });

  it('treats a plain network failure as a retryable unreachable', async () => {
    const order = fakeOrder({ attemptCount: 0 });
    const { deps, applied, alerter } = harness(order, async () => {
      throw new Error('ECONNRESET');
    });

    await fulfillSixoffItemOrder(deps, order.id);

    expect(applied[0]).toMatchObject({ decision: { itemStatus: 'processing', orderStatus: null } });
    expect(alerter.sent).toHaveLength(0);
  });

  it('passes attemptCount + 1 through to the decision, so the cap is enforced across retries', async () => {
    const order = fakeOrder({ attemptCount: 2 });
    const { deps, applied } = harness(order, async () => {
      throw new Error('ECONNRESET');
    });

    await fulfillSixoffItemOrder(deps, order.id);
    // attemptCount+1 (3) >= maxAttempts (3) -> exhausted, not silently retried.
    expect(applied[0]).toMatchObject({ decision: { itemStatus: 'failed', orderStatus: 'needs_review' } });
  });

  it('throws when the order does not exist, rather than silently doing nothing', async () => {
    const order = fakeOrder();
    const { deps } = harness(order, async () => {
      throw new Error('must not be called');
    });
    await expect(fulfillSixoffItemOrder(deps, 'does-not-exist')).rejects.toThrow(/not found/);
  });
});
