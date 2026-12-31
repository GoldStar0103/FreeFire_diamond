/**
 * Public read models for the item storefront — reads the canonical
 * `catalog_items` row (one per real-world product) joined to whichever
 * `item_catalog` row is its current `active_vendor` fulfillment source, per
 * Jose's 2026-12-31 clarification that SixoFF is a backup fulfillment
 * source for the same 6 products, not a second catalog. `canonicalKey`
 * replaces the old vendor-specific `sku` as the storefront's own item
 * identifier (its buy-page URL) — a vendor's own sku is now purely internal.
 *
 * Same boundary `storefront-queries.ts` documents for combos: cost figures
 * never cross into these shapes, only the admin-typed MXN sale price a
 * customer actually sees (`catalogItems.priceMxnCents`).
 */

import { and, asc, eq } from 'drizzle-orm';
import type { Database } from '../index.js';
import { catalogItems, itemCatalog, itemStock } from '../schema.js';

export interface StorefrontItem {
  canonicalKey: string;
  displayName: string;
  kind: 'gift' | 'membership';
  /** The vendor actually fulfilling this item today — internal detail, not shown to the customer, but needed by the order-creation flow. */
  vendor: 'rocketpass' | 'sixoff';
  salePriceMxnCents: number;
  maxQuantity: number;
  /** LevelUp's own minimum order quantity — admin-set, 1 means no minimum. */
  minQuantity: number;
  /** Whether checkout must collect a region for this item — see schema's own doc comment. */
  regionRequired: boolean;
  /** Region code -> quantity. Empty whenever `regionRequired` is false. */
  stockByRegion: Record<string, number>;
}

function selectColumns() {
  return {
    catalogItemId: catalogItems.id,
    canonicalKey: catalogItems.canonicalKey,
    displayName: catalogItems.displayName,
    kind: catalogItems.kind,
    priceMxnCents: catalogItems.priceMxnCents,
    active: catalogItems.active,
    vendor: itemCatalog.vendor,
    sourceId: itemCatalog.id,
    maxQuantity: itemCatalog.maxQuantity,
    minQuantity: itemCatalog.minQuantity,
    regionRequired: itemCatalog.regionRequired,
    vendorAvailable: itemCatalog.vendorAvailable,
  };
}

/** Everything sellable right now — active, priced, AND its active vendor source still reports available. */
export async function listStorefrontItems(db: Database): Promise<StorefrontItem[]> {
  const rows = await db
    .select(selectColumns())
    .from(catalogItems)
    .innerJoin(
      itemCatalog,
      and(eq(itemCatalog.catalogItemId, catalogItems.id), eq(itemCatalog.vendor, catalogItems.activeVendor)),
    )
    .where(and(eq(catalogItems.active, true), eq(itemCatalog.vendorAvailable, true)))
    .orderBy(asc(catalogItems.displayName));

  const priced = rows.filter((r) => r.priceMxnCents != null);
  if (priced.length === 0) return [];

  const stockRows = await db
    .select({ itemCatalogId: itemStock.itemCatalogId, region: itemStock.region, quantity: itemStock.quantity })
    .from(itemStock);

  const stockById = new Map<string, Record<string, number>>();
  for (const s of stockRows) {
    const existing = stockById.get(s.itemCatalogId) ?? {};
    existing[s.region] = s.quantity;
    stockById.set(s.itemCatalogId, existing);
  }

  return priced.map((r) => ({
    canonicalKey: r.canonicalKey,
    displayName: r.displayName,
    kind: r.kind,
    vendor: r.vendor,
    salePriceMxnCents: r.priceMxnCents!,
    maxQuantity: r.maxQuantity,
    minQuantity: r.minQuantity,
    regionRequired: r.regionRequired,
    stockByRegion: stockById.get(r.sourceId) ?? {},
  }));
}

/** One item, for its buy page. Null when it is not currently sellable (inactive, unpriced, or its active vendor source unavailable). */
export async function getStorefrontItem(db: Database, canonicalKey: string): Promise<StorefrontItem | null> {
  const [row] = await db
    .select(selectColumns())
    .from(catalogItems)
    .innerJoin(
      itemCatalog,
      and(eq(itemCatalog.catalogItemId, catalogItems.id), eq(itemCatalog.vendor, catalogItems.activeVendor)),
    )
    .where(eq(catalogItems.canonicalKey, canonicalKey))
    .limit(1);

  if (!row || !row.active || !row.vendorAvailable || row.priceMxnCents == null) return null;

  const stockRows = row.regionRequired
    ? await db
        .select({ region: itemStock.region, quantity: itemStock.quantity })
        .from(itemStock)
        .where(eq(itemStock.itemCatalogId, row.sourceId))
    : [];

  const stockByRegion: Record<string, number> = {};
  for (const s of stockRows) stockByRegion[s.region] = s.quantity;

  return {
    canonicalKey: row.canonicalKey,
    displayName: row.displayName,
    kind: row.kind,
    vendor: row.vendor,
    salePriceMxnCents: row.priceMxnCents,
    maxQuantity: row.maxQuantity,
    minQuantity: row.minQuantity,
    regionRequired: row.regionRequired,
    stockByRegion,
  };
}
