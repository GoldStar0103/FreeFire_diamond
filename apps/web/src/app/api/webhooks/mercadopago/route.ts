/**
 * Mercado Pago webhook — OXXO and/or SPEI, see lib/mercadopago.ts's own doc
 * comment for which methods are actually on.
 *
 * Point Your Integrations → Webhooks at
 * https://<PUBLIC_DOMAIN>/api/webhooks/mercadopago with the "Pagos (legacy)"
 * and "Órdenes comerciales" events for Checkout Pro.
 *
 * Status codes, same reasoning as the Stripe route:
 *
 *   400  signature failed, or the payment this notification points at no
 *        longer exists. Not retried usefully.
 *   200  handled, a duplicate, or authentic-but-irrelevant. Stop redelivering.
 *   500  something on our side broke. Mercado Pago redelivers this one too.
 */

import { NextResponse } from 'next/server';
import { markPaymentEventProcessed, recordPaymentEvent } from '@levelup/db';
import { getDb } from '../../../../lib/server';
import { applyMercadoPagoReport, getMercadoPago, MERCADOPAGO } from '../../../../lib/mercadopago';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/** The shape mercadopago.ts's own `verifyWebhook` puts in `event.raw`. */
interface CheckoutProWebhookRaw {
  payment?: { payment_type_id?: string };
}

export async function POST(request: Request): Promise<Response> {
  const gateway = getMercadoPago();
  if (!gateway) return NextResponse.json({ error: 'Mercado Pago is not configured' }, { status: 404 });

  // The exact bytes, same reason as Stripe's route — even though Mercado
  // Pago's own signature is not computed over the body, re-serialising here
  // would still be a needless way to diverge from what was actually received.
  const raw = await request.text();
  const headers = Object.fromEntries(request.headers.entries());

  const verification = await gateway.verifyWebhook(raw, headers);
  if (!verification.ok) {
    if (verification.reason === 'unsupported_event') {
      return NextResponse.json({ received: true, ignored: true });
    }
    console.warn(`[mercadopago] rejected webhook: ${verification.reason}`);
    return NextResponse.json({ error: verification.reason }, { status: 400 });
  }

  const { event } = verification;

  try {
    const db = getDb();
    const logged = await recordPaymentEvent(db, {
      gateway: MERCADOPAGO,
      eventId: event.eventId,
      eventType: event.type,
      payload: event.raw,
    });
    if (logged.alreadyProcessed) return NextResponse.json({ received: true, duplicate: true });

    if (!event.gatewayChargeId || !event.state) {
      await markPaymentEventProcessed(db, logged.id, null);
      return NextResponse.json({ received: true, ignored: true });
    }

    // Deliberately NOT `event.state === 'pending'` alone — this gateway now
    // also carries card via Checkout Pro (MERCADOPAGO_CARD_CHECKOUTPRO), so
    // "pending" no longer always means a ticket/CLABE voucher exists. A card
    // still pending on 3DS/issuer review is not a voucher and must not have
    // its deadline silently extended by days — same reasoning as the embedded
    // route's own guard, which this one is missing until now. Confirmed live
    // (2026-12-23): card orders were getting multi-day deadline extensions
    // meant for OXXO/SPEI, same as a genuinely abandoned bank transfer.
    const paymentTypeId = (event.raw as CheckoutProWebhookRaw)?.payment?.payment_type_id;
    const voucherIssued =
      event.state === 'pending' && (paymentTypeId === 'ticket' || paymentTypeId === 'bank_transfer');

    const applied = await applyMercadoPagoReport({
      gatewayChargeId: event.gatewayChargeId,
      state: event.state,
      amountReceivedCents: event.amountReceivedCents,
      reference: event.reference ?? null,
      voucherIssued,
    });

    await markPaymentEventProcessed(db, logged.id, applied.paymentId, applied.unresolvedReason);

    console.log(
      `[mercadopago] ${event.type} ${event.gatewayChargeId} -> ` +
        `${applied.orderNumber ?? 'no order'}: ${applied.settlement?.action ?? 'none'}`,
    );
    return NextResponse.json({ received: true });
  } catch (err) {
    // Left unprocessed on purpose, so Mercado Pago's redelivery is not
    // dropped as a duplicate.
    console.error(`[mercadopago] failed handling ${event.eventId}: ${String(err)}`);
    return NextResponse.json({ error: 'temporarily unable to process' }, { status: 500 });
  }
}
