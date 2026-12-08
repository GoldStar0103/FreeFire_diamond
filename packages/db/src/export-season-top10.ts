/**
 * One-off, READ-ONLY: a closed season's top 10 by seasonal diamonds, with
 * each player's account + latest known contact details, for Jose to ship
 * their reward manually — his own request (2026-12-08). Prints to stdout
 * only; writes nothing, persists nothing beyond this one run's terminal
 * output.
 *
 * "Account details" = the Free Fire ID/nickname/server from the player's
 * most recent order (their linked `player_profiles.player_id` can be stale
 * if they've since played under a different in-game session; the latest
 * order is what was actually validated against Garena at purchase time).
 * "Contact information" = that same latest order's `contact_whatsapp`/
 * `contact_email` — there is no separate phone-number field anywhere in this
 * schema; checkout only ever collects WhatsApp + email.
 *
 *   DATABASE_URL=... pnpm --filter @levelup/db exec tsx src/export-season-top10.ts <seasonNumber>
 */

import { and, desc, eq } from 'drizzle-orm';
import { createDb } from './index.js';
import { orders, playerProfiles, seasonPlayerStats, seasons } from './schema.js';

const DATABASE_URL = process.env.DATABASE_URL;
if (!DATABASE_URL) throw new Error('DATABASE_URL is not set');

const seasonNumber = Number(process.argv[2]);
if (!Number.isInteger(seasonNumber) || seasonNumber <= 0) {
  throw new Error('Usage: tsx src/export-season-top10.ts <seasonNumber>');
}

const { db, client } = createDb(DATABASE_URL);

async function run() {
  const [season] = await db
    .select({ id: seasons.id, seasonNumber: seasons.seasonNumber, status: seasons.status })
    .from(seasons)
    .where(eq(seasons.seasonNumber, seasonNumber))
    .limit(1);
  if (!season) throw new Error(`No season numbered ${seasonNumber} found`);

  const top10 = await db
    .select({
      playerProfileId: seasonPlayerStats.playerProfileId,
      seasonalDiamonds: seasonPlayerStats.seasonalDiamonds,
      linkedPlayerId: playerProfiles.playerId,
      displayName: playerProfiles.displayName,
      accountEmail: playerProfiles.email,
    })
    .from(seasonPlayerStats)
    .innerJoin(playerProfiles, eq(playerProfiles.id, seasonPlayerStats.playerProfileId))
    .where(eq(seasonPlayerStats.seasonId, season.id))
    .orderBy(desc(seasonPlayerStats.seasonalDiamonds))
    .limit(10);

  console.log(`Season ${season.seasonNumber} (${season.status}) — top ${top10.length}\n`);

  for (let i = 0; i < top10.length; i++) {
    const row = top10[i]!;
    const [lastOrder] = await db
      .select({
        playerId: orders.playerId,
        playerNickname: orders.playerNickname,
        serverId: orders.serverId,
        contactWhatsapp: orders.contactWhatsapp,
        contactEmail: orders.contactEmail,
        createdAt: orders.createdAt,
      })
      .from(orders)
      .where(and(eq(orders.playerProfileId, row.playerProfileId)))
      .orderBy(desc(orders.createdAt))
      .limit(1);

    console.log(`#${i + 1} — ${row.displayName ?? '(sin nombre)'}  ·  ${row.seasonalDiamonds} 💎 esta temporada`);
    console.log(`    Mi LevelUp: ${row.accountEmail}`);
    console.log(`    ID Free Fire (perfil): ${row.linkedPlayerId}`);
    if (lastOrder) {
      console.log(`    ID Free Fire (última compra): ${lastOrder.playerId}${lastOrder.playerNickname ? `  (${lastOrder.playerNickname})` : ''}`);
      if (lastOrder.serverId) console.log(`    Servidor: ${lastOrder.serverId}`);
      console.log(`    WhatsApp: ${lastOrder.contactWhatsapp ?? '(no registrado)'}`);
      console.log(`    Correo de contacto: ${lastOrder.contactEmail ?? '(no registrado)'}`);
    } else {
      console.log('    (sin órdenes registradas — solo cuenta Mi LevelUp)');
    }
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
