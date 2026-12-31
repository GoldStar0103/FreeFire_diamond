/**
 * Drizzle implementation of the engine's `RocketPassCatalogStore` port.
 *
 * `item_catalog.display_name` doesn't exist anymore (moved to
 * `catalog_items.display_name` 2026-12-31) — this resolves/creates the
 * canonical item via `resolveCatalogItemId` instead, same as
 * `sixoff-catalog-store.ts`.
 *
 * `regionRequired` is written as `item.kind === 'gift'` — RocketPass's own
 * `gift`-kind items (crate/token/pass) need a region, its memberships don't,
 * same rule `item-ordering.ts` hardcoded before `regionRequired` existed as
 * its own column (see schema's doc comment on why it's now explicit).
 */

import type { RocketPassCatalogStore, SyncedCatalogItem } from '@levelup/engine';
import type { Database } from '../index.js';
import { resolveCatalogItemId } from '../resolve-catalog-item.js';
import { itemCatalog, itemStock } from '../schema.js';

export class DrizzleRocketPassCatalogStore implements RocketPassCatalogStore {
  constructor(private readonly db: Database) {}

  async upsertCatalog(items: SyncedCatalogItem[], syncedAt: Date): Promise<void> {
    await this.db.transaction(async (tx) => {
      for (const item of items) {
        const catalogItemId = await resolveCatalogItemId(tx, 'rocketpass', item.sku);
        const [row] = await tx
          .insert(itemCatalog)
          .values({
            sku: item.sku,
            vendor: 'rocketpass',
            catalogItemId,
            vendorItemName: item.name,
            kind: item.kind,
            vendorCostAmount: item.priceArs.toFixed(2),
            vendorCostCurrency: 'ARS',
            maxQuantity: item.maxQuantity,
            vendorAvailable: item.available,
            regionRequired: item.kind === 'gift',
            lastSyncedAt: syncedAt,
          })
          .onConflictDoUpdate({
            target: itemCatalog.sku,
            set: {
              vendorItemName: item.name,
              kind: item.kind,
              vendorCostAmount: item.priceArs.toFixed(2),
              vendorCostCurrency: 'ARS',
              maxQuantity: item.maxQuantity,
              vendorAvailable: item.available,
              regionRequired: item.kind === 'gift',
              lastSyncedAt: syncedAt,
              updatedAt: syncedAt,
            },
          })
          .returning({ id: itemCatalog.id });
        if (!row) continue;

        if (item.stockByRegion) {
          for (const [region, quantity] of Object.entries(item.stockByRegion)) {
            await tx
              .insert(itemStock)
              .values({ itemCatalogId: row.id, region, quantity, updatedAt: syncedAt })
              .onConflictDoUpdate({
                target: [itemStock.itemCatalogId, itemStock.region],
                set: { quantity, updatedAt: syncedAt },
              });
          }
        }
      }
    });
  }
}
