/**
 * Drizzle implementation of the engine's `ItemOrderingStore` port.
 *
 * Mirrors `ordering-store.ts`'s `persist` exactly: order, item detail, and
 * payment all go in one transaction — an order with no `item_order_details`
 * row is invisible to the worker's item-fulfillment loop, and an item with
 * no payment row would let an unpaid order be marked paid by accident.
 *
 * `orders.combo_snapshot` is `NOT NULL` with no item-order carve-out in the
 * schema, so an item order freezes its own `ItemSnapshot` into that column
 * under the same `{ name, advertisedDiamonds }` shape the combo read models
 * (`storefront-queries.ts`) already fall back to — `advertisedDiamonds: 0`
 * reads correctly everywhere that already treats a missing value as "not a
 * diamond order" rather than needing every one of those call sites to learn
 * about `order_type` just to show a name.
 */

import { and, desc, eq, inArray } from 'drizzle-orm';
import type { ItemForOrder, ItemOrderingStore, NewItemOrder } from '@levelup/engine';
import { defaultOrderNumber, paymentTtlMsFor } from '@levelup/engine';
import { CANONICAL_ITEMS } from '../canonical-items.js';
import type { Database } from '../index.js';
import { catalogItems, itemCatalog, itemOrderDetails, itemStock, notifications, orders, payments } from '../schema.js';

const UNIQUE_VIOLATION = '23505';

const isUniqueViolation = (err: unknown): boolean =>
  typeof err === 'object' && err !== null && (err as { code?: string }).code === UNIQUE_VIOLATION;

export class DrizzleItemOrderingStore implements ItemOrderingStore {
  constructor(private readonly db: Database) {}

  async findItemForOrder(canonicalKey: string): Promise<ItemForOrder | null> {
    const [row] = await this.db
      .select({
        id: itemCatalog.id,
        sku: itemCatalog.sku,
        vendor: itemCatalog.vendor,
        displayName: catalogItems.displayName,
        kind: itemCatalog.kind,
        vendorCostAmount: itemCatalog.vendorCostAmount,
        vendorCostCurrency: itemCatalog.vendorCostCurrency,
        priceMxnCents: catalogItems.priceMxnCents,
        maxQuantity: itemCatalog.maxQuantity,
        minQuantity: itemCatalog.minQuantity,
        active: catalogItems.active,
        vendorAvailable: itemCatalog.vendorAvailable,
        regionRequired: itemCatalog.regionRequired,
      })
      .from(catalogItems)
      .innerJoin(
        itemCatalog,
        and(eq(itemCatalog.catalogItemId, catalogItems.id), eq(itemCatalog.vendor, catalogItems.activeVendor)),
      )
      .where(eq(catalogItems.canonicalKey, canonicalKey))
      .limit(1);

    if (!row) return null;

    const stockRows = row.regionRequired
      ? await this.db
          .select({ region: itemStock.region, quantity: itemStock.quantity })
          .from(itemStock)
          .where(eq(itemStock.itemCatalogId, row.id))
      : [];

    const stockByRegion: Record<string, number> = {};
    for (const s of stockRows) stockByRegion[s.region] = s.quantity;

    return {
      id: row.id,
      sku: row.sku,
      vendor: row.vendor,
      displayName: row.displayName,
      kind: row.kind,
      vendorCostAmount: Number(row.vendorCostAmount),
      vendorCostCurrency: row.vendorCostCurrency as 'ARS' | 'USD',
      priceMxnCents: row.priceMxnCents,
      maxQuantity: row.maxQuantity,
      minQuantity: row.minQuantity,
      active: row.active,
      vendorAvailable: row.vendorAvailable,
      regionRequired: row.regionRequired,
      stockByRegion,
    };
  }

  async persist(order: NewItemOrder): Promise<{ id: string; orderNumber: string }> {
    for (let attempt = 0; attempt < 5; attempt++) {
      const orderNumber = attempt === 0 ? order.orderNumber : defaultOrderNumber();

      try {
        return await this.db.transaction(async (tx) => {
          const [created] = await tx
            .insert(orders)
            .values({
              orderNumber,
              playerId: order.playerId,
              playerProfileId: order.playerProfileId ?? null,
              playerNickname: order.playerNickname,
              contactWhatsapp: order.contactWhatsapp,
              orderType: 'item',
              comboId: null,
              comboKey: null,
              comboSnapshot: { name: order.item.itemName, advertisedDiamonds: 0 },
              priceMxnCents: order.priceMxnCents,
              status: 'pending_payment',
              fbp: order.tracking?.fbp ?? null,
              fbc: order.tracking?.fbc ?? null,
              clientIp: order.tracking?.clientIp ?? null,
              userAgent: order.tracking?.userAgent ?? null,
            })
            .returning({ id: orders.id, orderNumber: orders.orderNumber });

          if (!created) throw new Error('Order insert returned no row');

          await tx.insert(itemOrderDetails).values({
            orderId: created.id,
            vendor: order.item.vendor,
            itemSku: order.item.itemSku,
            itemNameSnapshot: order.item.itemName,
            quantity: order.item.quantity,
            region: order.item.region,
            unitPriceSnapshotCents: order.item.unitPriceMxnCents,
            unitCostCentsSnapshot: order.item.unitCostMxnCents,
            fulfillmentStatus: 'pending',
          });

          await tx.insert(payments).values({
            orderId: created.id,
            method: order.paymentMethod,
            status: 'pending',
            amountExpectedCents: order.priceMxnCents,
            expiresAt: new Date(Date.now() + paymentTtlMsFor(order.paymentMethod)),
          });

          if (order.playerProfileId) {
            await tx
              .insert(notifications)
              .values({
                playerProfileId: order.playerProfileId,
                type: 'order_created',
                title: 'Recibimos tu pedido',
                message: `Pedido ${created.orderNumber} creado. Te avisamos en cuanto confirmemos tu pago.`,
                targetUrl: `/pedido/${created.orderNumber}?id=${encodeURIComponent(order.playerId)}`,
                orderId: created.id,
              })
              .onConflictDoNothing({ target: [notifications.orderId, notifications.type] });
          }

          return created;
        });
      } catch (err) {
        if (isUniqueViolation(err) && String(err).includes('orders_number_idx')) continue;
        throw err;
      }
    }

    throw new Error('Could not allocate a unique order number after 5 attempts');
  }
}

/**
 * The item-order equivalent of `storefront-queries.ts`'s `findResumableOrder`
 * — same reasoning, same exclusions (only a genuinely untouched `'pending'`
 * payment counts), keyed by `(playerId, canonicalKey)` instead of `(playerId, comboKey)`
 * since an item order has no combo key. Also requires an exact `quantity`
 * match, which a combo order never needs (a combo's price is fixed; an item
 * order's isn't) — confirmed missing in production 2026-11-27: a customer
 * who started checkout at one quantity, didn't pay, came back and changed
 * the quantity, had the *new* quantity shown on this page while the *old*
 * one's frozen price was silently reused for the actual charge (Stripe's own
 * Apple Pay sheet showing $91 for what this page displayed as $10). Without
 * this, any quantity change on a still-pending order charges the wrong
 * amount instead of either matching or starting a fresh order.
 */
export interface ResumableItemOrder {
  id: string;
  orderNumber: string;
  priceMxnCents: number;
  itemName: string;
  contactWhatsapp: string | null;
  paymentMethod: string | null;
  gateway: string | null;
  /**
   * The charge already attached to this order's pending payment, if any —
   * same field, same reason as `storefront-queries.ts`'s own
   * `ResumableOrder.gatewayChargeId`: lets a caller re-check a still-live
   * SPEI reference before minting a second one on resume, instead of
   * silently abandoning the first while it's still real, payable money.
   */
  gatewayChargeId: string | null;
  /** See `storefront-queries.ts`'s `ResumableOrder.clabe`/`.reference`. */
  clabe: string | null;
  reference: string | null;
}

export async function findResumableItemOrder(
  db: Database,
  input: { playerId: string; canonicalKey: string; quantity: number },
): Promise<ResumableItemOrder | null> {
  // The order's frozen `item_sku` is whichever vendor was active when it was placed —
  // match either, so a resume still finds the order even if the active vendor since changed.
  const mapping = CANONICAL_ITEMS.find((m) => m.canonicalKey === input.canonicalKey);
  const candidateSkus = mapping ? [mapping.rocketpassSku, mapping.sixoffSku] : [];
  if (candidateSkus.length === 0) return null;

  const [row] = await db
    .select({
      id: orders.id,
      orderNumber: orders.orderNumber,
      priceMxnCents: orders.priceMxnCents,
      contactWhatsapp: orders.contactWhatsapp,
      itemSku: itemOrderDetails.itemSku,
      itemNameSnapshot: itemOrderDetails.itemNameSnapshot,
    })
    .from(orders)
    .innerJoin(itemOrderDetails, eq(itemOrderDetails.orderId, orders.id))
    .where(
      and(
        eq(orders.playerId, input.playerId.trim()),
        eq(orders.orderType, 'item'),
        inArray(itemOrderDetails.itemSku, candidateSkus),
        eq(itemOrderDetails.quantity, input.quantity),
        eq(orders.status, 'pending_payment'),
      ),
    )
    .limit(1);

  if (!row) return null;

  const [payment] = await db
    .select({
      method: payments.method,
      status: payments.status,
      gateway: payments.gateway,
      gatewayChargeId: payments.gatewayChargeId,
      expiresAt: payments.expiresAt,
      clabe: payments.clabe,
      reference: payments.reference,
    })
    .from(payments)
    .where(eq(payments.orderId, row.id))
    .orderBy(desc(payments.createdAt))
    .limit(1);

  if (!payment || payment.status !== 'pending') return null;
  if (payment.expiresAt && payment.expiresAt < new Date()) return null;

  return {
    id: row.id,
    orderNumber: row.orderNumber,
    priceMxnCents: row.priceMxnCents,
    itemName: row.itemNameSnapshot,
    contactWhatsapp: row.contactWhatsapp,
    paymentMethod: payment.method,
    gateway: payment.gateway,
    gatewayChargeId: payment.gatewayChargeId,
    clabe: payment.clabe,
    reference: payment.reference,
  };
}
