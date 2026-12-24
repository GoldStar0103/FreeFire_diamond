/**
 * Read-only Mercado Pago embedded (Orders API, card/SPEI) lookups for the
 * worker's own reconcile sweep — see runner.ts's `runGatewayReconcile`.
 *
 * Built 2026-12-24: that sweep only ever covered Checkout Pro and Stripe,
 * leaving the embedded gateway with no safety net beyond its own webhook and
 * the order-tracking page's on-load re-check. Confirmed in production the
 * same day that an embedded SPEI order's webhook can land on the wrong order
 * (Mercado Pago pools CLABEs across charges) with nothing proactively
 * re-asking Mercado Pago for the orders left stuck `pending`. Same narrow
 * contract as mercadopago.ts's Checkout Pro builder: only ever calls
 * `getCharge`, never creates a charge or decides what a payment means.
 */

import { MercadoPagoEmbeddedGateway } from '@levelup/payments';

export const MERCADOPAGO_EMBEDDED = 'mercadopago-embedded';

const flag = (value: string | undefined) => /^(1|true|yes|si|sí)$/i.test(value?.trim() ?? '');

export function buildMercadoPagoEmbedded(): MercadoPagoEmbeddedGateway | null {
  const accessToken = process.env.MERCADOPAGO_ACCESS_TOKEN?.trim();
  const webhookSecret = process.env.MERCADOPAGO_EMBEDDED_WEBHOOK_SECRET?.trim();
  if (!accessToken || !webhookSecret) return null;

  // Mirrors apps/web's lib/mercadopago-embedded.ts: a no-op reconcile sweep
  // when neither method is actually turned on for this deployment, same as
  // every other gateway here being null when unconfigured.
  const methods: Extract<'card' | 'spei', 'card' | 'spei'>[] = [];
  if (flag(process.env.MERCADOPAGO_CARD)) methods.push('card');
  if (flag(process.env.MERCADOPAGO_SPEI_EMBEDDED)) methods.push('spei');
  if (methods.length === 0) return null;

  return new MercadoPagoEmbeddedGateway({ accessToken, webhookSecret, methods });
}
