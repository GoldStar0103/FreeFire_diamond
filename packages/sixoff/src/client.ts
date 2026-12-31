/**
 * SixoFF HTTP client.
 *
 * Mirrors `packages/rocketpass`'s client: a thin, fully-typed wrapper that
 * only ever reports what SixoFF said. Nothing here decides what a response
 * *means* for an order — that belongs to whatever calls this, same
 * separation `item-fulfillment-sixoff.ts` keeps.
 *
 * Auth is confirmed live: `Authorization: Bearer sf_test_…`/`sf_live_…` (its
 * own `missing_api_key` error names this exact header). Errors come back as
 * a top-level `{ error: {...} }` object (not a `success: false` envelope
 * like RocketPass's) — confirmed against the real sandbox API 2026-12-30.
 *
 * Product/category ids and `price_usd`/`list_price_usd` are returned as
 * strings (re-confirmed later the same day with a freshly-rotated key) —
 * ids are kept as opaque strings throughout this package, prices are coerced
 * with `Number()` on the way in so every caller gets a real number back
 * regardless of what the wire sends.
 */

import type {
  CreateOrderInput,
  SixoffOrder,
  SixoffOrderItem,
  SixoffOrderPlayer,
  SixoffProduct,
  SixoffProductType,
} from './types.js';
import { SixoffError, SixoffUnreachableError } from './types.js';

export interface SixoffClientOptions {
  apiKey: string;
  baseUrl?: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
}

const DEFAULT_BASE_URL = 'https://api.sixofire.net/v2';
const DEFAULT_TIMEOUT_MS = 15_000;

/** 429/500/503 are retryable even when the error body omits its own `retryable` flag. */
const RETRYABLE_STATUS: ReadonlySet<number> = new Set([429, 500, 503]);

interface RawProduct {
  id: string;
  name: string;
  description: string;
  type: string;
  available: boolean;
  game: string;
  category: { id: string; name: string };
  price_usd: number | string;
  list_price_usd: number | string;
  on_promo: boolean;
  quantity: { adjustable: boolean; min: number; max: number };
  diamonds: number | null;
  bonus_diamonds: number | null;
  gift_message_supported: boolean;
  min_player_level: number | null;
  regions: string[] | null;
  conditions: string | null;
  image_url: string | null;
}

interface RawOrderPlayer {
  player_id: string;
  game: string;
  nickname: string | null;
  region: string | null;
  level: number | null;
}

interface RawOrderItem {
  id: string;
  product_id: string;
  name: string;
  type: string;
  status: string;
  player: RawOrderPlayer;
  quantity: number;
  delivered_quantity: number;
  unit_price_usd: number | string;
  subtotal_usd: number | string;
  refunded_usd: number | string;
  gift_message: string | null;
  codes: string[];
  error_message: string | null;
  updated_at: string;
}

interface RawOrder {
  id: string;
  reference: string | null;
  status: string;
  items_total_usd: number | string;
  fees_usd: number | string;
  discount_usd: number | string;
  total_usd: number | string;
  refunded_usd: number | string;
  cancellable: boolean;
  required_action: string | null;
  error_message: string | null;
  items: RawOrderItem[];
  created_at: string;
  updated_at: string;
}

function toProduct(raw: RawProduct): SixoffProduct {
  return {
    id: raw.id,
    name: raw.name,
    description: raw.description,
    type: raw.type as SixoffProductType,
    available: raw.available,
    game: raw.game,
    category: raw.category,
    priceUsd: Number(raw.price_usd),
    listPriceUsd: Number(raw.list_price_usd),
    onPromo: raw.on_promo,
    quantity: raw.quantity,
    diamonds: raw.diamonds,
    bonusDiamonds: raw.bonus_diamonds,
    giftMessageSupported: raw.gift_message_supported,
    minPlayerLevel: raw.min_player_level,
    regions: raw.regions,
    conditions: raw.conditions,
    imageUrl: raw.image_url,
  };
}

function toOrderPlayer(raw: RawOrderPlayer): SixoffOrderPlayer {
  return {
    playerId: raw.player_id,
    game: raw.game,
    nickname: raw.nickname,
    region: raw.region,
    level: raw.level,
  };
}

function toOrderItem(raw: RawOrderItem): SixoffOrderItem {
  return {
    id: raw.id,
    productId: raw.product_id,
    name: raw.name,
    type: raw.type as SixoffProductType,
    status: raw.status as SixoffOrderItem['status'],
    player: toOrderPlayer(raw.player),
    quantity: raw.quantity,
    deliveredQuantity: raw.delivered_quantity,
    unitPriceUsd: Number(raw.unit_price_usd),
    subtotalUsd: Number(raw.subtotal_usd),
    refundedUsd: Number(raw.refunded_usd),
    giftMessage: raw.gift_message,
    codes: raw.codes,
    errorMessage: raw.error_message,
    updatedAt: raw.updated_at,
  };
}

export function toOrder(raw: RawOrder): SixoffOrder {
  return {
    id: raw.id,
    reference: raw.reference,
    status: raw.status as SixoffOrder['status'],
    itemsTotalUsd: Number(raw.items_total_usd),
    feesUsd: Number(raw.fees_usd),
    discountUsd: Number(raw.discount_usd),
    totalUsd: Number(raw.total_usd),
    refundedUsd: Number(raw.refunded_usd),
    cancellable: raw.cancellable,
    requiredAction: raw.required_action,
    errorMessage: raw.error_message,
    items: raw.items.map(toOrderItem),
    createdAt: raw.created_at,
    updatedAt: raw.updated_at,
  };
}

export class SixoffClient {
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;

  constructor(private readonly options: SixoffClientOptions) {
    if (!options.apiKey) throw new Error('SixoFF API key is required');
    this.baseUrl = options.baseUrl ?? DEFAULT_BASE_URL;
    this.fetchImpl = options.fetch ?? fetch;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  /** `sf_test_...` keys never charge or ship for real — confirmed via the response envelope's own `meta.sandbox`. */
  get isSandbox(): boolean {
    return this.options.apiKey.startsWith('sf_test_');
  }

  private async request<T>(
    method: 'GET' | 'POST',
    path: string,
    options: { body?: unknown; idempotencyKey?: string } = {},
  ): Promise<T> {
    let response: Response;
    try {
      response = await this.fetchImpl(`${this.baseUrl}${path}`, {
        method,
        headers: {
          Authorization: `Bearer ${this.options.apiKey}`,
          'Content-Type': 'application/json',
          ...(options.idempotencyKey ? { 'Idempotency-Key': options.idempotencyKey } : {}),
        },
        ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (err) {
      throw new SixoffUnreachableError(`SixoFF ${method} ${path} unreachable: ${String(err)}`);
    }

    const text = await response.text();
    let parsed: unknown;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      throw new SixoffError(
        `SixoFF ${method} ${path} returned non-JSON (${response.status})`,
        'internal_error',
        response.status,
        RETRYABLE_STATUS.has(response.status),
      );
    }

    const envelope = parsed as {
      data?: T;
      error?: { type?: string; code?: string; message?: string; retryable?: boolean };
    };

    if (envelope?.error) {
      const code = envelope.error.code ?? envelope.error.type ?? 'internal_error';
      throw new SixoffError(
        envelope.error.message ?? `SixoFF ${method} ${path} failed (${response.status})`,
        code,
        response.status,
        envelope.error.retryable ?? RETRYABLE_STATUS.has(response.status),
      );
    }

    return envelope.data as T;
  }

  /** `GET /v2/products` — unfiltered; callers (e.g. `sixoff-sync.ts`) filter to their own fixed SKU allowlist. */
  async listProducts(): Promise<SixoffProduct[]> {
    const data = await this.request<RawProduct[]>('GET', '/products');
    return data.map(toProduct);
  }

  async getProduct(productId: string): Promise<SixoffProduct> {
    const data = await this.request<RawProduct>('GET', `/products/${encodeURIComponent(productId)}`);
    return toProduct(data);
  }

  async createOrder(input: CreateOrderInput): Promise<SixoffOrder> {
    const data = await this.request<RawOrder>('POST', '/orders', {
      body: {
        product_id: input.productId,
        player_ids: [input.playerId],
        ...(input.quantity !== undefined ? { quantity: input.quantity } : {}),
        ...(input.giftMessage ? { gift_message: input.giftMessage } : {}),
      },
      idempotencyKey: input.idempotencyKey,
    });
    return toOrder(data);
  }

  async getOrder(orderId: string): Promise<SixoffOrder> {
    const data = await this.request<RawOrder>('GET', `/orders/${encodeURIComponent(orderId)}`);
    return toOrder(data);
  }
}
