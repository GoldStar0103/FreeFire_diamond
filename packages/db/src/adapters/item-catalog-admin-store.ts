/**
 * Admin-facing reads/writes over the item catalog — restructured 2026-12-31
 * around `catalog_items` (one row per real-world product, e.g. "Pase
 * Booyah") per Jose's clarification that SixoFF is a backup fulfillment
 * source for the same 6 products RocketPass already sells, not a second
 * catalog. Each canonical item carries 1-2 `item_catalog` "sources" (one per
 * vendor that currently syncs it) — `activeVendor` says which source today's
 * purchases actually use; `setActiveVendor` is the manual toggle Jose asked
 * for instead of automatic (health-monitored) failover.
 *
 * Separate from `rocketpass-catalog-store.ts`/`sixoff-catalog-store.ts`,
 * which are each vendor's sync-only writer (`upsertCatalog`) — this is
 * additive, never touched by the sync loop. `displayName`/`priceMxnCents`/
 * `active` live on `catalog_items` and are never written by a sync; a
 * source's own `minQuantity` stays per-vendor (see schema's own doc comment
 * on why) and is written here too, keyed by that source's `sku`.
 */

import { asc, and, eq } from 'drizzle-orm';
import type { Database } from '../index.js';
import { catalogItems, itemCatalog, itemStock } from '../schema.js';

export interface AdminVendorSource {
  vendor: 'rocketpass' | 'sixoff';
  sku: string;
  vendorItemName: string;
  vendorCostAmount: number;
  vendorCostCurrency: string;
  maxQuantity: number;
  /** LevelUp's own minimum order quantity for this vendor source — admin-set, never vendor-synced. See schema's own doc comment. */
  minQuantity: number;
  vendorAvailable: boolean;
  lastSyncedAt: Date | null;
  /** Region code -> quantity. Empty for `kind === 'membership'` and for any vendor with no per-region stock. */
  stockByRegion: Record<string, number>;
}

export interface AdminCatalogItemRow {
  canonicalKey: string;
  displayName: string;
  kind: 'gift' | 'membership';
  /** Admin-set sale price in MXN cents, like `combos.priceMxnCents`. Null until set. */
  priceMxnCents: number | null;
  active: boolean;
  /** Which vendor source actually fulfills a purchase today. */
  activeVendor: 'rocketpass' | 'sixoff';
  /** 1-2 entries — whichever vendors have synced this item so far. */
  sources: AdminVendorSource[];
}

export class DrizzleItemCatalogAdminStore {
  constructor(private readonly db: Database) {}

  async listItemsForAdmin(): Promise<AdminCatalogItemRow[]> {
    const canonicalRows = await this.db
      .select({
        id: catalogItems.id,
        canonicalKey: catalogItems.canonicalKey,
        displayName: catalogItems.displayName,
        kind: catalogItems.kind,
        priceMxnCents: catalogItems.priceMxnCents,
        active: catalogItems.active,
        activeVendor: catalogItems.activeVendor,
      })
      .from(catalogItems)
      .orderBy(asc(catalogItems.displayName));

    if (canonicalRows.length === 0) return [];

    const sourceRows = await this.db
      .select({
        catalogItemId: itemCatalog.catalogItemId,
        itemCatalogId: itemCatalog.id,
        vendor: itemCatalog.vendor,
        sku: itemCatalog.sku,
        vendorItemName: itemCatalog.vendorItemName,
        vendorCostAmount: itemCatalog.vendorCostAmount,
        vendorCostCurrency: itemCatalog.vendorCostCurrency,
        maxQuantity: itemCatalog.maxQuantity,
        minQuantity: itemCatalog.minQuantity,
        vendorAvailable: itemCatalog.vendorAvailable,
        lastSyncedAt: itemCatalog.lastSyncedAt,
      })
      .from(itemCatalog);

    const stockRows = await this.db
      .select({ itemCatalogId: itemStock.itemCatalogId, region: itemStock.region, quantity: itemStock.quantity })
      .from(itemStock);

    const stockById = new Map<string, Record<string, number>>();
    for (const s of stockRows) {
      const existing = stockById.get(s.itemCatalogId) ?? {};
      existing[s.region] = s.quantity;
      stockById.set(s.itemCatalogId, existing);
    }

    const sourcesByCanonical = new Map<string, AdminVendorSource[]>();
    for (const s of sourceRows) {
      const list = sourcesByCanonical.get(s.catalogItemId) ?? [];
      list.push({
        vendor: s.vendor,
        sku: s.sku,
        vendorItemName: s.vendorItemName,
        vendorCostAmount: Number(s.vendorCostAmount),
        vendorCostCurrency: s.vendorCostCurrency,
        maxQuantity: s.maxQuantity,
        minQuantity: s.minQuantity,
        vendorAvailable: s.vendorAvailable,
        lastSyncedAt: s.lastSyncedAt,
        stockByRegion: stockById.get(s.itemCatalogId) ?? {},
      });
      sourcesByCanonical.set(s.catalogItemId, list);
    }

    return canonicalRows.map((r) => ({
      canonicalKey: r.canonicalKey,
      displayName: r.displayName,
      kind: r.kind,
      priceMxnCents: r.priceMxnCents,
      active: r.active,
      activeVendor: r.activeVendor,
      sources: sourcesByCanonical.get(r.id) ?? [],
    }));
  }

  async setCanonicalActive(canonicalKey: string, active: boolean, _adminUserId: string): Promise<void> {
    await this.db
      .update(catalogItems)
      .set({ active, updatedAt: new Date() })
      .where(eq(catalogItems.canonicalKey, canonicalKey));
  }

  async setCanonicalDisplayName(canonicalKey: string, displayName: string, _adminUserId: string): Promise<void> {
    await this.db
      .update(catalogItems)
      .set({ displayName, updatedAt: new Date() })
      .where(eq(catalogItems.canonicalKey, canonicalKey));
  }

  /** The manual per-item price Jose sets, mirroring `combos.priceMxnCents`'s own admin write. Must be a whole positive number of cents. */
  async setCanonicalPriceMxnCents(canonicalKey: string, priceMxnCents: number, _adminUserId: string): Promise<void> {
    await this.db
      .update(catalogItems)
      .set({ priceMxnCents, updatedAt: new Date() })
      .where(eq(catalogItems.canonicalKey, canonicalKey));
  }

  /**
   * The manual vendor-failover toggle Jose asked for 2026-12-31 — refuses to
   * switch to a vendor that hasn't synced a source for this item yet (no
   * `item_catalog` row), since that would make the item instantly
   * unpurchasable rather than actually fail over to anything.
   */
  async setActiveVendor(
    canonicalKey: string,
    vendor: 'rocketpass' | 'sixoff',
    _adminUserId: string,
  ): Promise<{ ok: true } | { ok: false; reason: 'NOT_FOUND' | 'NO_SOURCE_FOR_VENDOR' }> {
    const [canonical] = await this.db
      .select({ id: catalogItems.id })
      .from(catalogItems)
      .where(eq(catalogItems.canonicalKey, canonicalKey))
      .limit(1);
    if (!canonical) return { ok: false, reason: 'NOT_FOUND' };

    const [source] = await this.db
      .select({ id: itemCatalog.id })
      .from(itemCatalog)
      .where(and(eq(itemCatalog.catalogItemId, canonical.id), eq(itemCatalog.vendor, vendor)))
      .limit(1);
    if (!source) return { ok: false, reason: 'NO_SOURCE_FOR_VENDOR' };

    await this.db
      .update(catalogItems)
      .set({ activeVendor: vendor, updatedAt: new Date() })
      .where(eq(catalogItems.canonicalKey, canonicalKey));
    return { ok: true };
  }

  /**
   * LevelUp's own minimum order quantity for one vendor source — see
   * schema's own doc comment. 1 means no minimum. Refuses to set a minimum
   * above that source's own vendor-reported `maxQuantity`, which the admin
   * table doesn't otherwise warn about before typing a number — a blind "set
   * minimum to 50" on an item the vendor actually caps at, say, 10 would
   * silently make it impossible to buy at all (every quantity reads as
   * either below the minimum or above the maximum). Checked against this
   * row's current value, not whatever the form's hidden field might claim.
   */
  async setItemMinQuantity(
    sku: string,
    minQuantity: number,
    _adminUserId: string,
  ): Promise<{ ok: true } | { ok: false; reason: 'NOT_FOUND' | 'EXCEEDS_MAX_QUANTITY'; maxQuantity?: number }> {
    const [row] = await this.db
      .select({ maxQuantity: itemCatalog.maxQuantity })
      .from(itemCatalog)
      .where(eq(itemCatalog.sku, sku));
    if (!row) return { ok: false, reason: 'NOT_FOUND' };
    if (minQuantity > row.maxQuantity) {
      return { ok: false, reason: 'EXCEEDS_MAX_QUANTITY', maxQuantity: row.maxQuantity };
    }

    await this.db
      .update(itemCatalog)
      .set({ minQuantity, updatedAt: new Date() })
      .where(eq(itemCatalog.sku, sku));
    return { ok: true };
  }
}
