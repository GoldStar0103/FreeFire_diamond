import { eq } from 'drizzle-orm';
import type { Database } from './index.js';
import { findCanonicalMapping } from './canonical-items.js';
import { catalogItems } from './schema.js';

type Tx = Parameters<Parameters<Database['transaction']>[0]>[0];

/**
 * Finds (or, the first time this canonical item is ever seen, creates) the
 * `catalog_items` row a vendor-synced SKU belongs to — used by both
 * `sixoff-catalog-store.ts` and `rocketpass-catalog-store.ts` so a fresh
 * environment can bootstrap `catalog_items` from a sync alone, without
 * depending on the one-off `backfill-catalog-items.ts` script having run.
 * Throws on a SKU with no entry in `CANONICAL_ITEMS` — a vendor catalog
 * change or a real bug, never something to silently paper over with a new
 * ad hoc canonical item.
 */
export async function resolveCatalogItemId(tx: Tx, vendor: 'rocketpass' | 'sixoff', sku: string): Promise<string> {
  const mapping = findCanonicalMapping(vendor, sku);
  if (!mapping) {
    throw new Error(`No canonical item mapping for ${vendor} sku "${sku}" — add it to CANONICAL_ITEMS first`);
  }

  const [existing] = await tx
    .select({ id: catalogItems.id })
    .from(catalogItems)
    .where(eq(catalogItems.canonicalKey, mapping.canonicalKey))
    .limit(1);
  if (existing) return existing.id;

  const [created] = await tx
    .insert(catalogItems)
    .values({
      canonicalKey: mapping.canonicalKey,
      displayName: mapping.displayName,
      kind: mapping.kind,
      priceMxnCents: null,
      active: true,
      activeVendor: 'rocketpass',
    })
    .onConflictDoNothing({ target: catalogItems.canonicalKey })
    .returning({ id: catalogItems.id });
  if (created) return created.id;

  // Lost a race with a concurrent sync creating the same canonical item — re-read it.
  const [row] = await tx
    .select({ id: catalogItems.id })
    .from(catalogItems)
    .where(eq(catalogItems.canonicalKey, mapping.canonicalKey))
    .limit(1);
  if (!row) throw new Error(`Failed to resolve or create catalog_items row for "${mapping.canonicalKey}"`);
  return row.id;
}
