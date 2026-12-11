import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { MercadoPagoGateway, paymentState } from './mercadopago.js';
import { GatewayError } from './types.js';

const SECRET = 'mp-secret-test';
const NOW_MS = 1_760_000_000_000;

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
    const next = responses.shift() ?? { status: 500, body: { message: 'no script' } };
    return new Response(JSON.stringify(next.body), { status: next.status });
  }) as unknown as typeof fetch;
  return { impl, calls };
}

function gateway(fetchImpl: typeof fetch, extra: Partial<ConstructorParameters<typeof MercadoPagoGateway>[0]> = {}) {
  return new MercadoPagoGateway({
    accessToken: 'APP_USR-test-token',
    webhookSecret: SECRET,
    fetch: fetchImpl,
    now: () => NOW_MS,
    ...extra,
  });
}

const chargeInput = {
  orderId: 'ord-uuid-1',
  orderNumber: 'LU-260924-AB12',
  amountCents: 1_800,
  method: 'oxxo' as const,
  description: 'Mini Pack — 110 diamantes',
  returnUrl: 'https://levelupstore.mx/pedido/LU-260924-AB12?id=123456789',
  cancelUrl: 'https://levelupstore.mx/comprar/mini_pack?cancelado=LU-260924-AB12&id=123456789',
};

describe('createCharge', () => {
  it('creates a preference restricted to the ticket family, keyed on the order', async () => {
    const { impl, calls } = fakeFetch([
      { status: 200, body: { id: 'pref_1', init_point: 'https://www.mercadopago.com.mx/checkout/v1/redirect?pref_id=pref_1' } },
    ]);

    const created = await gateway(impl).createCharge(chargeInput);

    expect(created).toEqual({
      gateway: 'mercadopago',
      // The order number, not the preference id — see the doc comment on
      // this field in mercadopago.ts for why: it's the only thing Mercado
      // Pago echoes back on the eventual Payment.
      gatewayChargeId: 'LU-260924-AB12',
      amountCents: 1_800,
      instructions: { kind: 'redirect', url: 'https://www.mercadopago.com.mx/checkout/v1/redirect?pref_id=pref_1' },
      expiresAt: null,
    });

    const [call] = calls;
    expect(call?.url).toBe('https://api.mercadopago.com/checkout/preferences');
    expect(call?.headers.Authorization).toBe('Bearer APP_USR-test-token');
    expect(call?.headers['X-Idempotency-Key']).toBe('levelup-mp-ord-uuid-1');

    const body = JSON.parse(call!.body!);
    expect(body.external_reference).toBe('LU-260924-AB12');
    expect(body.items[0]).toMatchObject({ title: 'Mini Pack — 110 diamantes', quantity: 1, currency_id: 'MXN', unit_price: 18 });
    expect(body.back_urls).toEqual({
      success: chargeInput.returnUrl,
      pending: chargeInput.returnUrl,
      failure: chargeInput.cancelUrl,
    });
    // Everything but the ticket family excluded, so OXXO is the only option
    // Checkout Pro's own page can offer — never card, never a bank transfer.
    const excludedIds = body.payment_methods.excluded_payment_types.map((t: { id: string }) => t.id);
    expect(excludedIds).toEqual(expect.arrayContaining(['credit_card', 'debit_card', 'bank_transfer']));
    expect(excludedIds).not.toContain('ticket');
    // account_money (the payer's own MP wallet balance) is deliberately never
    // excluded, through either field — Mercado Pago's API rejects it outright
    // with a real 400 ("account_money cannot be excluded") whether it's put
    // in excluded_payment_types or excluded_payment_methods, confirmed live
    // in production both ways. Not something this adapter can route around.
    expect(excludedIds).not.toContain('account_money');
    expect(body.payment_methods.excluded_payment_methods).toBeUndefined();
    // purpose:wallet_purchase is card-only — set here it would also block
    // OXXO's whole reason for existing (paying without an account).
    expect(body.purpose).toBeUndefined();
  });

  it('keys the idempotency on the order, not the amount or description', async () => {
    const ok = { status: 200, body: { id: 'pref_1', init_point: 'https://x' } };
    const { impl, calls } = fakeFetch([ok, ok]);
    const gw = gateway(impl);

    await gw.createCharge(chargeInput);
    await gw.createCharge(chargeInput);

    expect(calls[0]?.headers['X-Idempotency-Key']).toBe(calls[1]?.headers['X-Idempotency-Key']);
  });

  it('refuses card when it is not in the configured methods', async () => {
    const { impl, calls } = fakeFetch([]);
    await expect(gateway(impl).createCharge({ ...chargeInput, method: 'card' })).rejects.toBeInstanceOf(
      GatewayError,
    );
    expect(calls).toHaveLength(0);
  });

  it('creates a card preference that blocks guest checkout via purpose:wallet_purchase, not by excluding card types', async () => {
    const { impl, calls } = fakeFetch([
      { status: 200, body: { id: 'pref_1', init_point: 'https://www.mercadopago.com.mx/checkout/v1/redirect?pref_id=pref_1' } },
    ]);

    await gateway(impl, { methods: ['card'] }).createCharge({ ...chargeInput, method: 'card' });

    const body = JSON.parse(calls[0]!.body!);
    const excludedIds = body.payment_methods.excluded_payment_types.map((t: { id: string }) => t.id);
    // Only the non-card families are excluded — a logged-in payer keeps every
    // account feature (saved cards, balance, Mercado Crédito). Guest checkout
    // is blocked by `purpose`, below, not by excluding credit/debit/prepaid card.
    expect(excludedIds).toEqual(expect.arrayContaining(['ticket', 'bank_transfer', 'atm', 'digital_wallet']));
    expect(excludedIds).not.toContain('credit_card');
    expect(excludedIds).not.toContain('debit_card');
    expect(excludedIds).not.toContain('prepaid_card');
    expect(excludedIds).not.toContain('account_money');
    expect(body.purpose).toBe('wallet_purchase');
  });

  it('refuses spei when only oxxo is configured', async () => {
    const { impl, calls } = fakeFetch([]);
    await expect(
      gateway(impl, { methods: ['oxxo'] }).createCharge({ ...chargeInput, method: 'spei' }),
    ).rejects.toBeInstanceOf(GatewayError);
    expect(calls).toHaveLength(0);
  });

  it('refuses oxxo when only spei is configured', async () => {
    const { impl, calls } = fakeFetch([]);
    await expect(
      gateway(impl, { methods: ['spei'] }).createCharge({ ...chargeInput, method: 'oxxo' }),
    ).rejects.toBeInstanceOf(GatewayError);
    expect(calls).toHaveLength(0);
  });

  it('creates a preference restricted to the bank_transfer family for SPEI', async () => {
    const { impl, calls } = fakeFetch([
      { status: 200, body: { id: 'pref_1', init_point: 'https://www.mercadopago.com.mx/checkout/v1/redirect?pref_id=pref_1' } },
    ]);

    await gateway(impl, { methods: ['spei'] }).createCharge({ ...chargeInput, method: 'spei' });

    const body = JSON.parse(calls[0]!.body!);
    const excludedIds = body.payment_methods.excluded_payment_types.map((t: { id: string }) => t.id);
    // Everything but the bank_transfer family excluded, so SPEI is the only
    // option Checkout Pro's own page can offer — including `ticket` (OXXO),
    // the mirror image of the oxxo preference above.
    expect(excludedIds).toEqual(expect.arrayContaining(['credit_card', 'debit_card', 'ticket']));
    expect(excludedIds).not.toContain('bank_transfer');
    expect(excludedIds).not.toContain('account_money');
    // Same reasoning as the OXXO test above — SPEI must never get this field.
    expect(body.purpose).toBeUndefined();
  });

  it('refuses without return URLs, before calling Mercado Pago', async () => {
    const { impl, calls } = fakeFetch([]);
    const { returnUrl: _r, ...noReturn } = chargeInput;
    await expect(gateway(impl).createCharge(noReturn)).rejects.toBeInstanceOf(GatewayError);
    expect(calls).toHaveLength(0);
  });

  it('marks outages retryable and bad requests not', async () => {
    const { impl } = fakeFetch([
      { status: 503, body: { message: 'down' } },
      { status: 400, body: { message: 'bad param' } },
    ]);
    const gw = gateway(impl);

    await expect(gw.createCharge(chargeInput)).rejects.toMatchObject({ retryable: true });
    await expect(gw.createCharge(chargeInput)).rejects.toMatchObject({ retryable: false });
  });
});

// ── webhooks ──────────────────────────────────────────────────────────────────

/** Signs the way Mercado Pago does: a manifest of id/request-id/ts, never the body. */
function signMp(paymentId: string, requestId: string, ts: number, secret = SECRET): string {
  const manifest = `id:${paymentId.toLowerCase()};request-id:${requestId};ts:${ts};`;
  const v1 = createHmac('sha256', secret).update(manifest, 'utf8').digest('hex');
  return `ts=${ts},v1=${v1}`;
}

function webhookBody(paymentId: string, action = 'payment.updated', notificationId: number | string = 9001) {
  return JSON.stringify({ id: notificationId, type: 'payment', action, data: { id: paymentId } });
}

describe('verifyWebhook', () => {
  it('reads an approved payment as paid, with the amount and order number', async () => {
    const payment = { id: 'pay_1', status: 'approved', transaction_amount: 18, external_reference: 'LU-260924-AB12' };
    const { impl } = fakeFetch([
      { status: 200, body: payment },
      { status: 200, body: { results: [payment] } },
    ]);
    const body = webhookBody('pay_1');
    const result = await gateway(impl).verifyWebhook(body, {
      'x-signature': signMp('pay_1', 'req_1', 1000),
      'x-request-id': 'req_1',
    });

    expect(result).toMatchObject({
      ok: true,
      event: { gatewayChargeId: 'LU-260924-AB12', state: 'paid', amountReceivedCents: 1_800, reference: 'pay_1' },
    });
  });

  it('reads a pending OXXO ticket as pending — a ticket is not money', async () => {
    const payment = { id: 'pay_1', status: 'pending', external_reference: 'LU-1' };
    const { impl } = fakeFetch([
      { status: 200, body: payment },
      { status: 200, body: { results: [payment] } },
    ]);
    const body = webhookBody('pay_1');
    const result = await gateway(impl).verifyWebhook(body, {
      'x-signature': signMp('pay_1', 'req_1', 1000),
      'x-request-id': 'req_1',
    });
    expect(result).toMatchObject({ ok: true, event: { state: 'pending', amountReceivedCents: null } });
  });

  it.each(['rejected', 'cancelled'] as const)('reads a %s payment as failed', async (status) => {
    const payment = { id: 'pay_1', status, external_reference: 'LU-1' };
    const { impl } = fakeFetch([
      { status: 200, body: payment },
      { status: 200, body: { results: [payment] } },
    ]);
    const result = await gateway(impl).verifyWebhook(webhookBody('pay_1'), {
      'x-signature': signMp('pay_1', 'req_1', 1000),
      'x-request-id': 'req_1',
    });
    expect(result).toMatchObject({ ok: true, event: { state: 'failed' } });
  });

  it.each(['refunded', 'charged_back'] as const)('reads a %s payment as refunded', async (status) => {
    const payment = { id: 'pay_1', status, external_reference: 'LU-1' };
    const { impl } = fakeFetch([
      { status: 200, body: payment },
      { status: 200, body: { results: [payment] } },
    ]);
    const result = await gateway(impl).verifyWebhook(webhookBody('pay_1'), {
      'x-signature': signMp('pay_1', 'req_1', 1000),
      'x-request-id': 'req_1',
    });
    expect(result).toMatchObject({ ok: true, event: { state: 'refunded' } });
  });

  it('rejects a forged signature before ever calling Mercado Pago', async () => {
    const { impl, calls } = fakeFetch([]);
    const result = await gateway(impl).verifyWebhook(webhookBody('pay_1'), {
      'x-signature': signMp('pay_1', 'req_1', 1000, 'wrong-secret'),
      'x-request-id': 'req_1',
    });
    expect(result).toEqual({ ok: false, reason: 'bad_signature' });
    expect(calls).toHaveLength(0);
  });

  it('rejects a delivery with no signature header', async () => {
    const { impl } = fakeFetch([]);
    expect(await gateway(impl).verifyWebhook(webhookBody('pay_1'), {})).toEqual({
      ok: false,
      reason: 'missing_signature',
    });
  });

  it('rejects a signature header missing ts or v1', async () => {
    const { impl } = fakeFetch([]);
    expect(
      await gateway(impl).verifyWebhook(webhookBody('pay_1'), { 'x-signature': 'ts=1000' }),
    ).toEqual({ ok: false, reason: 'malformed_signature' });
  });

  it('acknowledges an authentic non-payment event as unsupported, without fetching anything', async () => {
    const { impl, calls } = fakeFetch([]);
    const body = JSON.stringify({ id: 1, type: 'merchant_order', data: { id: 'mo_1' } });
    const result = await gateway(impl).verifyWebhook(body, {
      'x-signature': signMp('mo_1', 'req_1', 1000),
      'x-request-id': 'req_1',
    });
    expect(result).toEqual({ ok: false, reason: 'unsupported_event' });
    expect(calls).toHaveLength(0);
  });

  it('uses the notification\'s own id for eventId, not payment+action — a single payment fires "payment.updated" more than once as it moves from pending to approved, and deduping on payment+action would silently drop the real settlement as a duplicate of the earlier pending report', async () => {
    const pendingPayment = { id: 'pay_1', status: 'pending', external_reference: 'LU-1' };
    const { impl: impl1 } = fakeFetch([
      { status: 200, body: pendingPayment },
      { status: 200, body: { results: [pendingPayment] } },
    ]);
    const pendingResult = await gateway(impl1).verifyWebhook(webhookBody('pay_1', 'payment.updated', 111), {
      'x-signature': signMp('pay_1', 'req_1', 1000),
      'x-request-id': 'req_1',
    });

    const approvedPayment = { id: 'pay_1', status: 'approved', external_reference: 'LU-1' };
    const { impl: impl2 } = fakeFetch([
      { status: 200, body: approvedPayment },
      { status: 200, body: { results: [approvedPayment] } },
    ]);
    const approvedResult = await gateway(impl2).verifyWebhook(webhookBody('pay_1', 'payment.updated', 222), {
      'x-signature': signMp('pay_1', 'req_2', 2000),
      'x-request-id': 'req_2',
    });

    expect(pendingResult).toMatchObject({ ok: true, event: { eventId: '111', state: 'pending' } });
    expect(approvedResult).toMatchObject({ ok: true, event: { eventId: '222', state: 'paid' } });
  });

  it('rejects a notification missing its own id', async () => {
    const { impl } = fakeFetch([]);
    const body = JSON.stringify({ type: 'payment', action: 'payment.updated', data: { id: 'pay_1' } });
    const result = await gateway(impl).verifyWebhook(body, {
      'x-signature': signMp('pay_1', 'req_1', 1000),
      'x-request-id': 'req_1',
    });
    expect(result).toEqual({ ok: false, reason: 'malformed_payload' });
  });

  it('treats a payment Mercado Pago no longer has as a malformed payload, not a crash', async () => {
    const { impl } = fakeFetch([{ status: 404, body: { message: 'not found' } }]);
    const result = await gateway(impl).verifyWebhook(webhookBody('pay_gone'), {
      'x-signature': signMp('pay_gone', 'req_1', 1000),
      'x-request-id': 'req_1',
    });
    expect(result).toEqual({ ok: false, reason: 'malformed_payload' });
  });
});

describe('getCharge', () => {
  it('finds the payment made against an order and reports its voucher', async () => {
    const { impl, calls } = fakeFetch([
      {
        status: 200,
        body: {
          results: [
            {
              id: 'pay_1',
              status: 'pending',
              transaction_details: { external_resource_url: 'https://www.mercadopago.com.mx/payments/pay_1/ticket' },
            },
          ],
        },
      },
    ]);

    const snapshot = await gateway(impl).getCharge('LU-260924-AB12');
    expect(snapshot).toMatchObject({
      state: 'pending',
      reference: 'pay_1',
      voucherUrl: 'https://www.mercadopago.com.mx/payments/pay_1/ticket',
    });
    expect(calls[0]?.url).toContain('external_reference=LU-260924-AB12');
  });

  it('returns null when nothing has been paid against this order yet', async () => {
    const { impl } = fakeFetch([{ status: 200, body: { results: [] } }]);
    expect(await gateway(impl).getCharge('LU-nope')).toBeNull();
  });

  it('sums every approved leg of a "medios combinados" split payment instead of reporting just one', async () => {
    // Real bug, production 2026-12-10: a customer split one $1,400 MXN
    // Checkout Pro purchase across a card ($400) and their own Mercado
    // Crédito line ($1,000) — Mercado Pago settles that as two separate
    // Payment objects sharing one `external_reference`. Reading only the
    // most recent one (the old `results[0]`) reported $400 total and
    // wrongly flagged the order as a short payment.
    const { impl } = fakeFetch([
      {
        status: 200,
        body: {
          results: [
            { id: 'pay_2', status: 'approved', transaction_amount: 1000, date_approved: '2026-12-10T16:29:10.000Z' },
            { id: 'pay_1', status: 'approved', transaction_amount: 400, date_approved: '2026-12-10T16:29:05.000Z' },
          ],
        },
      },
    ]);

    const snapshot = await gateway(impl).getCharge('LU-261210-HH4E');
    expect(snapshot).toMatchObject({
      state: 'paid',
      amountReceivedCents: 140_000,
      reference: 'pay_2,pay_1',
      paidAt: new Date('2026-12-10T16:29:10.000Z'),
    });
  });

  it('counts only the legs actually approved so far, when a split payment\'s second leg is still settling', async () => {
    const { impl } = fakeFetch([
      {
        status: 200,
        body: {
          results: [
            { id: 'pay_2', status: 'in_process' },
            { id: 'pay_1', status: 'approved', transaction_amount: 400, date_approved: '2026-12-10T16:29:05.000Z' },
          ],
        },
      },
    ]);

    const snapshot = await gateway(impl).getCharge('LU-261210-HH4E');
    expect(snapshot).toMatchObject({ state: 'paid', amountReceivedCents: 40_000, reference: 'pay_1' });
  });
});

describe('gatewayChargeId round-trip', () => {
  it('is the same value createCharge returns, verifyWebhook reports, and getCharge accepts', async () => {
    // Real bug caught before this ever shipped: createCharge originally
    // returned the Preference id, but a Preference is never mentioned again
    // by anything Mercado Pago sends — verifyWebhook and getCharge both key
    // on the order number instead (all a Payment ever carries back is
    // external_reference). Returning the Preference id would have made
    // attachGatewayCharge store a value nothing downstream could ever find
    // again — every real webhook would have silently failed to match an order.
    const { impl: createImpl } = fakeFetch([
      { status: 200, body: { id: 'pref_1', init_point: 'https://x' } },
    ]);
    const created = await gateway(createImpl).createCharge(chargeInput);

    const webhookPayment = {
      id: 'pay_1',
      status: 'approved',
      transaction_amount: 18,
      external_reference: chargeInput.orderNumber,
    };
    const { impl: webhookImpl } = fakeFetch([
      { status: 200, body: webhookPayment },
      { status: 200, body: { results: [webhookPayment] } },
    ]);
    const webhookResult = await gateway(webhookImpl).verifyWebhook(webhookBody('pay_1'), {
      'x-signature': signMp('pay_1', 'req_1', 1000),
      'x-request-id': 'req_1',
    });
    expect(webhookResult).toMatchObject({ ok: true, event: { gatewayChargeId: created.gatewayChargeId } });

    const { impl: getImpl } = fakeFetch([{ status: 200, body: { results: [{ id: 'pay_1', status: 'approved' }] } }]);
    expect(await gateway(getImpl).getCharge(created.gatewayChargeId)).not.toBeNull();
  });
});

describe('getPaymentById', () => {
  it('reports which order a raw payment reference actually belongs to', async () => {
    const payment = {
      id: 'pay_9',
      status: 'approved',
      transaction_amount: 85,
      external_reference: 'LU-261015-M292',
      date_approved: '2026-10-15T03:28:32.000Z',
      transaction_details: { external_resource_url: 'https://www.mercadopago.com.mx/payments/pay_9/ticket' },
    };
    const { impl, calls } = fakeFetch([
      { status: 200, body: payment },
      { status: 200, body: { results: [payment] } },
    ]);

    const result = await gateway(impl).getPaymentById('pay_9');
    expect(result).toEqual({
      paymentId: 'pay_9',
      state: 'paid',
      amountReceivedCents: 8_500,
      paidAt: new Date('2026-10-15T03:28:32.000Z'),
      orderNumber: 'LU-261015-M292',
      voucherUrl: 'https://www.mercadopago.com.mx/payments/pay_9/ticket',
    });
    expect(calls[0]?.url).toBe('https://api.mercadopago.com/v1/payments/pay_9');
  });

  it('reports the order\'s full split-payment total even when only one leg\'s id is pasted in', async () => {
    // This is what broke the admin's "relink" tool in production, 2026-12-10:
    // the customer's receipt only showed one payment id, which was just the
    // card leg of a combined ($400 card + $1,000 Mercado Crédito) purchase.
    // Pasting that id used to report back only $400, so `approvePayment`
    // refused the relink as a short payment even though the full $1,400 had
    // genuinely arrived.
    const cardLeg = {
      id: 'pay_1',
      status: 'approved',
      transaction_amount: 400,
      external_reference: 'LU-261210-HH4E',
      date_approved: '2026-12-10T16:29:05.000Z',
    };
    const creditLeg = {
      id: 'pay_2',
      status: 'approved',
      transaction_amount: 1000,
      external_reference: 'LU-261210-HH4E',
      date_approved: '2026-12-10T16:29:10.000Z',
    };
    const { impl } = fakeFetch([
      { status: 200, body: cardLeg },
      { status: 200, body: { results: [creditLeg, cardLeg] } },
    ]);

    const result = await gateway(impl).getPaymentById('pay_1');
    expect(result).toMatchObject({
      paymentId: 'pay_1',
      state: 'paid',
      amountReceivedCents: 140_000,
      orderNumber: 'LU-261210-HH4E',
    });
  });

  it('returns null for a payment id Mercado Pago has never heard of', async () => {
    const { impl } = fakeFetch([{ status: 404, body: { message: 'not found' } }]);
    expect(await gateway(impl).getPaymentById('nope')).toBeNull();
  });

  it('reports a null order number when the payment was never tied to one', async () => {
    const { impl } = fakeFetch([{ status: 200, body: { id: 'pay_9', status: 'pending' } }]);
    const result = await gateway(impl).getPaymentById('pay_9');
    expect(result?.orderNumber).toBeNull();
  });
});

describe('paymentState', () => {
  it('treats every unrecognised or in-flight status as pending, never as settled', () => {
    for (const status of ['authorized', 'in_process', 'in_mediation'] as const) {
      expect(paymentState({ id: '1', status })).toBe('pending');
    }
  });
});

describe('construction', () => {
  it('refuses to exist without a webhook secret', () => {
    expect(() => new MercadoPagoGateway({ accessToken: 'x', webhookSecret: '' })).toThrow(/webhook/);
  });

  it('refuses to exist without an access token', () => {
    expect(() => new MercadoPagoGateway({ accessToken: '', webhookSecret: SECRET })).toThrow(/access token/);
  });
});
