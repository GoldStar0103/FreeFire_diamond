/**
 * Mercado Pago adapter — Checkout Pro, for card, OXXO and/or SPEI.
 *
 * OXXO and SPEI moved here independently, at different times, for the same
 * underlying reason: Stripe's own Mexico local-payment-method settlement
 * (via PPRO) proved unreliable in practice — real vouchers and real
 * transfers, really paid, sometimes taking most of a day (or, for SPEI,
 * multiple days) to report back (see stuck-payments.ts's own doc comment
 * for both incidents). `card` joined them 2026-11-26, as a second, explicit
 * checkout option alongside Stripe (not a replacement) — Mercado Pago's
 * embedded Orders-API card flow (`mercadopago-embedded.ts`) was declining
 * ~80% of real cards as `high_risk`, and Checkout Pro's hosted page also has
 * the advantage of opening the Mercado Pago app directly on a phone that has
 * it installed. Each method is independently switched on via `methods` —
 * see lib/mercadopago.ts's own env flags — so any one of them can be
 * reverted on its own without touching the others or redeploying this
 * adapter.
 *
 * Structurally different from stripe.ts in one real way: Stripe's webhook body
 * carries the full Checkout Session, so verifying it is a pure, synchronous
 * signature check. Mercado Pago's webhook is a lightweight "go check payment
 * X" ping — the body never carries payment status — so `verifyWebhook` here
 * genuinely does I/O: check the signature, then fetch the Payment by id.
 *
 * No SDK, same reasoning as stripe.ts: two calls (create a Preference, read a
 * Payment) don't justify a dependency to keep patched.
 */

import { createHmac, timingSafeEqual } from 'node:crypto';
import {
  GatewayError,
  type ChargeCreated,
  type ChargeSnapshot,
  type ChargeState,
  type CreateChargeInput,
  type GatewayMethod,
  type PaymentEvent,
  type PaymentGateway,
  type WebhookVerification,
} from './types.js';

export const MERCADOPAGO_API_BASE = 'https://api.mercadopago.com';

/**
 * Every payment type except `ticket` (the family `oxxo` belongs to) —
 * excluded so a Checkout Pro preference for OXXO offers it alone.
 *
 * `account_money` (the payer's own Mercado Pago wallet balance) is
 * deliberately NOT here, and not excluded through `excluded_payment_methods`
 * either — confirmed live in production (real 400 from the API both times):
 * Mercado Pago's own API flatly refuses to let a merchant exclude it, through
 * either field, full stop ("account_money cannot be excluded"). A payer who
 * is logged into their own Mercado Pago account may see it offered alongside
 * OXXO or SPEI on Checkout Pro's page — a platform limitation, not something
 * this adapter can route around.
 */
const NON_TICKET_PAYMENT_TYPES = [
  'credit_card',
  'debit_card',
  'prepaid_card',
  'atm',
  'digital_wallet',
  'bank_transfer',
] as const;

/**
 * Every payment type except `bank_transfer` (the family SPEI belongs to in
 * Mexico) — excluded so a Checkout Pro preference for SPEI offers it alone.
 * Same `account_money` caveat as above.
 */
const NON_BANK_TRANSFER_PAYMENT_TYPES = [
  'credit_card',
  'debit_card',
  'prepaid_card',
  'atm',
  'digital_wallet',
  'ticket',
] as const;

/**
 * Every payment type except the card-ish ones (`credit_card`/`debit_card`/
 * `prepaid_card`, plus `account_money`, which can never be excluded anyway —
 * see the doc comment above `NON_TICKET_PAYMENT_TYPES`) — excluded so this
 * preference offers card and wallet-balance payment, never OXXO or SPEI.
 *
 * On its own this list was tried as the *entire* fix for Jose's "no guest
 * cards" request (2026-12-11, briefly excluded credit/debit/prepaid card too,
 * leaving only `account_money`) — but Jose's very next message clarified
 * that was too narrow: a logged-in Mercado Pago user should still be able to
 * pay with a saved card, their balance, or their Mercado Crédito line — "all
 * the features" of their account — and only true *guest* checkout (no
 * account at all) should go away. Those two asks ("block guest, keep every
 * logged-in feature") aren't expressible through payment-type exclusion at
 * all — Mercado Pago's own API has a dedicated field for it instead, see
 * `purpose: 'wallet_purchase'` below. So this list is back to excluding only
 * the non-card families, same as before the brief 2026-12-11 detour.
 */
const NON_CARD_PAYMENT_TYPES = [
  'ticket',
  'atm',
  'digital_wallet',
  'bank_transfer',
] as const;

const EXCLUDED_PAYMENT_TYPES: Record<'oxxo' | 'spei' | 'card', readonly string[]> = {
  oxxo: NON_TICKET_PAYMENT_TYPES,
  spei: NON_BANK_TRANSFER_PAYMENT_TYPES,
  card: NON_CARD_PAYMENT_TYPES,
};

/**
 * Mercado Pago's own, documented way to block guest checkout while leaving
 * every logged-in-account feature intact: a Checkout Pro preference with
 * `purpose: 'wallet_purchase'` can only be paid by a payer who logs into a
 * real Mercado Pago account — no "pay without an account" option is ever
 * shown — and once logged in, the payer sees their normal set of funding
 * sources (saved cards, account balance, Mercado Crédito). Confirmed against
 * Mercado Pago's own developer docs (`checkout-pro-preferences/additional-
 * settings/mp-wallet`): under this mode cash/bank-transfer payments are also
 * unavailable, which is exactly why this is only ever set for the `card`
 * method's own preference — OXXO and SPEI are cash/transfer by definition
 * and must never carry this field.
 */
const WALLET_PURCHASE_ONLY_METHODS: ReadonlySet<'oxxo' | 'spei' | 'card'> = new Set(['card']);

export interface MercadoPagoGatewayOptions {
  accessToken: string;
  /** The webhook Secret Signature from Your Integrations → Webhooks. */
  webhookSecret: string;
  /** Any of 'oxxo', 'spei', 'card'. */
  methods?: readonly Extract<GatewayMethod, 'oxxo' | 'spei' | 'card'>[];
  apiBase?: string;
  fetch?: typeof fetch;
  now?: () => number;
}

/** The subset of a Mercado Pago Preference this adapter reads back. */
interface MpPreference {
  id: string;
  init_point?: string;
}

/** The subset of a Mercado Pago Payment this adapter reads. */
interface MpPayment {
  id: number | string;
  status?: 'pending' | 'approved' | 'authorized' | 'in_process' | 'in_mediation' | 'rejected' | 'cancelled' | 'refunded' | 'charged_back';
  status_detail?: string;
  transaction_amount?: number;
  external_reference?: string;
  /**
   * `'ticket'` (OXXO's family) or `'bank_transfer'` (SPEI's) vs. `'credit_card'`
   * /`'debit_card'`/`'prepaid_card'` — the webhook route needs this to tell a
   * card still pending on 3DS/issuer review apart from an actual voucher, now
   * that Checkout Pro also carries card (see that route's own doc comment).
   */
  payment_type_id?: string;
  date_approved?: string | null;
  transaction_details?: {
    external_resource_url?: string | null;
  } | null;
  barcode?: {
    content?: string | null;
  } | null;
}

/** What `getPaymentById` reports: a raw payment reference, resolved to the order it actually belongs to. */
export interface PaymentReferenceSnapshot {
  paymentId: string;
  state: ChargeState;
  amountReceivedCents: number | null;
  paidAt: Date | null;
  /** The order this payment's `external_reference` actually names — null if it was never tied to one. */
  orderNumber: string | null;
  voucherUrl: string | null;
}

const TERMINAL_FAILED = new Set(['rejected', 'cancelled']);

/** Mercado Pago's own states, reduced to the gateway-neutral ones this system acts on. */
export function paymentState(payment: MpPayment): ChargeState {
  if (payment.status === 'approved') return 'paid';
  if (payment.status === 'refunded' || payment.status === 'charged_back') return 'refunded';
  if (payment.status && TERMINAL_FAILED.has(payment.status)) return 'failed';
  return 'pending';
}

/** What reducing every payment sharing one `external_reference` comes down to. */
interface PaymentSummary {
  state: ChargeState;
  amountReceivedCents: number | null;
  paidAt: Date | null;
  reference: string | null;
}

/**
 * Reduces every Payment sharing one `external_reference` (our order number)
 * to a single outcome. Almost always exactly one payment comes back — this
 * only matters when Mercado Pago's own "medios combinados" splits a single
 * Checkout Pro purchase across two payment instruments (confirmed in
 * production, 2026-12-10: a card plus the payer's own Mercado Crédito line).
 * Each instrument is its own separate Payment object, so reading any one
 * leg's `transaction_amount` alone undercounts the order and wrongly looks
 * like a short payment — the sum of every *approved* leg is the only honest
 * total, and it naturally completes itself the moment the slower leg
 * (Mercado Crédito takes noticeably longer to settle than a card) finishes
 * approving too.
 *
 * Deliberately shallow on refunds: once a leg is approved it counts, even if
 * another leg of the same split later settles differently, and a leg that
 * is later refunded simply stops counting toward the sum next time this
 * runs rather than surfacing its own distinct 'refunded' event while a
 * sibling leg is still approved. Not handled, not guessed past: this hasn't
 * come up, and by the time any refund could arrive the order this matters
 * for has already been fulfilled.
 */
function summarizePayments(payments: readonly MpPayment[]): PaymentSummary {
  if (payments.length === 0) {
    return { state: 'pending', amountReceivedCents: null, paidAt: null, reference: null };
  }

  const approved = payments.filter((p) => p.status === 'approved');
  if (approved.length > 0) {
    const amountReceivedCents = approved.reduce(
      (sum, p) => sum + (p.transaction_amount != null ? Math.round(p.transaction_amount * 100) : 0),
      0,
    );
    const paidAt = approved.reduce<Date | null>((latest, p) => {
      if (!p.date_approved) return latest;
      const d = new Date(p.date_approved);
      return !latest || d > latest ? d : latest;
    }, null);
    return {
      state: 'paid',
      amountReceivedCents,
      paidAt,
      reference: approved.map((p) => String(p.id)).join(','),
    };
  }

  // No leg has settled yet — fall back to the most recent payment's own
  // state (pending/failed/refunded), exactly as if there were only ever one.
  const primary = payments[0]!;
  return {
    state: paymentState(primary),
    amountReceivedCents: null,
    paidAt: primary.date_approved ? new Date(primary.date_approved) : null,
    reference: String(primary.id),
  };
}

/**
 * `x-signature: ts=…,v1=…` plus the `x-request-id` header and the payment id
 * from the body — Mercado Pago signs a manifest of those three, never the
 * body itself, which is why this cannot share Stripe's signature.ts scheme.
 */
function parseMpSignature(header: string): { ts: string; v1: string } | null {
  let ts: string | null = null;
  let v1: string | null = null;
  for (const part of header.split(',')) {
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    const key = part.slice(0, eq).trim();
    const value = part.slice(eq + 1).trim();
    if (key === 'ts') ts = value;
    else if (key === 'v1') v1 = value;
  }
  return ts && v1 ? { ts, v1 } : null;
}

function constantTimeEquals(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  return timingSafeEqual(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
}

export class MercadoPagoGateway implements PaymentGateway {
  readonly name = 'mercadopago';
  readonly supportedMethods: readonly GatewayMethod[];

  private readonly apiBase: string;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;

  constructor(private readonly options: MercadoPagoGatewayOptions) {
    if (!options.accessToken) throw new Error('Mercado Pago access token is required');
    if (!options.webhookSecret) {
      // Same refusal as StripeGateway's own: a gateway that can take money but
      // cannot verify who is telling us it arrived must not exist at all.
      throw new Error('Mercado Pago webhook secret is required');
    }
    this.supportedMethods = options.methods?.length ? [...options.methods] : ['oxxo'];
    this.apiBase = options.apiBase ?? MERCADOPAGO_API_BASE;
    this.fetchImpl = options.fetch ?? fetch;
    this.now = options.now ?? Date.now;
  }

  async createCharge(input: CreateChargeInput): Promise<ChargeCreated> {
    if (!input.returnUrl || !input.cancelUrl) {
      throw new GatewayError('Mercado Pago Checkout Pro needs returnUrl and cancelUrl', this.name, false);
    }
    if (!Number.isInteger(input.amountCents) || input.amountCents <= 0) {
      throw new GatewayError(`Invalid amount ${input.amountCents}`, this.name, false);
    }
    if (
      (input.method !== 'oxxo' && input.method !== 'spei' && input.method !== 'card') ||
      !this.supportedMethods.includes(input.method)
    ) {
      throw new GatewayError(`Mercado Pago does not have ${input.method} enabled`, this.name, false);
    }

    const params = {
      external_reference: input.orderNumber,
      items: [
        {
          title: input.description,
          quantity: 1,
          currency_id: 'MXN',
          unit_price: Math.round(input.amountCents) / 100,
        },
      ],
      payer: input.customerEmail ? { email: input.customerEmail } : undefined,
      back_urls: {
        success: input.returnUrl,
        pending: input.returnUrl,
        failure: input.cancelUrl,
      },
      auto_return: 'approved',
      // Only the one method's own payment-type family stays offered —
      // everything else excluded, so Checkout Pro's page never invites the
      // customer to pay by card or the other method instead of the one this
      // button promised.
      payment_methods: {
        excluded_payment_types: EXCLUDED_PAYMENT_TYPES[input.method].map((id) => ({ id })),
      },
      // See WALLET_PURCHASE_ONLY_METHODS's own doc comment — only ever set
      // for `card`, never for OXXO/SPEI, which this field would silently break.
      ...(WALLET_PURCHASE_ONLY_METHODS.has(input.method) ? { purpose: 'wallet_purchase' as const } : {}),
      // Not set here: the app-level webhook (configured once in Your
      // Integrations → Webhooks) already covers every preference this
      // account creates — no need to repeat it per request.
      metadata: { order_id: input.orderId, order_number: input.orderNumber },
    };

    const preference = await this.request<MpPreference>('POST', '/checkout/preferences', params, {
      // One preference per order, however many times the button is pressed —
      // same reasoning as Stripe's Idempotency-Key on session creation.
      idempotencyKey: `levelup-mp-${input.orderId}`,
    });

    if (!preference.init_point) {
      throw new GatewayError(`Preference ${preference.id} came back without an init_point`, this.name, true);
    }

    return {
      gateway: this.name,
      // The order number, not `preference.id` — a Preference is never
      // mentioned again by anything Mercado Pago sends back. The Payment made
      // against it only carries `external_reference` (which is the order
      // number, set above), and that is what `verifyWebhook` and `getCharge`
      // both key on. Returning the Preference id here instead would silently
      // break every webhook lookup: `attachGatewayCharge` would store an id
      // nothing downstream ever looks for again.
      gatewayChargeId: input.orderNumber,
      amountCents: input.amountCents,
      instructions: { kind: 'redirect', url: preference.init_point },
      // Mercado Pago does not hand back an expiry on the preference itself —
      // the OXXO ticket's own expiry is read later, off the Payment, once one
      // actually exists.
      expiresAt: null,
    };
  }

  async verifyWebhook(
    rawBody: string,
    headers: Record<string, string | undefined>,
  ): Promise<WebhookVerification> {
    const signatureHeader = headers['x-signature'] ?? headers['X-Signature'];
    const requestId = headers['x-request-id'] ?? headers['X-Request-Id'];
    if (!signatureHeader) return { ok: false, reason: 'missing_signature' };

    const parsed = parseMpSignature(signatureHeader);
    if (!parsed) return { ok: false, reason: 'malformed_signature' };

    let body: { id?: number | string; type?: string; action?: string; data?: { id?: string | number } };
    try {
      body = JSON.parse(rawBody) as typeof body;
    } catch {
      return { ok: false, reason: 'malformed_payload' };
    }

    const paymentId = body.data?.id != null ? String(body.data.id) : null;
    if (!paymentId) return { ok: false, reason: 'malformed_payload' };

    // The notification's OWN id, not `paymentId` — a single payment fires
    // "payment.updated" repeatedly as it moves pending -> approved (or fails),
    // all sharing the same payment id and the same generic action name.
    // Deduping on payment+action would have silently treated the real
    // "now approved" delivery as a duplicate of the earlier "still pending"
    // one, and the payment would never have been recorded as settled.
    if (body.id == null) return { ok: false, reason: 'malformed_payload' };
    const notificationId = String(body.id);

    // The manifest is id/request-id/ts — never the body — which is exactly
    // why this cannot reuse signature.ts's Stripe-shaped scheme.
    const manifest = `id:${paymentId.toLowerCase()};${requestId ? `request-id:${requestId};` : ''}ts:${parsed.ts};`;
    const expected = createHmac('sha256', this.options.webhookSecret).update(manifest, 'utf8').digest('hex');
    if (!constantTimeEquals(parsed.v1, expected)) return { ok: false, reason: 'bad_signature' };

    if (body.type !== 'payment') {
      // Authentic but not something acted on (e.g. `merchant_order`) —
      // acknowledged so Mercado Pago stops redelivering, not treated as an attack.
      return { ok: false, reason: 'unsupported_event' };
    }

    // The body only ever says "go look at payment X" — never its status —
    // so resolving what actually happened means asking for it directly.
    let payment: MpPayment;
    try {
      payment = await this.request<MpPayment>('GET', `/v1/payments/${encodeURIComponent(paymentId)}`);
    } catch (err) {
      if (err instanceof MpNotFound) return { ok: false, reason: 'malformed_payload' };
      throw err;
    }

    // Re-sum every payment sharing this one's `external_reference` rather
    // than trusting this single leg's own amount — see `summarizePayments`'s
    // own doc comment for why. Falls back to just this payment when it was
    // never tied to an order at all (nothing to search for).
    const legs = payment.external_reference
      ? await this.findPaymentsByExternalReference(payment.external_reference)
      : [payment];
    const summary = summarizePayments(legs);

    const event: PaymentEvent = {
      eventId: notificationId,
      type: body.action ?? 'payment.updated',
      gatewayChargeId: payment.external_reference ?? null,
      state: summary.state,
      amountReceivedCents: summary.amountReceivedCents,
      reference: summary.reference,
      occurredAt: payment.date_approved ? new Date(payment.date_approved) : new Date(this.now()),
      raw: { webhook: body, payment, legs },
    };
    return { ok: true, event };
  }

  async getCharge(gatewayChargeId: string): Promise<ChargeSnapshot | null> {
    let payments: MpPayment[];
    try {
      payments = await this.findPaymentsByExternalReference(gatewayChargeId);
    } catch (err) {
      if (err instanceof MpNotFound) return null;
      throw err;
    }
    if (payments.length === 0) return null;

    const summary = summarizePayments(payments);
    return {
      gatewayChargeId,
      state: summary.state,
      amountReceivedCents: summary.amountReceivedCents,
      paidAt: summary.paidAt,
      reference: summary.reference,
      voucherUrl: payments[0]?.transaction_details?.external_resource_url ?? null,
    };
  }

  /**
   * The reverse lookup of `getCharge`: given a raw Mercado Pago payment id
   * (the `reference` a customer might read off their own receipt and quote
   * back), say which order it is actually tied to — or that it does not
   * exist at all.
   *
   * Real need behind this, 2026-10-19: a customer sent the owner one real
   * payment receipt, then tried to claim it covered a second order for the
   * same pack too. The owner could see on Mercado Pago's own voucher that
   * the reference didn't match, but had no way to independently confirm
   * that from here — `getCharge` only answers "does order X have a
   * payment", never "what order does payment Y actually belong to". This
   * closes that gap: paste whatever reference the customer gives, and see
   * `orderNumber` for the honest answer.
   */
  async getPaymentById(paymentId: string): Promise<PaymentReferenceSnapshot | null> {
    let payment: MpPayment;
    try {
      payment = await this.request<MpPayment>('GET', `/v1/payments/${encodeURIComponent(paymentId)}`);
    } catch (err) {
      if (err instanceof MpNotFound) return null;
      throw err;
    }

    // Same re-sum as `getCharge`/`verifyWebhook` — a customer (or the admin
    // relink tool) may hand back just one leg of a "medios combinados" split
    // payment. `paymentId`/`orderNumber` below still answer plainly whether
    // THIS exact id is real and which order it names; `amountReceivedCents`/
    // `state` answer the order's true total, which is what approving it
    // actually needs.
    const legs = payment.external_reference
      ? await this.findPaymentsByExternalReference(payment.external_reference)
      : [payment];
    const summary = summarizePayments(legs);

    return {
      paymentId: String(payment.id),
      state: summary.state,
      amountReceivedCents: summary.amountReceivedCents,
      paidAt: summary.paidAt,
      orderNumber: payment.external_reference ?? null,
      voucherUrl: payment.transaction_details?.external_resource_url ?? null,
    };
  }

  /**
   * `gatewayChargeId` for this adapter is the *order number* (the Preference's
   * `external_reference`), not a Mercado Pago id — a Preference is closed the
   * moment it is created and is not itself searchable by payment status; the
   * Payment that eventually gets made against it is. Search rather than a
   * direct lookup because the Payment's own id is only known once it exists,
   * which is exactly the thing being asked for here. Returns every payment
   * found, newest first — almost always exactly one, but a "medios
   * combinados" split order has two (see `summarizePayments`), and picking
   * only the newest would silently drop the other leg's money.
   */
  private async findPaymentsByExternalReference(orderNumber: string): Promise<MpPayment[]> {
    const result = await this.request<{ results: MpPayment[] }>(
      'GET',
      `/v1/payments/search?external_reference=${encodeURIComponent(orderNumber)}&sort=date_created&criteria=desc`,
    );
    return result.results;
  }

  private async request<T>(
    method: 'GET' | 'POST',
    path: string,
    params?: Record<string, unknown>,
    opts: { idempotencyKey?: string } = {},
  ): Promise<T> {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.options.accessToken}`,
    };
    if (method === 'POST') headers['Content-Type'] = 'application/json';
    if (opts.idempotencyKey) headers['X-Idempotency-Key'] = opts.idempotencyKey;

    let response: Response;
    try {
      response = await this.fetchImpl(`${this.apiBase}${path}`, {
        method,
        headers,
        ...(method === 'POST' ? { body: JSON.stringify(params ?? {}) } : {}),
        signal: AbortSignal.timeout(20_000),
      });
    } catch (err) {
      throw new GatewayError(`Mercado Pago unreachable: ${String(err)}`, this.name, true);
    }

    const text = await response.text();
    let body: unknown = null;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      // Fall through with the raw text in the message below.
    }

    if (response.ok) return body as T;

    const message = (body as { message?: string } | null)?.message ?? text.slice(0, 200);
    if (response.status === 404) throw new MpNotFound(message);

    const retryable = response.status === 429 || response.status >= 500;
    throw new MpApiError(`Mercado Pago ${response.status}: ${message}`, response.status, retryable);
  }
}

class MpApiError extends GatewayError {
  constructor(
    message: string,
    readonly status: number,
    retryable: boolean,
  ) {
    super(message, 'mercadopago', retryable);
    this.name = 'MpApiError';
  }
}

class MpNotFound extends MpApiError {
  constructor(message: string) {
    super(message, 404, false);
    this.name = 'MpNotFound';
  }
}
