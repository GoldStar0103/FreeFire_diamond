'use client';

import Link from 'next/link';
import { useActionState, useEffect, useState } from 'react';
import { enterGiveawayAction, type EnterGiveawayState } from './actions';

interface Props {
  giveawayId: string;
  entryCostTickets: number;
  ticketBalance: number;
  myEntryCount: number;
  /** Null = no cap. */
  maxEntriesPerPlayer: number | null;
  /** Already verified on a prior entry — null means this player hasn't entered this giveaway yet. */
  myFreeFireId: string | null;
  myFreeFireNickname: string | null;
  /** Guest: show login CTA instead of the entry form. */
  isGuest?: boolean;
}

/**
 * José "Participa ahora" panel — stepper, quick picks, shine CTA, guest/recharge/max states.
 * Free Fire ID still required on first entry (server validates via enterGiveawayAction).
 */
export function ParticiparSorteo({
  giveawayId,
  entryCostTickets,
  ticketBalance,
  myEntryCount,
  maxEntriesPerPlayer,
  myFreeFireId,
  myFreeFireNickname,
  isGuest = false,
}: Props) {
  const [state, action, pending] = useActionState<EnterGiveawayState, FormData>(enterGiveawayAction, {});
  const currentEntries = state.ok ? myEntryCount + state.ok.entryCount : myEntryCount;
  const currentBalance = state.ok ? state.ok.resultingBalance : ticketBalance;
  const affordableMax = Math.max(0, Math.floor(currentBalance / entryCostTickets));
  const remainingByCap =
    maxEntriesPerPlayer != null ? Math.max(0, maxEntriesPerPlayer - currentEntries) : Infinity;
  const maxAffordable = Math.min(affordableMax, remainingByCap);
  const [qty, setQty] = useState(() => Math.min(1, Math.max(1, maxAffordable || 1)));

  useEffect(() => {
    setQty((q) => Math.min(Math.max(1, q), Math.max(1, maxAffordable || 1)));
  }, [maxAffordable]);

  const cost = qty * entryCostTickets;
  const reachedCap = maxEntriesPerPlayer != null && currentEntries >= maxEntriesPerPlayer;
  const hasFreeFireId = myFreeFireId != null || state.ok != null;
  const canSubmit = !isGuest && maxAffordable >= 1 && qty >= 1 && qty <= maxAffordable && cost <= currentBalance;

  function clampQty(next: number) {
    const m = maxAffordable;
    if (m < 1) return 1;
    return Math.max(1, Math.min(m, next));
  }

  if (isGuest) {
    return (
      <div className="sd-join sd-open-only" id="sdJoin">
        <div className="sd-join__in">
          <h2>
            <svg viewBox="0 0 250 120" style={{ width: 30 }}>
              <use href="#sdTicket" />
            </svg>
            Participa ahora
          </h2>
          <Link className="sd-cta sd-cta--blue sd-cta--link" href="/cuenta">
            Inicia sesión para participar
          </Link>
          <p className="sd-hint">Necesitas tu cuenta LevelUp para usar tus Golden Tickets</p>
        </div>
      </div>
    );
  }

  return (
    <div className="sd-join sd-open-only" id="sdJoin">
      <div className="sd-join__in">
        <h2>
          <svg viewBox="0 0 250 120" style={{ width: 30 }}>
            <use href="#sdTicket" />
          </svg>
          Participa ahora
        </h2>

        {currentEntries > 0 && (
          <div className="sd-mine" style={{ display: 'flex' }}>
            <svg
              width="16"
              height="16"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="3"
              strokeLinecap="round"
              strokeLinejoin="round"
            >
              <path d="M20 6 9 17l-5-5" />
            </svg>
            Ya tienes {currentEntries} entrada{currentEntries === 1 ? '' : 's'} en este sorteo
          </div>
        )}

        {state.ok && (
          <div className="sd-alert sd-alert--ok">
            ¡Listo! Ahora tienes {currentEntries} entrada{currentEntries === 1 ? '' : 's'}. Te quedan{' '}
            {currentBalance} tickets.
          </div>
        )}

        <div className="sd-wallet">
          <svg viewBox="0 0 250 120">
            <use href="#sdTicket" />
          </svg>
          <div>
            <small>TUS GOLDEN TICKETS</small>
            <strong>
              {currentBalance}
              <span>disponibles</span>
            </strong>
          </div>
        </div>

        {reachedCap || maxAffordable < 1 ? (
          <>
            {reachedCap ? (
              <button className="sd-cta" type="button" disabled>
                Llegaste al máximo de entradas
              </button>
            ) : (
              <Link className="sd-cta sd-cta--blue sd-cta--link" href="/">
                Recargar para ganar tickets
              </Link>
            )}
            <p className="sd-hint">
              {reachedCap ? (
                <>Ya alcanzaste el máximo de {maxEntriesPerPlayer} entradas por jugador.</>
              ) : (
                <>
                  Te faltan <b>{Math.max(0, entryCostTickets - currentBalance)} tickets</b> para una entrada
                </>
              )}
            </p>
          </>
        ) : (
          <form action={action}>
            <input type="hidden" name="giveawayId" value={giveawayId} />
            <input type="hidden" name="entryCount" value={qty} />

            {hasFreeFireId ? (
              <p className="sd-ff__locked">
                Premio se entrega al ID verificado: <b>{myFreeFireId ?? 'tu ID'}</b>
                {myFreeFireNickname ? ` (${myFreeFireNickname})` : ''}
              </p>
            ) : (
              <div className="sd-ff">
                <label htmlFor="sdFreeFireId">Tu ID de Free Fire (donde recibirías el premio)</label>
                <input
                  id="sdFreeFireId"
                  type="text"
                  name="freeFireId"
                  inputMode="numeric"
                  pattern="\d{6,15}"
                  required
                  placeholder="123456789"
                  autoComplete="off"
                />
              </div>
            )}

            <div className="sd-entries">
              <label>
                Entradas
                <small>
                  {maxEntriesPerPlayer != null
                    ? `Te quedan ${Math.max(0, maxEntriesPerPlayer - currentEntries)} de ${maxEntriesPerPlayer} entradas`
                    : `Hasta ${maxAffordable} con tu saldo`}
                </small>
              </label>
              <div className="sd-step">
                <button
                  type="button"
                  aria-label="Menos"
                  disabled={qty <= 1 || pending}
                  onClick={() => setQty((q) => clampQty(q - 1))}
                >
                  −
                </button>
                <output>{qty}</output>
                <button
                  type="button"
                  aria-label="Más"
                  disabled={qty >= maxAffordable || pending}
                  onClick={() => setQty((q) => clampQty(q + 1))}
                >
                  +
                </button>
              </div>
            </div>

            <div className="sd-quick">
              {([1, 2, 3] as const).map((n) => (
                <button
                  key={n}
                  type="button"
                  disabled={n > maxAffordable || pending}
                  onClick={() => setQty(clampQty(n))}
                >
                  ×{n}
                </button>
              ))}
              <button
                type="button"
                disabled={maxAffordable < 1 || pending}
                onClick={() => setQty(clampQty(maxAffordable))}
              >
                Máx
              </button>
            </div>

            <div className="sd-total">
              <span>Usarás</span>
              <b>
                <svg viewBox="0 0 250 120">
                  <use href="#sdTicket" />
                </svg>
                {cost.toLocaleString('es-MX')} tickets
              </b>
            </div>

            {state.error && <div className="sd-alert sd-alert--bad">{state.error}</div>}

            <button className="sd-cta" type="submit" disabled={pending || !canSubmit}>
              {pending
                ? 'Participando…'
                : `Participar con ${cost.toLocaleString('es-MX')} tickets`}{' '}
              {!pending && (
                <svg
                  width="16"
                  height="16"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="3"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                >
                  <path d="M5 12h14M13 6l6 6-6 6" />
                </svg>
              )}
            </button>
            <p className="sd-hint">Más entradas = más oportunidades de ganar</p>
          </form>
        )}
      </div>
    </div>
  );
}
