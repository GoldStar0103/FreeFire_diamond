/**
 * One-off backfill: collapse the 12 existing `item_catalog` rows (6
 * RocketPass + 6 SixoFF) into 6 canonical `catalog_items` rows, per Jose's
 * 2026-12-31 clarification — SixoFF is a backup fulfillment source for the
 * *same* 6 products, not a second set of items to sell. `displayName` and
 * `priceMxnCents` are taken from whichever vendor row is already active for
 * that item today (preserving exactly what customers currently see/pay —
 * this backfill relabels nothing), except `weekly_basic`, where RocketPass's
 * stored price ($10, inactive) was stale: Jose's own 2026-12-30 price list
 * confirms $20, matching SixoFF's already-active row, so that one wins on
 * its merits rather than by the general "active vendor wins" rule.
 *
 * MUST run after the 0029 migration (adds `catalog_items` +
 * `item_catalog.catalog_item_id`, nullable) and BEFORE the 0030 migration
 * (drops `item_catalog.display_name`/`price_mxn_cents`/`active`, makes
 * `catalog_item_id` NOT NULL) — this reads the old columns via raw SQL
 * specifically so it still works in that window even though `schema.ts` (and
 * this file, committed alongside it) already reflects the *post*-0030 shape.
 *
 * Safe to re-run: upserts `catalog_items` by `canonical_key`, and only
 * updates an `item_catalog` row's `catalog_item_id` when it's changed.
 *
 *   DATABASE_URL=... pnpm --filter @levelup/db exec tsx src/backfill-catalog-items.ts
 */

import { eq, sql } from 'drizzle-orm';
import { createDb } from './index.js';
import { catalogItems, itemCatalog } from './schema.js';

const DATABASE_URL = process.env.DATABASE_URL;
if (!DATABASE_URL) throw new Error('DATABASE_URL is not set');

const { db, client } = createDb(DATABASE_URL);

type Mapping = {
  canonicalKey: string;
  rocketpassSku: string;
  sixoffSku: string;
  activeVendor: 'rocketpass' | 'sixoff';
  /** Only set when the general "active vendor wins" rule shouldn't apply — see module doc comment. */
  priceOverrideMxnCents?: number;
};

const MAPPINGS: Mapping[] = [
  { canonicalKey: 'pase_booyah', rocketpassSku: 'pass', sixoffSku: '76828', activeVendor: 'rocketpass' },
  { canonicalKey: 'evo_crate', rocketpassSku: 'crate', sixoffSku: '8816', activeVendor: 'sixoff' },
  { canonicalKey: 'evo_token', rocketpassSku: 'token', sixoffSku: '17729', activeVendor: 'sixoff' },
  {
    canonicalKey: 'weekly_basic',
    rocketpassSku: 'weekly_basic',
    sixoffSku: '4065',
    activeVendor: 'sixoff',
    priceOverrideMxnCents: 2000,
  },
  { canonicalKey: 'weekly', rocketpassSku: 'weekly', sixoffSku: '8509', activeVendor: 'rocketpass' },
  { canonicalKey: 'monthly', rocketpassSku: 'monthly', sixoffSku: '3752', activeVendor: 'rocketpass' },
];

interface OldItemCatalogRow {
  [key: string]: unknown;
  id: string;
  sku: string;
  vendor: string;
  display_name: string;
  price_mxn_cents: number | null;
  kind: string;
  catalog_item_id: string | null;
}

async function loadOldRow(sku: string): Promise<OldItemCatalogRow | undefined> {
  const rows = await db.execute<OldItemCatalogRow>(
    sql`SELECT id, sku, vendor, display_name, price_mxn_cents, kind, catalog_item_id FROM item_catalog WHERE sku = ${sku} LIMIT 1`,
  );
  return rows[0];
}

async function run() {
  for (const m of MAPPINGS) {
    const rpRow = await loadOldRow(m.rocketpassSku);
    const sixoffRow = await loadOldRow(m.sixoffSku);
    if (!rpRow || !sixoffRow) {
      console.log(`SKIP ${m.canonicalKey} — missing a vendor row (rp=${!!rpRow} sixoff=${!!sixoffRow})`);
      continue;
    }

    const activeRow = m.activeVendor === 'rocketpass' ? rpRow : sixoffRow;
    const displayName = activeRow.display_name;
    const priceMxnCents = m.priceOverrideMxnCents ?? activeRow.price_mxn_cents ?? null;

    const [existing] = await db
      .select()
      .from(catalogItems)
      .where(eq(catalogItems.canonicalKey, m.canonicalKey))
      .limit(1);

    const catalogItemId = existing
      ? existing.id
      : (
          await db
            .insert(catalogItems)
            .values({
              canonicalKey: m.canonicalKey,
              displayName,
              kind: activeRow.kind as 'gift' | 'membership',
              priceMxnCents,
              active: true,
              activeVendor: m.activeVendor,
            })
            .returning({ id: catalogItems.id })
        )[0]!.id;

    console.log(
      `${existing ? 'EXISTS' : 'CREATED'} catalog_items.${m.canonicalKey} -> "${displayName}" price=${priceMxnCents} activeVendor=${m.activeVendor}`,
    );

    for (const row of [rpRow, sixoffRow]) {
      if (row.catalog_item_id === catalogItemId) continue;
      await db.update(itemCatalog).set({ catalogItemId }).where(eq(itemCatalog.id, row.id));
      console.log(`  linked item_catalog.sku=${row.sku} (${row.vendor}) -> ${m.canonicalKey}`);
    }
  }

  const unlinked = await db.execute<{ [key: string]: unknown; sku: string }>(
    sql`SELECT sku FROM item_catalog WHERE catalog_item_id IS NULL`,
  );
  console.log(
    `\n${unlinked.length} item_catalog row(s) still unlinked: ${unlinked.map((r) => r.sku).join(', ') || 'none'}`,
  );
}

run()
  .then(() => client.end())
  .catch(async (err) => {
    console.error('\nBackfill failed:', err);
    await client.end();
    process.exitCode = 1;
  });
