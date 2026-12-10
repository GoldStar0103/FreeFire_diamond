/**
 * One-off, READ-ONLY: dumps every campaign's current `flyer_asset_url`, to
 * check what is actually stored after Jose reports a re-uploaded flyer "not
 * updating" on the storefront (2026-12-10) — this proves or rules out a
 * save-side problem before chasing a caching theory. Prints to stdout only.
 *
 *   DATABASE_URL=... pnpm --filter @levelup/db exec tsx src/debug-campaign-flyers.ts
 */

import { asc } from 'drizzle-orm';
import { createDb } from './index.js';
import { campaigns } from './schema.js';

const DATABASE_URL = process.env.DATABASE_URL;
if (!DATABASE_URL) throw new Error('DATABASE_URL is not set');

const { db, client } = createDb(DATABASE_URL);

async function run() {
  const rows = await db
    .select({
      key: campaigns.key,
      name: campaigns.name,
      flyerAssetUrl: campaigns.flyerAssetUrl,
      active: campaigns.active,
    })
    .from(campaigns)
    .orderBy(asc(campaigns.sortOrder));

  for (const r of rows) {
    console.log(`${r.key}  (${r.active ? 'active' : 'inactive'}) — ${r.name}`);
    console.log(`    flyer_asset_url = ${r.flyerAssetUrl ?? '(none — falls back to static art)'}`);
    console.log('');
  }
}

run()
  .then(() => client.end())
  .catch(async (err) => {
    console.error('\nFailed:', err);
    await client.end();
    process.exitCode = 1;
  });
