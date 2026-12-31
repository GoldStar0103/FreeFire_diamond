/**
 * SixoFF (sixoff.com) vendor API — types confirmed live against the real
 * sandbox API 2026-12-30 (catalog browse, order creation, status polling,
 * idempotency-key behavior, error shapes). Unlike RocketPass, SixoFF prices
 * everything in USD, auto-resolves the player's real region server-side (no
 * `region` field anywhere in this integration), and reports order status
 * with a narrower vocabulary (`pending`/`completed`/`failed` only).
 *
 * `listProducts()`/`createOrder()`/`getOrder()` only — no webhook types here.
 * SixoFF's real webhook shape/signature scheme is unconfirmed (its own
 * `GET /v2/webhooks` doesn't exist), so this integration is deliberately
 * polling-only for v1 — see the "SixoFF — second vendor for the item shop"
 * plan for why.
 *
 * Re-verified live 2026-12-30 with a freshly-rotated key: `listProducts()`
 * now returns `id`/`category.id` as strings (a numeric-looking string like
 * `"76828"`, not `76828`) — the original same-day research apparently
 * misread this. Order creation's request-side `product_id` string form is
 * also now confirmed: placed one real sandbox order (product 17729, a real
 * Free Fire account) end-to-end — created (`201`) → `pending` →
 * `processing` → `completed`, `delivered_quantity: 1`, player
 * nickname/level/region correctly auto-resolved server-side.
 */

/** Confirmed product `type` values across SixoFF's full Free Fire catalog — not every type is one this integration sells. */
export type SixoffProductType = 'gift' | 'gift_v2' | 'membership' | 'diamonds_direct';

export type SixoffOrderStatus = 'pending' | 'completed' | 'failed';

export interface SixoffProductQuantity {
  adjustable: boolean;
  min: number;
  max: number;
}

export interface SixoffProductCategory {
  id: string;
  name: string;
}

export interface SixoffProduct {
  /** Confirmed live 2026-12-30 as a numeric-looking string (e.g. `"76828"`), not a number — `category.id` is now a UUID. Treat both as opaque vendor ids, never parse. */
  id: string;
  name: string;
  description: string;
  type: SixoffProductType;
  available: boolean;
  game: string;
  category: SixoffProductCategory;
  priceUsd: number;
  listPriceUsd: number;
  onPromo: boolean;
  quantity: SixoffProductQuantity;
  diamonds: number | null;
  bonusDiamonds: number | null;
  giftMessageSupported: boolean;
  minPlayerLevel: number | null;
  regions: string[] | null;
  conditions: string | null;
  imageUrl: string | null;
}

export interface CreateOrderInput {
  /** SixoFF's opaque product id, as returned by `listProducts()` — a string, not a number. */
  productId: string;
  /** 6–14 digit Free Fire UID. SixoFF resolves nickname/level/region server-side — never sent by the caller. */
  playerId: string;
  /** Only meaningful when the product's `quantity.adjustable` is true. Default 1. */
  quantity?: number;
  giftMessage?: string;
  /** Sent as the `Idempotency-Key` header, not the body. Reusing a key with a different body is rejected (422 idempotency_key_reused), never silently replayed. */
  idempotencyKey: string;
}

export interface SixoffOrderPlayer {
  playerId: string;
  game: string;
  nickname: string | null;
  region: string | null;
  level: number | null;
}

export interface SixoffOrderItem {
  id: string;
  productId: string;
  name: string;
  type: SixoffProductType;
  status: SixoffOrderStatus;
  player: SixoffOrderPlayer;
  quantity: number;
  deliveredQuantity: number;
  unitPriceUsd: number;
  subtotalUsd: number;
  refundedUsd: number;
  giftMessage: string | null;
  codes: string[];
  errorMessage: string | null;
  updatedAt: string;
}

export interface SixoffOrder {
  id: string;
  reference: string | null;
  status: SixoffOrderStatus;
  itemsTotalUsd: number;
  feesUsd: number;
  discountUsd: number;
  totalUsd: number;
  refundedUsd: number;
  cancellable: boolean;
  requiredAction: string | null;
  errorMessage: string | null;
  items: SixoffOrderItem[];
  createdAt: string;
  updatedAt: string;
}

/** SixoFF's `error.type`/`error.code` values worth branching on; others pass through as strings. */
export type SixoffErrorCode =
  | 'missing_api_key'
  | 'invalid_api_key'
  | 'authentication_error'
  | 'validation_error'
  | 'idempotency_key_required'
  | 'idempotency_key_reused'
  | 'insufficient_balance'
  | 'out_of_stock'
  | 'item_not_allowed'
  | 'order_not_found'
  | 'rate_limited'
  | 'internal_error';

/** Thrown by every client call that doesn't get a successful envelope back (no top-level `error`). */
export class SixoffError extends Error {
  constructor(
    message: string,
    readonly code: SixoffErrorCode | string,
    readonly httpStatus: number,
    /** From the API's own `error.retryable`, falling back to true for 429/500/503. */
    readonly retryable: boolean,
  ) {
    super(message);
    this.name = 'SixoffError';
  }
}

/** Thrown when the HTTP call itself failed (network error, timeout) before any envelope arrived. */
export class SixoffUnreachableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SixoffUnreachableError';
  }
}
