'use server';

import { revalidatePath } from 'next/cache';
import { addManualLedgerEntry, closeFxPeriod, deleteManualLedgerEntry, type FxRateLockPeriod } from '@levelup/db';
import { getDb } from '../../../lib/db';
import { requireSession } from '../../../lib/session';

export interface ManualEntryState {
  ok?: string;
  error?: string;
}

/**
 * Pesos as typed by a human -> integer centavos. Accepts "1234.50", "1,234.5"
 * and "1234"; refuses anything else rather than guessing, because a silently
 * misparsed expense is worse than a rejected one.
 */
function parsePesos(raw: string): number | null {
  const cleaned = raw.replace(/[\s,$]/g, '');
  if (!/^\d+(\.\d{1,2})?$/.test(cleaned)) return null;
  return Math.round(Number(cleaned) * 100);
}

export async function addLedgerEntry(
  _prev: ManualEntryState,
  formData: FormData,
): Promise<ManualEntryState> {
  const session = await requireSession();

  const kind = String(formData.get('kind') ?? 'expense') === 'income' ? 'income' : 'expense';
  const amountCents = parsePesos(String(formData.get('amount') ?? ''));
  const note = String(formData.get('note') ?? '');
  const dateRaw = String(formData.get('date') ?? '').trim();

  if (amountCents === null) return { error: 'Escribe el monto en pesos, por ejemplo 1250.00' };
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateRaw)) return { error: 'Elige una fecha.' };

  // Noon Mexico City (UTC-6), so the entry lands on the day the admin picked
  // whatever the server's own clock is doing.
  const occurredAt = new Date(`${dateRaw}T18:00:00.000Z`);

  const result = await addManualLedgerEntry(getDb(), {
    kind,
    amountCents,
    occurredAt,
    note,
    adminUserId: session.adminUserId,
  });

  if (!result.ok) {
    return {
      error:
        result.reason === 'note_required'
          ? 'Escribe una nota corta: en un mes nadie va a recordar qué fue.'
          : 'Ese monto no es válido.',
    };
  }

  revalidatePath('/contabilidad');
  return { ok: kind === 'expense' ? 'Gasto registrado.' : 'Ingreso registrado.' };
}

export async function removeLedgerEntry(formData: FormData): Promise<void> {
  const session = await requireSession();
  const id = String(formData.get('id') ?? '');
  if (!id) return;

  await deleteManualLedgerEntry(getDb(), id, session.adminUserId);
  revalidatePath('/contabilidad');
}

export interface CloseFxPeriodState {
  ok?: string;
  error?: string;
}

/**
 * The "closing entry" Jose asked for: locks today's live USD/MXN rate in for
 * the day/week currently on screen, so a later rate change can never
 * restate it. `periodStart`/`periodEnd` come from the page's own already-
 * resolved `range` (hidden form fields) so the lock always matches exactly
 * what was on screen when the admin clicked the button.
 */
export async function closeFxPeriodActionState(
  _prev: CloseFxPeriodState,
  formData: FormData,
): Promise<CloseFxPeriodState> {
  const session = await requireSession();

  const periodType = String(formData.get('periodType') ?? '') as FxRateLockPeriod;
  const periodStart = new Date(String(formData.get('periodStart') ?? ''));
  const periodEnd = new Date(String(formData.get('periodEnd') ?? ''));

  if ((periodType !== 'daily' && periodType !== 'weekly') || isNaN(periodStart.getTime()) || isNaN(periodEnd.getTime())) {
    return { error: 'Período inválido.' };
  }

  const result = await closeFxPeriod(getDb(), { periodType, periodStart, periodEnd }, session.adminUserId);

  if (!result.ok) {
    return {
      error:
        result.reason === 'not_elapsed'
          ? 'Este período todavía no termina — no se puede cerrar hasta que acabe.'
          : 'Este período ya estaba cerrado.',
    };
  }

  revalidatePath('/contabilidad');
  return { ok: `Período cerrado. Tipo de cambio fijado: ${result.rate}.` };
}
