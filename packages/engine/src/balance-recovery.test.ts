import { describe, expect, it } from 'vitest';
import type { TopupProvider, UsdTenK } from '@levelup/provider';
import { recoverBalanceHeldOrders, type BalanceHeldOrder, type BalanceRecoveryStore } from './balance-recovery.js';
import { MemoryAlerter } from './testing.js';

const usd = (n: number) => Math.round(n * 10_000) as UsdTenK;

/** This sweep only ever calls `getBalance` — every other method is unreachable here. */
const fakeProvider = (balanceUsd: number): TopupProvider =>
  ({
    async getBalance() {
      return usd(balanceUsd);
    },
  }) as unknown as TopupProvider;

class FakeStore implements BalanceRecoveryStore {
  resumedIds: string[] = [];
  alreadyMoved = new Set<string>();

  constructor(public held: BalanceHeldOrder[]) {}

  async listBalanceHeldOrders(): Promise<BalanceHeldOrder[]> {
    return this.held;
  }

  async resumeBalanceHeldOrder(orderId: string): Promise<boolean> {
    if (this.alreadyMoved.has(orderId)) return false;
    this.resumedIds.push(orderId);
    return true;
  }
}

const order = (overrides: Partial<BalanceHeldOrder> = {}): BalanceHeldOrder => ({
  id: 'order-1',
  orderNumber: 'LU-000900',
  costByProvider: { recargas_america: usd(27.5) },
  ...overrides,
});

describe('recoverBalanceHeldOrders', () => {
  it('does nothing when no order is held', async () => {
    const store = new FakeStore([]);
    const alerter = new MemoryAlerter();
    const result = await recoverBalanceHeldOrders({
      store,
      providers: { recargas_america: fakeProvider(500), central_one: fakeProvider(500) },
      alerter,
    });

    expect(result).toEqual({ resumed: 0, stillHeld: 0 });
    expect(store.resumedIds).toEqual([]);
    expect(alerter.sent).toHaveLength(0);
  });

  it('resumes a held order once the provider wallet can cover it again', async () => {
    const store = new FakeStore([order()]);
    const alerter = new MemoryAlerter();
    const result = await recoverBalanceHeldOrders({
      store,
      providers: { recargas_america: fakeProvider(100), central_one: fakeProvider(500) },
      alerter,
    });

    expect(result).toEqual({ resumed: 1, stillHeld: 0 });
    expect(store.resumedIds).toEqual(['order-1']);
    expect(alerter.sent).toEqual([
      { level: 'info', title: 'Auto-resumed orders held for low provider balance', detail: { resumed: 1, stillHeld: 0 } },
    ]);
  });

  it('leaves an order held when the provider still cannot cover it', async () => {
    const store = new FakeStore([order({ costByProvider: { recargas_america: usd(50) } })]);
    const alerter = new MemoryAlerter();
    const result = await recoverBalanceHeldOrders({
      store,
      providers: { recargas_america: fakeProvider(10), central_one: fakeProvider(500) },
      alerter,
    });

    expect(result).toEqual({ resumed: 0, stillHeld: 1 });
    expect(store.resumedIds).toEqual([]);
    expect(alerter.sent).toHaveLength(0);
  });

  it('spends the balance down across several orders, oldest first, leaving the rest held', async () => {
    const held = [
      order({ id: 'order-1', costByProvider: { recargas_america: usd(20) } }),
      order({ id: 'order-2', costByProvider: { recargas_america: usd(20) } }),
      order({ id: 'order-3', costByProvider: { recargas_america: usd(20) } }),
    ];
    const store = new FakeStore(held);
    const alerter = new MemoryAlerter();
    const result = await recoverBalanceHeldOrders({
      store,
      providers: { recargas_america: fakeProvider(45), central_one: fakeProvider(500) },
      alerter,
    });

    expect(result).toEqual({ resumed: 2, stillHeld: 1 });
    expect(store.resumedIds).toEqual(['order-1', 'order-2']);
  });

  it('respects the reserve floor the same way fulfillOrder does', async () => {
    const store = new FakeStore([order({ costByProvider: { recargas_america: usd(90) } })]);
    const alerter = new MemoryAlerter();
    const result = await recoverBalanceHeldOrders({
      store,
      providers: { recargas_america: fakeProvider(100), central_one: fakeProvider(500) },
      alerter,
      reserveFloorUsd: usd(20),
    });

    expect(result).toEqual({ resumed: 0, stillHeld: 1 });
  });

  it('requires every provider on a mixed-provider order to be able to cover it', async () => {
    const store = new FakeStore([
      order({ costByProvider: { recargas_america: usd(10), central_one: usd(10) } }),
    ]);
    const alerter = new MemoryAlerter();
    const result = await recoverBalanceHeldOrders({
      store,
      providers: { recargas_america: fakeProvider(100), central_one: fakeProvider(1) },
      alerter,
    });

    expect(result).toEqual({ resumed: 0, stillHeld: 1 });
    expect(store.resumedIds).toEqual([]);
  });

  it('does not count or charge against the balance an order another admin already resumed by hand', async () => {
    const store = new FakeStore([order()]);
    store.alreadyMoved.add('order-1');
    const alerter = new MemoryAlerter();
    const result = await recoverBalanceHeldOrders({
      store,
      providers: { recargas_america: fakeProvider(100), central_one: fakeProvider(500) },
      alerter,
    });

    expect(result).toEqual({ resumed: 0, stillHeld: 0 });
    expect(store.resumedIds).toEqual([]);
    expect(alerter.sent).toHaveLength(0);
  });

  it('alerts and treats the provider as unavailable rather than guessing when the balance read fails', async () => {
    const store = new FakeStore([order()]);
    const alerter = new MemoryAlerter();
    const failingProvider = {
      async getBalance() {
        throw new Error('ECONNRESET');
      },
    } as unknown as TopupProvider;

    const result = await recoverBalanceHeldOrders({
      store,
      providers: { recargas_america: failingProvider, central_one: fakeProvider(500) },
      alerter,
    });

    expect(result).toEqual({ resumed: 0, stillHeld: 1 });
    expect(store.resumedIds).toEqual([]);
    expect(alerter.sent).toEqual([
      {
        level: 'warn',
        title: 'Could not check provider balance for held-order recovery',
        detail: { provider: 'recargas_america', error: 'Error: ECONNRESET' },
      },
    ]);
  });
});
