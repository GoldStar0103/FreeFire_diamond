/**
 * Sales/accounting reports for the admin panel — day/week/month/custom-range
 * statements: gross and net sales, recharge cost, an *estimated* payment-
 * platform fee, and a detailed movement history.
 *
 * "Estimated" is not a hedge — there is no per-gateway fee tracking in this
 * system (no balance-transaction lookups), so the fee figure is computed from
 * each gateway's own published Mexico rates, not read back from a real
 * charge. Label it that way everywhere it's shown. Exact, per-charge fees are
 * a separate, pricier feature (reading each charge's real balance transaction
 * back from the gateway) that this deliberately does not attempt.
 */

import { and, eq, gte, inArray, isNull, lt, notInArray, or, sql } from 'drizzle-orm';
import { GIVEAWAY_PRIZE_COMBO_KEY, LEVEL_PASS_REWARD_COMBO_KEY, resolveFxRateForDate } from '@levelup/engine';
import type { Database } from '../index.js';
import { financialLedgerEntries, itemOrderDetails, orderItems, orders, payments } from '../schema.js';
import { getFxRate } from './payment-settings.js';
import { listFxRateLocksInRange } from './fx-rate-locks.js';
import type { DateRange } from './mexico-city-time.js';

/** Synthetic `orders.comboKey`s that deliver something free (a reward or a prize), never counted as a sale. */
const NON_SALE_COMBO_KEYS = [LEVEL_PASS_REWARD_COMBO_KEY, GIVEAWAY_PRIZE_COMBO_KEY];

/**
 * `notInArray(orders.comboKey, NON_SALE_COMBO_KEYS)` alone silently drops
 * every row with a NULL `comboKey` — SQL's `NULL NOT IN (...)` evaluates to
 * NULL, which `WHERE` treats as false. Every RocketPass item order has
 * `comboKey = null` (it has no combo), so that bare check was excluding
 * item orders from gross sales entirely, not just under-costing them. A real
 * bug found via a failing test, not by inspection — this explicit `OR
 * isNull(...)` is the fix.
 */
function notASyntheticOrder() {
  return or(isNull(orders.comboKey), notInArray(orders.comboKey, NON_SALE_COMBO_KEYS));
}

// ── estimated gateway fees ───────────────────────────────────────────────────

/**
 * Published Mexico rates per gateway, plus 16% IVA (Mexican law applies VAT
 * to a gateway's own fees). Revisit if a gateway changes these — that's why
 * this lives in one small table, not scattered arithmetic.
 *
 * Stripe: checked 2026-09-15 against stripe.com/mx/pricing and
 * stripe.com/mx/pricing/local-payment-methods.
 *
 * Mercado Pago: checked 2026-09-24 against mercadopago.com.mx's own
 * published Checkout Pro rate for cash/OXXO payments (3.49% + $4.00 MXN);
 * checked again 2026-09-27 that the same rate applies to SPEI transfers
 * through Checkout Pro (Mercado Pago's own docs: SPEI and Mercado Pago
 * balance are charged the same as card, "no hay descuento por estos
 * métodos"). Card joined Checkout Pro 2026-11-26 — its rate below reuses the
 * same 3.49% + $4.00 MXN figure confirmed against the embedded flow (see the
 * 'mercadopago-embedded' entry's own comment), same merchant account and
 * published rate card, not independently re-checked against a real
 * Checkout-Pro card charge yet — worth confirming once real volume flows
 * through this path.
 */
const IVA = 1.16;
const FEE_RATES: Record<string, Record<string, { pct: number; fixedCents: number }>> = {
  stripe: {
    card: { pct: 0.036, fixedCents: 300 }, // 3.6% + $3.00 MXN
    oxxo: { pct: 0.04, fixedCents: 300 }, // 4% + $3.00 MXN
    spei: { pct: 0, fixedCents: 700 }, // $7.00 MXN flat
  },
  mercadopago: {
    oxxo: { pct: 0.0349, fixedCents: 400 }, // 3.49% + $4.00 MXN
    spei: { pct: 0.0349, fixedCents: 400 }, // 3.49% + $4.00 MXN — same as OXXO on Checkout Pro
    card: { pct: 0.0349, fixedCents: 400 }, // same published rate, reused from mercadopago-embedded below
  },
  // Confirmed 2026-11-23 directly against Jose's own account (Mercado
  // Pago's in-dashboard fee simulator, not a published generic rate): card
  // (crédito/débito) and SPEI both quote 3.49% + $4.00 MXN + IVA at instant
  // settlement — verified against a real $100 example (simulator's net
  // $91.31 matches (100*0.0349 + 4.00) * 1.16 = $8.69 exactly). Same figure
  // for both methods, so no need to split them further unless a different
  // settlement speed is ever used.
  'mercadopago-embedded': {
    card: { pct: 0.0349, fixedCents: 400 },
    spei: { pct: 0.0349, fixedCents: 400 },
  },
};

/**
 * `gateway` is null for the manual comprobante flow — schema.ts's own comment
 * on that column. Exported for reuse by level-pass-store.ts: Level Pass's
 * per-order profit estimate must use the exact same fee figure Contabilidad
 * shows, or the two would silently disagree about what one order actually
 * earned.
 */
export function estimateFeeCents(gateway: string | null, method: string, amountCents: number): number {
  if (!gateway) return 0;
  const rate = FEE_RATES[gateway]?.[method];
  if (!rate) return 0; // no published rate for this gateway/method yet (e.g. paypal, unimplemented)
  return Math.round((amountCents * rate.pct + rate.fixedCents) * IVA);
}

// ── shared gross/cost/fee totals ─────────────────────────────────────────────

export interface SalesTotals {
  grossSalesCents: number;
  /** Recharge cost, converted to MXN at the current settings rate. */
  recargaCostCents: number;
  /** True when at least one item's cost is missing — recargaCostCents is a floor, not exact. */
  costDataIncomplete: boolean;
  estimatedFeeCents: number;
  netSalesCents: number;
  totalsByMethod: Array<{ method: string; gateway: string | null; totalCents: number; count: number }>;
  /** Per completed order: USD cost sum (only orders with at least one costed item). Diamond orders only. Informational display only — see `costCentsByOrder` for the actual MXN cost used in totals. */
  costByOrder: Map<string, number>;
  /**
   * Per completed order: recharge cost already converted to MXN cents, at
   * whichever rate actually applies to that order's completion day — the
   * locked rate if that day (or its week) was closed via `fx-rate-locks.ts`,
   * otherwise the current live rate. Diamond orders only, disjoint from
   * `itemCostCentsByOrder`. This, not `costByOrder * fxRate`, is the number
   * every caller should use.
   */
  costCentsByOrder: Map<string, number>;
  /**
   * Per completed order: RocketPass item cost, already in MXN cents (no
   * fxRate conversion needed, unlike `costByOrder`'s USD) —
   * `item_order_details.unit_cost_cents_snapshot * quantity`. Item orders
   * only, disjoint from `costByOrder`.
   */
  itemCostCentsByOrder: Map<string, number>;
  /** Per completed order: the settled payment's method/gateway, for per-order enrichment. */
  paymentInfoByOrder: Map<string, { method: string; gateway: string | null }>;
  /** Per completed order: the settled payment's estimated fee. */
  feeByOrder: Map<string, number>;
  /** The live rate, used for any order whose day isn't covered by an `fx_rate_locks` row. */
  fxRate: number;
}

/**
 * Gross sales, recharge cost, and estimated payment-platform fee for
 * `completed` orders in `range` — shared by the Inicio dashboard's daily tile
 * and the Contabilidad report so both screens always agree on the same
 * figures for the same range. Two independent implementations of "today's
 * sales" disagreeing with each other is exactly the class of bug
 * mexico-city-time.ts's own doc comment describes for the day-boundary
 * calculation; this avoids the same mistake for the money itself.
 */
export async function getSalesTotals(db: Database, range: DateRange): Promise<SalesTotals> {
  const [fxRate, fxRateLocks] = await Promise.all([getFxRate(db), listFxRateLocksInRange(db, range)]);

  // This is a sales/revenue report — completed is the FSM's recognition
  // point (matches the existing Inicio dashboard tile).
  // A Level Pass reward order is not a sale — it carries a real recharge
  // cost but zero price, which would understate net sales if counted here.
  // Its cost is recorded separately as a `financial_ledger_entries` expense
  // once granted; see level-pass.ts's own note on why.
  //
  // `refunded` is included on purpose. A sale reversed weeks later really was
  // made on its own day, and its recharge cost and payment fee were really
  // incurred and never come back — dropping it from the original statement
  // would silently restate a closed period AND hide the loss. The money going
  // back out is posted instead as an `order_refund` ledger entry on the day it
  // happens; see `reverseCompletedOrder`.
  const completedFilter = and(
    inArray(orders.status, ['completed', 'refunded']),
    gte(orders.completedAt, range.start),
    lt(orders.completedAt, range.end),
    notASyntheticOrder(),
  );

  const [gross] = await db
    .select({ totalCents: sql<string>`COALESCE(SUM(${orders.priceMxnCents}), 0)::text` })
    .from(orders)
    .where(completedFilter);
  const grossSalesCents = Number(gross?.totalCents ?? 0);

  const costRows = await db
    .select({
      orderId: orderItems.orderId,
      costUsd: orderItems.costUsd,
      completedAt: orders.completedAt,
    })
    .from(orderItems)
    .innerJoin(orders, eq(orders.id, orderItems.orderId))
    .where(completedFilter);

  let costDataIncomplete = false;
  const costByOrder = new Map<string, number>();
  const costCentsByOrder = new Map<string, number>();
  for (const row of costRows) {
    // Loose check: a genuinely-null numeric column can come back as either
    // `null` or `undefined` depending on the driver, and both mean "no cost
    // recorded for this item" — never coerce either into NaN via Number().
    if (row.costUsd == null) {
      costDataIncomplete = true;
      continue;
    }
    const usd = Number(row.costUsd);
    costByOrder.set(row.orderId, (costByOrder.get(row.orderId) ?? 0) + usd);

    // Converted at whichever rate actually applied on the day THIS order
    // completed — the locked rate if that day/week was closed, otherwise the
    // live rate. Summing `usd * fxRate` once across the whole range (the old
    // approach) is exactly the bug Jose reported: a rate change made today
    // would silently restate every past order's cost, locked or not.
    const rate = resolveFxRateForDate(fxRateLocks, row.completedAt!, fxRate);
    const cents = Math.round(usd * rate * 100);
    costCentsByOrder.set(row.orderId, (costCentsByOrder.get(row.orderId) ?? 0) + cents);
  }
  const recargaDiamondCostCents = [...costCentsByOrder.values()].reduce((sum, c) => sum + c, 0);
  // RocketPass item orders have no `order_items` row at all — their cost
  // lives in `item_order_details` instead, already in MXN cents (frozen at
  // order time from `priceArs * arsRate`, see `item-ordering.ts`), so it
  // never needs `fxRate`. Before this query existed, an item order's revenue
  // was counted in `grossSalesCents` while its cost was silently dropped —
  // net profit was overstated by the full cost of every completed item
  // order. This closes that gap.
  const itemCostRows = await db
    .select({
      orderId: itemOrderDetails.orderId,
      quantity: itemOrderDetails.quantity,
      unitCostCentsSnapshot: itemOrderDetails.unitCostCentsSnapshot,
    })
    .from(itemOrderDetails)
    .innerJoin(orders, eq(orders.id, itemOrderDetails.orderId))
    .where(completedFilter);

  let itemCostCentsTotal = 0;
  const itemCostCentsByOrder = new Map<string, number>();
  for (const row of itemCostRows) {
    const cost = row.unitCostCentsSnapshot * row.quantity;
    itemCostCentsTotal += cost;
    itemCostCentsByOrder.set(row.orderId, cost);
  }

  const recargaCostCents = recargaDiamondCostCents + itemCostCentsTotal;

  // The PAID payment per order — never sum across attempts. An order can have
  // a failed/expired try before a successful retry; only the row that
  // actually settled represents real money and a real processor fee.
  const paidRows = await db
    .select({
      orderId: payments.orderId,
      method: payments.method,
      gateway: payments.gateway,
      amountReceivedCents: payments.amountReceivedCents,
    })
    .from(payments)
    .innerJoin(orders, eq(orders.id, payments.orderId))
    .where(and(completedFilter, eq(payments.status, 'paid')));

  let estimatedFeeCents = 0;
  // Keyed by method+gateway, not method alone — a SPEI sale settled through
  // Stripe and one settled through Mercado Pago are different money movements
  // with different fees, and merging them into one "spei" bucket would hide
  // exactly the split the Contabilidad report exists to show. Real gap found
  // 2026-09-27: this used to be method-only, so once SPEI moved to Mercado
  // Pago its sales would have silently pooled with old Stripe-SPEI ones under
  // a single stale "SPEI (Stripe)" label.
  const methodTotals = new Map<string, { method: string; gateway: string | null; totalCents: number; count: number }>();
  const feeByOrder = new Map<string, number>();
  const paymentInfoByOrder = new Map<string, { method: string; gateway: string | null }>();
  for (const row of paidRows) {
    const amount = row.amountReceivedCents ?? 0;
    const fee = estimateFeeCents(row.gateway, row.method, amount);
    estimatedFeeCents += fee;
    feeByOrder.set(row.orderId, fee);
    paymentInfoByOrder.set(row.orderId, { method: row.method, gateway: row.gateway });

    const key = `${row.method}:${row.gateway ?? ''}`;
    const bucket = methodTotals.get(key) ?? { method: row.method, gateway: row.gateway, totalCents: 0, count: 0 };
    bucket.totalCents += amount;
    bucket.count += 1;
    methodTotals.set(key, bucket);
  }

  const netSalesCents = grossSalesCents - recargaCostCents - estimatedFeeCents;

  return {
    grossSalesCents,
    recargaCostCents,
    costDataIncomplete,
    estimatedFeeCents,
    netSalesCents,
    totalsByMethod: [...methodTotals.values()],
    costByOrder,
    costCentsByOrder,
    itemCostCentsByOrder,
    paymentInfoByOrder,
    feeByOrder,
    fxRate,
  };
}

// ── status buckets, matching the client's own three words ────────────────────

const PENDING_STATUSES = [
  'pending_payment',
  'payment_confirmed',
  'processing',
  'partially_delivered',
  'needs_review',
];
// `refunded` sits here rather than under "completed": the order was delivered
// and then undone, so for a volume count it did not end up as a sale.
const CANCELLED_STATUSES = ['cancelled', 'payment_expired', 'refund_required', 'refunded'];

export interface AccountingMovement {
  orderNumber: string;
  comboName: string;
  priceMxnCents: number;
  status: string;
  paymentMethod: string | null;
  paymentGateway: string | null;
  costUsd: number | null;
  estimatedFeeCents: number;
  /**
   * Price minus recharge cost minus estimated fee, for THIS order. Exact for
   * transfer/OXXO (no processing fee — the client enters their own recharge
   * cost per combo, so the subtraction is exact); an estimate for card, same
   * caveat as `estimatedFeeCents`. Null only when this order's cost is
   * unknown (see `costDataIncomplete`) — never silently treated as zero cost,
   * which would overstate the profit shown.
   */
  netProfitCents: number | null;
  completedAt: Date;
}

export interface AccountingSummary {
  grossSalesCents: number;
  /** Recharge cost, converted to MXN at the current settings rate. */
  recargaCostCents: number;
  /** True when at least one item's cost is missing — recargaCostCents is a floor, not exact. */
  costDataIncomplete: boolean;
  estimatedFeeCents: number;
  netSalesCents: number;
  estimatedProfitCents: number;
  /**
   * Level Pass reward expense granted in this range, as a POSITIVE cost.
   * The ledger stores expenses signed negative; this is flipped once here so
   * every caller reads it the same way round as `recargaCostCents`.
   */
  levelPassRewardCostCents: number;
  /** Giveaway prize value posted on delivery in this range, as a POSITIVE cost — same sign convention as `levelPassRewardCostCents`. */
  giveawayPrizeCostCents: number;
  /** Manual operating expenses recorded in this range, as a positive cost. */
  otherExpensesCents: number;
  /** Manual income recorded in this range. */
  manualIncomeCents: number;
  /**
   * Money returned for sales reversed in this range, as a positive cost. The
   * original sale stays booked on its own day — see the `completedFilter`
   * note — so this is the whole of the reversal's effect on the P&L.
   */
  orderRefundsCents: number;
  /**
   * The spec's "real net profit": sales profit less Level Pass reward cost,
   * refunds and other expenses, plus any manual income. Inherits the
   * `costDataIncomplete` caveat from `netSalesCents`.
   */
  realNetProfitCents: number;
  /** realNetProfit / grossSales as a percentage. Null when there were no sales. */
  netMarginPct: number | null;
  orderCounts: { completed: number; pending: number; cancelled: number };
  totalsByMethod: Array<{ method: string; gateway: string | null; totalCents: number; count: number }>;
  movements: AccountingMovement[];
}

interface LedgerTotals {
  levelPassRewardCostCents: number;
  giveawayPrizeCostCents: number;
  otherExpensesCents: number;
  manualIncomeCents: number;
  orderRefundsCents: number;
}

/**
 * The reward/adjustment side of the P&L, which `orders` cannot express.
 *
 * Dated by `occurred_at` — the moment the reward was actually granted — so a
 * reward crossed on Monday but delivered on Tuesday lands on Tuesday's
 * statement, which is what the spec asks for ("reward costs are recorded on
 * the date the reward is actually granted").
 */
async function getLedgerTotals(db: Database, range: DateRange): Promise<LedgerTotals> {
  const rows = await db
    .select({
      entryType: financialLedgerEntries.entryType,
      totalCents: sql<string>`COALESCE(SUM(${financialLedgerEntries.amountCents}), 0)::text`,
    })
    .from(financialLedgerEntries)
    .where(
      and(
        gte(financialLedgerEntries.occurredAt, range.start),
        lt(financialLedgerEntries.occurredAt, range.end),
      ),
    )
    .groupBy(financialLedgerEntries.entryType);

  const totals: LedgerTotals = {
    levelPassRewardCostCents: 0,
    giveawayPrizeCostCents: 0,
    otherExpensesCents: 0,
    manualIncomeCents: 0,
    orderRefundsCents: 0,
  };
  for (const row of rows) {
    const signed = Number(row.totalCents);
    if (row.entryType === 'level_pass_reward') totals.levelPassRewardCostCents = -signed;
    else if (row.entryType === 'giveaway_prize') totals.giveawayPrizeCostCents = -signed;
    else if (row.entryType === 'manual_expense') totals.otherExpensesCents = -signed;
    else if (row.entryType === 'manual_income') totals.manualIncomeCents = signed;
    else if (row.entryType === 'order_refund') totals.orderRefundsCents = -signed;
  }
  return totals;
}

/**
 * Known, deliberate v1 limitation: the order status machine (see
 * packages/engine/src/states.ts) has no transition from `completed` to a
 * refunded/charged-back state — a dispute on an already-delivered order has
 * nowhere to land today, and would keep counting as revenue here forever.
 * Acceptable to ship without solving; not something to discover by surprise
 * later, so it's written down here rather than only in the design notes.
 */
export async function getAccountingSummary(
  db: Database,
  range: DateRange,
): Promise<AccountingSummary> {
  const [totals, ledger] = await Promise.all([getSalesTotals(db, range), getLedgerTotals(db, range)]);

  // Order-volume counts: by CREATED date, not completed — a pending order in
  // this range has no completedAt yet, so filtering all three buckets by
  // completedAt would silently drop every non-completed order from the count.
  const statusRows = await db
    .select({ status: orders.status, n: sql<string>`COUNT(*)::text` })
    .from(orders)
    .where(and(gte(orders.createdAt, range.start), lt(orders.createdAt, range.end), notASyntheticOrder()))
    .groupBy(orders.status);

  const orderCounts = { completed: 0, pending: 0, cancelled: 0 };
  for (const row of statusRows) {
    const n = Number(row.n);
    if (row.status === 'completed') orderCounts.completed += n;
    else if (PENDING_STATUSES.includes(row.status)) orderCounts.pending += n;
    else if (CANCELLED_STATUSES.includes(row.status)) orderCounts.cancelled += n;
  }

  const completedFilter = and(
    eq(orders.status, 'completed'),
    gte(orders.completedAt, range.start),
    lt(orders.completedAt, range.end),
    notASyntheticOrder(),
  );

  const movementRows = await db
    .select({
      orderNumber: orders.orderNumber,
      comboSnapshot: orders.comboSnapshot,
      priceMxnCents: orders.priceMxnCents,
      status: orders.status,
      id: orders.id,
      completedAt: orders.completedAt,
    })
    .from(orders)
    .where(completedFilter)
    .orderBy(orders.completedAt);

  const movements: AccountingMovement[] = movementRows.map((row) => {
    const snapshot = row.comboSnapshot as { name?: string };
    const payment = totals.paymentInfoByOrder.get(row.id);
    const costUsd = totals.costByOrder.get(row.id);
    const costCents = totals.costCentsByOrder.get(row.id);
    const itemCostCents = totals.itemCostCentsByOrder.get(row.id);
    const estimatedFeeCents = totals.feeByOrder.get(row.id) ?? 0;
    const netProfitCents =
      itemCostCents !== undefined
        ? row.priceMxnCents - itemCostCents - estimatedFeeCents
        : costCents === undefined
          ? null
          : row.priceMxnCents - costCents - estimatedFeeCents;

    return {
      orderNumber: row.orderNumber,
      comboName: snapshot.name ?? 'Recarga',
      priceMxnCents: row.priceMxnCents,
      status: row.status,
      paymentMethod: payment?.method ?? null,
      paymentGateway: payment?.gateway ?? null,
      costUsd: costUsd ?? null,
      estimatedFeeCents,
      netProfitCents,
      // Safe: completedFilter already requires completedAt to be non-null and in range.
      completedAt: row.completedAt!,
    };
  });

  const realNetProfitCents =
    totals.netSalesCents -
    ledger.levelPassRewardCostCents -
    ledger.giveawayPrizeCostCents -
    ledger.otherExpensesCents -
    ledger.orderRefundsCents +
    ledger.manualIncomeCents;

  return {
    grossSalesCents: totals.grossSalesCents,
    recargaCostCents: totals.recargaCostCents,
    costDataIncomplete: totals.costDataIncomplete,
    estimatedFeeCents: totals.estimatedFeeCents,
    netSalesCents: totals.netSalesCents,
    estimatedProfitCents: totals.netSalesCents,
    levelPassRewardCostCents: ledger.levelPassRewardCostCents,
    giveawayPrizeCostCents: ledger.giveawayPrizeCostCents,
    otherExpensesCents: ledger.otherExpensesCents,
    manualIncomeCents: ledger.manualIncomeCents,
    orderRefundsCents: ledger.orderRefundsCents,
    realNetProfitCents: realNetProfitCents,
    netMarginPct:
      totals.grossSalesCents > 0 ? (realNetProfitCents / totals.grossSalesCents) * 100 : null,
    orderCounts,
    totalsByMethod: totals.totalsByMethod,
    movements,
  };
}

// ── RocketPass item sales breakdown ─────────────────────────────────────────

export interface ItemSalesRow {
  itemSku: string;
  itemName: string;
  unitsSold: number;
  orderCount: number;
  grossRevenueCents: number;
  costCents: number;
  /** This SKU's share of `estimatedFeeCents` — each order's fee is attributed to its one SKU (every item order has exactly one). */
  feeCents: number;
  /** grossRevenueCents − costCents − feeCents, after-commission — matches `ItemSalesSummary.netProfitCents`'s accounting when summed across SKUs. */
  profitCents: number;
}

export interface ItemSalesSummary {
  grossSalesCents: number;
  costCents: number;
  estimatedFeeCents: number;
  /** grossSalesCents − costCents − estimatedFeeCents, for items alone — the counterpart to `AccountingSummary.realNetProfitCents`, scoped to RocketPass items. */
  netProfitCents: number;
  unitsSold: number;
  orderCount: number;
}

export interface ItemSalesReport {
  summary: ItemSalesSummary;
  bySku: ItemSalesRow[];
}

/**
 * The "Jose can see items separately from diamonds" report: a standalone
 * query (not folded into `getAccountingSummary`) so a caller that only wants
 * the overall, correct totals never has to pay for a per-SKU breakdown it
 * didn't ask for. Completed `orderType = 'item'` orders only, same
 * completed-or-refunded-in-range shape as `getSalesTotals`'s own filter,
 * minus the `NON_SALE_COMBO_KEYS` exclusion — no item order is ever a reward
 * or a giveaway prize (those stay `orderType = 'diamonds'`), so there is
 * nothing to exclude.
 */
export async function getItemSalesBreakdown(db: Database, range: DateRange): Promise<ItemSalesReport> {
  const completedFilter = and(
    inArray(orders.status, ['completed', 'refunded']),
    gte(orders.completedAt, range.start),
    lt(orders.completedAt, range.end),
    eq(orders.orderType, 'item'),
  );

  const rows = await db
    .select({
      orderId: orders.id,
      priceMxnCents: orders.priceMxnCents,
      itemSku: itemOrderDetails.itemSku,
      itemNameSnapshot: itemOrderDetails.itemNameSnapshot,
      quantity: itemOrderDetails.quantity,
      unitCostCentsSnapshot: itemOrderDetails.unitCostCentsSnapshot,
    })
    .from(orders)
    .innerJoin(itemOrderDetails, eq(itemOrderDetails.orderId, orders.id))
    .where(completedFilter);

  const bySku = new Map<string, ItemSalesRow>();
  // Every item order has exactly one `item_order_details` row (one SKU) —
  // confirmed via the 1:1 join above — so an order's fee attributes entirely
  // to the one SKU it belongs to, with nothing left over to split.
  const skuByOrder = new Map<string, string>();
  let grossSalesCents = 0;
  let costCents = 0;
  let unitsSold = 0;

  for (const row of rows) {
    const cost = row.unitCostCentsSnapshot * row.quantity;
    grossSalesCents += row.priceMxnCents;
    costCents += cost;
    unitsSold += row.quantity;
    skuByOrder.set(row.orderId, row.itemSku);

    const existing =
      bySku.get(row.itemSku) ??
      ({
        itemSku: row.itemSku,
        itemName: row.itemNameSnapshot,
        unitsSold: 0,
        orderCount: 0,
        grossRevenueCents: 0,
        costCents: 0,
        feeCents: 0,
        profitCents: 0,
      } satisfies ItemSalesRow);
    existing.itemName = row.itemNameSnapshot; // latest snapshot wins — cosmetic only
    existing.unitsSold += row.quantity;
    existing.orderCount += 1;
    existing.grossRevenueCents += row.priceMxnCents;
    existing.costCents += cost;
    bySku.set(row.itemSku, existing);
  }

  // Same fee-estimation pass as `getSalesTotals`, scoped to item orders only.
  const paidRows =
    rows.length === 0
      ? []
      : await db
          .select({
            orderId: payments.orderId,
            method: payments.method,
            gateway: payments.gateway,
            amountReceivedCents: payments.amountReceivedCents,
          })
          .from(payments)
          .where(and(inArray(payments.orderId, rows.map((r) => r.orderId)), eq(payments.status, 'paid')));

  let estimatedFeeCents = 0;
  for (const row of paidRows) {
    const fee = estimateFeeCents(row.gateway, row.method, row.amountReceivedCents ?? 0);
    estimatedFeeCents += fee;
    const sku = skuByOrder.get(row.orderId);
    const entry = sku ? bySku.get(sku) : undefined;
    if (entry) entry.feeCents += fee;
  }

  for (const row of bySku.values()) {
    row.profitCents = row.grossRevenueCents - row.costCents - row.feeCents;
  }

  return {
    summary: {
      grossSalesCents,
      costCents,
      estimatedFeeCents,
      netProfitCents: grossSalesCents - costCents - estimatedFeeCents,
      unitsSold,
      orderCount: rows.length,
    },
    bySku: [...bySku.values()].sort((a, b) => b.grossRevenueCents - a.grossRevenueCents),
  };
}
