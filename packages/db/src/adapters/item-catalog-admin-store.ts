/**
 * Admin-facing reads/writes over the item catalog — vendor-agnostic as of
 * 2026-12-30, shared by RocketPass and SixoFF rows alike.
 *
 * Separate from `rocketpass-catalog-store.ts`/`sixoff-catalog-store.ts`,
 * which are each vendor's sync-only writer (`upsertCatalog`) — this is
 * additive, never touched by the sync loop. The one field the sync loop and
 * this store both care about, `displayName`, is written here on purpose and
 * never by the sync (see those files' own doc comments on why).
 */

import { asc, eq } from 'drizzle-orm';
import type { Database } from '../index.js';
import { itemCatalog, itemStock } from '../schema.js';

export interface AdminItemRow {
  sku: string;
  vendor: 'rocketpass' | 'sixoff';
  displayName: string;
  vendorItemName: string;
  kind: 'gift' | 'membership';
  vendorCostAmount: number;
  vendorCostCurrency: string;
  /** Admin-set sale price in MXN cents, like `combos.priceMxnCents`. Null until set — see schema comment. */
  priceMxnCents: number | null;
  maxQuantity: number;
  /** LevelUp's own minimum order quantity — admin-set, never vendor-synced. See schema's own doc comment. */
  minQuantity: number;
  active: boolean;
  vendorAvailable: boolean;
  lastSyncedAt: Date | null;
  /** Region code -> quantity. Empty for `kind === 'membership'` and for any vendor with no per-region stock. */
  stockByRegion: Record<string, number>;
}

export class DrizzleItemCatalogAdminStore {
  constructor(private readonly db: Database) {}

  async listItemsForAdmin(): Promise<AdminItemRow[]> {
    const rows = await this.db
      .select({
        id: itemCatalog.id,
        sku: itemCatalog.sku,
        vendor: itemCatalog.vendor,
        displayName: itemCatalog.displayName,
        vendorItemName: itemCatalog.vendorItemName,
        kind: itemCatalog.kind,
        vendorCostAmount: itemCatalog.vendorCostAmount,
        vendorCostCurrency: itemCatalog.vendorCostCurrency,
        priceMxnCents: itemCatalog.priceMxnCents,
        maxQuantity: itemCatalog.maxQuantity,
        minQuantity: itemCatalog.minQuantity,
        active: itemCatalog.active,
        vendorAvailable: itemCatalog.vendorAvailable,
        lastSyncedAt: itemCatalog.lastSyncedAt,
      })
      .from(itemCatalog)
      .orderBy(asc(itemCatalog.displayName));

    if (rows.length === 0) return [];

    const stockRows = await this.db
      .select({ itemCatalogId: itemStock.itemCatalogId, region: itemStock.region, quantity: itemStock.quantity })
      .from(itemStock);

    const stockById = new Map<string, Record<string, number>>();
    for (const s of stockRows) {
      const existing = stockById.get(s.itemCatalogId) ?? {};
      existing[s.region] = s.quantity;
      stockById.set(s.itemCatalogId, existing);
    }

    return rows.map((r) => ({
      sku: r.sku,
      vendor: r.vendor,
      displayName: r.displayName,
      vendorItemName: r.vendorItemName,
      kind: r.kind,
      vendorCostAmount: Number(r.vendorCostAmount),
      vendorCostCurrency: r.vendorCostCurrency,
      priceMxnCents: r.priceMxnCents,
      maxQuantity: r.maxQuantity,
      minQuantity: r.minQuantity,
      active: r.active,
      vendorAvailable: r.vendorAvailable,
      lastSyncedAt: r.lastSyncedAt,
      stockByRegion: stockById.get(r.id) ?? {},
    }));
  }

  /** `adminUserId` is accepted for parity with every other admin write in this
   *  codebase, even though `item_catalog` has no audit column of its own yet —
   *  kept so one is easy to add later without touching every call site. */
  async setItemActive(sku: string, active: boolean, _adminUserId: string): Promise<void> {
    await this.db.update(itemCatalog).set({ active, updatedAt: new Date() }).where(eq(itemCatalog.sku, sku));
  }

  async setItemDisplayName(sku: string, displayName: string, _adminUserId: string): Promise<void> {
    await this.db
      .update(itemCatalog)
      .set({ displayName, updatedAt: new Date() })
      .where(eq(itemCatalog.sku, sku));
  }

  /** The manual per-item price Jose sets, mirroring `combos.priceMxnCents`'s own admin write. Must be a whole positive number of cents. */
  async setItemPriceMxnCents(sku: string, priceMxnCents: number, _adminUserId: string): Promise<void> {
    await this.db
      .update(itemCatalog)
      .set({ priceMxnCents, updatedAt: new Date() })
      .where(eq(itemCatalog.sku, sku));
  }

  /**
   * LevelUp's own minimum order quantity — see schema's own doc comment. 1
   * means no minimum. Refuses to set a minimum above RocketPass's own
   * vendor-reported `maxQuantity` for this item, which the admin table
   * doesn't otherwise warn about before typing a number — a blind "set
   * minimum to 50" on an item RocketPass actually caps at, say, 10 would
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
