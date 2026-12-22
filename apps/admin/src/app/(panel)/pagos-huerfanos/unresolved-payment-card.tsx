'use client';

import { useActionState } from 'react';
import type { UnresolvedGatewayPayment } from '@levelup/db';
import { resolve, type ActionResult } from './actions';

const REASON_LABEL: Record<string, string> = {
  duplicate_payment: 'Pago duplicado — el pedido ya estaba aprobado con otro cargo',
  no_order_found: 'Sin pedido asociado',
};

interface Props {
  payment: UnresolvedGatewayPayment;
  receivedAgo: string;
}

export function UnresolvedPaymentCard({ payment, receivedAgo }: Props) {
  const [state, action, pending] = useActionState<ActionResult, FormData>(resolve, {});

  return (
    <div className="card" style={{ marginBottom: 12 }}>
      <div className="row">
        <span className="badge bad">{REASON_LABEL[payment.unresolvedReason] ?? payment.unresolvedReason}</span>
        <span className="badge muted">{payment.gateway}</span>
        <div className="spacer" />
        <span className="badge muted">{receivedAgo}</span>
      </div>

      <div style={{ color: 'var(--muted)', fontSize: 14, margin: '8px 0 12px' }}>
        {payment.eventType ?? 'evento'} · <span className="mono">{payment.gatewayEventId}</span>
      </div>

      <details className="payload">
        <summary>Ver notificación completa</summary>
        <pre className="payload-body">{JSON.stringify(payment.payload, null, 2)}</pre>
      </details>

      {state.error && <div className="alert bad">{state.error}</div>}
      {state.ok && <div className="alert ok">{state.ok}</div>}

      <form action={action} style={{ marginTop: 12 }}>
        <input type="hidden" name="eventId" value={payment.id} />
        <div className="row">
          <input
            name="note"
            type="text"
            placeholder="Qué se hizo (ej. reembolsado por Mercado Pago, pedido encontrado a mano)"
            required
            disabled={pending}
            style={{ flex: 1 }}
          />
          <button className="btn primary" type="submit" disabled={pending}>
            {pending ? 'Guardando…' : 'Marcar resuelto'}
          </button>
        </div>
      </form>
    </div>
  );
}
