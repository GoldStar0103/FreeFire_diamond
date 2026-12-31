import { describe, expect, it, vi } from 'vitest';
import { syncSixoffCatalog, type SixoffCatalogClient, type SixoffCatalogStore, type SyncedSixoffItem } from './sixoff-sync.js';

function product(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    id: '76828',
    name: 'Pase Booyah',
    description: 'Booyah pass',
    type: 'gift',
    available: true,
    game: 'free_fire',
    category: { id: 'cat_pases', name: 'Pases' },
    priceUsd: 1.002,
    listPriceUsd: 1.0,
    onPromo: false,
    quantity: { adjustable: false, min: 1, max: 1 },
    diamonds: null,
    bonusDiamonds: null,
    giftMessageSupported: true,
    minPlayerLevel: 15,
    regions: null,
    conditions: null,
    imageUrl: null,
    ...overrides,
  };
}

function harness(products: unknown[], upsert?: SixoffCatalogStore['upsertCatalog']) {
  const client: SixoffCatalogClient = { listProducts: vi.fn(async () => products as never) };
  const store: SixoffCatalogStore = { upsertCatalog: upsert ?? vi.fn(async () => undefined) };
  return { client, store, deps: { client, store } };
}

describe('syncSixoffCatalog', () => {
  it('upserts only the allowed product ids, even when the catalog has hundreds of others', async () => {
    const noise = Array.from({ length: 50 }, (_, i) => product({ id: String(900_000 + i), name: `Other ${i}` }));
    const { store, deps } = harness([
      product({ id: '76828', name: 'Pase Booyah', type: 'gift', priceUsd: 1.002 }),
      product({ id: '4065', name: 'Tarjeta Semanal Básica', type: 'membership', priceUsd: 0.45, quantity: { adjustable: false, min: 1, max: 1 } }),
      ...noise,
    ]);

    const result = await syncSixoffCatalog(deps);

    expect(result.synced).toBe(2);
    expect(result.missing).toEqual(
      expect.arrayContaining(['17729', '8816', '8509', '3752']),
    );
    expect(result.missing).toHaveLength(4);

    const [items] = vi.mocked(store.upsertCatalog).mock.calls[0]!;
    expect(items).toEqual(
      expect.arrayContaining([
        { sku: '76828', name: 'Pase Booyah', kind: 'gift', priceUsd: 1.002, maxQuantity: 1, available: true },
        {
          sku: '4065',
          name: 'Tarjeta Semanal Básica',
          kind: 'membership',
          priceUsd: 0.45,
          maxQuantity: 1,
          available: true,
        },
      ] satisfies SyncedSixoffItem[]),
    );
  });

  it('maps a non-membership type (e.g. diamonds_direct) to the gift kind', async () => {
    const { store, deps } = harness([product({ id: '76828', name: 'Pase Booyah', type: 'diamonds_direct', priceUsd: 3.38 })]);
    await syncSixoffCatalog(deps);

    const [items] = vi.mocked(store.upsertCatalog).mock.calls[0]!;
    expect((items as SyncedSixoffItem[])[0]).toMatchObject({ sku: '76828', kind: 'gift' });
  });

  it('reports every allowed id missing when the catalog has none of them, without throwing', async () => {
    const { store, deps } = harness([product({ id: '1', name: 'Unrelated' })]);
    const result = await syncSixoffCatalog(deps);

    expect(result.synced).toBe(0);
    expect(result.missing).toHaveLength(6);
    expect(store.upsertCatalog).toHaveBeenCalledWith([], expect.any(Date));
  });

  it('passes the injected clock through to the store', async () => {
    const now = new Date('2026-12-30T12:00:00Z');
    const { store, deps } = harness([product()]);
    await syncSixoffCatalog({ ...deps, now: () => now });

    const [, syncedAt] = vi.mocked(store.upsertCatalog).mock.calls[0]!;
    expect(syncedAt).toBe(now);
  });

  it('carries an unavailable product through as available: false rather than dropping it', async () => {
    const { store, deps } = harness([product({ available: false })]);
    await syncSixoffCatalog(deps);

    const [items] = vi.mocked(store.upsertCatalog).mock.calls[0]!;
    expect((items as SyncedSixoffItem[])[0]?.available).toBe(false);
  });
});
