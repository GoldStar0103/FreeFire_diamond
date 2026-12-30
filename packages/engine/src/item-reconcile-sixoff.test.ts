import { describe, expect, it, vi } from 'vitest';
import { reconcilePendingSixoffItemOrders, type PendingSixoffItemOrder, type SixoffReconcileDeps } from './item-reconcile-sixoff.js';

const pending = (overrides: Partial<PendingSixoffItemOrder> = {}): PendingSixoffItemOrder => ({
  orderId: 'order-1',
  orderNumber: 'LU-261230-ZK91',
  vendorOrderId: 'ord-abc',
  attemptCount: 1,
  ...overrides,
});

function harness(listed: PendingSixoffItemOrder[]) {
  const store = {
    listPendingSixoffItemOrders: vi.fn(async () => listed),
    applyDecision: vi.fn(async () => undefined),
  };
  const alerter = { send: vi.fn(async () => undefined) };
  return { store, alerter };
}

const OPTIONS = { olderThanMs: 30_000, limit: 25 };
const CONFIG = { maxAttempts: 5 };

describe('reconcilePendingSixoffItemOrders', () => {
  it('settles an item order SixoFF already shows completed — this is the only way a SixoFF order ever settles, no webhook', async () => {
    const { store, alerter } = harness([pending()]);
    const client = { getOrder: vi.fn(async () => ({ status: 'completed' as const })) };
    const deps: SixoffReconcileDeps = { store, client, alerter, config: CONFIG };

    const result = await reconcilePendingSixoffItemOrders(deps, OPTIONS);

    expect(result).toEqual({ examined: 1, settled: 1, stillPending: 0, errored: 0 });
    expect(store.applyDecision).toHaveBeenCalledWith(
      'order-1',
      expect.objectContaining({ itemStatus: 'delivered', orderStatus: 'completed', vendorOrderId: 'ord-abc' }),
    );
  });

  it('leaves an order alone while SixoFF still reports it pending', async () => {
    const { store, alerter } = harness([pending()]);
    const client = { getOrder: vi.fn(async () => ({ status: 'pending' as const })) };
    const deps: SixoffReconcileDeps = { store, client, alerter, config: CONFIG };

    const result = await reconcilePendingSixoffItemOrders(deps, OPTIONS);

    expect(result).toEqual({ examined: 1, settled: 0, stillPending: 1, errored: 0 });
    expect(store.applyDecision).not.toHaveBeenCalled();
  });

  it('settles a failed order into needs_review, with a critical alert', async () => {
    const { store, alerter } = harness([pending()]);
    const client = { getOrder: vi.fn(async () => ({ status: 'failed' as const })) };
    const deps: SixoffReconcileDeps = { store, client, alerter, config: CONFIG };

    const result = await reconcilePendingSixoffItemOrders(deps, OPTIONS);

    expect(result).toEqual({ examined: 1, settled: 1, stillPending: 0, errored: 0 });
    expect(store.applyDecision).toHaveBeenCalledWith(
      'order-1',
      expect.objectContaining({ itemStatus: 'failed', orderStatus: 'needs_review' }),
    );
    expect(alerter.send).toHaveBeenCalledWith('critical', expect.any(String), expect.objectContaining({ orderId: 'order-1' }));
  });

  it('keeps going after one order errors, same discipline as every other sweep step', async () => {
    const { store, alerter } = harness([
      pending({ orderId: 'order-1', vendorOrderId: 'ord-1' }),
      pending({ orderId: 'order-2', orderNumber: 'LU-261230-ZK92', vendorOrderId: 'ord-2' }),
    ]);
    const client = {
      getOrder: vi
        .fn()
        .mockRejectedValueOnce(new Error('SixoFF timed out'))
        .mockResolvedValueOnce({ status: 'completed' as const }),
    };
    const deps: SixoffReconcileDeps = { store, client, alerter, config: CONFIG };

    const result = await reconcilePendingSixoffItemOrders(deps, OPTIONS);

    expect(result).toEqual({ examined: 2, settled: 1, stillPending: 0, errored: 1 });
  });

  it('does nothing when there is nothing pending', async () => {
    const { store, alerter } = harness([]);
    const client = { getOrder: vi.fn() };
    const deps: SixoffReconcileDeps = { store, client, alerter, config: CONFIG };

    const result = await reconcilePendingSixoffItemOrders(deps, OPTIONS);

    expect(result).toEqual({ examined: 0, settled: 0, stillPending: 0, errored: 0 });
    expect(client.getOrder).not.toHaveBeenCalled();
  });

  it('passes the min age and batch size through to the store query', async () => {
    const { store, alerter } = harness([]);
    const deps: SixoffReconcileDeps = { store, client: { getOrder: vi.fn() }, alerter, config: CONFIG };

    await reconcilePendingSixoffItemOrders(deps, { olderThanMs: 60_000, limit: 10 });

    expect(store.listPendingSixoffItemOrders).toHaveBeenCalledWith({ olderThanMs: 60_000, limit: 10 });
  });
});
