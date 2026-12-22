import { listUnresolvedGatewayPayments } from '@levelup/db';
import { getDb } from '../../../lib/db';
import { requireSession } from '../../../lib/session';
import { relativeTime } from '../../../lib/format';
import { UnresolvedPaymentCard } from './unresolved-payment-card';

// Real money can land here at any moment via webhook — a cached list would
// miss it.
export const dynamic = 'force-dynamic';

export default async function OrphanedPaymentsPage() {
  await requireSession();
  const payments = await listUnresolvedGatewayPayments(getDb());

  return (
    <>
      <h1>Pagos sin vincular</h1>
      <p className="subtitle">
        Dinero real que Mercado Pago o Stripe confirmaron haber recibido, pero que el sistema no
        pudo enlazar a ningún pedido — un segundo cargo pagado cuando el pedido ya estaba
        aprobado con otro, o un pago sin ningún pedido que lo reclame. Esto no se reintenta solo;
        alguien tiene que revisarlo y, si corresponde, reembolsarlo a mano.
      </p>

      {payments.length === 0 ? (
        <div className="card empty">No hay pagos sin vincular pendientes de revisar.</div>
      ) : (
        payments.map((payment) => (
          <UnresolvedPaymentCard
            key={payment.id}
            payment={payment}
            receivedAgo={relativeTime(payment.receivedAt)}
          />
        ))
      )}
    </>
  );
}
