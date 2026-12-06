/**
 * `LevelPassStore`/`LevelPassSweepStore` against real Postgres.
 *
 * `findUnprocessedOrders` deliberately issues one small query per candidate
 * order (items, then the paid payment) rather than one large aggregate join.
 * This runs in a background sweep over a bounded batch, not a request path —
 * correctness and readability win over a cleverer join here.
 */

import { and, desc, eq, gte, inArray, isNull, ne, or, sql } from 'drizzle-orm';
import {
  defaultOrderNumber,
  GIVEAWAY_PRIZE_COMBO_KEY,
  LEVEL_PASS_REWARD_COMBO_KEY,
  ticketsForLp,
} from '@levelup/engine';
import type {
  GrantableRewardOrder,
  LevelPassCheckpointConfig,
  LevelPassCurrentState,
  LevelPassDecision,
  LevelPassOrderFinancials,
  LevelPassSweepStore,
  PendingCheckpointReward,
  ResolvedRewardCatalogEntry,
  ResolvedRewardItem,
  RewardFulfillmentStore,
} from '@levelup/engine';
import { parseUsd } from '@levelup/provider';
import type { Database } from '../index.js';
import {
  badgeDefinitions,
  badgeOwnerships,
  financialLedgerEntries,
  itemOrderDetails,
  levelPassCheckpointEvents,
  levelPassLpTransactions,
  notifications,
  orderItems,
  orders,
  payments,
  playerProfiles,
  seasonPlayerStats,
  seasons,
  ticketTransactions,
  vaultEntitlements,
  baseProducts,
} from '../schema.js';
import { estimateFeeCents } from './accounting-queries.js';
import { getFxRate } from './payment-settings.js';
import { getLevelPassCheckpoints } from './level-pass-settings.js';
import { toNumericString } from './mapping.js';

export class DrizzleLevelPassStore implements LevelPassSweepStore, RewardFulfillmentStore {
  constructor(private readonly db: Database) {}

  async findActiveSeason(): Promise<{ id: string; endsAt: Date } | null> {
    const [row] = await this.db
      .select({ id: seasons.id, endsAt: seasons.endsAt })
      .from(seasons)
      .where(eq(seasons.status, 'active'))
      .orderBy(desc(seasons.seasonNumber))
      .limit(1);
    return row ?? null;
  }

  async getPlayerState(
    seasonId: string,
    playerId: string,
    buyerProfileId?: string | null,
  ): Promise<LevelPassCurrentState | null> {
    let profile: { id: string } | undefined;
    if (buyerProfileId) {
      const [byBuyer] = await this.db
        .select({ id: playerProfiles.id })
        .from(playerProfiles)
        .where(eq(playerProfiles.id, buyerProfileId))
        .limit(1);
      profile = byBuyer;
    }
    if (!profile) {
      const [byLinked] = await this.db
        .select({ id: playerProfiles.id })
        .from(playerProfiles)
        .where(eq(playerProfiles.playerId, playerId))
        .limit(1);
      profile = byLinked;
    }
    if (!profile) return null;

    const [stats] = await this.db
      .select({ lp: seasonPlayerStats.lp })
      .from(seasonPlayerStats)
      .where(
        and(eq(seasonPlayerStats.seasonId, seasonId), eq(seasonPlayerStats.playerProfileId, profile.id)),
      )
      .limit(1);

    const reachedRows = await this.db
      .select({ checkpointLp: levelPassCheckpointEvents.checkpointLp })
      .from(levelPassCheckpointEvents)
      .where(
        and(
          eq(levelPassCheckpointEvents.seasonId, seasonId),
          eq(levelPassCheckpointEvents.playerProfileId, profile.id),
        ),
      );

    return {
      seasonId,
      playerProfileId: profile.id,
      currentLp: stats?.lp ?? 0,
      reachedCheckpoints: reachedRows.map((r) => r.checkpointLp),
    };
  }

  getCheckpointConfig(): Promise<LevelPassCheckpointConfig[]> {
    return getLevelPassCheckpoints(this.db);
  }

  async hasProcessedOrder(orderId: string): Promise<boolean> {
    const [row] = await this.db
      .select({ id: levelPassLpTransactions.id })
      .from(levelPassLpTransactions)
      .where(eq(levelPassLpTransactions.orderId, orderId))
      .limit(1);
    return row !== undefined;
  }

  async applyDecision(
    seasonId: string,
    playerProfileId: string,
    order: LevelPassOrderFinancials,
    decision: LevelPassDecision,
  ): Promise<void> {
    await this.db.transaction(async (tx) => {
      const [linked] = await tx
        .select({ playerId: playerProfiles.playerId })
        .from(playerProfiles)
        .where(eq(playerProfiles.id, playerProfileId))
        .limit(1);
      // Season ranking is the one linked ID. Level Pass LP still always
      // accrues — secondaries spend more, they just do not climb the board.
      const rankingDiamonds = linked?.playerId === order.playerId ? order.diamonds : 0;

      // The real idempotency guard: if another process already recorded this
      // order between this call's own `hasProcessedOrder` check and now, the
      // unique index refuses the insert and we stop here rather than
      // double-applying every counter below.
      const inserted = await tx
        .insert(levelPassLpTransactions)
        .values({
          orderId: order.orderId,
          seasonId,
          playerProfileId,
          saleAmountCents: order.saleAmountCents,
          productCostCents: order.productCostCents,
          paymentFeeCents: order.paymentFeeCents,
          estimatedProfitCents: decision.estimatedProfitCents,
          calculatedLp: decision.calculatedLp,
          awardedLp: decision.awardedLp,
          // Recorded, not recomputed later: a reversal has to subtract exactly
          // what went in, and the linked ID behind `rankingDiamonds` can change.
          diamonds: order.diamonds,
          rankingDiamonds,
          overriddenByAdminId: order.manualLpOverride?.adminId ?? null,
          overrideReason: order.manualLpOverride?.reason ?? null,
        })
        .onConflictDoNothing({ target: levelPassLpTransactions.orderId })
        .returning({ id: levelPassLpTransactions.id });
      if (inserted.length === 0) return;

      await tx
        .insert(seasonPlayerStats)
        .values({
          seasonId,
          playerProfileId,
          lp: decision.awardedLp,
          seasonalDiamonds: rankingDiamonds,
        })
        .onConflictDoUpdate({
          target: [seasonPlayerStats.seasonId, seasonPlayerStats.playerProfileId],
          set: {
            lp: sql`${seasonPlayerStats.lp} + ${decision.awardedLp}`,
            seasonalDiamonds: sql`${seasonPlayerStats.seasonalDiamonds} + ${rankingDiamonds}`,
            updatedAt: sql`now()`,
          },
        });

      // Golden Tickets: same amount of care as LP above — computed from the
      // awarded LP (not re-derived later), one 'purchase' row per order via
      // the same onConflictDoNothing-on-orderId idempotency guard, balance
      // updated in the same statement as the lifetime counters so the
      // `resultingBalance` recorded below is never stale.
      const ticketsAwarded = ticketsForLp(decision.awardedLp);
      const [profileAfter] = await tx
        .update(playerProfiles)
        .set({
          lifetimeDiamondsPurchased: sql`${playerProfiles.lifetimeDiamondsPurchased} + ${order.diamonds}`,
          lifetimeRechargeCount: sql`${playerProfiles.lifetimeRechargeCount} + 1`,
          ticketBalance: sql`${playerProfiles.ticketBalance} + ${ticketsAwarded}`,
          updatedAt: sql`now()`,
        })
        .where(eq(playerProfiles.id, playerProfileId))
        .returning({ ticketBalance: playerProfiles.ticketBalance });

      await tx
        .insert(ticketTransactions)
        .values({
          playerProfileId,
          type: 'purchase',
          amount: ticketsAwarded,
          resultingBalance: profileAfter!.ticketBalance,
          orderId: order.orderId,
        })
        .onConflictDoNothing({ target: [ticketTransactions.orderId, ticketTransactions.type] });

      // Bell notifications for the delivery that just happened — guarded by
      // the same `inserted.length === 0` early-return above, so a retried or
      // duplicate sweep pass never notifies twice for one order.
      const [deliveredOrder] = await tx
        .select({ orderNumber: orders.orderNumber })
        .from(orders)
        .where(eq(orders.id, order.orderId))
        .limit(1);
      if (deliveredOrder) {
        await tx
          .insert(notifications)
          .values({
            playerProfileId,
            type: 'order_delivered',
            title: '¡Tus diamantes ya llegaron!',
            message: `Tu pedido ${deliveredOrder.orderNumber} fue entregado.`,
            targetUrl: `/pedido/${deliveredOrder.orderNumber}?id=${encodeURIComponent(order.playerId)}`,
            orderId: order.orderId,
          })
          .onConflictDoNothing({ target: [notifications.orderId, notifications.type] });
        if (ticketsAwarded > 0) {
          await tx
            .insert(notifications)
            .values({
              playerProfileId,
              type: 'tickets_earned',
              title: `¡Ganaste ${ticketsAwarded} Golden Tickets!`,
              message: `Por tu pedido ${deliveredOrder.orderNumber}. Úsalos en los sorteos.`,
              targetUrl: `/pedido/${deliveredOrder.orderNumber}?id=${encodeURIComponent(order.playerId)}`,
              orderId: order.orderId,
            })
            .onConflictDoNothing({ target: [notifications.orderId, notifications.type] });
        }
      }

      for (const grant of decision.newlyCrossedCheckpoints) {
        // Status stays 'pending' here — this records that the checkpoint was
        // reached, not that the reward diamonds were delivered. The financial
        // ledger entry belongs to that later fulfilment step (not built yet),
        // matching the spec's own wording: the expense is recorded "when a
        // reward is actually granted", not when it is merely earned.
        //
        // A `rewardDiamonds === 0` checkpoint ("Vault only", added 2026-12)
        // is the one exception: there is nothing to deliver through the
        // reward-order pipeline, so it's granted immediately instead of
        // sitting 'pending' forever — `createPendingRewardOrders` treats an
        // empty recipe as a misconfiguration to alert on, not "nothing
        // owed", so this must never reach that path.
        await tx
          .insert(levelPassCheckpointEvents)
          .values({
            seasonId,
            playerProfileId,
            checkpointLp: grant.checkpointLp,
            rewardDiamonds: grant.rewardDiamonds,
            internalCostCents: grant.costCents,
            status: grant.rewardDiamonds === 0 ? 'granted' : 'pending',
            grantedAt: grant.rewardDiamonds === 0 ? sql`now()` : null,
            source: 'automatic',
            relatedOrderId: order.orderId,
          })
          .onConflictDoNothing({
            target: [
              levelPassCheckpointEvents.seasonId,
              levelPassCheckpointEvents.playerProfileId,
              levelPassCheckpointEvents.checkpointLp,
            ],
          });
      }

      if (decision.vaultUnlocked) {
        // Permanent, not season-scoped — a loyalty reward that survives the
        // season closing (see schema.ts's own comment on why). `seasonId`
        // here just records which season the unlock happened in.
        await tx
          .insert(vaultEntitlements)
          .values({ seasonId, playerProfileId, status: 'permanent', expiresAt: null })
          .onConflictDoNothing({
            target: [vaultEntitlements.seasonId, vaultEntitlements.playerProfileId],
          });

        const [badgeDef] = await tx
          .select({ id: badgeDefinitions.id })
          .from(badgeDefinitions)
          .where(eq(badgeDefinitions.badgeKey, 'level_pass_completed'))
          .limit(1);
        if (badgeDef) {
          await tx
            .insert(badgeOwnerships)
            .values({ playerProfileId, badgeDefinitionId: badgeDef.id, seasonId, source: 'automatic' })
            .onConflictDoNothing();
        } else {
          // Not an error: badge catalogue is admin-managed (see schema.ts),
          // and "level_pass_completed" may simply not be defined yet.
          console.warn(
            '[level-pass] "level_pass_completed" badge definition not found; skipping badge award',
          );
        }
      }
    });
  }

  async findUnprocessedOrders(input: {
    completedAfter: Date;
    limit: number;
  }): Promise<LevelPassOrderFinancials[]> {
    const fxRate = await getFxRate(this.db);

    const candidates = await this.db
      .select({
        orderId: orders.id,
        orderType: orders.orderType,
        playerId: orders.playerId,
        buyerProfileId: orders.playerProfileId,
        priceMxnCents: orders.priceMxnCents,
      })
      .from(orders)
      .leftJoin(levelPassLpTransactions, eq(levelPassLpTransactions.orderId, orders.id))
      .where(
        and(
          eq(orders.status, 'completed'),
          gte(orders.completedAt, input.completedAfter),
          isNull(levelPassLpTransactions.id),
          // Already decided to be un-creditable. Without this the row would be
          // re-examined every sweep for the whole window and, since this query
          // is oldest-first and capped, crowd newer creditable orders out of
          // the batch entirely — see `markNotCreditable`.
          isNull(orders.levelPassSkippedAt),
          // Neither a Level Pass reward nor a giveaway prize is a sale —
          // awarding LP for either would let a free reward generate another,
          // recursive reward. `ne(orders.comboKey, ...)` alone is NOT enough:
          // every RocketPass item order also has `comboKey = null` (see
          // `item-ordering-store.ts`), and SQL's `NULL <> 'x'` evaluates to
          // NULL, which `WHERE` treats as false — so a bare `ne()` here was
          // silently excluding every item order from ever earning LP/Golden
          // Tickets too, the exact same NULL-exclusion bug class
          // `accounting-queries.ts`'s `notASyntheticOrder()` was fixed for
          // (commit 57a081d). This `isNull(...)` branch is what lets a real
          // item order (non-synthetic, comboKey genuinely null) through.
          or(
            isNull(orders.comboKey),
            and(ne(orders.comboKey, LEVEL_PASS_REWARD_COMBO_KEY), ne(orders.comboKey, GIVEAWAY_PRIZE_COMBO_KEY)),
          ),
          // Item (RocketPass) orders earn LP/Golden Tickets the same way
          // diamond orders do — Jose confirmed this explicitly (2026-11-14):
          // the profit on the order converts to LP exactly like a top-up's
          // does, and Golden Tickets are the same `ticketsForLp` rounding for
          // both. No `orderType` filter here on purpose.
        ),
      )
      .orderBy(orders.completedAt)
      .limit(input.limit);

    if (candidates.length === 0) return [];
    const orderIds = candidates.map((c) => c.orderId);
    const diamondOrderIds = candidates.filter((c) => c.orderType === 'diamonds').map((c) => c.orderId);
    const itemOrderIds = candidates.filter((c) => c.orderType === 'item').map((c) => c.orderId);

    const itemRows = diamondOrderIds.length
      ? await this.db
          .select({
            orderId: orderItems.orderId,
            costUsd: orderItems.costUsd,
            diamondsBase: orderItems.diamondsBase,
            status: orderItems.status,
          })
          .from(orderItems)
          .where(inArray(orderItems.orderId, diamondOrderIds))
      : [];

    const costUsdByOrder = new Map<string, number>();
    const diamondsByOrder = new Map<string, number>();
    for (const item of itemRows) {
      if (item.costUsd != null) {
        costUsdByOrder.set(item.orderId, (costUsdByOrder.get(item.orderId) ?? 0) + Number(item.costUsd));
      }
      if (item.status === 'succeeded') {
        diamondsByOrder.set(item.orderId, (diamondsByOrder.get(item.orderId) ?? 0) + item.diamondsBase);
      }
    }

    // RocketPass cost is already frozen in MXN cents (no fxRate conversion
    // needed, unlike the diamond path's costUsd) — see
    // `item_order_details.unit_cost_cents_snapshot`.
    const itemCostCentsByOrder = new Map<string, number>();
    if (itemOrderIds.length) {
      const details = await this.db
        .select({
          orderId: itemOrderDetails.orderId,
          unitCostCentsSnapshot: itemOrderDetails.unitCostCentsSnapshot,
          quantity: itemOrderDetails.quantity,
        })
        .from(itemOrderDetails)
        .where(inArray(itemOrderDetails.orderId, itemOrderIds));
      for (const d of details) {
        itemCostCentsByOrder.set(d.orderId, d.unitCostCentsSnapshot * d.quantity);
      }
    }

    const paidRows = await this.db
      .select({
        orderId: payments.orderId,
        method: payments.method,
        gateway: payments.gateway,
        amountReceivedCents: payments.amountReceivedCents,
      })
      .from(payments)
      .where(and(inArray(payments.orderId, orderIds), eq(payments.status, 'paid')));
    const paidByOrder = new Map(paidRows.map((p) => [p.orderId, p]));

    return candidates.map((row) => {
      const paid = paidByOrder.get(row.orderId);
      const paymentFeeCents = paid
        ? estimateFeeCents(paid.gateway, paid.method, paid.amountReceivedCents ?? 0)
        : 0;
      const productCostCents =
        row.orderType === 'item'
          ? itemCostCentsByOrder.get(row.orderId) ?? 0
          : Math.round((costUsdByOrder.get(row.orderId) ?? 0) * fxRate * 100);
      return {
        orderId: row.orderId,
        playerId: row.playerId,
        buyerProfileId: row.buyerProfileId,
        saleAmountCents: row.priceMxnCents,
        productCostCents,
        paymentFeeCents,
        // Items deliver no diamonds — 0 here only affects ranking (see
        // `applyDecision`'s `rankingDiamonds`), never LP, which is profit-based.
        diamonds: row.orderType === 'item' ? 0 : diamondsByOrder.get(row.orderId) ?? 0,
      };
    });
  }

  /**
   * Terminal skip: this order has no account to credit and never will, so take
   * it out of the candidate set for good. An applied order leaves by way of its
   * `level_pass_lp_transactions` row; a skipped one has no such row, and this
   * is its equivalent. Only the engine's genuinely terminal skip comes here —
   * "no active season" deliberately does not, since those orders must still be
   * creditable once a season opens.
   */
  async markNotCreditable(orderId: string): Promise<void> {
    await this.db
      .update(orders)
      .set({ levelPassSkippedAt: new Date() })
      .where(and(eq(orders.id, orderId), isNull(orders.levelPassSkippedAt)));
  }

  // ── reward delivery ─────────────────────────────────────────────────────────

  async findGrantableCheckpointEvents(limit: number): Promise<PendingCheckpointReward[]> {
    const rows = await this.db
      .select({
        checkpointEventId: levelPassCheckpointEvents.id,
        seasonId: levelPassCheckpointEvents.seasonId,
        checkpointLp: levelPassCheckpointEvents.checkpointLp,
        rewardDiamonds: levelPassCheckpointEvents.rewardDiamonds,
        playerId: playerProfiles.playerId,
      })
      .from(levelPassCheckpointEvents)
      .innerJoin(playerProfiles, eq(playerProfiles.id, levelPassCheckpointEvents.playerProfileId))
      .where(
        and(eq(levelPassCheckpointEvents.status, 'pending'), isNull(levelPassCheckpointEvents.rewardOrderId)),
      )
      .orderBy(levelPassCheckpointEvents.reachedAt)
      .limit(limit);

    if (rows.length === 0) return [];

    // The event records the checkpoint it actually crossed; the CURRENT
    // config is only consulted for its recipe. If that checkpoint has since
    // been removed from the ladder entirely, there is nothing to look up —
    // an empty recipe correctly leaves the event unresolved (alerted, not
    // guessed) rather than inventing a delivery for a retired checkpoint.
    const checkpoints = await getLevelPassCheckpoints(this.db);
    const recipeByLp = new Map(checkpoints.map((cp) => [cp.lp, cp.recipe]));

    return rows.map((row) => ({
      checkpointEventId: row.checkpointEventId,
      seasonId: row.seasonId,
      playerId: row.playerId,
      checkpointLp: row.checkpointLp,
      rewardDiamonds: row.rewardDiamonds,
      recipe: recipeByLp.get(row.checkpointLp) ?? [],
    }));
  }

  async resolveRewardCatalog(baseProductIds: string[]): Promise<ResolvedRewardCatalogEntry[]> {
    if (baseProductIds.length === 0) return [];
    const rows = await this.db
      .select({
        id: baseProducts.id,
        providerProductId: baseProducts.providerProductId,
        endpointKind: baseProducts.endpointKind,
        diamondsBase: baseProducts.diamondsBase,
        costUsd: baseProducts.costUsd,
        active: baseProducts.active,
      })
      .from(baseProducts)
      .where(inArray(baseProducts.id, baseProductIds));

    return rows.map((r) => ({
      baseProductId: r.id,
      providerProductId: r.providerProductId,
      endpointKind: r.endpointKind,
      diamondsBase: r.diamondsBase,
      costUsd: r.costUsd === null ? null : parseUsd(r.costUsd),
      active: r.active,
    }));
  }

  async createRewardOrder(
    reward: PendingCheckpointReward,
    items: ResolvedRewardItem[],
  ): Promise<{ created: boolean; orderId: string; orderNumber: string }> {
    for (let attempt = 0; attempt < 5; attempt++) {
      const orderNumber = defaultOrderNumber();
      try {
        return await this.db.transaction(async (tx) => {
          const [created] = await tx
            .insert(orders)
            .values({
              orderNumber,
              playerId: reward.playerId,
              comboId: null,
              comboKey: LEVEL_PASS_REWARD_COMBO_KEY,
              comboSnapshot: {
                comboKey: LEVEL_PASS_REWARD_COMBO_KEY,
                name: `Recompensa Level Pass — ${reward.checkpointLp} LP`,
                advertisedDiamonds: reward.rewardDiamonds,
                deliveredDiamonds: items.reduce((sum, i) => sum + i.diamondsBase, 0),
                recipe: items.map((i) => ({
                  sequence: i.sequence,
                  providerProductId: i.providerProductId,
                  diamondsBase: i.diamondsBase,
                  costUsd: toNumericString(i.costUsd),
                })),
                frozenAt: new Date().toISOString(),
              },
              priceMxnCents: 0,
              // Skips `pending_payment` entirely — there is no payment to
              // confirm. `paidAt` stays null on purpose: the Meta CAPI sweep
              // only scans orders where it is set, so a reward can never be
              // reported to Meta as a purchase.
              status: 'payment_confirmed',
            })
            .returning({ id: orders.id, orderNumber: orders.orderNumber });
          if (!created) throw new Error('Reward order insert returned no row');

          await tx.insert(orderItems).values(
            items.map((item) => ({
              orderId: created.id,
              sequence: item.sequence,
              baseProductId: item.baseProductId,
              providerProductId: item.providerProductId,
              diamondsBase: item.diamondsBase,
              costUsd: toNumericString(item.costUsd),
              status: 'queued' as const,
            })),
          );

          // The real idempotency guard: if another process already linked a
          // reward order onto this checkpoint event since we read it, this
          // affects zero rows and we throw to roll back the order and items
          // we just inserted rather than leave an orphaned duplicate.
          const linked = await tx
            .update(levelPassCheckpointEvents)
            .set({ rewardOrderId: created.id })
            .where(
              and(
                eq(levelPassCheckpointEvents.id, reward.checkpointEventId),
                isNull(levelPassCheckpointEvents.rewardOrderId),
              ),
            )
            .returning({ id: levelPassCheckpointEvents.id });

          if (linked.length === 0) {
            throw new Error(`Checkpoint event ${reward.checkpointEventId} already has a reward order`);
          }

          return { created: true, orderId: created.id, orderNumber: created.orderNumber };
        });
      } catch (err) {
        if (typeof err === 'object' && err !== null && (err as { code?: string }).code === '23505' && String(err).includes('orders_number_idx')) {
          continue;
        }
        throw err;
      }
    }

    throw new Error('Could not allocate a unique order number after 5 attempts');
  }

  async findCompletedRewardOrders(limit: number): Promise<GrantableRewardOrder[]> {
    const rows = await this.db
      .select({
        checkpointEventId: levelPassCheckpointEvents.id,
        seasonId: levelPassCheckpointEvents.seasonId,
        rewardOrderId: levelPassCheckpointEvents.rewardOrderId,
        internalCostCents: levelPassCheckpointEvents.internalCostCents,
      })
      .from(levelPassCheckpointEvents)
      .innerJoin(orders, eq(orders.id, levelPassCheckpointEvents.rewardOrderId))
      .where(and(eq(levelPassCheckpointEvents.status, 'pending'), eq(orders.status, 'completed')))
      .limit(limit);

    return rows.map((r) => ({
      checkpointEventId: r.checkpointEventId,
      seasonId: r.seasonId,
      // Safe: the inner join on `orders.id = reward_order_id` requires it.
      rewardOrderId: r.rewardOrderId!,
      internalCostCents: r.internalCostCents,
    }));
  }

  async grantReward(row: GrantableRewardOrder): Promise<void> {
    await this.db.transaction(async (tx) => {
      // Idempotency guard: a second run after a process died between the
      // update and the ledger insert affects zero rows here and stops,
      // rather than double-recording the expense.
      const granted = await tx
        .update(levelPassCheckpointEvents)
        .set({ status: 'granted', grantedAt: sql`now()` })
        .where(
          and(
            eq(levelPassCheckpointEvents.id, row.checkpointEventId),
            eq(levelPassCheckpointEvents.status, 'pending'),
          ),
        )
        .returning({ id: levelPassCheckpointEvents.id });

      if (granted.length === 0) return;

      await tx.insert(financialLedgerEntries).values({
        entryType: 'level_pass_reward',
        amountCents: -row.internalCostCents,
        occurredAt: new Date(),
        seasonId: row.seasonId,
        sourceType: 'level_pass_checkpoint_event',
        sourceId: row.checkpointEventId,
        note: 'Diamantes de recompensa del Level Pass entregados',
      });
    });
  }
}
