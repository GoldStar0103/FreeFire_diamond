/**
 * Drizzle implementation of the engine's `RocketPassCatalogStore` port.
 *
 * `displayName` is never written here on an update — it is Jose's own
 * marketing name (admin-editable in the panel), kept deliberately separate
 * from `vendorItemName` so a sync can never overwrite what he called a SKU.
 * It is only ever set once, from `vendorItemName`, the first time a SKU is
 * seen.
 *
 * `regionRequired` is written as `item.kind === 'gift'` — RocketPass's own
 * `gift`-kind items (crate/token/pass) need a region, its memberships don't,
 * same rule `item-ordering.ts` hardcoded before `regionRequired` existed as
 * its own column (see schema's doc comment on why it's now explicit).
 */

import type { RocketPassCatalogStore, SyncedCatalogItem } from '@levelup/engine';
import type { Database } from '../index.js';
import { itemCatalog, itemStock } from '../schema.js';

export class DrizzleRocketPassCatalogStore implements RocketPassCatalogStore {
  constructor(private readonly db: Database) {}

  async upsertCatalog(items: SyncedCatalogItem[], syncedAt: Date): Promise<void> {
    await this.db.transaction(async (tx) => {
      for (const item of items) {
        const [row] = await tx
          .insert(itemCatalog)
          .values({
            sku: item.sku,
            vendor: 'rocketpass',
            displayName: item.name,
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
