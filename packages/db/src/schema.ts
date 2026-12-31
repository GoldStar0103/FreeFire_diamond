/**
 * LevelUp Store — database schema
 *
 * Three constraints from the provider API shape almost everything here:
 *
 *   1. No idempotency key and no transactions-list endpoint. When a purchase
 *      call times out we cannot ask whether it happened, so `order_items`
 *      records intent *before* the call and captures the wallet balance either
 *      side of it. Balance comparison resolves the ambiguity afterwards.
 *   2. `/buy/pins` returns no reference and cannot be polled. Only `/buy/games`
 *      orders are pollable, so `provider_reference` is nullable by necessity.
 *   3. No stock signal on Free Fire products. Wallet balance is the only
 *      pre-flight check, hence `wallet_snapshots`.
 *
 * Money rule: MXN is stored as integer centavos, provider cost as NUMERIC.
 * No floating point touches money anywhere in this system.
 */

import { sql } from 'drizzle-orm';
import {
  boolean,
  foreignKey,
  index,
  integer,
  jsonb,
  numeric,
  pgEnum,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';

// ── enums ─────────────────────────────────────────────────────────────────────

/** Which provider endpoint fulfils a base SKU. Decided by Phase 0 discovery. */
export const endpointKind = pgEnum('endpoint_kind', [
  'games', // POST /buy/games      — direct top-up, pollable, no validation
  'pins_recharge', // POST /buy/pins       — direct top-up, validatable, not pollable
  'pins_code', // POST /buy/pins       — redeemable code; breaks the product model
]);

export const orderStatus = pgEnum('order_status', [
  'pending_payment',
  'payment_confirmed',
  'processing',
  'partially_delivered',
  'completed',
  'payment_expired',
  'needs_review', // ambiguous outcome or retries exhausted — human required
  'refund_required',
  'cancelled',
  // A delivered order reversed after the fact (customer refund, chargeback).
  // Distinct from `refund_required`/`cancelled`, which is an order that was
  // never delivered: this one WAS fulfilled, so its diamonds are gone and its
  // Level Pass effects have to be unwound deliberately. See `reverseCompletedOrder`.
  'refunded',
]);

/**
 * What an order actually is. `item` orders (RocketPass vendor SKUs: Evo
 * Crates/Shards, Booyah Passes, membership cards) reuse the whole
 * orders/payments/webhook/expiry pipeline below them — see
 * `item_order_details` for what's genuinely new. Default keeps every
 * pre-existing row correctly `diamonds` with no backfill needed.
 */
export const orderType = pgEnum('order_type', ['diamonds', 'item']);

export const orderItemStatus = pgEnum('order_item_status', [
  'queued',
  'sending', // written and committed BEFORE the HTTP call goes out
  'succeeded',
  'failed', // definitively did not happen; safe to retry
  'unknown', // ambiguous; NEVER auto-retry, resolve by wallet delta
  'provider_pending', // provider returned PENDING; poll /orders/{reference}
]);

/** How an item's final state was established. Audit trail for ambiguous calls. */
export const resolutionSource = pgEnum('resolution_source', [
  'response', // clean HTTP response
  'wallet_delta', // balance comparison after a timeout
  'polling', // /orders/{reference}
  'manual', // an admin decided
]);

/** Which backend fulfils a purchase. `recargas_america` is primary; `central_one` is the automatic failover. */
export const providerName = pgEnum('provider_name', ['recargas_america', 'central_one']);

export const paymentMethod = pgEnum('payment_method', [
  'transfer_manual', // BBVA / OXXO deposit + comprobante — the launch path
  'spei',
  'oxxo',
  'card',
  'paypal',
]);

export const paymentStatus = pgEnum('payment_status', [
  'pending',
  'under_review', // comprobante uploaded, awaiting admin approval
  'paid',
  'expired',
  'failed',
  'amount_mismatch', // received != expected; never fulfil on this
]);

// ── provider catalog ──────────────────────────────────────────────────────────

/**
 * Mirror of the provider's Free Fire SKUs — the six commodity denominations
 * that every competitor also resells. Synced from /products/*, never hand-edited.
 */
export const baseProducts = pgTable(
  'base_products',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    provider: providerName('provider').notNull().default('recargas_america'),
    providerProductId: text('provider_product_id').notNull(),
    endpointKind: endpointKind('endpoint_kind').notNull(),
    sku: text('sku'),
    name: text('name').notNull(),

    /** Face value, e.g. 5600. The +10% bonus is applied by Garena on delivery. */
    diamondsBase: integer('diamonds_base').notNull(),
    bonusPct: integer('bonus_pct').notNull().default(10),

    costUsd: numeric('cost_usd', { precision: 12, scale: 4 }),
    requiresServerId: boolean('requires_server_id').notNull().default(false),
    canValidate: boolean('can_validate').notNull().default(false),

    active: boolean('active').notNull().default(true),
    lastSyncedAt: timestamp('last_synced_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex('base_products_provider_id_idx').on(t.provider, t.providerProductId)],
);

// ── merchandising ─────────────────────────────────────────────────────────────

/** A monthly flyer. The client rotates these themselves; no developer involved. */
export const campaigns = pgTable(
  'campaigns',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    key: text('key').notNull(),
    name: text('name').notNull(),
    flyerAssetUrl: text('flyer_asset_url'),
    badge: text('badge'), // "PROMO ACTIVA", "MÁS POPULAR", "ELITE"
    sortOrder: integer('sort_order').notNull().default(0),

    /** Permanent campaigns (the $10 Mega Oferta) survive the monthly rotation. */
    permanent: boolean('permanent').notNull().default(false),
    active: boolean('active').notNull().default(true),
    startsAt: timestamp('starts_at', { withTimezone: true }),
    endsAt: timestamp('ends_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex('campaigns_key_idx').on(t.key)],
);

/**
 * What the customer buys. The whole business model lives here: a combo is a
 * bundle of base SKUs sold under one name at one price, so LevelUp competes on
 * perceived value rather than on the commodity price everyone else matches.
 */
export const combos = pgTable(
  'combos',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    campaignId: uuid('campaign_id')
      .notNull()
      .references(() => campaigns.id, { onDelete: 'restrict' }),
    key: text('key').notNull(),
    name: text('name').notNull(),

    priceMxnCents: integer('price_mxn_cents').notNull(),

    /** What the flyer promises. Must never exceed what the recipe delivers. */
    advertisedDiamonds: integer('advertised_diamonds').notNull(),

    /** Lifetime cap per player. 1 for the Mega Oferta ("solo clientes nuevos"). */
    maxPerPlayer: integer('max_per_player'),

    sortOrder: integer('sort_order').notNull().default(0),
    active: boolean('active').notNull().default(true),
    startsAt: timestamp('starts_at', { withTimezone: true }),
    endsAt: timestamp('ends_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('combos_key_idx').on(t.key),
    index('combos_campaign_idx').on(t.campaignId),
  ],
);

/** One provider call. Mega Prime 48k has eight of these rows. */
export const comboItems = pgTable(
  'combo_items',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    comboId: uuid('combo_id')
      .notNull()
      .references(() => combos.id, { onDelete: 'cascade' }),
    baseProductId: uuid('base_product_id')
      .notNull()
      .references(() => baseProducts.id, { onDelete: 'restrict' }),
    sequence: integer('sequence').notNull(),
  },
  (t) => [uniqueIndex('combo_items_seq_idx').on(t.comboId, t.sequence)],
);

// ── orders ────────────────────────────────────────────────────────────────────

export const orders = pgTable(
  'orders',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    orderNumber: text('order_number').notNull(),

    playerId: text('player_id').notNull(),
    /**
     * The Mi LevelUp account that was signed in when this order was placed.
     * Level Pass / Vault credit this profile even when `player_id` is a
     * different Free Fire ID (secondaries). Season ranking still uses the
     * profile's single linked `player_profiles.player_id`.
     */
    playerProfileId: uuid('player_profile_id').references(() => playerProfiles.id, { onDelete: 'set null' }),
    /** From /pins/validate. Shown as "¿Eres tú, X?" and kept as evidence. */
    playerNickname: text('player_nickname'),
    serverId: text('server_id'),

    contactEmail: text('contact_email'),
    contactWhatsapp: text('contact_whatsapp'),

    /** `item` for a RocketPass vendor-item order; everything else stays `diamonds`. */
    orderType: orderType('order_type').notNull().default('diamonds'),

    comboId: uuid('combo_id').references(() => combos.id, { onDelete: 'set null' }),
    /**
     * Denormalised so the Mega Oferta partial unique index can reference it.
     * Nullable because `item` orders have no combo — see `item_order_details`.
     */
    comboKey: text('combo_key'),

    /** Set on `payment.rejected` so the customer's own tracking page can show why — see rejectPayment. */
    cancelReason: text('cancel_reason'),

    /**
     * The combo frozen at creation: name, price, advertised diamonds, full
     * recipe. Fulfilment reads ONLY this. An OXXO voucher paid on 2 Oct for a
     * September combo must still deliver September's recipe, even after the
     * client has rotated the flyer and edited the combo.
     */
    comboSnapshot: jsonb('combo_snapshot').notNull(),

    priceMxnCents: integer('price_mxn_cents').notNull(),
    status: orderStatus('status').notNull().default('pending_payment'),

    /** Shared by browser Pixel and server-side CAPI so Meta deduplicates. */
    eventId: uuid('event_id').notNull().defaultRandom(),
    /** Captured at creation; CAPI needs them hours later when OXXO settles. */
    fbp: text('fbp'),
    fbc: text('fbc'),
    clientIp: text('client_ip'),
    userAgent: text('user_agent'),
    /**
     * When the server-side Purchase reached Meta. The worker reports every paid
     * storefront order once; null means not yet, and the attempts counter stops
     * it retrying forever against a revoked token.
     */
    capiSentAt: timestamp('capi_sent_at', { withTimezone: true }),
    capiAttempts: integer('capi_attempts').notNull().default(0),

    /**
     * Set when the Level Pass sweep has decided this order can never earn LP —
     * today only "nobody to credit": no signed-in buyer and `player_id` is not
     * anyone's linked ID. A terminal skip writes no
     * `level_pass_lp_transactions` row, so without this marker the order stays
     * a candidate for the whole lookback window and, since candidates come back
     * oldest-first and capped, a backlog of them starves newer creditable
     * orders out of every batch. Deliberately NOT set for "no active season":
     * that order becomes creditable the moment a season opens.
     */
    levelPassSkippedAt: timestamp('level_pass_skipped_at', { withTimezone: true }),

    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    paidAt: timestamp('paid_at', { withTimezone: true }),
    completedAt: timestamp('completed_at', { withTimezone: true }),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('orders_number_idx').on(t.orderNumber),
    index('orders_player_idx').on(t.playerId),
    index('orders_player_profile_idx').on(t.playerProfileId),
    index('orders_status_idx').on(t.status),
    // What the conversions sweep scans: paid, not yet reported.
    index('orders_capi_pending_idx').on(t.paidAt).where(sql`capi_sent_at IS NULL`),

    /**
     * The Mega Oferta is a loss leader marked "válido solo para clientes
     * nuevos". Application checks cannot hold that line alone: OXXO settles
     * hours after checkout, so two orders can race past validation. The
     * database refuses the second one.
     */
    uniqueIndex('one_mega_oferta_per_player')
      .on(t.playerId)
      .where(
        sql`combo_key = 'mega_10' AND status NOT IN ('cancelled', 'payment_expired')`,
      ),
  ],
);

/**
 * One provider call per row, with everything needed to reconstruct what
 * happened — including the wallet balance either side, which is how an
 * ambiguous timeout gets resolved without an idempotency key.
 */
export const orderItems = pgTable(
  'order_items',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    orderId: uuid('order_id')
      .notNull()
      .references(() => orders.id, { onDelete: 'cascade' }),
    sequence: integer('sequence').notNull(),

    baseProductId: uuid('base_product_id').references(() => baseProducts.id, {
      onDelete: 'set null',
    }),
    /** Snapshotted at creation/repoint time — keeps correct attribution even after a later switch back. */
    provider: providerName('provider').notNull().default('recargas_america'),
    providerProductId: text('provider_product_id').notNull(),
    diamondsBase: integer('diamonds_base').notNull(),

    status: orderItemStatus('status').notNull().default('queued'),
    attemptCount: integer('attempt_count').notNull().default(0),

    providerTransactionId: text('provider_transaction_id'),
    /** Null for /buy/pins — that endpoint returns nothing pollable. */
    providerReference: text('provider_reference'),

    requestPayload: jsonb('request_payload'),
    responsePayload: jsonb('response_payload'),
    httpStatus: integer('http_status'),
    errorCode: text('error_code'),

    /** Read immediately before the call and again after an ambiguous outcome. */
    walletBeforeUsd: numeric('wallet_before_usd', { precision: 12, scale: 4 }),
    walletAfterUsd: numeric('wallet_after_usd', { precision: 12, scale: 4 }),
    costUsd: numeric('cost_usd', { precision: 12, scale: 4 }),
    resolvedBy: resolutionSource('resolved_by'),

    sentAt: timestamp('sent_at', { withTimezone: true }),
    settledAt: timestamp('settled_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),

    /** Set when the client dismisses this row from the Inicio dashboard's wallet-resolved-delivery list. */
    dashboardDismissedAt: timestamp('dashboard_dismissed_at', { withTimezone: true }),
  },
  (t) => [
    uniqueIndex('order_items_seq_idx').on(t.orderId, t.sequence),
    index('order_items_status_idx').on(t.status),
  ],
);

// ── payments ──────────────────────────────────────────────────────────────────

export const payments = pgTable(
  'payments',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    orderId: uuid('order_id')
      .notNull()
      .references(() => orders.id, { onDelete: 'cascade' }),

    method: paymentMethod('method').notNull(),
    status: paymentStatus('status').notNull().default('pending'),
    gateway: text('gateway'), // null for the manual comprobante flow
    gatewayChargeId: text('gateway_charge_id'),

    amountExpectedCents: integer('amount_expected_cents').notNull(),
    amountReceivedCents: integer('amount_received_cents'),

    clabe: text('clabe'),
    reference: text('reference'),
    /** Receipt photo for the BBVA/OXXO flow they run today. */
    comprobanteAssetUrl: text('comprobante_asset_url'),
    reviewedByAdminId: uuid('reviewed_by_admin_id'),

    expiresAt: timestamp('expires_at', { withTimezone: true }),
    paidAt: timestamp('paid_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),

    /**
     * Set once the "this gateway payment has been pending unusually long"
     * alert has fired for it, so the sweep sends it exactly once instead of
     * every cycle. Real incident, 2026-09-23/24: three separate real OXXO
     * deposits sat unconfirmed for hours (Stripe's own OXXO settlement via
     * PPRO, not anything this codebase controls) and only surfaced because
     * the customer happened to say something — nothing here watched for it.
     */
    stuckAlertSentAt: timestamp('stuck_alert_sent_at', { withTimezone: true }),

    /**
     * Set when the client dismisses this row from the Inicio dashboard's
     * stuck-payment list. Distinct from `stuckAlertSentAt`: that one gates
     * the once-only Telegram alert, this one only affects what the dashboard
     * shows — dismissing does not silence a future alert, and an alert does
     * not dismiss the dashboard row.
     */
    dashboardDismissedAt: timestamp('dashboard_dismissed_at', { withTimezone: true }),
  },
  (t) => [
    index('payments_order_idx').on(t.orderId),
    index('payments_status_idx').on(t.status),
  ],
);

/**
 * Raw webhook log. The unique constraint IS the deduplication — a repeated
 * delivery violates it and is discarded, rather than relying on application
 * logic to notice.
 */
export const paymentEvents = pgTable(
  'payment_events',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    gateway: text('gateway').notNull(),
    gatewayEventId: text('gateway_event_id').notNull(),
    eventType: text('event_type'),
    paymentId: uuid('payment_id').references(() => payments.id, { onDelete: 'set null' }),
    payload: jsonb('payload').notNull(),
    processedAt: timestamp('processed_at', { withTimezone: true }),
    receivedAt: timestamp('received_at', { withTimezone: true }).notNull().defaultNow(),

    /**
     * Set by `applyGatewayReport`'s self-heal, alongside `processedAt`, when a
     * `paid` report genuinely could not be attached to any order — real money
     * Mercado Pago/Stripe confirmed receiving, with nowhere for it to go
     * (either a second charge paid for an order already settled by another
     * one, or no order at all by its own external reference). Before this
     * column existed that case was only a Telegram alert with no DB trail and
     * no way for an admin to mark it handled — see `LU-261221-ZG1H`,
     * 2026-12-22, the real incident that is this column's reason to exist.
     * Null once never-applicable or once `resolvedAt` is set.
     */
    unresolvedReason: text('unresolved_reason'),
    resolvedAt: timestamp('resolved_at', { withTimezone: true }),
    resolvedByAdminId: uuid('resolved_by_admin_id').references(() => adminUsers.id, { onDelete: 'set null' }),
    resolutionNote: text('resolution_note'),
  },
  (t) => [
    uniqueIndex('payment_events_gateway_id_idx').on(t.gateway, t.gatewayEventId),
    index('payment_events_unresolved_idx')
      .on(t.unresolvedReason)
      .where(sql`${t.unresolvedReason} IS NOT NULL AND ${t.resolvedAt} IS NULL`),
  ],
);

// ── operations ────────────────────────────────────────────────────────────────

/** Every provider request and response, for audit and dispute resolution. */
export const providerApiLog = pgTable(
  'provider_api_log',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    orderItemId: uuid('order_item_id').references(() => orderItems.id, {
      onDelete: 'set null',
    }),
    method: text('method').notNull(),
    path: text('path').notNull(),
    requestPayload: jsonb('request_payload'),
    responsePayload: jsonb('response_payload'),
    httpStatus: integer('http_status'),
    durationMs: integer('duration_ms'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('provider_api_log_created_idx').on(t.createdAt)],
);

/**
 * Wallet balance over time. Serves two purposes: the low-balance alert, and the
 * historical record that makes wallet-delta resolution auditable after the fact.
 */
export const walletSnapshots = pgTable(
  'wallet_snapshots',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    balanceUsd: numeric('balance_usd', { precision: 12, scale: 4 }).notNull(),
    currency: text('currency').notNull().default('USD'),
    takenAt: timestamp('taken_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('wallet_snapshots_taken_idx').on(t.takenAt)],
);

export const adminUsers = pgTable(
  'admin_users',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    email: text('email').notNull(),
    passwordHash: text('password_hash').notNull(),
    totpSecret: text('totp_secret'),
    /**
     * The last TOTP time-step index (30s each) accepted for this admin.
     * Anti-replay: a code is valid for its whole ±30s window, so without this
     * a shoulder-surfed or intercepted code could be reused seconds later.
     * Verification rejects any step `<= totpLastStep`.
     */
    totpLastStep: integer('totp_last_step'),
    name: text('name'),
    role: text('role').notNull().default('operator'),
    active: boolean('active').notNull().default(true),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex('admin_users_email_idx').on(t.email)],
);

/** Who changed what. Required for anything touching money or fulfilment. */
export const auditLog = pgTable(
  'audit_log',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    adminUserId: uuid('admin_user_id').references(() => adminUsers.id, {
      onDelete: 'set null',
    }),
    action: text('action').notNull(),
    entityType: text('entity_type'),
    entityId: text('entity_id'),
    detail: jsonb('detail'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('audit_log_created_idx').on(t.createdAt)],
);

/** Runtime configuration the client can change without a deploy: FX rate, retry limits. */
export const settings = pgTable('settings', {
  key: text('key').primaryKey(),
  value: jsonb('value').notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

/** Granularity Jose can lock the USD/MXN rate at — see `fxRateLocks` below. */
export const fxRateLockPeriod = pgEnum('fx_rate_lock_period', ['daily', 'weekly']);

/**
 * Jose's "close the books" request: once a day or week has fully elapsed, an
 * admin can lock the USD/MXN rate that was live at that moment, so a later
 * change to `fx_usd_mxn` (payment-settings.ts) never retroactively restates
 * that period's recharge cost. Permanent once written — no reopen path in
 * this pass. Every other input to a report is already immutable historical
 * fact (order prices, RocketPass item costs frozen per order, ledger entries
 * dated by occurredAt); the FX rate was the only thing that could drift.
 */
export const fxRateLocks = pgTable(
  'fx_rate_locks',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    periodType: fxRateLockPeriod('period_type').notNull(),
    periodStart: timestamp('period_start', { withTimezone: true }).notNull(),
    periodEnd: timestamp('period_end', { withTimezone: true }).notNull(),
    rate: numeric('rate', { precision: 10, scale: 6 }).notNull(),
    closedByAdminId: uuid('closed_by_admin_id')
      .notNull()
      .references(() => adminUsers.id, { onDelete: 'restrict' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('fx_rate_locks_period_idx').on(t.periodType, t.periodStart),
    index('fx_rate_locks_range_idx').on(t.periodStart, t.periodEnd),
  ],
);

// ── player accounts, seasons, Level Pass, Vault, badges ───────────────────────
//
// Keyed on `orders.player_id` (the Free Fire UID) rather than a new FK column
// on `orders` — see player_profiles' own comment. Checkpoint thresholds and
// reward diamonds/costs live in `settings` (key-value, already the pattern for
// admin-tunable values), NOT snapshotted onto `seasons`: the one thing that
// must freeze historically is the cost actually paid per grant, which
// `level_pass_checkpoint_events.internal_cost_cents` captures directly.
// Manual overrides use the existing `audit_log` table — no parallel audit
// mechanism — recorded by the adapter in the same transaction as the write.

export const seasonStatus = pgEnum('season_status', ['active', 'closed']);

export const badgeCategory = pgEnum('badge_category', [
  'ranking',
  'level_pass',
  'special',
  'event',
]);

export const badgeRarity = pgEnum('badge_rarity', [
  'common',
  'rare',
  'epic',
  'legendary',
  'exclusive',
]);

/** Shared by badge ownership and Level Pass checkpoint events: who caused it. */
export const awardSource = pgEnum('award_source', ['automatic', 'manual']);

export const rewardStatus = pgEnum('reward_status', ['pending', 'granted', 'reversed']);

/**
 * 'permanent' (added 2026-12): once a player unlocks the Vault, access is now
 * a lifetime reward — it survives the season closing, unlike 'active', which
 * `season-store.ts`'s close step still expires automatically. New unlocks are
 * granted 'permanent' directly (see `level-pass-store.ts`); 'active' is kept
 * only for any pre-existing row a deploy finds mid-season.
 */
export const vaultStatus = pgEnum('vault_status', ['active', 'expired', 'permanent']);

export const ledgerEntryType = pgEnum('ledger_entry_type', [
  'level_pass_reward',
  'manual_expense',
  'manual_income',
  /**
   * A completed sale reversed later. Posted on the refund date rather than
   * restating the original day's statement — the revenue really was taken
   * then, and the product cost and payment fee really were incurred and are
   * NOT given back, so erasing the original sale would understate the loss.
   */
  'order_refund',
  /** A giveaway prize's monetary value, posted when an admin confirms it was delivered. */
  'giveaway_prize',
]);


/**
 * A persistent player identity, independent of any season. `player_id` is the
 * single linked Free Fire ID that counts for the season ranking. Paid orders
 * may stamp `orders.player_profile_id` so Level Pass / Vault credit this
 * account even when the top-up went to a different Free Fire ID.
 *
 * `lifetime_*` counters are maintained (updated transactionally at order
 * completion), never recalculated by aggregation — the same discipline as
 * every other counter in this schema.
 */
export const playerProfiles = pgTable(
  'player_profiles',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    playerId: text('player_id').notNull(),
    email: text('email').notNull(),
    displayName: text('display_name'),
    avatarAssetUrl: text('avatar_asset_url'),

    lifetimeDiamondsPurchased: integer('lifetime_diamonds_purchased').notNull().default(0),
    lifetimeRechargeCount: integer('lifetime_recharge_count').notNull().default(0),
    /**
     * Golden Tickets: a lifetime balance, unlike LP which resets per season —
     * the spec is explicit they don't expire. Kept here rather than on
     * `season_player_stats` for exactly that reason. See `ticket_transactions`
     * for the append-only ledger this balance is a running total of.
     */
    ticketBalance: integer('ticket_balance').notNull().default(0),

    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('player_profiles_player_id_idx').on(t.playerId),
    uniqueIndex('player_profiles_email_idx').on(t.email),
    // Only enforced among profiles that have actually set one.
    uniqueIndex('player_profiles_display_name_idx')
      .on(t.displayName)
      .where(sql`display_name IS NOT NULL`),
  ],
);

/** Short-lived email login codes. Never store the code itself, only its hash. */
export const playerOtpCodes = pgTable(
  'player_otp_codes',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    email: text('email').notNull(),
    codeHash: text('code_hash').notNull(),
    attempts: integer('attempts').notNull().default(0),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    consumedAt: timestamp('consumed_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('player_otp_codes_email_idx').on(t.email)],
);

/** A 60-day Level Pass / ranking cycle. Exactly one row should be `active`. */
export const seasons = pgTable(
  'seasons',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    seasonNumber: integer('season_number').notNull(),
    startsAt: timestamp('starts_at', { withTimezone: true }).notNull(),
    endsAt: timestamp('ends_at', { withTimezone: true }).notNull(),
    status: seasonStatus('status').notNull().default('active'),
    closedAt: timestamp('closed_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex('seasons_number_idx').on(t.seasonNumber)],
);

/**
 * One linked-ID change per season. The first change in a season inserts a
 * row; a second attempt finds it and is refused.
 */
export const playerLinkedIdChanges = pgTable(
  'player_linked_id_changes',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    playerProfileId: uuid('player_profile_id')
      .notNull()
      .references(() => playerProfiles.id, { onDelete: 'restrict' }),
    seasonId: uuid('season_id')
      .notNull()
      .references(() => seasons.id, { onDelete: 'restrict' }),
    fromPlayerId: text('from_player_id').notNull(),
    toPlayerId: text('to_player_id').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex('player_linked_id_changes_once_per_season_idx').on(t.playerProfileId, t.seasonId)],
);

/**
 * The maintained per-player, per-season counters: current Level Pass LP and
 * seasonal ranking diamonds. Two independent metrics in one row because
 * they're written together on every eligible order and read together on
 * every profile view — see the spec's explicit warning that LP and ranking
 * diamonds "must never be conflated" despite sharing a lifecycle.
 */
export const seasonPlayerStats = pgTable(
  'season_player_stats',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    seasonId: uuid('season_id')
      .notNull()
      .references(() => seasons.id, { onDelete: 'restrict' }),
    playerProfileId: uuid('player_profile_id')
      .notNull()
      .references(() => playerProfiles.id, { onDelete: 'restrict' }),
    lp: integer('lp').notNull().default(0),
    seasonalDiamonds: integer('seasonal_diamonds').notNull().default(0),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('season_player_stats_unique_idx').on(t.seasonId, t.playerProfileId),
    // Powers the Top 50 query: one season, ordered by diamonds, limited.
    index('season_player_stats_ranking_idx').on(t.seasonId, t.seasonalDiamonds),
  ],
);

/**
 * The frozen financial calculation behind one order's awarded LP. Stored at
 * order-completion time so a later edit to product cost or pricing can never
 * change what a historical order appears to have earned — the same
 * `comboSnapshot` discipline `orders` already uses, applied to profit/LP.
 */
export const levelPassLpTransactions = pgTable(
  'level_pass_lp_transactions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    orderId: uuid('order_id')
      .notNull()
      .references(() => orders.id, { onDelete: 'restrict' }),
    seasonId: uuid('season_id')
      .notNull()
      .references(() => seasons.id, { onDelete: 'restrict' }),
    // Plain columns, not inline `.references()` — see the identical comment
    // on `level_pass_checkpoint_events`; both FK names here also truncate.
    playerProfileId: uuid('player_profile_id').notNull(),

    saleAmountCents: integer('sale_amount_cents').notNull(),
    productCostCents: integer('product_cost_cents').notNull(),
    paymentFeeCents: integer('payment_fee_cents').notNull(),
    estimatedProfitCents: integer('estimated_profit_cents').notNull(),
    calculatedLp: integer('calculated_lp').notNull(),
    awardedLp: integer('awarded_lp').notNull(),

    /**
     * What this order actually added to the two diamond counters, recorded
     * rather than recomputed so a reversal subtracts exactly what was added.
     * `rankingDiamonds` is 0 when the top-up went to a Free Fire ID other than
     * the player's linked one — and since the linked ID can change later,
     * recomputing it at reversal time could easily disagree with what was
     * credited. Null on rows written before this column existed; the reversal
     * falls back to deriving them, see `reverseCompletedOrder`.
     */
    diamonds: integer('diamonds'),
    rankingDiamonds: integer('ranking_diamonds'),

    /** Both null unless an admin manually overrode the calculated LP. */
    overriddenByAdminId: uuid('overridden_by_admin_id'),
    overrideReason: text('override_reason'),

    /**
     * Set when the order behind this LP was reversed. The row is kept rather
     * than deleted: it is the audit trail, and it is also what keeps the Level
     * Pass sweep from cheerfully re-crediting the order on its next pass.
     */
    reversedAt: timestamp('reversed_at', { withTimezone: true }),
    reversedByAdminId: uuid('reversed_by_admin_id'),
    reversalReason: text('reversal_reason'),

    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('level_pass_lp_tx_order_idx').on(t.orderId),
    index('level_pass_lp_tx_player_season_idx').on(t.playerProfileId, t.seasonId),
    foreignKey({
      columns: [t.playerProfileId],
      foreignColumns: [playerProfiles.id],
      name: 'lp_lp_tx_profile_fk',
    }).onDelete('restrict'),
    foreignKey({
      columns: [t.overriddenByAdminId],
      foreignColumns: [adminUsers.id],
      name: 'lp_lp_tx_overridden_admin_fk',
    }).onDelete('set null'),
    foreignKey({
      columns: [t.reversedByAdminId],
      foreignColumns: [adminUsers.id],
      name: 'lp_lp_tx_reversed_admin_fk',
    }).onDelete('set null'),
  ],
);

/**
 * One row per checkpoint a player ever crosses. The unique index is the
 * guard against a double grant — "cannot be granted twice for the same
 * user/season/checkpoint" is enforced by Postgres, not application code.
 */
export const levelPassCheckpointEvents = pgTable(
  'level_pass_checkpoint_events',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    seasonId: uuid('season_id')
      .notNull()
      .references(() => seasons.id, { onDelete: 'restrict' }),
    // Plain column, not inline `.references()` — the auto-derived FK name for
    // this table+column pair exceeds Postgres's 63-byte identifier limit and
    // gets silently truncated. Named explicitly below instead.
    playerProfileId: uuid('player_profile_id').notNull(),
    checkpointLp: integer('checkpoint_lp').notNull(),
    rewardDiamonds: integer('reward_diamonds').notNull(),
    /** Frozen at grant time — a later change to this checkpoint's cost must not alter history. */
    internalCostCents: integer('internal_cost_cents').notNull(),
    status: rewardStatus('status').notNull().default('pending'),
    source: awardSource('source').notNull().default('automatic'),
    /** The order whose completion crossed this checkpoint, if any. */
    relatedOrderId: uuid('related_order_id').references(() => orders.id, {
      onDelete: 'set null',
    }),
    /**
     * The synthetic `$0` order that delivers this specific reward — distinct
     * from `related_order_id`, which is the paid order that crossed the
     * checkpoint. Null until `createPendingRewardOrders` creates one; once
     * set, it never changes — a second attempt is a different concept this
     * schema does not need yet.
     */
    rewardOrderId: uuid('reward_order_id').references(() => orders.id, {
      onDelete: 'set null',
    }),
    reason: text('reason'),
    reachedAt: timestamp('reached_at', { withTimezone: true }).notNull().defaultNow(),
    grantedAt: timestamp('granted_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('level_pass_checkpoint_unique_idx').on(
      t.seasonId,
      t.playerProfileId,
      t.checkpointLp,
    ),
    foreignKey({
      columns: [t.playerProfileId],
      foreignColumns: [playerProfiles.id],
      name: 'lp_checkpoint_events_profile_fk',
    }).onDelete('restrict'),
  ],
);

/**
 * One row per player per season in which they unlocked the Vault.
 * `seasonId` records which season the unlock happened in — a historical
 * fact, not "which season this grant is scoped to". A 'permanent' row stays
 * valid regardless of the currently active season; only a (legacy) 'active'
 * row closes automatically when ITS season ends. `expiresAt` is null for a
 * 'permanent' row — there is nothing to expire.
 */
export const vaultEntitlements = pgTable(
  'vault_entitlements',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    seasonId: uuid('season_id')
      .notNull()
      .references(() => seasons.id, { onDelete: 'restrict' }),
    playerProfileId: uuid('player_profile_id')
      .notNull()
      .references(() => playerProfiles.id, { onDelete: 'restrict' }),
    status: vaultStatus('status').notNull().default('active'),
    unlockedAt: timestamp('unlocked_at', { withTimezone: true }).notNull().defaultNow(),
    expiresAt: timestamp('expires_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex('vault_entitlements_unique_idx').on(t.seasonId, t.playerProfileId)],
);

/**
 * The (up to 6) discounted offers shown once the Vault unlocks. Each
 * references an existing public combo so the "normal price vs. Vault price"
 * comparison is always accurate — no duplicated product data to drift.
 */
export const vaultOffers = pgTable(
  'vault_offers',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    comboId: uuid('combo_id')
      .notNull()
      .references(() => combos.id, { onDelete: 'restrict' }),
    vaultPriceMxnCents: integer('vault_price_mxn_cents').notNull(),
    sortOrder: integer('sort_order').notNull().default(0),
    active: boolean('active').notNull().default(true),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('vault_offers_combo_idx').on(t.comboId)],
);

/**
 * A badge *type* (Top 10, Founder, Level Pass Completed...), not an award.
 * One definition is reused across every season for season-scoped categories —
 * `badge_ownerships.season_id` is what makes "Top 10 — Season 7" a distinct
 * historical record from "Top 10 — Season 2", not a proliferation of rows here.
 */
export const badgeDefinitions = pgTable(
  'badge_definitions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    badgeKey: text('badge_key').notNull(),
    title: text('title').notNull(),
    description: text('description'),
    category: badgeCategory('category').notNull(),
    rarity: badgeRarity('rarity').notNull().default('common'),
    artworkAssetUrl: text('artwork_asset_url'),
    seasonScoped: boolean('season_scoped').notNull().default(false),
    /** Null means always obtainable (subject to `obtainable`); set for Founder. */
    eligibilityStartsAt: timestamp('eligibility_starts_at', { withTimezone: true }),
    eligibilityEndsAt: timestamp('eligibility_ends_at', { withTimezone: true }),
    obtainable: boolean('obtainable').notNull().default(true),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex('badge_definitions_key_idx').on(t.badgeKey)],
);

/**
 * One real historical achievement. `revokedAt` rather than deletion — a
 * revoked badge still answers "did this ever happen" for audit purposes.
 *
 * Two partial unique indexes instead of one plain unique index: Postgres
 * treats every NULL as distinct, so a plain `unique(player, badge, season)`
 * would silently allow the same non-seasonal badge (Founder) to be granted
 * to one player any number of times, since every row would have `season_id
 * IS NULL` and NULLs never compare equal to each other.
 */
export const badgeOwnerships = pgTable(
  'badge_ownerships',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    playerProfileId: uuid('player_profile_id')
      .notNull()
      .references(() => playerProfiles.id, { onDelete: 'restrict' }),
    badgeDefinitionId: uuid('badge_definition_id')
      .notNull()
      .references(() => badgeDefinitions.id, { onDelete: 'restrict' }),
    seasonId: uuid('season_id').references(() => seasons.id, { onDelete: 'restrict' }),
    achievementData: jsonb('achievement_data'),
    source: awardSource('source').notNull().default('automatic'),
    awardedByAdminId: uuid('awarded_by_admin_id').references(() => adminUsers.id, {
      onDelete: 'set null',
    }),
    reason: text('reason'),
    earnedAt: timestamp('earned_at', { withTimezone: true }).notNull().defaultNow(),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('badge_ownerships_seasonal_unique_idx')
      .on(t.playerProfileId, t.badgeDefinitionId, t.seasonId)
      .where(sql`season_id IS NOT NULL`),
    uniqueIndex('badge_ownerships_evergreen_unique_idx')
      .on(t.playerProfileId, t.badgeDefinitionId)
      .where(sql`season_id IS NULL`),
    index('badge_ownerships_player_idx').on(t.playerProfileId),
  ],
);

/** Which owned badges a player has chosen to show on their banner, and in what order. */
export const featuredBadges = pgTable(
  'featured_badges',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    playerProfileId: uuid('player_profile_id')
      .notNull()
      .references(() => playerProfiles.id, { onDelete: 'cascade' }),
    badgeOwnershipId: uuid('badge_ownership_id')
      .notNull()
      .references(() => badgeOwnerships.id, { onDelete: 'cascade' }),
    sortOrder: integer('sort_order').notNull().default(0),
  },
  (t) => [uniqueIndex('featured_badges_unique_idx').on(t.playerProfileId, t.badgeOwnershipId)],
);

/**
 * The podium frozen at season close, with the nickname/avatar as they stood
 * at that moment — a later profile-picture or display-name change must not
 * rewrite how a past Hall of Fame entry is remembered.
 */
export const hallOfFameEntries = pgTable(
  'hall_of_fame_entries',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    seasonId: uuid('season_id')
      .notNull()
      .references(() => seasons.id, { onDelete: 'restrict' }),
    position: integer('position').notNull(),
    playerProfileId: uuid('player_profile_id')
      .notNull()
      .references(() => playerProfiles.id, { onDelete: 'restrict' }),
    displayNameSnapshot: text('display_name_snapshot'),
    avatarAssetUrlSnapshot: text('avatar_asset_url_snapshot'),
    seasonalDiamonds: integer('seasonal_diamonds').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex('hall_of_fame_unique_idx').on(t.seasonId, t.position)],
);

/**
 * The single ledger backing every Level-Pass-adjacent financial report
 * (daily P&L, reward ledger, profit-vs-reward-cost). Sales-side profit is
 * already fully derivable from `orders`/`order_items`/`payments`; this table
 * exists for what those don't capture: reward cost and manual adjustments.
 */
export const financialLedgerEntries = pgTable(
  'financial_ledger_entries',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    entryType: ledgerEntryType('entry_type').notNull(),
    /** Signed: reward/expense rows are negative, manual income is positive. */
    amountCents: integer('amount_cents').notNull(),
    occurredAt: timestamp('occurred_at', { withTimezone: true }).notNull(),
    seasonId: uuid('season_id').references(() => seasons.id, { onDelete: 'set null' }),
    sourceType: text('source_type'),
    sourceId: uuid('source_id'),
    note: text('note'),
    createdByAdminId: uuid('created_by_admin_id').references(() => adminUsers.id, {
      onDelete: 'set null',
    }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('financial_ledger_occurred_idx').on(t.occurredAt)],
);

// ── notifications (order recovery module) ───────────────────────────────────

export const notificationType = pgEnum('notification_type', [
  'order_created',
  'order_expiring',
  'order_expired',
  'payment_confirmed',
  'order_delivered',
  'order_failed',
  'late_payment_delivered',
  'awaiting_stock',
  'refund',
  'tickets_earned',
  'giveaway_won',
  'giveaway_cancelled',
]);

/**
 * Per-customer notification feed behind the site header's bell icon. Polled
 * from the client (no SSE/WebSocket infrastructure exists anywhere in this
 * repo today — see the plan), so this table is the single source of truth
 * both `apps/web` and `apps/admin` read.
 */
export const notifications = pgTable(
  'notifications',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    playerProfileId: uuid('player_profile_id')
      .notNull()
      .references(() => playerProfiles.id, { onDelete: 'cascade' }),
    type: notificationType('type').notNull(),
    title: text('title').notNull(),
    message: text('message').notNull(),
    targetUrl: text('target_url'),
    orderId: uuid('order_id').references(() => orders.id, { onDelete: 'set null' }),
    readAt: timestamp('read_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('notifications_player_unread_idx').on(t.playerProfileId, t.readAt),
    index('notifications_player_created_idx').on(t.playerProfileId, t.createdAt),
    // At most one notification of a given type per order — the idempotency
    // guard for types a sweep or a racing write could otherwise send twice
    // (a reminder re-sent every sweep cycle, two concurrent fulfilment runs
    // both landing an order in `needs_review`). Nulls (admin-adjustment-style
    // notifications with no order) never collide with each other, so this
    // only ever constrains the order-linked rows it is meant to.
    uniqueIndex('notifications_order_type_idx').on(t.orderId, t.type),
  ],
);

// ── Golden Tickets giveaways (Module 2) ─────────────────────────────────────

export const giveawayStatus = pgEnum('giveaway_status', [
  'draft',
  'open',
  'closed_pending_draw',
  'drawn',
  'delivered',
  'cancelled',
]);

/** Descriptive only in this build — drives storefront copy ("Sorteo diario"), nothing auto-recurs from it yet. */
export const giveawayScheduleType = pgEnum('giveaway_schedule_type', [
  'daily',
  'weekly',
  'monthly',
  'flash',
]);

/**
 * `manual` is today's flow unchanged: free text prize, admin confirms
 * delivery by hand, posts `prizeValueCents` to the ledger themselves.
 * `diamonds` prizes are delivered automatically — `prizeDiamonds`/
 * `prizeRecipe` tell the worker what to actually hand out (see
 * `giveaway-prize-delivery.ts`), and `prizeValueCents` is still the
 * admin-typed internal cost posted to the ledger, same convention Level
 * Pass's checkpoint `costCents` uses (a human estimate, not a live
 * recomputation from the provider's cost).
 */
export const giveawayPrizeType = pgEnum('giveaway_prize_type', ['manual', 'diamonds']);

export const giveawayWinnerDeliveryStatus = pgEnum('giveaway_winner_delivery_status', [
  'pending',
  'delivered',
  'failed',
]);

/**
 * A single raffle: players spend Golden Tickets (`giveawayEntries`) for a
 * chance at one of `winnerCount` prizes. Once `closesAt` passes,
 * `closeDueGiveaways` draws the winner(s) automatically if a prize value is
 * already set; otherwise it moves the row to `closed_pending_draw` for a
 * manual `drawWinners` call once that's filled in. Winners themselves live
 * in `giveawayWinners`, not on this row — multiple winners per giveaway, per
 * the client's request.
 */
export const giveaways = pgTable(
  'giveaways',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    title: text('title').notNull(),
    description: text('description').notNull(),
    prizeDescription: text('prize_description').notNull(),
    /**
     * Null until an admin sets it. For `prizeType = 'manual'`, required
     * before a winner can be marked delivered. For `prizeType = 'diamonds'`,
     * required before the draw itself, since delivery happens automatically
     * with no later manual confirmation step to gate on. Posted to the
     * ledger once PER WINNER, frozen onto each `giveawayWinners` row at draw
     * time — see `costCentsSnapshot`.
     */
    prizeValueCents: integer('prize_value_cents'),
    entryCostTickets: integer('entry_cost_tickets').notNull(),
    scheduleType: giveawayScheduleType('schedule_type').notNull(),
    /** Below this many total entries at close time, the giveaway is cancelled and every entrant refunded instead of drawn. */
    minEntries: integer('min_entries').notNull().default(0),
    /** Null = no cap. Enforced transactionally in `spendTicketsForEntry`, not just the UI. */
    maxEntriesPerPlayer: integer('max_entries_per_player'),
    /** Null = no cap. Caps distinct entrants (`giveaway_entries` rows), not total entries. */
    maxParticipants: integer('max_participants'),
    /** How many winners this giveaway draws — 1 to several, per the client's request. */
    winnerCount: integer('winner_count').notNull().default(1),
    prizeType: giveawayPrizeType('prize_type').notNull().default('manual'),
    /** Set only for `prizeType = 'diamonds'` — the target amount `prizeRecipe` is checked against. */
    prizeDiamonds: integer('prize_diamonds'),
    /**
     * Set only for `prizeType = 'diamonds'`. Resolved and pinned to real
     * `base_products` rows at save time, exactly like a combo's recipe or a
     * Level Pass checkpoint's reward recipe (`saveLevelPassCheckpoints`) —
     * the admin form only ever deals in plain denominations.
     */
    prizeRecipe: jsonb('prize_recipe').$type<{ baseProductId: string; diamondsBase: number }[]>(),
    opensAt: timestamp('opens_at', { withTimezone: true }).notNull(),
    closesAt: timestamp('closes_at', { withTimezone: true }).notNull(),
    status: giveawayStatus('status').notNull().default('draft'),
    drawnAt: timestamp('drawn_at', { withTimezone: true }),
    drawnByAdminId: uuid('drawn_by_admin_id').references(() => adminUsers.id, { onDelete: 'set null' }),
    cancelReason: text('cancel_reason'),
    createdByAdminId: uuid('created_by_admin_id')
      .notNull()
      .references(() => adminUsers.id, { onDelete: 'restrict' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('giveaways_status_closes_idx').on(t.status, t.closesAt)],
);

/**
 * One row per `(giveaway, player)`, accumulated via upsert as a player buys
 * more entries in the same giveaway — `entryCount` is this player's number of
 * chances in the draw; `ticketsSpent` is the running total they've paid in.
 * The real per-purchase audit trail is `ticketTransactions`, not this table.
 *
 * `freeFireId`/`freeFireNickname` are captured and verified (against the
 * provider, same call checkout uses) on a player's FIRST entry into a given
 * giveaway and never overwritten after — the client asked for this
 * specifically so a prize is delivered to an ID the winner actually proved
 * was theirs, which is not always the same as the account's linked season ID.
 */
export const giveawayEntries = pgTable(
  'giveaway_entries',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    giveawayId: uuid('giveaway_id')
      .notNull()
      .references(() => giveaways.id, { onDelete: 'restrict' }),
    playerProfileId: uuid('player_profile_id')
      .notNull()
      .references(() => playerProfiles.id, { onDelete: 'restrict' }),
    entryCount: integer('entry_count').notNull(),
    ticketsSpent: integer('tickets_spent').notNull(),
    freeFireId: text('free_fire_id'),
    freeFireNickname: text('free_fire_nickname'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex('giveaway_entries_giveaway_player_idx').on(t.giveawayId, t.playerProfileId)],
);

/**
 * One row per winner of a giveaway — `winnerCount` of these are created in
 * one `drawWinners` call. Delivery is tracked per winner, not per giveaway:
 * for `prizeType = 'manual'` an admin marks each one delivered by hand; for
 * `prizeType = 'diamonds'` the worker's two-phase sweep
 * (`giveaway-prize-delivery.ts`, mirrors `level-pass.ts`'s reward delivery)
 * creates a real `$0` order per winner and closes the loop once it completes.
 */
export const giveawayWinners = pgTable(
  'giveaway_winners',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    giveawayId: uuid('giveaway_id')
      .notNull()
      .references(() => giveaways.id, { onDelete: 'restrict' }),
    playerProfileId: uuid('player_profile_id')
      .notNull()
      .references(() => playerProfiles.id, { onDelete: 'restrict' }),
    /** Snapshot of `giveawayEntries.freeFireId` at draw time — where the prize actually gets sent. */
    freeFireId: text('free_fire_id').notNull(),
    /** Display order only (1..winnerCount), not a prize tier — every winner gets the same prize. */
    position: integer('position').notNull(),
    /** `giveaways.prizeValueCents` frozen at draw time, so a later edit can't change an already-decided winner's cost. */
    costCentsSnapshot: integer('cost_cents_snapshot').notNull(),
    deliveryStatus: giveawayWinnerDeliveryStatus('delivery_status').notNull().default('pending'),
    /** Set only for `prizeType = 'diamonds'` — the `$0` order delivering this winner's prize. */
    deliveryOrderId: uuid('delivery_order_id').references(() => orders.id, { onDelete: 'set null' }),
    deliveryNote: text('delivery_note'),
    deliveredAt: timestamp('delivered_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex('giveaway_winners_giveaway_player_idx').on(t.giveawayId, t.playerProfileId)],
);

// ── Golden Tickets ledger ────────────────────────────────────────────────────

export const ticketTransactionType = pgEnum('ticket_transaction_type', [
  'purchase', // earned from a delivered order
  'entry', // spent entering a giveaway
  'return', // entry refunded — giveaway cancelled or minimum not reached
  'reversal', // order refunded/charged back — undoes a 'purchase' row
  'admin_adjustment',
]);

/**
 * Golden Tickets — same append-only-ledger-with-resulting-balance convention
 * as `level_pass_lp_transactions`, and awarded/reversed at the exact same
 * call sites (see `level-pass-store.ts`'s `applyDecision` and
 * `order-reversal-store.ts`). Lifetime, not seasonal — tickets don't expire,
 * per spec — so the running balance lives on `player_profiles`, not
 * `season_player_stats`.
 */
export const ticketTransactions = pgTable(
  'ticket_transactions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    playerProfileId: uuid('player_profile_id')
      .notNull()
      .references(() => playerProfiles.id, { onDelete: 'restrict' }),
    type: ticketTransactionType('type').notNull(),
    /** Signed: positive for purchase/return, negative for entry/reversal. */
    amount: integer('amount').notNull(),
    resultingBalance: integer('resulting_balance').notNull(),
    orderId: uuid('order_id').references(() => orders.id, { onDelete: 'set null' }),
    /** Set on 'entry'/'return' rows only — traceability for the giveaway ledger, not an idempotency guard (see giveaways.status below). */
    giveawayId: uuid('giveaway_id').references(() => giveaways.id, { onDelete: 'set null' }),
    adminId: uuid('admin_id').references(() => adminUsers.id, { onDelete: 'set null' }),
    reason: text('reason'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('ticket_tx_player_idx').on(t.playerProfileId, t.createdAt),
    // One row per (order, type): an order gets exactly one 'purchase' row and,
    // if later reversed, exactly one 'reversal' row — this is the idempotency
    // guard, same role as `level_pass_lp_tx_order_idx`.
    uniqueIndex('ticket_tx_order_type_idx').on(t.orderId, t.type),
  ],
);

// ── Vendor items (Module 3) ──────────────────────────────────────────────────

/**
 * Which third-party vendor fulfills an `item_catalog`/`item_order_details`
 * row. Added 2026-12-30 alongside SixoFF as the item shop's second vendor —
 * see the "SixoFF — second vendor for the item shop" plan for why the
 * generic `vendor*` columns below replaced the original RocketPass-only
 * ones rather than sitting alongside them.
 */
export const itemVendor = pgEnum('item_vendor', ['rocketpass', 'sixoff']);

export const itemFulfillmentStatus = pgEnum('item_fulfillment_status', [
  'pending',
  'processing',
  'delivered',
  'partial',
  'failed',
  'awaiting_stock',
  // RocketPass's own `CANCELLED` order status — discovered in its OpenAPI
  // spec after this enum's other values were written against its docs page
  // alone.
  'cancelled',
]);

/**
 * The item-specific half of an `orders` row with `order_type = 'item'` — a
 * vendor SKU (Evo Crate/Shard, Booyah Pass, membership card) rather than a
 * diamond combo. 1:1 with `orders`; everything else (payment, webhook
 * handling, expiry) reuses the existing pipeline untouched — see the plan's
 * "item orders extend `orders`, they don't fork it" decision.
 */
export const itemOrderDetails = pgTable(
  'item_order_details',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    orderId: uuid('order_id')
      .notNull()
      .references(() => orders.id, { onDelete: 'cascade' }),
    /** Which vendor this order was placed with — `item_catalog.vendor` at purchase time. */
    vendor: itemVendor('vendor').notNull().default('rocketpass'),
    itemSku: text('item_sku').notNull(),
    /** Frozen at purchase time — same discipline as `orders.comboSnapshot`. */
    itemNameSnapshot: text('item_name_snapshot').notNull(),
    quantity: integer('quantity').notNull().default(1),
    /** Null for memberships, and for any vendor/item where `item_catalog.region_required` is false. */
    region: text('region'),
    unitPriceSnapshotCents: integer('unit_price_snapshot_cents').notNull(),
    /**
     * The vendor's own charge, converted to MXN cents at purchase time (ARS
     * via the admin-set rate for RocketPass, USD via the existing diamond
     * fx rate for SixoFF — see `item-ordering.ts`) — same discipline as
     * `order_items.cost_usd`, and what `findUnprocessedOrders` subtracts from
     * the sale price to compute Level Pass LP/Golden Tickets for item orders,
     * exactly like a diamond order's profit.
     */
    unitCostCentsSnapshot: integer('unit_cost_cents_snapshot').notNull().default(0),
    /** The vendor's own order id (RocketPass's `order_id` / SixoFF's `id`) — `rocketpass_order_id` renamed 2026-12-30 once a second vendor existed. */
    vendorOrderId: text('vendor_order_id'),
    fulfillmentStatus: itemFulfillmentStatus('fulfillment_status').notNull().default('pending'),
    /** How many times `POST /orders` has been attempted — the retry cap `fulfillItemOrder` checks against. */
    attemptCount: integer('attempt_count').notNull().default(0),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex('item_order_details_order_idx').on(t.orderId)],
);

// ── Vendor catalog mirror ────────────────────────────────────────────────────

/**
 * The vendor's own item `kind`. Deliberately only `gift` and `membership`
 * are modelled anywhere in this codebase — RocketPass's own `level_pass`
 * kind (`level_pass_complete`, `lvl_6`…`lvl_30`) is its unrelated Free Fire
 * battle-pass product, confusingly named like LevelUp Store's own Level
 * Pass, and out of scope for this build (see the new-features plan).
 * SixoFF's `gift`/`membership`-typed products map onto the same two values
 * — renamed from `rocketpass_item_kind` 2026-12-30 once a second vendor
 * confirmed it wasn't RocketPass-specific after all.
 */
export const itemCatalogKind = pgEnum('item_catalog_kind', ['gift', 'membership']);

/**
 * A mirror of one vendor's own catalog entry for one canonical item, kept
 * locally so the storefront never calls the vendor on a page render. `sku`
 * is the vendor's own item identifier (RocketPass's `item` value — `crate`,
 * `token`, `pass`, `weekly_basic`, `weekly`, `monthly` — or SixoFF's numeric
 * product id) — the one field `item_order_details.item_sku` is frozen from
 * at purchase time. `vendorItemName` is kept purely for reference — the
 * customer-facing name lives on `catalog_items.display_name` instead.
 * `vendorAvailable` is what the vendor itself currently reports; whether
 * this *specific* source is the one actually used for a purchase is
 * `catalog_items.active_vendor`, not a per-row switch here.
 *
 * `vendor`/`vendorItemName`/`vendorAvailable`/`vendorCostAmount`/
 * `vendorCostCurrency`/`regionRequired` were added/renamed 2026-12-30 when
 * SixoFF became this shop's second vendor. `displayName`/`priceMxnCents`/
 * `active` moved out to the new `catalog_items` table the next day
 * (2026-12-31), once it turned out SixoFF was meant as a *backup fulfillment
 * source* for the same 6 products, not a second set of items to sell —
 * `minQuantity` stayed here, see its own doc comment for why — see the
 * "SixoFF as RocketPass backup" plan for the rest.
 */
/**
 * One row per real-world item the storefront sells (6 today: Pase Booyah,
 * Evo Crate, Evo Shard, 3 membership cards) — the customer-facing identity
 * Jose asked for 2026-12-31: "the same six products" with one price each,
 * regardless of which vendor actually fulfills a given order. `item_catalog`
 * rows (below) are the vendor-specific fulfillment sources for one of
 * these; `activeVendor` says which source today's purchases actually use.
 * Mirrors the diamond side's `base_products`/provider-failover split, but
 * manually toggled here rather than health-monitored — see the "SixoFF as
 * RocketPass backup" plan for why automatic failover was deferred.
 */
export const catalogItems = pgTable('catalog_items', {
  id: uuid('id').primaryKey().defaultRandom(),
  /** Stable, vendor-independent slug (`pase_booyah`, `evo_crate`, …) — the storefront URL/SKU, unlike either vendor's own item id. */
  canonicalKey: text('canonical_key').notNull().unique(),
  displayName: text('display_name').notNull(),
  kind: itemCatalogKind('kind').notNull(),
  /** The customer's sale price, in MXN cents — admin-typed, one price regardless of which vendor fulfills it. Null until set, same as before. */
  priceMxnCents: integer('price_mxn_cents'),
  active: boolean('active').notNull().default(true),
  /** Which vendor's `item_catalog` row actually fulfills a purchase of this item today — admin-toggled, not automatic. */
  activeVendor: itemVendor('active_vendor').notNull().default('rocketpass'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export const itemCatalog = pgTable(
  'item_catalog',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    sku: text('sku').notNull().unique(),
    vendor: itemVendor('vendor').notNull().default('rocketpass'),
    /** Which canonical item (above) this is a fulfillment source for — one row per (catalogItem, vendor). */
    catalogItemId: uuid('catalog_item_id')
      .notNull()
      .references(() => catalogItems.id, { onDelete: 'restrict' }),
    vendorItemName: text('vendor_item_name').notNull(),
    kind: itemCatalogKind('kind').notNull(),
    /**
     * Last cost the vendor reported for one unit, vendor-synced, never
     * hand-edited — ARS for RocketPass, USD for SixoFF (see
     * `vendorCostCurrency`). Converted to MXN cost at order time in
     * `item-ordering.ts`, same discipline as `order_items.cost_usd`.
     */
    vendorCostAmount: numeric('vendor_cost_amount', { precision: 12, scale: 4 }).notNull(),
    /** `'ARS'` for RocketPass rows, `'USD'` for SixoFF's — which rate `item-ordering.ts` converts `vendorCostAmount` with. */
    vendorCostCurrency: text('vendor_cost_currency').notNull().default('ARS'),
    maxQuantity: integer('max_quantity').notNull(),
    /**
     * LevelUp's own minimum order quantity for this vendor source — never
     * written by the catalog sync (unlike `maxQuantity`, which is the
     * vendor's own per-item cap). Admin-set. Deliberately kept per-vendor
     * rather than moved to `catalog_items` 2026-12-31: the original reason
     * (RocketPass's own per-"cuenta emisora" gift-sending overhead isn't
     * worth it below a minimum order size) is a RocketPass-specific
     * operating cost, not a universal rule — it shouldn't follow the item to
     * SixoFF if the active vendor is ever switched.
     */
    minQuantity: integer('min_quantity').notNull().default(1),
    vendorAvailable: boolean('vendor_available').notNull().default(true),
    /**
     * Whether a storefront purchase of this item must collect a region.
     * RocketPass's `gift`-kind items need one; SixoFF's don't (its orders
     * auto-resolve the player's real region server-side) — confirmed live
     * 2026-12-30, which is why this is its own per-item flag rather than
     * derived from `kind`. Always `false` for `kind = 'membership'` regardless
     * of vendor.
     */
    regionRequired: boolean('region_required').notNull().default(true),
    lastSyncedAt: timestamp('last_synced_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex('item_catalog_catalog_item_vendor_idx').on(t.catalogItemId, t.vendor)],
);

/**
 * Per-region stock for a catalog item — split out from `item_catalog` since
 * this changes on a much shorter sync interval than price/name do, and a
 * membership SKU simply has no rows here (RocketPass reports
 * `stock_by_region: null` for those).
 */
export const itemStock = pgTable(
  'item_stock',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    itemCatalogId: uuid('item_catalog_id')
      .notNull()
      .references(() => itemCatalog.id, { onDelete: 'cascade' }),
    region: text('region').notNull(),
    quantity: integer('quantity').notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex('item_stock_item_region_idx').on(t.itemCatalogId, t.region)],
);
