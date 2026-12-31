/**
 * SixoFF catalog sync.
 *
 * Unlike `rocketpass-sync.ts`, SixoFF has no "give me just these categories"
 * query param confirmed (its `GET /v2/products` returns ~424 products across
 * every game it sells, Free Fire included) — so this sync filters client-side
 * to a fixed allowlist of the exact product ids Jose agreed to sell, confirmed
 * live against the real sandbox API 2026-12-30. A product dropping off
 * SixoFF's catalog entirely (not just going unavailable) is reported back as
 * `missing` rather than silently skipped, since that's the one case where the
 * admin should know a SKU this store still lists may need attention.
 *
 * No per-region stock, unlike RocketPass — SixoFF auto-resolves region at
 * order time and `GET /v2/products` reports no stock-by-region at all, so
 * `item_stock` simply gets no rows for a `vendor: 'sixoff'` item.
 */

import type { SixoffProduct } from '@levelup/sixoff';

/**
 * The only SixoFF products this store sells, confirmed against the live
 * catalog 2026-12-30 — see the "SixoFF — second vendor for the item shop"
 * plan for the full table this was taken from. Deliberately excludes the
 * near-duplicate `gift_v2`-typed entries under "Otros items (V2)" (ids
 * 2569/48403/81587) — those look like a newer/alternate delivery mechanism
 * SixoFF hasn't fully rolled out yet.
 *
 * Ids are strings, not numbers — re-verified live later the same day with a
 * freshly-rotated key that `listProducts()` returns `id` as a numeric-looking
 * string (`"76828"`, not `76828`). The original research apparently misread
 * this; a numeric Set here would silently match nothing at all.
 *
 * "Pase Booyah Premium" (id 6551) was dropped from this allowlist the same
 * day: re-verified live that it no longer exists anywhere in SixoFF's
 * catalog (not renumbered, not just unavailable — genuinely gone), so
 * keeping it listed would alert every single sync run forever with nothing
 * an admin could act on. Add it back if SixoFF ever reintroduces it.
 */
export const SIXOFF_ALLOWED_PRODUCT_IDS: ReadonlySet<string> = new Set([
  '76828', // Pase Booyah
  '17729', // Fragmento Universal
  '8816', // Caja de Fragmentos Universales
  '4065', // Tarjeta Semanal Básica
  '8509', // Tarjeta Semanal
  '3752', // Tarjeta Mensual
]);

/** SixoFF's `membership`-typed products map straight onto `item_catalog.kind`; everything else sold here is a one-off purchase, i.e. `gift`. */
function toItemCatalogKind(type: SixoffProduct['type']): 'gift' | 'membership' {
  return type === 'membership' ? 'membership' : 'gift';
}

export interface SyncedSixoffItem {
  /** SixoFF's own numeric product id, as a string — `item_catalog.sku` is text. */
  sku: string;
  name: string;
  kind: 'gift' | 'membership';
  priceUsd: number;
  maxQuantity: number;
  available: boolean;
}

export interface SixoffCatalogClient {
  listProducts(): Promise<SixoffProduct[]>;
}

export interface SixoffCatalogStore {
  /** Upserts by `sku`. Never touches the admin-editable display name — see the implementation's own comment. */
  upsertCatalog(items: SyncedSixoffItem[], syncedAt: Date): Promise<void>;
}

export interface SixoffSyncDeps {
  client: SixoffCatalogClient;
  store: SixoffCatalogStore;
  now?: () => Date;
}

export interface SixoffSyncResult {
  synced: number;
  /** Allowed ids that weren't in this sync's catalog response at all — worth an admin's attention, unlike a merely unavailable one. */
  missing: string[];
}

export async function syncSixoffCatalog(deps: SixoffSyncDeps): Promise<SixoffSyncResult> {
  const products = await deps.client.listProducts();
  const now = (deps.now ?? (() => new Date()))();

  const byId = new Map(products.map((p) => [p.id, p]));
  const allowed = [...SIXOFF_ALLOWED_PRODUCT_IDS];
  const found = allowed.filter((id) => byId.has(id));
  const missing = allowed.filter((id) => !byId.has(id));

  const items: SyncedSixoffItem[] = found.map((id) => {
    const product = byId.get(id)!;
    return {
      sku: String(product.id),
      name: product.name,
      kind: toItemCatalogKind(product.type),
      priceUsd: product.priceUsd,
      maxQuantity: product.quantity.max,
      available: product.available,
    };
  });

  await deps.store.upsertCatalog(items, now);

  return { synced: items.length, missing: missing.map(String) };
}
