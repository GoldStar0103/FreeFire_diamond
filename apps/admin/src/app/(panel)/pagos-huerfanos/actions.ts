'use server';

import { revalidatePath } from 'next/cache';
import { resolveGatewayPaymentAlert } from '@levelup/db';
import { getDb } from '../../../lib/db';
import { requireSession } from '../../../lib/session';

export interface ActionResult {
  ok?: string;
  error?: string;
}

export async function resolve(_prev: ActionResult, formData: FormData): Promise<ActionResult> {
  const session = await requireSession();

  const eventId = String(formData.get('eventId') ?? '');
  const note = String(formData.get('note') ?? '').trim();

  if (!eventId) return { error: 'Falta el pago.' };
  // Lands in the audit log — what a later dispute (or just "why is this gone
  // from the list") gets judged on, same discipline as rejecting a payment.
  if (!note) return { error: 'Escribe qué se hizo con este pago (reembolso, pedido encontrado, etc.).' };

  const resolved = await resolveGatewayPaymentAlert(getDb(), eventId, session.adminUserId, note);
  if (!resolved) return { error: 'Ya estaba marcado como resuelto.' };

  revalidatePath('/pagos-huerfanos');
  return { ok: 'Marcado como resuelto.' };
}
