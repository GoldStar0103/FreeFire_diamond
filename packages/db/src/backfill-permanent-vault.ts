/**
 * One-off backfill: upgrade a season's already-legitimate Vault unlocks to
 * PERMANENT access (status 'permanent', no expiry) — Jose's loyalty-reward
 * change (2026-12). Needed once: this season's unlockers were granted under
 * the old season-scoped rule before the permanent-access feature shipped.
 * New unlocks never need this — `level-pass-store.ts`/`lp-override-store.ts`
 * grant 'permanent' directly from here on.
 *
 * Safe to re-run: a row already 'permanent' is left alone (excluded from the
 * candidate list entirely). A row whose unlock was legitimately undone since
 * — the order that earned it was refunded, or an admin LP override revoked
 * the checkpoint, both of which leave the matching
 * level_pass_checkpoint_events row 'reversed' — is deliberately SKIPPED, not
 * upgraded. Only an unlock that is still good gets made permanent; a status
 * of 'expired' by itself does not tell the two cases apart (season-close
 * also sets it), which is why this checks the checkpoint event, not just
 * the entitlement row.
 *
 *   DATABASE_URL=... pnpm --filter @levelup/db exec tsx src/backfill-permanent-vault.ts <seasonNumber>
 */

import { and, desc, eq, ne } from 'drizzle-orm';
import { createDb } from './index.js';
import { levelPassCheckpointEvents, seasons, vaultEntitlements } from './schema.js';

const DATABASE_URL = process.env.DATABASE_URL;
if (!DATABASE_URL) throw new Error('DATABASE_URL is not set');

const seasonNumber = Number(process.argv[2]);
if (!Number.isInteger(seasonNumber) || seasonNumber <= 0) {
  throw new Error('Usage: tsx src/backfill-permanent-vault.ts <seasonNumber>');
}

const { db, client } = createDb(DATABASE_URL);

async function run() {
  const [season] = await db
    .select({ id: seasons.id, seasonNumber: seasons.seasonNumber })
    .from(seasons)
    .where(eq(seasons.seasonNumber, seasonNumber))
    .limit(1);
  if (!season) throw new Error(`No season numbered ${seasonNumber} found`);

  const candidates = await db
    .select({
      id: vaultEntitlements.id,
      playerProfileId: vaultEntitlements.playerProfileId,
      status: vaultEntitlements.status,
    })
    .from(vaultEntitlements)
    .where(and(eq(vaultEntitlements.seasonId, season.id), ne(vaultEntitlements.status, 'permanent')));

  console.log(`Season ${seasonNumber}: ${candidates.length} non-permanent Vault entitlement(s) found.\n`);

  let upgraded = 0;
  let skipped = 0;
  for (const row of candidates) {
    const [topCheckpoint] = await db
      .select({ checkpointLp: levelPassCheckpointEvents.checkpointLp, status: levelPassCheckpointEvents.status })
      .from(levelPassCheckpointEvents)
      .where(
        and(
          eq(levelPassCheckpointEvents.seasonId, season.id),
          eq(levelPassCheckpointEvents.playerProfileId, row.playerProfileId),
        ),
      )
      .orderBy(desc(levelPassCheckpointEvents.checkpointLp))
      .limit(1);

    if (topCheckpoint?.status === 'reversed') {
      skipped++;
      console.log(
        `  SKIP  ${row.playerProfileId} — top checkpoint (${topCheckpoint.checkpointLp} LP) was reversed; unlock no longer legitimate`,
      );
      continue;
    }

    await db
      .update(vaultEntitlements)
      .set({ status: 'permanent', expiresAt: null })
      .where(eq(vaultEntitlements.id, row.id));
    upgraded++;
    console.log(`  OK    ${row.playerProfileId} — upgraded to permanent (was '${row.status}')`);
  }

  console.log(`\n${upgraded} upgraded to permanent, ${skipped} skipped (revoked unlock).`);
}

run()
  .then(() => client.end())
  .catch(async (err) => {
    console.error('\nBackfill failed:', err);
    await client.end();
    process.exitCode = 1;
  });
