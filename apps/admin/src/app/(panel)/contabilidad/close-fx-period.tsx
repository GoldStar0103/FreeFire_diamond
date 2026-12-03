'use client';

import { useActionState } from 'react';
import { closeFxPeriodActionState, type CloseFxPeriodState } from './actions';

/**
 * Only rendered by the page when the range on screen is exactly one full,
 * already-elapsed calendar day or week — see page.tsx's own check. Locked
 * state and the close button are mutually exclusive, never shown together.
 */
export function CloseFxPeriod({
  periodType,
  periodStartIso,
  periodEndIso,
  label,
  locked,
}: {
  periodType: 'daily' | 'weekly';
  periodStartIso: string;
  periodEndIso: string;
  label: string;
  locked: { rate: string; closedAtLabel: string } | null;
}) {
  const [state, action, pending] = useActionState<CloseFxPeriodState, FormData>(closeFxPeriodActionState, {});

  if (locked) {
    return (
      <div className="alert ok" style={{ marginBottom: 14 }}>
        🔒 {label} está cerrado — tipo de cambio fijado: ${locked.rate} MXN (cerrado el {locked.closedAtLabel}). Estos
        montos no cambiarán aunque el tipo de cambio actual cambie.
      </div>
    );
  }

  return (
    <div className="card" style={{ marginBottom: 14 }}>
      <form action={action} className="row" style={{ alignItems: 'center' }}>
        <input type="hidden" name="periodType" value={periodType} />
        <input type="hidden" name="periodStart" value={periodStartIso} />
        <input type="hidden" name="periodEnd" value={periodEndIso} />
        <p className="subtitle" style={{ margin: 0, flex: 1 }}>
          Cerrar {label} fija el tipo de cambio de hoy para siempre en este período — ya no cambiará si el
          tipo de cambio sube o baja después.
        </p>
        <button className="btn sm primary" type="submit" disabled={pending}>
          {pending ? 'Cerrando…' : `🔒 Cerrar ${label}`}
        </button>
      </form>
      {state.ok && <div className="alert ok" style={{ marginTop: 8 }}>{state.ok}</div>}
      {state.error && <div className="alert bad" style={{ marginTop: 8 }}>{state.error}</div>}
    </div>
  );
}
