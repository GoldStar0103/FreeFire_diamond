'use server';

import { eq } from 'drizzle-orm';
import { redirect } from 'next/navigation';
import {
  attachGatewayCharge,
  DrizzleOrderingStore,
  DrizzlePaymentStore,
  extendPaymentDeadline,
  findGatewayPayment,
  findResumableOrder,
  getPaymentDetails,
  getStorefrontCombo,
} from '@levelup/db';
import { createOrder, rejectPayment, type CreateOrderFailure, type CreateOrderInput } from '@levelup/engine';
import { validateUpload } from '@levelup/shared';
import { ValidationUnsupportedError } from '@levelup/provider';
import type { ChargeState, PaymentGateway, PaymentInstructions } from '@levelup/payments';
import { diamonds, mxn } from '../../../lib/format';
import {
  callerIp,
  getActiveProvider,
  getDb,
  paymentAttemptLimiter,
  stuckRedirectLimiter,
  validationLimiter,
} from '../../../lib/server';
import { validationProductId } from '../../../lib/player-validation';
import { getCustomerSession } from '../../../lib/customer-session';
import { siteUrl } from '../../../lib/site';
import { storeComprobante } from '../../../lib/storage';
import { applyStripeReport, getStripe, SESSION_GRACE_MS, STRIPE } from '../../../lib/stripe';
import { getMercadoPago, MERCADOPAGO } from '../../../lib/mercadopago';
import { applyMercadoPagoEmbeddedReport, getMercadoPagoEmbedded, MERCADOPAGO_EMBEDDED } from '../../../lib/mercadopago-embedded';
import { notifyOps } from '../../../lib/ops';
import { notifyNewOrder, notifyStuckGatewayRedirect } from '../../../lib/telegram';
import { trackingContext } from '../../../lib/tracking';

/**
 * Called by `useStripeTabRedirect` (checkout.tsx) when its popup-tab redirect
 * didn't work and it fell back to a same-tab one. See
 * `notifyStuckGatewayRedirect` for why this exists — the customer is already
 * recovered by the time it fires, this is purely so a human finds out which
 * browser did it. Rate-limited per IP since this is unauthenticated and
 * takes arbitrary text; the Telegram side dedupes by user agent on top of
 * that.
 */
export async function reportStuckGatewayRedirect(userAgent: string): Promise<void> {
  const decision = stuckRedirectLimiter.check(await callerIp());
  if (!decision.allowed) return;
  await notifyStuckGatewayRedirect(userAgent.slice(0, 300));
}

// ── step 1: who is this player? ───────────────────────────────────────────────

export interface ValidateState {
  status: 'idle' | 'found' | 'not_found' | 'error';
  playerId?: string;
  nickname?: string | null;
  message?: string;
}

/**
 * Confirm the Free Fire ID before any money changes hands.
 *
 * This is the single most valuable step in the flow. Diamonds sent to a
 * mistyped ID land in a stranger's account and cannot be recovered — no
 * refund, no reversal. Showing the player their own in-game name is both the
 * error check and, for a first-time buyer who does not trust the site yet, the
 * strongest proof it is real.
 */
export async function validatePlayer(
  _prev: ValidateState,
  formData: FormData,
): Promise<ValidateState> {
  const playerId = String(formData.get('playerId') ?? '').trim();

  if (!/^\d{6,15}$/.test(playerId)) {
    return { status: 'error', message: 'El ID debe tener entre 6 y 15 números.' };
  }

  const decision = validationLimiter.check(await callerIp());
  if (!decision.allowed) {
    return {
      status: 'error',
      message: `Demasiados intentos. Espera ${Math.ceil(decision.retryAfterMs / 1000)} segundos.`,
    };
  }

  const validator = await validationProductId();

  if (!validator) {
    return {
      status: 'error',
      message: 'No podemos verificar tu ID en este momento. Intenta más tarde.',
    };
  }

  try {
    const result = await (await getActiveProvider()).validatePlayer(validator, playerId);

    // `found` is the provider's actual answer on whether the account exists.
    // `nickname` can legitimately be null on a real account (a stale
    // validate-only product id can return `status: true, account_name:
    // null` — confirmed in production 2026-10-26) — the UI below falls back
    // to a generic confirmation when that happens.
    if (!result.found) {
      return {
        status: 'not_found',
        playerId,
        message: 'No encontramos ese ID. Revísalo e intenta de nuevo.',
      };
    }

    return { status: 'found', playerId, nickname: result.nickname };
  } catch (err) {
    if (err instanceof ValidationUnsupportedError) {
      // Should not happen — we filtered on canValidate — but if the catalog
      // ever drifts, say so plainly rather than pretending the ID is wrong.
      console.error('[validate] product does not support validation', err);
      return { status: 'error', message: 'No podemos verificar tu ID en este momento.' };
    }
    console.error('[validate] provider call failed', err);
    return {
      status: 'error',
      message: 'No pudimos contactar al servidor de Free Fire. Intenta en un momento.',
    };
  }
}

// ── step 2: place the order ───────────────────────────────────────────────────

export interface CheckoutState {
  error?: string;
  /**
   * Only set by the Stripe-backed actions. The client opens this in a new
   * tab (so the customer keeps the order-tracking page in the original one —
   * Stripe's own hosted confirmation for OXXO/SPEI does not redirect back on
   * its own) instead of navigating the whole page away like `placeOrder` does.
   */
  checkoutUrl?: string;
  /** Where the client should send the original tab once `checkoutUrl` opens. */
  orderPageUrl?: string;
}

type ConfirmResult = { ok: true; nickname: string | null } | { ok: false; message: string };

/**
 * `placeOrder` and every `payWith*` action are public POST endpoints in
 * their own right — each reaches this with nothing but a combo key and a
 * player ID, no comprobante, no prior step. Without its own check here,
 * `validatePlayer`'s rate limit only ever throttled the UI's own step 1;
 * this call hits the exact same provider lookup and was reachable at any
 * rate directly through step 2, silently doubling as the free ID-enumeration
 * oracle `validationLimiter`'s own doc comment says it exists to prevent.
 */
async function confirmPlayer(playerId: string): Promise<ConfirmResult> {
  if (!/^\d{6,15}$/.test(playerId)) {
    return { ok: false, message: 'El ID de jugador no es válido.' };
  }

  const decision = validationLimiter.check(await callerIp());
  if (!decision.allowed) {
    return {
      ok: false,
      message: `Demasiados intentos. Espera ${Math.ceil(decision.retryAfterMs / 1000)} segundos.`,
    };
  }

  const productId = await validationProductId();
  if (!productId) {
    return { ok: false, message: 'No podemos verificar tu ID en este momento.' };
  }

  try {
    const result = await (await getActiveProvider()).validatePlayer(productId, playerId);
    if (!result.found) {
      return { ok: false, message: 'No encontramos ese ID de Free Fire. Revísalo por favor.' };
    }
    return { ok: true, nickname: result.nickname };
  } catch (err) {
    console.error('[checkout] player re-validation failed', err);
    // Refuse rather than proceed: an unverified ID is the one error in this
    // system that cannot be undone once diamonds are sent.
    return {
      ok: false,
      message: 'No pudimos verificar tu cuenta ahora mismo. Intenta en un momento.',
    };
  }
}

/** Spanish for each way order creation can refuse. */
function explain(failure: CreateOrderFailure): string {
  switch (failure.code) {
    case 'COMBO_NOT_FOUND':
    case 'COMBO_INACTIVE':
    case 'COMBO_EXPIRED':
      return 'Esta promoción ya no está disponible.';
    case 'PLAYER_LIMIT_REACHED':
      return 'Esta oferta es solo para clientes nuevos, y este ID ya la usó.';
    case 'INVALID_PLAYER_ID':
      return 'El ID de jugador no es válido.';
    case 'SERVER_ID_REQUIRED':
      return 'Falta seleccionar tu servidor.';
    case 'VAULT_OFFER_UNAVAILABLE':
      return 'Tu descuento de la Bóveda ya no está disponible. Actualiza la página e intenta de nuevo.';
    default:
      // Recipe and catalog problems are our fault, not the customer's — never
      // show them the internals.
      console.error('[checkout] order creation failed', failure);
      return 'No pudimos crear tu pedido. Escríbenos por WhatsApp y lo resolvemos.';
  }
}

type VaultPurchaseResolution =
  | { ok: true; vaultPurchase: CreateOrderInput['vaultPurchase'] }
  | { ok: false; message: string };

/**
 * `vaultOfferId` is just an opaque reference sent back from a hidden form
 * field — never, on its own, proof of who is buying. The account that
 * actually owns the Vault entitlement is re-derived here from the
 * authenticated session cookie, the same way the player ID is re-validated
 * against the provider below, rather than trusted from anything the form
 * carries.
 */
async function resolveVaultPurchase(formData: FormData): Promise<VaultPurchaseResolution> {
  const vaultOfferId = String(formData.get('vaultOfferId') ?? '').trim();
  if (!vaultOfferId) return { ok: true, vaultPurchase: undefined };

  const session = await getCustomerSession();
  if (!session) {
    return {
      ok: false,
      message: 'Tu sesión expiró. Inicia sesión de nuevo en Mi LevelUp para usar tu descuento de la Bóveda.',
    };
  }

  return { ok: true, vaultPurchase: { vaultOfferId, playerProfileId: session.playerProfileId } };
}

export async function placeOrder(
  _prev: CheckoutState,
  formData: FormData,
): Promise<CheckoutState> {
  const comboKey = String(formData.get('comboKey') ?? '');
  const playerId = String(formData.get('playerId') ?? '').trim();
  const whatsapp = String(formData.get('whatsapp') ?? '').trim() || null;
  const comprobante = formData.get('comprobante');

  const combo = await getStorefrontCombo(getDb(), comboKey);
  if (!combo) return { error: 'Esta promoción ya no está disponible.' };

  // Re-checked server-side for the same reason the player ID is: the form is a
  // UX gate and a crafted POST can skip it. An order created while no account
  // is configured is a customer who believes they have bought something and a
  // payment that can never arrive.
  if (!(await getPaymentDetails(getDb()))) {
    return {
      error: 'Estamos actualizando nuestros datos de pago. Escríbenos por WhatsApp para completar tu compra.',
    };
  }

  if (!(comprobante instanceof File) || comprobante.size === 0) {
    return { error: 'Sube la foto de tu comprobante de pago.' };
  }

  // The form marks this required too — re-checked here for the same reason as
  // the comprobante above: a crafted POST can skip a client-side `required`.
  if (!whatsapp) {
    return { error: 'Ingresa tu número de WhatsApp para poder contactarte si hace falta.' };
  }

  /**
   * Re-confirm the player server-side.
   *
   * A server action is a public endpoint: the two-step form is a UX gate, not
   * a security one, and a crafted POST could skip it. Two things depend on this
   * running here — that we never accept an order for an ID nobody checked, and
   * that the nickname stored as evidence of who we confirmed comes from the
   * provider rather than from the form. One extra call, and it does not charge.
   */
  const confirmed = await confirmPlayer(playerId);
  if (!confirmed.ok) return { error: confirmed.message };

  /**
   * Check the file BEFORE the order exists.
   *
   * This used to run after `createOrder`, so a rejected comprobante — an
   * unsupported format, or a photo over 8MB — left a real order sitting in
   * `pending_payment`. The customer then retried with a better photo and, for
   * the Mega Oferta, was refused: the one-per-player index counts pending
   * orders, so their own abandoned attempt had permanently consumed the entry
   * offer they had just paid for.
   *
   * Validation is pure and needs nothing from the order, so there is no reason
   * for it to happen second. Nothing is written to disk here either, so the
   * original point of the old ordering — never leave an orphan file — still
   * holds.
   */
  const bytes = new Uint8Array(await comprobante.arrayBuffer());
  const validation = validateUpload(bytes);
  if (!validation.ok) return { error: validation.rejection.message };

  const vault = await resolveVaultPurchase(formData);
  if (!vault.ok) return { error: vault.message };

  // Reuse a still-genuinely-untouched pending order for this exact combo
  // instead of inserting a second one — see `findResumableOrder`'s own doc
  // comment. Covers the retry this screen's own comment above describes: a
  // rejected comprobante used to leave a real order sitting in
  // `pending_payment` that the next attempt duplicated instead of reusing.
  const resumable = await findResumableOrder(getDb(), { playerId, comboKey });

  let order: { id: string; orderNumber: string; priceMxnCents: number };
  if (resumable) {
    order = resumable;
  } else {
    const buyer = await getCustomerSession();
    const created = await createOrder(
      { store: new DrizzleOrderingStore(getDb()) },
      {
        comboKey,
        playerId,
        playerNickname: confirmed.nickname,
        contactWhatsapp: whatsapp,
        paymentMethod: 'transfer_manual',
        source: 'storefront',
        tracking: await trackingContext(),
        buyerProfileId: buyer?.playerProfileId ?? null,
        ...(vault.vaultPurchase ? { vaultPurchase: vault.vaultPurchase } : {}),
      },
    );
    if (!created.ok) return { error: explain(created.failure) };
    order = created.order;
  }

  // Written after the order exists, so the file is keyed to a real order
  // number. The bytes were already validated above; `storeComprobante` checks
  // them again, which is cheap and keeps it safe to call from anywhere.
  const stored = await storeComprobante(order.orderNumber, bytes);

  if (!stored.ok) {
    // Only reachable now if the disk itself refused the write, since the bytes
    // passed validation moments ago. The order stands and the customer can send
    // the file over WhatsApp with their order number; the alternative — losing
    // an order somebody has already paid for — is worse.
    console.error(`[checkout] ${order.orderNumber}: could not store a valid comprobante`, stored.rejection);
    return { error: stored.rejection.message };
  }

  // Also converts a resumed gateway-method order (abandoned card/OXXO/SPEI
  // attempt) back to a manual transfer — see `attachComprobante`'s own
  // comment on why it clears the stale gateway pointer too.
  await attachComprobante(order.id, stored.key);

  // Best-effort and deliberately not awaited: the owner asked to hear about
  // this the moment it happens rather than having to keep checking
  // Aprobaciones, but a slow or unconfigured Telegram must never delay the
  // redirect below, let alone fail an order that has already been created
  // and stored — see notifyNewOrder's own doc comment. Safe to fire and
  // forget here specifically because this is a long-running Node process
  // (Dockerfile.next's standalone server), not a serverless function that
  // could freeze before the request finishes.
  notifyNewOrder({
    orderNumber: order.orderNumber,
    comboName: combo.name,
    // The order's own price, not the combo's public one — a Vault purchase
    // charges less, and the admin reading this notification needs the real
    // amount to expect on the comprobante, not the public list price.
    price: mxn(order.priceMxnCents),
  }).catch(() => {
    /* notifyNewOrder already logs and never rejects; this is only a backstop. */
  });

  redirect(`/pedido/${order.orderNumber}?id=${encodeURIComponent(playerId)}`);
}

// ── step 2, through Stripe (card, OXXO, or SPEI — one method per button) ───────

/** Per-method copy for the one thing that actually differs between the three buttons. */
const STRIPE_METHOD_COPY: Record<
  'card' | 'oxxo' | 'spei',
  { unavailable: string; openFailed: string; verb: string }
> = {
  card: {
    unavailable: 'El pago con tarjeta no está disponible en este momento. Paga por transferencia.',
    openFailed: 'No pudimos abrir el pago con tarjeta. Intenta de nuevo o paga por transferencia.',
    verb: 'tarjeta',
  },
  oxxo: {
    unavailable: 'El depósito en OXXO no está disponible en este momento. Paga por transferencia.',
    openFailed: 'No pudimos abrir el depósito en OXXO. Intenta de nuevo o paga por transferencia.',
    verb: 'oxxo',
  },
  spei: {
    unavailable: 'La transferencia SPEI no está disponible en este momento. Paga con tarjeta.',
    openFailed: 'No pudimos abrir la transferencia SPEI. Intenta de nuevo o paga con tarjeta.',
    verb: 'spei',
  },
};

/**
 * Create the order and send the customer to a gateway's hosted checkout,
 * restricted to exactly the one method they picked.
 *
 * Shared between Stripe (card/oxxo/spei) and Mercado Pago (oxxo/spei) —
 * both are a `PaymentGateway` from `@levelup/payments`, and every step here
 * (reserve the order, open the charge, link it, or cancel on failure) is
 * identical regardless of which gateway is actually doing the work. Only
 * `gatewayName` and the per-method copy differ.
 *
 * The order exists before the customer pays, exactly as with a transfer: that
 * is what reserves the Mega Oferta slot against a double purchase, and what
 * the charge points back at. If the gateway cannot open a charge, the order
 * is cancelled on the spot — otherwise a customer who never got to pay would
 * find their entry offer "already used" for the next hour.
 *
 * `paymentMethod` is recorded as the real method chosen here, not always
 * `card` — that's also what lets Contabilidad's per-method fee estimate
 * (accounting-queries.ts) apply the right rate instead of quietly costing
 * every OXXO/SPEI sale as if it were a card one.
 */
async function payWithGatewayMethod(
  gateway: PaymentGateway,
  gatewayName: string,
  method: 'card' | 'oxxo' | 'spei',
  copy: { unavailable: string; openFailed: string; verb: string },
  formData: FormData,
): Promise<CheckoutState> {
  if (!gateway.supportedMethods.includes(method)) {
    return { error: copy.unavailable };
  }

  const comboKey = String(formData.get('comboKey') ?? '');
  const playerId = String(formData.get('playerId') ?? '').trim();
  const whatsapp = String(formData.get('whatsapp') ?? '').trim() || null;

  const combo = await getStorefrontCombo(getDb(), comboKey);
  if (!combo) return { error: 'Esta promoción ya no está disponible.' };

  // The form marks this required too — re-checked here for the same reason as
  // the transfer path: a crafted POST can skip a client-side `required`.
  if (!whatsapp) {
    return { error: 'Ingresa tu número de WhatsApp para poder contactarte si hace falta.' };
  }

  // Same reason as the transfer path: the form is a UX gate, not a security one.
  const confirmed = await confirmPlayer(playerId);
  if (!confirmed.ok) return { error: confirmed.message };

  const vault = await resolveVaultPurchase(formData);
  if (!vault.ok) return { error: vault.message };

  // Reuse a still-genuinely-untouched pending order for this exact combo
  // instead of inserting a second one — see `findResumableOrder`'s own doc
  // comment. Covers a customer who lost the gateway tab and clicked the
  // button again, or switched methods (e.g. tried OXXO, now wants card).
  const resumable = await findResumableOrder(getDb(), { playerId, comboKey });

  let order: { id: string; orderNumber: string; priceMxnCents: number };
  if (resumable) {
    order = resumable;
  } else {
    const buyer = await getCustomerSession();
    const created = await createOrder(
      { store: new DrizzleOrderingStore(getDb()) },
      {
        comboKey,
        playerId,
        playerNickname: confirmed.nickname,
        contactWhatsapp: whatsapp,
        paymentMethod: method,
        source: 'storefront',
        tracking: await trackingContext(),
        buyerProfileId: buyer?.playerProfileId ?? null,
        ...(vault.vaultPurchase ? { vaultPurchase: vault.vaultPurchase } : {}),
      },
    );
    if (!created.ok) return { error: explain(created.failure) };
    order = created.order;
  }

  const orderPage = `/pedido/${order.orderNumber}?id=${encodeURIComponent(playerId)}`;
  let checkoutUrl: string;

  try {
    const charge = await gateway.createCharge({
      orderId: order.id,
      orderNumber: order.orderNumber,
      amountCents: order.priceMxnCents,
      method,
      description: `${combo.name} · ${diamonds(combo.advertisedDiamonds)} diamantes Free Fire`,
      customerPhone: whatsapp,
      returnUrl: siteUrl(`${orderPage}&pago=${copy.verb}`),
      cancelUrl: siteUrl(
        `/comprar/${encodeURIComponent(comboKey)}?cancelado=${encodeURIComponent(order.orderNumber)}` +
          `&id=${encodeURIComponent(playerId)}`,
      ),
    });

    if (charge.instructions.kind !== 'redirect') {
      throw new Error(`Unexpected instructions ${charge.instructions.kind}`);
    }

    const attached = await attachGatewayCharge(getDb(), {
      orderId: order.id,
      gateway: gatewayName,
      gatewayChargeId: charge.gatewayChargeId,
      // Only Stripe hands back a real expiry on the charge itself; Mercado
      // Pago's Preference does not (createCharge returns null for it), so
      // this leaves whatever deadline order creation already set.
      expiresAt: charge.expiresAt ? new Date(charge.expiresAt.getTime() + SESSION_GRACE_MS) : null,
      // Only passed when resuming with a method different from the order's
      // first attempt (see `attachGatewayCharge`'s own comment) — a fresh
      // order's method is already exactly this.
      ...(resumable ? { method } : {}),
    });
    if (!attached) throw new Error(`Could not link ${charge.gatewayChargeId} to ${order.orderNumber}`);

    checkoutUrl = charge.instructions.url;
  } catch (err) {
    console.error(`[checkout] ${order.orderNumber}: could not open a ${gatewayName}/${method} checkout`, err);
    // Only ever cancels an order this call just created — a resumed order's
    // original attempt stands untouched on failure, since there is nothing
    // wrong with it that this failed retry caused.
    if (!resumable) {
      await rejectPayment(
        { store: new DrizzlePaymentStore(getDb()) },
        { orderId: order.id, adminUserId: null, reason: `No se pudo abrir el pago (${method})` },
      ).catch((cancelErr: unknown) =>
        console.error(`[checkout] ${order.orderNumber}: and could not cancel it`, cancelErr),
      );
    }
    return { error: copy.openFailed };
  }

  // Returned as data, not a `redirect()` — neither Stripe's nor Mercado
  // Pago's hosted confirmation for OXXO/SPEI navigates back on its own, so
  // the client opens this in a new tab and keeps the order-tracking page in
  // the original one rather than sending the whole page away.
  return { checkoutUrl, orderPageUrl: orderPage };
}

async function payWithStripeMethod(
  method: 'card' | 'oxxo' | 'spei',
  formData: FormData,
): Promise<CheckoutState> {
  const copy = STRIPE_METHOD_COPY[method];
  const gateway = getStripe();
  if (!gateway) return { error: copy.unavailable };
  return payWithGatewayMethod(gateway, STRIPE, method, copy, formData);
}

export async function payWithStripeOxxo(_prev: CheckoutState, formData: FormData): Promise<CheckoutState> {
  return payWithStripeMethod('oxxo', formData);
}

export async function payWithStripeSpei(_prev: CheckoutState, formData: FormData): Promise<CheckoutState> {
  return payWithStripeMethod('spei', formData);
}

const MERCADOPAGO_OXXO_COPY = {
  unavailable: 'El depósito en OXXO no está disponible en este momento. Paga por transferencia.',
  openFailed: 'No pudimos abrir el depósito en OXXO. Intenta de nuevo o paga por transferencia.',
  verb: 'oxxo',
};

export async function payWithMercadoPagoOxxo(
  _prev: CheckoutState,
  formData: FormData,
): Promise<CheckoutState> {
  const gateway = getMercadoPago();
  if (!gateway) return { error: MERCADOPAGO_OXXO_COPY.unavailable };
  return payWithGatewayMethod(gateway, MERCADOPAGO, 'oxxo', MERCADOPAGO_OXXO_COPY, formData);
}

const MERCADOPAGO_SPEI_COPY = {
  unavailable: 'La transferencia SPEI no está disponible en este momento. Paga con tarjeta.',
  openFailed: 'No pudimos abrir la transferencia SPEI. Intenta de nuevo o paga con tarjeta.',
  verb: 'spei',
};

export async function payWithMercadoPagoSpei(
  _prev: CheckoutState,
  formData: FormData,
): Promise<CheckoutState> {
  const gateway = getMercadoPago();
  if (!gateway) return { error: MERCADOPAGO_SPEI_COPY.unavailable };
  return payWithGatewayMethod(gateway, MERCADOPAGO, 'spei', MERCADOPAGO_SPEI_COPY, formData);
}

const MERCADOPAGO_CARD_COPY = {
  unavailable: 'El pago con tarjeta por Mercado Pago no está disponible en este momento. Usa otra opción.',
  openFailed: 'No pudimos abrir el pago con tarjeta por Mercado Pago. Intenta de nuevo o usa otra opción.',
  verb: 'card',
};

/**
 * Card through Mercado Pago's hosted Checkout Pro — a distinct button next
 * to Stripe's own card checkout, not a fallback for it. See mercadopago.ts's
 * own doc comment for why this exists alongside Stripe instead of replacing
 * it (the embedded Orders-API card flow it's standing in for was declining
 * ~80% of real cards).
 */
export async function payWithMercadoPagoCardCheckoutPro(
  _prev: CheckoutState,
  formData: FormData,
): Promise<CheckoutState> {
  const gateway = getMercadoPago();
  if (!gateway || !gateway.supportedMethods.includes('card')) {
    return { error: MERCADOPAGO_CARD_COPY.unavailable };
  }
  return payWithGatewayMethod(gateway, MERCADOPAGO, 'card', MERCADOPAGO_CARD_COPY, formData);
}

// ── step 2, through Mercado Pago's embedded Checkout (card, SPEI) ──────────────

export interface EmbeddedCheckoutState {
  error?: string;
  /** 'resolved' (card) or 'spei' — never 'redirect'/'oxxo', there is nothing to open a tab to. */
  instructions?: PaymentInstructions;
  orderPageUrl?: string;
}

const EMBEDDED_METHOD_COPY: Record<'card' | 'spei', { unavailable: string; openFailed: string }> = {
  card: {
    unavailable: 'El pago con tarjeta no está disponible en este momento. Paga por transferencia.',
    openFailed: 'No pudimos procesar tu tarjeta. Revisa los datos o intenta con otra.',
  },
  spei: {
    unavailable: 'La transferencia SPEI no está disponible en este momento. Paga con tarjeta.',
    openFailed: 'No pudimos generar tu referencia SPEI. Intenta de nuevo o paga con tarjeta.',
  },
};

/**
 * The embedded-checkout counterpart of `payWithGatewayMethod` — shares its
 * order-reservation steps exactly (re-confirm the player, resolve any Vault
 * purchase, reuse a resumable order), but cannot share its body past that:
 * `payWithGatewayMethod` hard-asserts `instructions.kind === 'redirect'` and
 * returns a URL for the client to open in a tab. Here there is no tab — a
 * card result is already known by the time `createCharge` returns, and a
 * SPEI reference is rendered on this same page instead of a Mercado-Pago-
 * hosted one. So the synchronous result is settled immediately, through the
 * exact same `settleGatewayCharge` path a webhook would use (the webhook for
 * this same charge, delivered moments later, lands as a no-op
 * `already_approved` — not a second, parallel decision).
 */
async function payWithEmbeddedMethod(
  method: 'card' | 'spei',
  formData: FormData,
): Promise<EmbeddedCheckoutState> {
  const copy = EMBEDDED_METHOD_COPY[method];
  const gateway = getMercadoPagoEmbedded();
  if (!gateway || !gateway.supportedMethods.includes(method)) {
    return { error: copy.unavailable };
  }

  const comboKey = String(formData.get('comboKey') ?? '');
  const playerId = String(formData.get('playerId') ?? '').trim();
  const whatsapp = String(formData.get('whatsapp') ?? '').trim() || null;
  const deviceSessionId = String(formData.get('deviceSessionId') ?? '').trim() || null;

  const combo = await getStorefrontCombo(getDb(), comboKey);
  if (!combo) return { error: 'Esta promoción ya no está disponible.' };

  if (!whatsapp) {
    return { error: 'Ingresa tu número de WhatsApp para poder contactarte si hace falta.' };
  }

  // Spends a real gateway call and feeds Mercado Pago's own fraud engine —
  // checked before anything else gateway-related, same spot `confirmPlayer`'s
  // own limiter sits relative to the rest of this flow.
  const rateDecision = paymentAttemptLimiter.check(await callerIp());
  if (!rateDecision.allowed) {
    return {
      error: `Demasiados intentos. Espera ${Math.ceil(rateDecision.retryAfterMs / 1000)} segundos.`,
    };
  }

  // Mercado Pago's Orders API requires a non-empty `payer` object on every
  // order, card or SPEI alike — confirmed in sandbox 2026-11-23 (both methods
  // throw `'$.payer' - minimum 1 properties allowed, but found 0 properties`
  // without this). Card gets its email from the Brick's own required field;
  // SPEI has no Brick, so its form carries a plain `email` input instead.
  const payerEmail =
    String(formData.get('payerEmail') ?? '').trim() || String(formData.get('email') ?? '').trim() || null;
  if (!payerEmail) {
    return { error: 'Ingresa tu correo para poder generar el pago con Mercado Pago.' };
  }

  let cardToken: string | null = null;
  let paymentMethodId: string | null = null;
  let installments = 1;
  let payerIdentification: { type: string; number: string } | null = null;
  if (method === 'card') {
    cardToken = String(formData.get('cardToken') ?? '').trim() || null;
    paymentMethodId = String(formData.get('paymentMethodId') ?? '').trim() || null;
    const rawInstallments = Number(formData.get('installments'));
    installments = Number.isInteger(rawInstallments) && rawInstallments > 0 ? rawInstallments : 1;
    if (!cardToken) return { error: copy.openFailed };
    const idType = String(formData.get('payerIdentificationType') ?? '').trim();
    const idNumber = String(formData.get('payerIdentificationNumber') ?? '').trim();
    payerIdentification = idType && idNumber ? { type: idType, number: idNumber } : null;
  }

  const confirmed = await confirmPlayer(playerId);
  if (!confirmed.ok) return { error: confirmed.message };

  const vault = await resolveVaultPurchase(formData);
  if (!vault.ok) return { error: vault.message };

  const resumable = await findResumableOrder(getDb(), { playerId, comboKey });

  let order: { id: string; orderNumber: string; priceMxnCents: number };
  if (resumable) {
    order = resumable;
  } else {
    const buyer = await getCustomerSession();
    const created = await createOrder(
      { store: new DrizzleOrderingStore(getDb()) },
      {
        comboKey,
        playerId,
        playerNickname: confirmed.nickname,
        contactWhatsapp: whatsapp,
        paymentMethod: method,
        source: 'storefront',
        tracking: await trackingContext(),
        buyerProfileId: buyer?.playerProfileId ?? null,
        ...(vault.vaultPurchase ? { vaultPurchase: vault.vaultPurchase } : {}),
      },
    );
    if (!created.ok) return { error: explain(created.failure) };
    order = created.order;
  }

  const orderPage = `/pedido/${order.orderNumber}?id=${encodeURIComponent(playerId)}`;

  // A resumed order that already has a live Mercado Pago charge — SPEI or
  // card, same method requested again or a switch to the other one — is
  // re-checked against the gateway before ever minting a second charge.
  //
  // Minting a second charge here doesn't fail — each one gets its own
  // idempotency key — it just silently leaves the first one running, and
  // that one can still turn into real money later (a SPEI CLABE is payable
  // for days). Confirmed in production twice now: 2026-11-24, two real SPEI
  // payments got stuck exactly this way; 2026-11-26, a customer who tried
  // both SPEI and card within the same second ended up with both charges
  // accepted at Mercado Pago, and the SPEI side's money arrived with no
  // local order link once the card side had already overwritten it — see
  // gateway-report.ts's self-heal fallback for how that specific case now
  // recovers after the fact. This check is what stops the *preventable*
  // half of that: if the earlier charge is already paid by the time a
  // second attempt starts, there is nothing to charge again.
  if (resumable?.gateway === MERCADOPAGO_EMBEDDED && resumable.gatewayChargeId) {
    // Local-first: a still-valid SPEI CLABE already on file for this exact
    // order is handed back straight from our own row, with no gateway call at
    // all. This is the actual fix for `LU-261221-ZG1H` (2026-12-22): the
    // check below it (`gateway.getCharge`) is a live network call that can
    // fail or come back in an unexpected shape, and its `catch` deliberately
    // falls through to minting a fresh charge rather than blocking checkout —
    // reasonable for a flaky re-check, but it meant a transient Mercado Pago
    // hiccup could silently orphan an already-issued, still-payable CLABE.
    // `findResumableOrder` only ever returns `clabe`/`reference` when the
    // attached payment is itself still `pending` and unexpired, so trusting
    // them here outright (never re-verifying against the gateway) is safe.
    if (method === 'spei' && resumable.paymentMethod === 'spei' && resumable.clabe) {
      return {
        instructions: { kind: 'spei', clabe: resumable.clabe, bank: '', reference: resumable.reference },
        orderPageUrl: orderPage,
      };
    }

    try {
      const existing = await gateway.getCharge(resumable.gatewayChargeId);

      if (existing?.state === 'paid') {
        // Already settled — most likely by a webhook or this same re-check
        // running moments ago. Report it again (idempotent no-op if so) and
        // send the customer straight to their order instead of charging a
        // second time for something already paid.
        await applyMercadoPagoEmbeddedReport({
          gatewayChargeId: existing.gatewayChargeId,
          state: 'paid',
          amountReceivedCents: existing.amountReceivedCents,
          reference: existing.reference ?? null,
          orderNumber: order.orderNumber,
          voucherIssued: false,
        });
        return {
          instructions: { kind: 'resolved', state: 'paid', reference: existing.reference ?? null },
          orderPageUrl: orderPage,
        };
      }

      if (existing?.state === 'pending' && resumable.paymentMethod === method) {
        if (method === 'spei' && existing.bankTransfer) {
          return {
            instructions: {
              kind: 'spei',
              clabe: existing.bankTransfer.clabe ?? '',
              bank: existing.bankTransfer.bankName ?? '',
              reference: existing.bankTransfer.reference,
            },
            orderPageUrl: orderPage,
          };
        }
        // A pending card (3DS/issuer review) has no stable instructions to
        // hand back — let it fall through to a fresh attempt, same as today.
      } else if (existing?.state === 'pending') {
        // Still pending, but for a *different* method than this attempt —
        // the customer is switching (SPEI → card or back). The old charge
        // is about to be superseded locally even though it is still alive
        // at Mercado Pago and could still be paid later; flag it the moment
        // the switch happens rather than waiting for a stray payment to
        // surface it hours or days from now.
        await notifyOps('warn', 'Cliente cambió de método de pago con un cargo anterior aún pendiente', {
          pedido: order.orderNumber,
          cargoAnterior: resumable.gatewayChargeId,
          metodoAnterior: resumable.paymentMethod,
          metodoNuevo: method,
        });
      }
      // Not pending/paid (failed/expired/refunded) — fall through and mint a
      // fresh charge, same as if none existed.
    } catch (err) {
      console.error(`[checkout] ${order.orderNumber}: could not re-check existing Mercado Pago charge`, err);
      // Fall through — minting a fresh charge is still better than failing
      // the customer outright over a re-check that didn't work.
    }
  }

  try {
    const charge = await gateway.createCharge({
      orderId: order.id,
      orderNumber: order.orderNumber,
      amountCents: order.priceMxnCents,
      method,
      description: `${combo.name} · ${diamonds(combo.advertisedDiamonds)} diamantes Free Fire`,
      customerPhone: whatsapp,
      customerEmail: payerEmail,
      deviceSessionId,
      ...(method === 'card'
        ? {
            cardToken: cardToken!,
            ...(paymentMethodId ? { paymentMethodId } : {}),
            installments,
            ...(payerIdentification ? { payerIdentification } : {}),
          }
        : {}),
    });

    if (charge.instructions.kind !== 'resolved' && charge.instructions.kind !== 'spei') {
      throw new Error(`Unexpected instructions ${charge.instructions.kind}`);
    }

    const attached = await attachGatewayCharge(getDb(), {
      orderId: order.id,
      gateway: MERCADOPAGO_EMBEDDED,
      gatewayChargeId: charge.gatewayChargeId,
      expiresAt: charge.expiresAt,
      ...(resumable ? { method } : {}),
      // Persisted so a later resume can hand this exact CLABE straight back
      // from our own row instead of depending on a live gateway re-check —
      // see the local-first reuse check above.
      ...(charge.instructions.kind === 'spei'
        ? { clabe: charge.instructions.clabe, reference: charge.instructions.reference }
        : {}),
    });
    if (!attached) throw new Error(`Could not link ${charge.gatewayChargeId} to ${order.orderNumber}`);

    // Settle synchronously, right now, through the same engine path a
    // webhook would use — the customer gets an instant answer instead of
    // waiting on redelivery, and the later webhook for this same charge is
    // an idempotent no-op.
    if (charge.instructions.kind === 'resolved') {
      await applyMercadoPagoEmbeddedReport({
        gatewayChargeId: charge.gatewayChargeId,
        state: charge.instructions.state,
        amountReceivedCents: charge.instructions.state === 'paid' ? charge.amountCents : null,
        reference: charge.instructions.reference,
        orderNumber: order.orderNumber,
        voucherIssued: false,
      });
    } else {
      // A SPEI reference was just issued — money is hours away, not seconds.
      await applyMercadoPagoEmbeddedReport({
        gatewayChargeId: charge.gatewayChargeId,
        state: 'pending',
        amountReceivedCents: null,
        reference: charge.instructions.reference,
        orderNumber: order.orderNumber,
        voucherIssued: true,
      });
    }

    return { instructions: charge.instructions, orderPageUrl: orderPage };
  } catch (err) {
    console.error(`[checkout] ${order.orderNumber}: could not process a ${MERCADOPAGO_EMBEDDED}/${method} charge`, err);
    // Unlike the redirect-based helper, a thrown error here (network/gateway
    // outage, not a card decline — a decline comes back as a normal
    // `'resolved'` result above, never a thrown error) still leaves a
    // freshly-created order sitting unpaid. Cancel it the same way the
    // redirect path does, so a retry does not collide with an order nobody
    // can ever pay.
    if (!resumable) {
      await rejectPayment(
        { store: new DrizzlePaymentStore(getDb()) },
        { orderId: order.id, adminUserId: null, reason: `No se pudo procesar el pago (${method})` },
      ).catch((cancelErr: unknown) =>
        console.error(`[checkout] ${order.orderNumber}: and could not cancel it`, cancelErr),
      );
    }
    return { error: copy.openFailed };
  }
}

export async function payWithMercadoPagoCard(
  _prev: EmbeddedCheckoutState,
  formData: FormData,
): Promise<EmbeddedCheckoutState> {
  return payWithEmbeddedMethod('card', formData);
}

export async function payWithMercadoPagoSpeiEmbedded(
  _prev: EmbeddedCheckoutState,
  formData: FormData,
): Promise<EmbeddedCheckoutState> {
  return payWithEmbeddedMethod('spei', formData);
}

// ── step 2, through Stripe's embedded card (PaymentIntent/Payment Element) ─────

export interface StripeCardCheckoutState {
  error?: string;
  clientSecret?: string;
  gatewayChargeId?: string;
  orderNumber?: string;
  playerId?: string;
  orderPageUrl?: string;
}

const STRIPE_CARD_COPY = {
  unavailable: 'El pago con tarjeta no está disponible en este momento. Usa otra opción.',
  openFailed: 'No pudimos abrir el pago con tarjeta. Intenta de nuevo o usa otra opción.',
};

/**
 * Starts a card charge through Stripe's embedded flow — shares its order-
 * reservation steps exactly with `payWithEmbeddedMethod` (re-confirm the
 * player, resolve any Vault purchase, reuse a resumable order), but returns
 * a `clientSecret` for the browser to mount a Payment Element with, not an
 * already-known outcome: unlike Mercado Pago's Orders API, Stripe's own JS
 * confirms the charge client-side (`stripe.confirmPayment`), so there is
 * nothing to settle yet by the time this returns. The outcome comes back
 * through `confirmStripeCardPayment` below, once the browser knows it.
 *
 * `createCharge` is itself idempotent per order (`levelup-pi-${orderId}`,
 * see stripe.ts), so a resumed order simply gets the SAME PaymentIntent and
 * client secret back — no separate "is there already a live charge" check
 * needed the way the Mercado Pago embedded path has to do, since Stripe's
 * idempotency replay (not a fresh charge under the same key) already is
 * that check.
 */
export async function payWithStripeCard(
  _prev: StripeCardCheckoutState,
  formData: FormData,
): Promise<StripeCardCheckoutState> {
  const gateway = getStripe();
  if (!gateway || !gateway.supportedMethods.includes('card')) {
    return { error: STRIPE_CARD_COPY.unavailable };
  }

  const comboKey = String(formData.get('comboKey') ?? '');
  const playerId = String(formData.get('playerId') ?? '').trim();
  const whatsapp = String(formData.get('whatsapp') ?? '').trim() || null;

  const combo = await getStorefrontCombo(getDb(), comboKey);
  if (!combo) return { error: 'Esta promoción ya no está disponible.' };
  if (!whatsapp) {
    return { error: 'Ingresa tu número de WhatsApp para poder contactarte si hace falta.' };
  }

  const rateDecision = paymentAttemptLimiter.check(await callerIp());
  if (!rateDecision.allowed) {
    return { error: `Demasiados intentos. Espera ${Math.ceil(rateDecision.retryAfterMs / 1000)} segundos.` };
  }

  const confirmed = await confirmPlayer(playerId);
  if (!confirmed.ok) return { error: confirmed.message };

  const vault = await resolveVaultPurchase(formData);
  if (!vault.ok) return { error: vault.message };

  const resumable = await findResumableOrder(getDb(), { playerId, comboKey });

  let order: { id: string; orderNumber: string; priceMxnCents: number };
  if (resumable) {
    order = resumable;
  } else {
    const buyer = await getCustomerSession();
    const created = await createOrder(
      { store: new DrizzleOrderingStore(getDb()) },
      {
        comboKey,
        playerId,
        playerNickname: confirmed.nickname,
        contactWhatsapp: whatsapp,
        paymentMethod: 'card',
        source: 'storefront',
        tracking: await trackingContext(),
        buyerProfileId: buyer?.playerProfileId ?? null,
        ...(vault.vaultPurchase ? { vaultPurchase: vault.vaultPurchase } : {}),
      },
    );
    if (!created.ok) return { error: explain(created.failure) };
    order = created.order;
  }

  const orderPage = `/pedido/${order.orderNumber}?id=${encodeURIComponent(playerId)}`;

  try {
    const charge = await gateway.createCharge({
      orderId: order.id,
      orderNumber: order.orderNumber,
      amountCents: order.priceMxnCents,
      method: 'card',
      description: `${combo.name} · ${diamonds(combo.advertisedDiamonds)} diamantes Free Fire`,
      customerPhone: whatsapp,
    });

    if (charge.instructions.kind !== 'stripe_elements') {
      throw new Error(`Unexpected instructions ${charge.instructions.kind}`);
    }

    const attached = await attachGatewayCharge(getDb(), {
      orderId: order.id,
      gateway: STRIPE,
      gatewayChargeId: charge.gatewayChargeId,
      expiresAt: null,
      ...(resumable ? { method: 'card' as const } : {}),
    });
    if (!attached) throw new Error(`Could not link ${charge.gatewayChargeId} to ${order.orderNumber}`);

    // A PaymentIntent has no session expiry to lean on the way Stripe's old
    // hosted Checkout did — confirmed in production 2026-11-26: a real
    // customer's card authorized fine, but Stripe's own async capture took
    // a few minutes to report the final status, and by then this order's
    // original deadline (set once, at creation, possibly by an earlier
    // attempt this one is resuming) had already passed — the order expired
    // out from under a payment that was genuinely still arriving. Only ever
    // extends (see `extendPaymentDeadline`'s own guard), so this can never
    // shorten a longer window an earlier manual-transfer attempt already had.
    const linked = await findGatewayPayment(getDb(), STRIPE, charge.gatewayChargeId);
    if (linked) {
      await extendPaymentDeadline(getDb(), linked.paymentId, new Date(Date.now() + SESSION_GRACE_MS));
    }

    return {
      clientSecret: charge.instructions.clientSecret,
      gatewayChargeId: charge.gatewayChargeId,
      orderNumber: order.orderNumber,
      playerId,
      orderPageUrl: orderPage,
    };
  } catch (err) {
    console.error(`[checkout] ${order.orderNumber}: could not open a stripe/card (embedded) charge`, err);
    if (!resumable) {
      await rejectPayment(
        { store: new DrizzlePaymentStore(getDb()) },
        { orderId: order.id, adminUserId: null, reason: 'No se pudo abrir el pago (card)' },
      ).catch((cancelErr: unknown) =>
        console.error(`[checkout] ${order.orderNumber}: and could not cancel it`, cancelErr),
      );
    }
    return { error: STRIPE_CARD_COPY.openFailed };
  }
}

export interface StripeCardResultState {
  error?: string;
  state?: ChargeState;
  orderPageUrl?: string;
}

/**
 * Reports the outcome of the browser's own `stripe.confirmPayment` call —
 * never trusts what the client says happened, re-asks Stripe directly via
 * `getCharge` (same discipline `payWithEmbeddedMethod`'s callers already
 * follow) and settles through the exact same `applyStripeReport` a webhook
 * uses, so the webhook for this same charge (delivered moments later) lands
 * as a no-op `already_approved`, not a second decision.
 */
export async function confirmStripeCardPayment(
  _prev: StripeCardResultState,
  formData: FormData,
): Promise<StripeCardResultState> {
  const gateway = getStripe();
  if (!gateway) return { error: STRIPE_CARD_COPY.unavailable };

  const gatewayChargeId = String(formData.get('gatewayChargeId') ?? '').trim();
  const orderNumber = String(formData.get('orderNumber') ?? '').trim();
  const playerId = String(formData.get('playerId') ?? '').trim();
  if (!gatewayChargeId || !orderNumber) return { error: 'Falta información del pago.' };

  const orderPageUrl = `/pedido/${orderNumber}?id=${encodeURIComponent(playerId)}`;

  let snapshot;
  try {
    snapshot = await gateway.getCharge(gatewayChargeId);
  } catch (err) {
    // The order page already polls for this (pedido/[orderNumber]/live.tsx)
    // and the webhook will get there regardless — showing the page matters
    // more than a retry loop here.
    console.error(`[checkout] ${orderNumber}: could not re-check a Stripe card result`, err);
    return { orderPageUrl };
  }
  if (!snapshot) {
    return { error: 'No pudimos confirmar tu pago. Intenta de nuevo o escríbenos por WhatsApp.' };
  }

  await applyStripeReport({
    gatewayChargeId: snapshot.gatewayChargeId,
    state: snapshot.state,
    amountReceivedCents: snapshot.amountReceivedCents,
    reference: snapshot.reference ?? null,
    orderNumber,
    voucherIssued: false,
  });

  if (snapshot.state === 'failed') {
    return { error: 'Tu banco rechazó el pago. Revisa los datos de tu tarjeta o intenta con otra.' };
  }

  return { state: snapshot.state, orderPageUrl };
}

/**
 * `method`/`gateway`/`gatewayChargeId` are reset here too, not just
 * `comprobanteAssetUrl`/`status` — on a resumed order whose first attempt was
 * a gateway method (abandoned card/OXXO/SPEI), this is what actually converts
 * it to a manual transfer. Without clearing the old `gatewayChargeId`, a late
 * webhook for that abandoned session could still find and settle this payment
 * row through the gateway path after the customer has moved on to paying by
 * transfer instead. A no-op for the ordinary fresh-order case, where those
 * fields are already at exactly these values.
 */
async function attachComprobante(orderId: string, key: string): Promise<void> {
  const { payments } = await import('@levelup/db');
  await getDb()
    .update(payments)
    .set({
      comprobanteAssetUrl: key,
      status: 'under_review',
      method: 'transfer_manual',
      gateway: null,
      gatewayChargeId: null,
    })
    .where(eq(payments.orderId, orderId));
}
