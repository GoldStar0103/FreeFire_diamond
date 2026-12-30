'use client';

import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { articuloVisual } from '../../articulos/articulos-visual';
import type { ValidateState } from './actions';

const REGION_LABEL: Record<string, string> = { US: 'Estados Unidos', SAC: 'Sudamérica' };
const REGION_ORDER = ['SAC', 'US'];
const ID_RE = /^\d{6,15}$/;

function fmtStock(n: number): string {
  return n.toLocaleString('es-MX');
}

function unitPriceText(priceMxn: number): string {
  return Number.isInteger(priceMxn)
    ? priceMxn.toLocaleString('es-MX')
    : priceMxn.toLocaleString('es-MX', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function totalHtml(cents: number): { pesos: string } {
  return { pesos: (cents / 100).toLocaleString('es-MX', { maximumFractionDigits: 2 }) };
}

export function CheckoutArticuloDatos({
  sku,
  displayName,
  kind,
  regionRequired,
  priceMxn,
  maxQuantity,
  minQuantity,
  stockByRegion,
  cancelledNotice,
  validation,
  validating,
  validateAction,
  quantity,
  quantityInput,
  setQuantity,
  setQuantityInput,
  mailboxConfirmed,
  setMailboxConfirmed,
  quickPicks,
  canContinue,
  onContinue,
}: {
  sku: string;
  displayName: string;
  kind: 'gift' | 'membership';
  /** Whether checkout must collect/check a region for this item — not the same as `kind === 'gift'`: SixoFF's gift-kind items never need one. */
  regionRequired: boolean;
  priceMxn: number;
  maxQuantity: number;
  minQuantity: number;
  stockByRegion: Record<string, number>;
  cancelledNotice: string | null;
  validation: ValidateState;
  validating: boolean;
  validateAction: (payload: FormData) => void;
  quantity: number;
  quantityInput: string;
  setQuantity: (n: number) => void;
  setQuantityInput: (s: string) => void;
  mailboxConfirmed: boolean;
  setMailboxConfirmed: (v: boolean | ((prev: boolean) => boolean)) => void;
  quickPicks: number[];
  canContinue: boolean;
  onContinue: () => void;
}) {
  const visual = articuloVisual(sku, displayName, kind);
  const formRef = useRef<HTMLFormElement>(null);
  const [uidDraft, setUidDraft] = useState(validation.playerId ?? '');
  const [uidDirty, setUidDirty] = useState(false);

  const found = validation.status === 'found';
  const region = regionRequired ? (validation.region ?? null) : null;
  const stockAvailable = regionRequired && region ? (stockByRegion[region] ?? 0) : null;

  useEffect(() => {
    if (validation.playerId) setUidDraft(validation.playerId);
    setUidDirty(false);
  }, [validation]);

  useEffect(() => {
    if (!uidDirty || validating) return;
    if (!ID_RE.test(uidDraft)) return;
    const t = window.setTimeout(() => formRef.current?.requestSubmit(), 800);
    return () => window.clearTimeout(t);
  }, [uidDraft, uidDirty, validating]);

  const regionRows = useMemo(() => {
    if (!regionRequired) return [];
    const keys = [...new Set([...REGION_ORDER, ...Object.keys(stockByRegion)])];
    return keys
      .sort((a, b) => {
        const ia = REGION_ORDER.indexOf(a);
        const ib = REGION_ORDER.indexOf(b);
        return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib) || a.localeCompare(b);
      })
      .map((code) => ({
        code,
        label: REGION_LABEL[code] ?? code,
        qty: stockByRegion[code] ?? 0,
      }));
  }, [regionRequired, stockByRegion]);

  const coState = (() => {
    if (validating) return 'loading';
    if (uidDirty) {
      if (uidDraft && !ID_RE.test(uidDraft)) return 'invalid';
      return 'idle';
    }
    if (validation.status === 'not_found') return 'invalid';
    if (validation.status === 'error') {
      if (validation.message?.includes('números') || validation.message?.includes('entre 6')) return 'invalid';
      return 'error';
    }
    if (found && regionRequired && stockAvailable === 0) return 'nostock';
    if (found) return 'ok';
    return 'idle';
  })();

  const msg = (() => {
    if (validating) return 'Verificando tu cuenta…';
    if (uidDirty && uidDraft && !ID_RE.test(uidDraft)) {
      return 'El ID debe tener solo números (6 a 15 dígitos).';
    }
    if (uidDirty || coState === 'idle') {
      return 'Lo encuentras en tu perfil, debajo de tu nombre.';
    }
    if (coState === 'ok') return '¿Es tu cuenta? Si no, corrige el ID.';
    if (coState === 'nostock') return 'Cuenta verificada, pero sin stock en su región.';
    if (validation.message) return validation.message;
    if (coState === 'invalid') return 'No encontramos ese ID. Revisa que esté bien escrito.';
    return 'Lo encuentras en tu perfil, debajo de tu nombre.';
  })();

  const qtyCap =
    regionRequired && stockAvailable !== null
      ? Math.max(minQuantity, Math.min(maxQuantity, Math.max(stockAvailable, minQuantity)))
      : maxQuantity;
  const effectiveCap = stockAvailable === 0 ? minQuantity : qtyCap;

  const clampQty = (raw: number) => {
    const n = Math.trunc(raw);
    if (!Number.isFinite(n)) return minQuantity;
    return Math.max(minQuantity, Math.min(effectiveCap, n));
  };

  const setQty = (n: number) => {
    const c = clampQty(n);
    setQuantity(c);
    setQuantityInput(String(c));
  };

  const total = totalHtml(Math.round(priceMxn * 100) * quantity);
  const avatarLetter = (validation.nickname ?? '?').replace(/[^A-Za-z0-9]/g, '').charAt(0).toUpperCase() || '?';

  const onUidInput = (value: string) => {
    const next = value.replace(/\D/g, '').slice(0, 15);
    setUidDraft(next);
    setUidDirty(true);
    setMailboxConfirmed(false);
  };

  const onValidateSubmit = (e: FormEvent<HTMLFormElement>) => {
    if (!ID_RE.test(uidDraft)) {
      e.preventDefault();
      setUidDirty(true);
    }
  };

  const showAccount = !uidDirty && (coState === 'ok' || coState === 'nostock');
  const showMailbox = showAccount && coState === 'ok';

  return (
    <div className={`lvl-co ${visual.theme}`} data-state={coState}>
      <div className="lvl-co__prod">
        <div className="lvl-co__thumb">
          {visual.art.type === 'image' ? (
            // eslint-disable-next-line @next/next/no-img-element
            <img src={visual.art.src} alt="" />
          ) : (
            <div className="lvl-mcard">
              <small>MEMBRESÍA</small>
              <strong>{visual.art.label}</strong>
              {visual.art.days ? <em>{visual.art.days}</em> : null}
            </div>
          )}
        </div>
        <div className="lvl-co__pinfo">
          <span className="lvl-co__ptag">{visual.tag}</span>
          <h2 className="lvl-co__pname">{displayName}</h2>
        </div>
        <div className="lvl-co__pprice">
          <b>${unitPriceText(priceMxn)}</b>
          <small>MXN</small>
        </div>
      </div>

      <div className="lvl-co__steps" aria-label="Pasos de compra">
        <span className="on">
          <i>1</i>Entrega
        </span>
        <hr />
        <span>
          <i>2</i>Pago
        </span>
        <hr />
        <span>
          <i>3</i>Listo
        </span>
      </div>

      {cancelledNotice && (
        <div className="lvl-co__alert" style={{ display: 'flex', marginBottom: 12 }}>
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" aria-hidden="true">
            <path d="M12 3 2 20h20z" />
            <path d="M12 10v4M12 17h.01" />
          </svg>
          <div>{cancelledNotice}</div>
        </div>
      )}

      <form className="lvl-co__card" ref={formRef} action={validateAction} onSubmit={onValidateSubmit} noValidate>
        <h3 className="lvl-co__title">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <rect x="2" y="6" width="20" height="12" rx="3" />
            <path d="M6 12h4M8 10v4M15 11h.01M18 13h.01" />
          </svg>
          Datos de la entrega
        </h3>
        <p className="lvl-co__hint">
          Escribe tu ID de Free Fire. Lo verificamos para mostrarte tu cuenta y confirmar que hay stock en tu
          región.
        </p>

        <label className="lvl-co__label" htmlFor="lvlUid">
          Tu ID de Free Fire <em>OBLIGATORIO</em>
        </label>
        <div className="lvl-co__idwrap">
          <div className="lvl-co__field">
            <svg className="ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" aria-hidden="true">
              <circle cx="12" cy="8" r="4" />
              <path d="M4 21c1.5-4 4.5-6 8-6s6.5 2 8 6" />
            </svg>
            <input
              className="lvl-co__input"
              id="lvlUid"
              name="playerId"
              inputMode="numeric"
              autoComplete="off"
              placeholder="Ej. 123456789"
              maxLength={15}
              required
              value={uidDraft}
              onChange={(e) => onUidInput(e.target.value)}
              disabled={validating}
            />
            <span className="lvl-co__status" aria-hidden="true">
              <span className="lvl-co__spin" style={{ width: 20, height: 20 }} />
              <svg className="lvl-co__okico" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round">
                <path d="M20 6 9 17l-5-5" />
              </svg>
              <svg className="lvl-co__badico" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round">
                <path d="M18 6 6 18M6 6l12 12" />
              </svg>
            </span>
          </div>
          <button type="submit" className="lvl-co__verify" disabled={validating}>
            {validating ? '…' : 'Verificar'}
          </button>
        </div>
        <p className="lvl-co__msg">{msg}</p>

        <div className="lvl-co__acct">
          {validation.avatarUrl ? (
            // eslint-disable-next-line @next/next/no-img-element
            <img className="lvl-co__avatar" src={validation.avatarUrl} alt="" width={42} height={42} style={{ objectFit: 'cover' }} />
          ) : (
            <div className="lvl-co__avatar">{avatarLetter}</div>
          )}
          <div>
            <small>CUENTA ENCONTRADA</small>
            <strong>{validation.nickname ?? 'Cuenta verificada'}</strong>
            <span>
              {region
                ? `● ${REGION_LABEL[region] ?? region}${
                    stockAvailable !== null
                      ? stockAvailable > 0
                        ? ` · ${fmtStock(stockAvailable)} disponibles`
                        : ' · sin stock'
                      : ''
                  }`
                : !regionRequired
                  ? kind === 'membership'
                    ? '● Membresía disponible'
                    : '● Disponible'
                  : '—'}
            </span>
          </div>
        </div>

        {regionRequired && regionRows.length > 0 && (
          <>
            <label className="lvl-co__label" style={{ marginTop: 20, marginBottom: 0 }}>
              Stock por región
            </label>
            <div className="lvl-co__regions" style={{ marginTop: 8 }}>
              {regionRows.map((r) => {
                const empty = r.qty <= 0;
                const mine = showAccount && region === r.code;
                return (
                  <div
                    key={r.code}
                    className={`lvl-reg${empty ? ' is-empty' : ''}${mine ? ' is-mine' : ''}`}
                    data-region={r.code}
                    data-stock={r.qty}
                  >
                    <span className="lvl-reg__you">TU REGIÓN</span>
                    <span className="lvl-reg__flag" aria-hidden="true">
                      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                        <circle cx="12" cy="12" r="10" />
                        <path d="M2 12h20M12 2a15 15 0 0 1 0 20M12 2a15 15 0 0 0 0 20" />
                      </svg>
                    </span>
                    <span className="lvl-reg__name">{r.label}</span>
                    <span className="lvl-reg__stock">
                      <i />
                      {empty ? 'Sin stock' : `${fmtStock(r.qty)} disp.`}
                    </span>
                  </div>
                );
              })}
            </div>
          </>
        )}

        <div className="lvl-co__alert">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" aria-hidden="true">
            <path d="M12 3 2 20h20z" />
            <path d="M12 10v4M12 17h.01" />
          </svg>
          <div>
            <b>Tu región no tiene stock por ahora.</b> No se te hará ningún cobro. Vuelve más tarde o escríbenos a
            Soporte.
          </div>
        </div>

        <div className="lvl-co__qtyrow">
          <div>
            <label className="lvl-co__label" htmlFor="lvlQty" style={{ marginBottom: 8 }}>
              Cantidad
              {minQuantity > 1 ? ` · mín. ${minQuantity}` : ''}
            </label>
            <div className="lvl-co__qty">
              <button
                type="button"
                aria-label="Menos"
                disabled={quantity <= minQuantity || coState === 'nostock'}
                onClick={() => setQty(quantity - 1)}
              >
                −
              </button>
              <input
                id="lvlQty"
                name="qty"
                type="number"
                inputMode="numeric"
                value={quantityInput}
                min={minQuantity}
                max={effectiveCap}
                disabled={coState === 'nostock'}
                onChange={(e) => {
                  const raw = e.target.value;
                  setQuantityInput(raw);
                  const parsed = Math.trunc(Number(raw));
                  if (raw.trim() !== '' && Number.isFinite(parsed)) setQuantity(parsed);
                }}
                onBlur={() => setQty(quantity || minQuantity)}
              />
              <button
                type="button"
                aria-label="Más"
                disabled={quantity >= effectiveCap || coState === 'nostock' || (stockAvailable !== null && stockAvailable <= 0)}
                onClick={() => setQty(quantity + 1)}
              >
                +
              </button>
            </div>
          </div>
          <div className="lvl-co__total">
            <small>TOTAL</small>
            <b>
              ${total.pesos}
              <span>MXN</span>
            </b>
          </div>
        </div>
        {showAccount && stockAvailable !== null && stockAvailable > 0 && (
          <p className="lvl-co__max">Máximo {fmtStock(effectiveCap)} por pedido</p>
        )}

        {quickPicks.length > 1 && showMailbox && (
          <div className="lvl-co__qpick" role="group" aria-label="Cantidades rápidas">
            {quickPicks.map((v) => (
              <button
                key={v}
                type="button"
                className={quantity === v ? 'is-on' : undefined}
                onClick={() => setQty(v)}
              >
                {v}
              </button>
            ))}
          </div>
        )}

        {showMailbox && (
          <div className="lvl-co__aviso">
            <p style={{ margin: 0 }}>
              Este envío llegará directamente a tu buzón dentro del juego. Si está lleno no se podrá entregar tu
              pedido y perderás tu dinero.
            </p>
            <b>¿Confirmas que tienes tu correo vacío?</b>
            <div className="lvl-co__confirmar">
              <button
                type="button"
                className={mailboxConfirmed ? 'is-on' : undefined}
                onClick={() => setMailboxConfirmed((v) => !v)}
              >
                {mailboxConfirmed ? '✓ Confirmado' : 'Sí, confirmo'}
              </button>
            </div>
            <small style={{ display: 'block', marginTop: 8, color: '#9aa2ba' }}>
              Para poder enviar estos ítems tu cuenta necesita ser al menos nvl 15. Ver{' '}
              <a href="/legal/terminos" target="_blank" rel="noreferrer" style={{ color: '#4fd8e8' }}>
                Términos
              </a>
              .
            </small>
          </div>
        )}

        <button
          className="lvl-co__next"
          type="button"
          disabled={!canContinue}
          onClick={onContinue}
        >
          Continuar al pago
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M5 12h14M13 6l6 6-6 6" />
          </svg>
        </button>
        {!canContinue && (
          <p className="lvl-co__lock">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" aria-hidden="true">
              <rect x="4" y="11" width="16" height="10" rx="2" />
              <path d="M8 11V7a4 4 0 0 1 8 0v4" />
            </svg>
            {coState === 'nostock'
              ? 'Sin stock en tu región'
              : !found || uidDirty
                ? 'Verifica tu ID para continuar'
                : !mailboxConfirmed
                  ? 'Confirma tu buzón vacío para continuar'
                  : 'Revisa la cantidad para continuar'}
          </p>
        )}
      </form>
    </div>
  );
}
