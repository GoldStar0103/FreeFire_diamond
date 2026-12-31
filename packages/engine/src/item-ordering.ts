/**
 * Order creation for a vendor item (`orders.order_type = 'item'`) — shared by
 * every item vendor (RocketPass, SixoFF) since 2026-12-30.
 *
 * The item equivalent of `ordering.ts`'s `createOrder`. Three things are
 * frozen at creation and never re-read afterwards, same discipline as a
 * combo order: the item's name, its unit sale price in MXN cents (the
 * admin-typed `catalog_items.price_mxn_cents`, same manual-price model as
 * `combos.priceMxnCents` — no markup formula anymore, see `item-catalog-
 * queries.ts`'s doc comment), and its unit cost in MXN cents (the *active
 * vendor's* own charge, converted at the current rate for whichever currency
 * that vendor bills in) — `item_order_details.unit_cost_cents_snapshot` is
 * what `findUnprocessedOrders` later subtracts from the sale price to
 * compute Level Pass LP/Golden Tickets for this order, exactly like a
 * diamond order's profit.
 *
 * Callers pass a `canonicalKey` (`catalog_items.canonical_key`, e.g.
 * `pase_booyah`), not a vendor sku — since 2026-12-31, SixoFF is a backup
 * fulfillment source for the same 6 products RocketPass already sells, not a
 * second catalog (see the "SixoFF as RocketPass backup" plan). The store
 * resolves that to whichever vendor is `catalog_items.active_vendor` today;
 * `ItemForOrder.sku`/`.vendor` are that vendor's own, frozen into
 * `item_order_details` so fulfillment always calls the right vendor's API
 * regardless of which vendor is active by the time the order is processed.
 *
 * `arsRate`/`usdRate` are passed in rather than read from settings here, so
 * this stays a pure function over its inputs like `createOrder` — the caller
 * (the adapter or the web action) is responsible for fetching them first via
 * `getArsRate`/`getFxRate`. They're only used for the internal cost
 * snapshot now; the sale price itself is read straight off
 * `item.priceMxnCents`. `usdRate` only needs to be supplied when a SixoFF
 * item is actually being bought — see `resolveVendorRate`.
 *
 * There is no stock-reservation mechanism anywhere in this system (confirmed
 * against `item-fulfillment.ts`'s own design) — the stock check below is a
 * soft, advisory one against the last-synced mirror, and only runs at all
 * when `regionRequired` is true. Real availability is only ever settled at
 * the vendor's own order-time response, which is what `awaiting_stock`
 * already exists to handle.
 */

import { defaultOrderNumber, PLAYER_ID_PATTERN } from './ordering.js';
import type { PaymentMethod } from './payments.js';

export type { PaymentMethod };

export type ItemKind = 'gift' | 'membership';
export type ItemVendor = 'rocketpass' | 'sixoff';
export type VendorCostCurrency = 'ARS' | 'USD';

export interface ItemForOrder {
  id: string;
  sku: string;
  vendor: ItemVendor;
  displayName: string;
  kind: ItemKind;
  /** The vendor's last-synced price for one unit, in `vendorCostCurrency` — used only for the internal cost snapshot now. */
  vendorCostAmount: number;
  vendorCostCurrency: VendorCostCurrency;
  /** Admin-typed sale price for one unit, in MXN cents. Null means not priced yet — treated as unavailable. */
  priceMxnCents: number | null;
  maxQuantity: number;
  /** LevelUp's own minimum order quantity — admin-set, never vendor-synced. 1 means no minimum. */
  minQuantity: number;
  active: boolean;
  vendorAvailable: boolean;
  /** Whether checkout must collect/check a region for this item — see schema's own doc comment. Always empty `stockByRegion` when false. */
  regionRequired: boolean;
  /** Region code -> quantity. Always empty when `regionRequired` is false. */
  stockByRegion: Record<string, number>;
}

/** Converts `item.vendorCostAmount` to MXN using whichever rate matches its currency. */
export function resolveVendorRate(
  currency: VendorCostCurrency,
  rates: { arsRate: number; usdRate?: number },
): number {
  if (currency === 'ARS') return rates.arsRate;
  if (rates.usdRate == null) {
    throw new Error('usdRate is required to price a USD-denominated vendor item');
  }
  return rates.usdRate;
}

export interface CreateItemOrderInput {
  /** The storefront's own item identifier (`catalog_items.canonical_key`) — vendor-neutral, see `item-catalog-queries.ts`. */
  canonicalKey: string;
  quantity: number;
  /** Required for `kind === 'gift'`; ignored for `kind === 'membership'`. */
  region?: string | null;
  /** The Free Fire ID receiving the item — RocketPass's `target_uid`. */
  targetUid: string;
  targetNickname?: string | null;
  contactWhatsapp?: string | null;
  paymentMethod: PaymentMethod;
  /** Admin-created orders skip the storefront's own `active` gate, so they are marked. */
  source: 'storefront' | 'admin';
  tracking?: {
    fbp?: string | null;
    fbc?: string | null;
    clientIp?: string | null;
    userAgent?: string | null;
  };
  buyerProfileId?: string | null;
}

export interface ItemSnapshot {
  itemSku: string;
  itemName: string;
  vendor: ItemVendor;
  kind: ItemKind;
  quantity: number;
  region: string | null;
  unitPriceMxnCents: number;
  unitCostMxnCents: number;
  frozenAt: string;
}

export interface NewItemOrder {
  orderNumber: string;
  playerId: string;
  playerNickname: string | null;
  contactWhatsapp: string | null;
  priceMxnCents: number;
  paymentMethod: PaymentMethod;
  item: ItemSnapshot;
  tracking?: CreateItemOrderInput['tracking'];
  playerProfileId?: string | null;
}

export type CreateItemOrderFailure =
  | { code: 'ITEM_NOT_FOUND'; message: string }
  | { code: 'ITEM_INACTIVE'; message: string }
  | { code: 'ITEM_UNAVAILABLE'; message: string }
  | { code: 'PRICE_NOT_SET'; message: string }
  | { code: 'INVALID_QUANTITY'; message: string; min: number; max: number }
  | { code: 'REGION_REQUIRED'; message: string }
  | { code: 'OUT_OF_STOCK'; message: string }
  | { code: 'INVALID_PLAYER_ID'; message: string };

export type PersistedItemOrder = NewItemOrder & { id: string };

export type CreateItemOrderResult =
  | { ok: true; order: PersistedItemOrder }
  | { ok: false; failure: CreateItemOrderFailure };

export interface ItemOrderingStore {
  /** Resolves the canonical item's current active-vendor fulfillment source — `ItemForOrder.sku`/`.vendor` are that source's, not the canonical key. */
  findItemForOrder(canonicalKey: string): Promise<ItemForOrder | null>;
  persist(order: NewItemOrder): Promise<{ id: string; orderNumber: string }>;
}

export interface ItemOrderingDeps {
  store: ItemOrderingStore;
  /** MXN per 1 ARS — from `getArsRate`. Only feeds the internal cost snapshot now. */
  arsRate: number;
  /** MXN per 1 USD — from `getFxRate`. Required only to price a SixoFF (USD-denominated) item; omit when this call can only ever hit RocketPass items. */
  usdRate?: number;
  now?: () => Date;
  generateOrderNumber?: () => string;
}

export async function createItemOrder(
  deps: ItemOrderingDeps,
  input: CreateItemOrderInput,
): Promise<CreateItemOrderResult> {
  const now = deps.now?.() ?? new Date();
  const fail = (failure: CreateItemOrderFailure): CreateItemOrderResult => ({ ok: false, failure });

  if (!PLAYER_ID_PATTERN.test(input.targetUid)) {
    return fail({
      code: 'INVALID_PLAYER_ID',
      message: `"${input.targetUid}" is not a valid Free Fire ID.`,
    });
  }

  const item = await deps.store.findItemForOrder(input.canonicalKey);
  if (!item) {
    return fail({ code: 'ITEM_NOT_FOUND', message: `No item "${input.canonicalKey}".` });
  }

  // Same split as `createOrder`'s combo-active check: an admin fixing/placing
  // an order manually is a real scenario and skips the storefront-only gate.
  if (input.source === 'storefront' && !item.active) {
    return fail({ code: 'ITEM_INACTIVE', message: `"${item.displayName}" is not on sale.` });
  }

  if (!item.vendorAvailable) {
    return fail({ code: 'ITEM_UNAVAILABLE', message: `"${item.displayName}" is unavailable right now.` });
  }

  if (item.priceMxnCents == null) {
    return fail({ code: 'PRICE_NOT_SET', message: `"${item.displayName}" doesn't have a price set yet.` });
  }

  const quantity = Math.trunc(input.quantity);
  if (!Number.isFinite(quantity) || quantity < item.minQuantity || quantity > item.maxQuantity) {
    return fail({
      code: 'INVALID_QUANTITY',
      message: `Quantity must be between ${item.minQuantity} and ${item.maxQuantity}.`,
      min: item.minQuantity,
      max: item.maxQuantity,
    });
  }

  let region: string | null = null;
  if (item.regionRequired) {
    region = input.region?.trim() || null;
    if (!region) {
      return fail({ code: 'REGION_REQUIRED', message: `"${item.displayName}" needs a region.` });
    }
    const stock = item.stockByRegion[region] ?? 0;
    if (stock < quantity) {
      return fail({ code: 'OUT_OF_STOCK', message: `"${item.displayName}" is out of stock in ${region}.` });
    }
  }

  const vendorRate = resolveVendorRate(
    item.vendorCostCurrency,
    deps.usdRate === undefined ? { arsRate: deps.arsRate } : { arsRate: deps.arsRate, usdRate: deps.usdRate },
  );
  const unitCostMxnCents = Math.round(item.vendorCostAmount * vendorRate * 100);
  const unitPriceMxnCents = item.priceMxnCents;

  const snapshot: ItemSnapshot = {
    itemSku: item.sku,
    itemName: item.displayName,
    vendor: item.vendor,
    kind: item.kind,
    quantity,
    region,
    unitPriceMxnCents,
    unitCostMxnCents,
    frozenAt: now.toISOString(),
  };

  const order: NewItemOrder = {
    orderNumber: (deps.generateOrderNumber ?? (() => defaultOrderNumber(now)))(),
    playerId: input.targetUid,
    playerNickname: input.targetNickname ?? null,
    contactWhatsapp: input.contactWhatsapp ?? null,
    priceMxnCents: unitPriceMxnCents * quantity,
    paymentMethod: input.paymentMethod,
    item: snapshot,
    ...(input.tracking ? { tracking: input.tracking } : { tracking: undefined }),
    playerProfileId: input.buyerProfileId ?? null,
  };

  const persisted = await deps.store.persist(order);
  return {
    ok: true,
    order: { ...order, id: persisted.id, orderNumber: persisted.orderNumber },
  };
}
