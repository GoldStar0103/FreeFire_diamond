/**
 * One-off: split the Level Pass's old combined checkpoint (diamonds + Vault
 * on the same final tier) into a plain diamonds checkpoint plus a new,
 * harder, Vault-only checkpoint — Jose's 5-checkpoint request (2026-12).
 *
 * Vault-unlock is not a separate flag anywhere in this config — it is
 * whichever checkpoint sorts last by LP (see `decideLevelPassOutcome` in
 * packages/engine/src/level-pass.ts). So adding one more checkpoint above
 * today's final one is the entire change: every existing checkpoint
 * (including today's diamonds+Vault tier) is carried over byte-for-byte,
 * untouched, and the new tier becomes the one that grants the Vault from
 * here on. `rewardDiamonds: 0` + an empty recipe is what marks a "Vault
 * only" checkpoint — see level-pass-settings.ts's own validator for that.
 *
 * Reads and writes through the same adapter functions the admin settings
 * page itself uses (getLevelPassCheckpoints / reviewLevelPassCheckpoints /
 * saveLevelPassCheckpoints) — this is not a raw SQL edit, it is the exact
 * save path a human clicking through /temporadas would take, just scripted
 * because the new tier's LP threshold was confirmed over chat, not through
 * the form.
 *
 *   DATABASE_URL=... pnpm --filter @levelup/db exec tsx src/add-vault-checkpoint.ts <newCheckpointLp>
 */

import { createDb } from './index.js';
import {
  getLevelPassCheckpoints,
  reviewLevelPassCheckpoints,
  saveLevelPassCheckpoints,
  type LevelPassCheckpointDraft,
} from './adapters/level-pass-settings.js';

const DATABASE_URL = process.env.DATABASE_URL;
if (!DATABASE_URL) throw new Error('DATABASE_URL is not set');

const newLp = Number(process.argv[2]);
if (!Number.isInteger(newLp) || newLp <= 0) {
  throw new Error('Usage: tsx src/add-vault-checkpoint.ts <newCheckpointLp>');
}

const { db, client } = createDb(DATABASE_URL);

async function run() {
  const current = await getLevelPassCheckpoints(db);
  console.log('Current checkpoints:', JSON.stringify(current, null, 2));

  if (current.some((cp) => cp.lp === newLp)) {
    throw new Error(`A checkpoint already exists at ${newLp} LP — aborting, nothing changed.`);
  }

  const draft: LevelPassCheckpointDraft[] = [
    ...current.map((cp) => ({
      lp: cp.lp,
      rewardDiamonds: cp.rewardDiamonds,
      costCents: cp.costCents,
      recipe: cp.recipe.map((r) => r.diamondsBase),
    })),
    { lp: newLp, rewardDiamonds: 0, costCents: 0, recipe: [] },
  ];

  const { checkpoints, issues } = reviewLevelPassCheckpoints(draft);
  if (!checkpoints) {
    console.error('Validation failed:', issues);
    throw new Error('Refusing to save an invalid checkpoint ladder.');
  }

  await saveLevelPassCheckpoints(db, checkpoints);

  const after = await getLevelPassCheckpoints(db);
  console.log('\nNew checkpoints:', JSON.stringify(after, null, 2));
}

run()
  .then(() => client.end())
  .catch(async (err) => {
    console.error('\nFailed:', err);
    await client.end();
    process.exitCode = 1;
  });
