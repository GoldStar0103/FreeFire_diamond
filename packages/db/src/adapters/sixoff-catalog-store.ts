/**
 * Drizzle implementation of the engine's `SixoffCatalogStore` port.
 *
 * `item_catalog.display_name` doesn't exist anymore (moved to
 * `catalog_items.display_name` 2026-12-31) — this resolves/creates the
 * canonical item via `resolveCatalogItemId` instead, same as
 * `rocketpass-catalog-store.ts`.
 *
 * `regionRequired` is always `false` — SixoFF auto-resolves the player's
 * region server-side, confirmed live 2026-12-30 (see the "SixoFF — second
 * vendor for the item shop" plan). No `item_stock` rows are ever written for
 * a SixoFF item — it reports no per-region stock, unlike RocketPass.
 */

import type { SixoffCatalogStore, SyncedSixoffItem } from '@levelup/engine';
import type { Database } from '../index.js';
import { resolveCatalogItemId } from '../resolve-catalog-item.js';
import { itemCatalog } from '../schema.js';

export class DrizzleSixoffCatalogStore implements SixoffCatalogStore {
  constructor(private readonly db: Database) {}

  async upsertCatalog(items: SyncedSixoffItem[], syncedAt: Date): Promise<void> {
    await this.db.transaction(async (tx) => {
      for (const item of items) {
        const catalogItemId = await resolveCatalogItemId(tx, 'sixoff', item.sku);
        await tx
          .insert(itemCatalog)
          .values({
            sku: item.sku,
            vendor: 'sixoff',
            catalogItemId,
            vendorItemName: item.name,
            kind: item.kind,
            vendorCostAmount: item.priceUsd.toFixed(4),
            vendorCostCurrency: 'USD',
            maxQuantity: item.maxQuantity,
            vendorAvailable: item.available,
            regionRequired: false,
            lastSyncedAt: syncedAt,
          })
          .onConflictDoUpdate({
            target: itemCatalog.sku,
            set: {
              vendorItemName: item.name,
              kind: item.kind,
              vendorCostAmount: item.priceUsd.toFixed(4),
              vendorCostCurrency: 'USD',
              maxQuantity: item.maxQuantity,
              vendorAvailable: item.available,
              regionRequired: false,
              lastSyncedAt: syncedAt,
              updatedAt: syncedAt,
            },
          });
      }
    });
  }
}
