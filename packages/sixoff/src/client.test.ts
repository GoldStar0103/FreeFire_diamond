import { describe, expect, it } from 'vitest';
import { SixoffClient } from './client.js';
import { SixoffError, SixoffUnreachableError } from './types.js';

interface Call {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string | undefined;
}

/** A fetch that records what was sent and answers from a script. */
function fakeFetch(responses: Array<{ status: number; body: unknown }>) {
  const calls: Call[] = [];
  const impl = (async (url: string, init: RequestInit) => {
    calls.push({
      url,
      method: String(init.method),
      headers: init.headers as Record<string, string>,
      body: init.body as string | undefined,
    });
    const next = responses.shift() ?? { status: 500, body: { error: { message: 'no script' } } };
    return new Response(JSON.stringify(next.body), { status: next.status });
  }) as unknown as typeof fetch;
  return { impl, calls };
}

const client = (fetchImpl: typeof fetch, apiKey = 'sf_test_abc123') =>
  new SixoffClient({ apiKey, fetch: fetchImpl });

describe('listProducts', () => {
  it('maps the snake_case envelope into camelCase', async () => {
    const { impl, calls } = fakeFetch([
      {
        status: 200,
        body: {
          data: [
            {
              id: '17729',
              name: 'Fragmento Universal',
              description: 'Evo shard',
              type: 'gift',
              available: true,
              game: 'free_fire',
              category: { id: 'cat_otros-items', name: 'Otros items' },
              price_usd: '0.0334',
              list_price_usd: '0.04',
              on_promo: false,
              quantity: { adjustable: true, min: 1, max: 2000 },
              diamonds: null,
              bonus_diamonds: null,
              gift_message_supported: true,
              min_player_level: null,
              regions: null,
              conditions: null,
              image_url: 'https://cdn.sixoff.com/img/17729.png',
            },
          ],
          meta: { request_id: 'req_1', sandbox: true },
        },
      },
    ]);

    const products = await client(impl).listProducts();

    expect(calls[0]).toMatchObject({ method: 'GET', url: 'https://api.sixofire.net/v2/products' });
    expect(calls[0]?.headers['Authorization']).toBe('Bearer sf_test_abc123');
    expect(products).toEqual([
      {
        id: '17729',
        name: 'Fragmento Universal',
        description: 'Evo shard',
        type: 'gift',
        available: true,
        game: 'free_fire',
        category: { id: 'cat_otros-items', name: 'Otros items' },
        priceUsd: 0.0334,
        listPriceUsd: 0.04,
        onPromo: false,
        quantity: { adjustable: true, min: 1, max: 2000 },
        diamonds: null,
        bonusDiamonds: null,
        giftMessageSupported: true,
        minPlayerLevel: null,
        regions: null,
        conditions: null,
        imageUrl: 'https://cdn.sixoff.com/img/17729.png',
      },
    ]);
  });

  it('throws SixoffError with the error code and retryable flag for a 4xx', async () => {
    const { impl } = fakeFetch([
      {
        status: 401,
        body: { error: { type: 'authentication_error', code: 'invalid_api_key', message: 'bad key', retryable: false } },
      },
    ]);

    const err = await client(impl)
      .listProducts()
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SixoffError);
    expect(err).toMatchObject({ code: 'invalid_api_key', httpStatus: 401, retryable: false });
  });

  it('marks 429/500/503 as retryable even without an explicit retryable flag', async () => {
    const { impl } = fakeFetch([{ status: 429, body: { error: { type: 'rate_limited', message: 'slow down' } } }]);
    const err = (await client(impl)
      .listProducts()
      .catch((e: unknown) => e)) as SixoffError;
    expect(err.retryable).toBe(true);
    expect(err.code).toBe('rate_limited');
  });

  it('throws SixoffUnreachableError when the network call itself fails', async () => {
    const impl = (async () => {
      throw new Error('ECONNRESET');
    }) as unknown as typeof fetch;

    await expect(client(impl).listProducts()).rejects.toBeInstanceOf(SixoffUnreachableError);
  });
});

describe('createOrder', () => {
  it('sends the Idempotency-Key header and the mapped body, and parses the order back', async () => {
    const { impl, calls } = fakeFetch([
      {
        status: 201,
        body: {
          data: {
            id: 'ord_abc123',
            reference: null,
            status: 'pending',
            items_total_usd: '1.00',
            fees_usd: '0.00',
            discount_usd: '0.00',
            total_usd: '1.00',
            refunded_usd: '0.00',
            cancellable: true,
            required_action: null,
            error_message: null,
            items: [
              {
                id: 'item_1',
                product_id: '76828',
                name: 'Pase Booyah',
                type: 'gift',
                status: 'pending',
                player: { player_id: '123456789', game: 'free_fire', nickname: 'Player6789', region: 'SAC', level: 64 },
                quantity: 1,
                delivered_quantity: 0,
                unit_price_usd: '1.00',
                subtotal_usd: '1.00',
                refunded_usd: '0.00',
                gift_message: null,
                codes: [],
                error_message: null,
                updated_at: '2026-12-30T10:00:00Z',
              },
            ],
            created_at: '2026-12-30T10:00:00Z',
            updated_at: '2026-12-30T10:00:00Z',
          },
          meta: { request_id: 'req_2', sandbox: true },
        },
      },
    ]);

    const order = await client(impl).createOrder({
      productId: '76828',
      playerId: '123456789',
      idempotencyKey: 'ord-uuid-1',
    });

    expect(calls[0]?.headers['Idempotency-Key']).toBe('ord-uuid-1');
    const body = JSON.parse(calls[0]!.body!);
    expect(body).toEqual({ product_id: '76828', player_ids: ['123456789'] });

    expect(order).toMatchObject({ id: 'ord_abc123', status: 'pending', feesUsd: 0 });
    expect(order.items[0]).toMatchObject({
      productId: '76828',
      player: { playerId: '123456789', nickname: 'Player6789', region: 'SAC', level: 64 },
      unitPriceUsd: 1,
    });
  });

  it('includes quantity in the body when given', async () => {
    const { impl, calls } = fakeFetch([
      {
        status: 201,
        body: {
          data: {
            id: 'ord_2',
            reference: null,
            status: 'pending',
            items_total_usd: '0.67',
            fees_usd: '0.00',
            discount_usd: '0.00',
            total_usd: '0.67',
            refunded_usd: '0.00',
            cancellable: true,
            required_action: null,
            error_message: null,
            items: [],
            created_at: '2026-12-30T10:00:00Z',
            updated_at: '2026-12-30T10:00:00Z',
          },
        },
      },
    ]);

    await client(impl).createOrder({ productId: '17729', playerId: '123', quantity: 20, idempotencyKey: 'k' });

    const body = JSON.parse(calls[0]!.body!);
    expect(body).toEqual({ product_id: '17729', player_ids: ['123'], quantity: 20 });
  });

  it('surfaces idempotency_key_reused as a non-retryable error', async () => {
    const { impl } = fakeFetch([
      {
        status: 422,
        body: {
          error: {
            type: 'idempotency_error',
            code: 'idempotency_key_reused',
            message: 'This Idempotency-Key was already used with a different request.',
            retryable: false,
          },
        },
      },
    ]);

    const err = (await client(impl)
      .createOrder({ productId: '76828', playerId: '123', idempotencyKey: 'k' })
      .catch((e: unknown) => e)) as SixoffError;
    expect(err).toBeInstanceOf(SixoffError);
    expect(err.code).toBe('idempotency_key_reused');
    expect(err.retryable).toBe(false);
  });
});

describe('getOrder', () => {
  it('requests the right path and parses the order, including a completed delivery', async () => {
    const { impl, calls } = fakeFetch([
      {
        status: 200,
        body: {
          data: {
            id: 'ord_abc123',
            reference: null,
            status: 'completed',
            items_total_usd: '1.00',
            fees_usd: '0.00',
            discount_usd: '0.00',
            total_usd: '1.00',
            refunded_usd: '0.00',
            cancellable: false,
            required_action: null,
            error_message: null,
            items: [
              {
                id: 'item_1',
                product_id: '76828',
                name: 'Pase Booyah',
                type: 'gift',
                status: 'completed',
                player: { player_id: '123456789', game: 'free_fire', nickname: 'Player6789', region: 'SAC', level: 64 },
                quantity: 1,
                delivered_quantity: 1,
                unit_price_usd: '1.00',
                subtotal_usd: '1.00',
                refunded_usd: '0.00',
                gift_message: null,
                codes: [],
                error_message: null,
                updated_at: '2026-12-30T10:00:06Z',
              },
            ],
            created_at: '2026-12-30T10:00:00Z',
            updated_at: '2026-12-30T10:00:06Z',
          },
        },
      },
    ]);

    const order = await client(impl).getOrder('ord_abc123');
    expect(calls[0]).toMatchObject({ method: 'GET', url: 'https://api.sixofire.net/v2/orders/ord_abc123' });
    expect(order).toMatchObject({ id: 'ord_abc123', status: 'completed' });
    expect(order.items[0]).toMatchObject({ status: 'completed', deliveredQuantity: 1 });
  });

  it('surfaces a 404 as order_not_found', async () => {
    const { impl } = fakeFetch([
      { status: 404, body: { error: { type: 'invalid_request_error', code: 'order_not_found', message: 'no existe' } } },
    ]);
    const err = (await client(impl)
      .getOrder('nope')
      .catch((e: unknown) => e)) as SixoffError;
    expect(err.code).toBe('order_not_found');
  });
});

describe('isSandbox', () => {
  it('is true for a test key and false for a live one', () => {
    expect(client(async () => new Response(), 'sf_test_abc').isSandbox).toBe(true);
    expect(client(async () => new Response(), 'sf_live_abc').isSandbox).toBe(false);
  });
});

describe('constructor', () => {
  it('refuses an empty API key', () => {
    expect(() => new SixoffClient({ apiKey: '' })).toThrow(/API key is required/);
  });
});
