'use client';

import { useEffect, useState, type CSSProperties } from 'react';
import { createPortal } from 'react-dom';
import Link from 'next/link';

function gemStyle(
  l: string,
  t: string,
  w: string,
  r: string,
  d: string,
  z: string,
): CSSProperties {
  return {
    ['--l' as string]: l,
    ['--t' as string]: t,
    ['--w' as string]: w,
    ['--r' as string]: r,
    ['--d' as string]: d,
    ['--z' as string]: z,
  };
}

export const GIVEAWAY_POPUP_OPEN_EVENT = 'levelup:giveaway-popup-open';

/** Dispatched by the homepage floating bubble — see wa-fab.tsx. */
export function openGiveawayPopup() {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(new Event(GIVEAWAY_POPUP_OPEN_EVENT));
}

/**
 * Jose's vector "Sorteos todos los días" modal (popup-sorteos.html).
 * Replaces the earlier giveaway-list sheet. Opened by the home Golden Ticket bubble.
 */
export function GiveawayFabPopup() {
  const [mounted, setMounted] = useState(false);
  const [open, setOpen] = useState(false);

  useEffect(() => {
    const onOpen = () => setMounted(true);
    window.addEventListener(GIVEAWAY_POPUP_OPEN_EVENT, onOpen);
    return () => window.removeEventListener(GIVEAWAY_POPUP_OPEN_EVENT, onOpen);
  }, []);

  useEffect(() => {
    if (!mounted) {
      setOpen(false);
      return;
    }
    const id = requestAnimationFrame(() => {
      requestAnimationFrame(() => setOpen(true));
    });
    return () => cancelAnimationFrame(id);
  }, [mounted]);

  useEffect(() => {
    if (!mounted) return;
    const prev = document.documentElement.style.overflow;
    document.documentElement.style.overflow = 'hidden';
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') dismiss();
    };
    document.addEventListener('keydown', onKey);
    return () => {
      document.documentElement.style.overflow = prev;
      document.removeEventListener('keydown', onKey);
    };
    // dismiss is stable enough for this mount lifecycle
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mounted]);

  if (!mounted) return null;

  function dismiss() {
    setOpen(false);
    window.setTimeout(() => setMounted(false), 300);
  }

  return createPortal(
    <div
      className={`lvl-rf${open ? ' is-open' : ''}`}
      id="lvlRaffle"
      role="dialog"
      aria-modal="true"
      aria-labelledby="lvlRfTitle"
    >
      <div className="lvl-rf__backdrop" onClick={dismiss} />

      <svg width="0" height="0" className="lvl-rf__defs" aria-hidden="true">
        <defs>
          <linearGradient id="rfGemA" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0" stopColor="#e6fbff" />
            <stop offset="1" stopColor="#6fd8ff" />
          </linearGradient>
          <linearGradient id="rfGemB" x1="0" y1="0" x2="1" y2="1">
            <stop offset="0" stopColor="#5fd0ff" />
            <stop offset="1" stopColor="#1f5bff" />
          </linearGradient>
          <linearGradient id="rfGemC" x1="1" y1="0" x2="0" y2="1">
            <stop offset="0" stopColor="#2ea0ff" />
            <stop offset="1" stopColor="#0d2fae" />
          </linearGradient>
          <symbol id="rfGem" viewBox="0 0 100 86">
            <path d="M22 2h56l20 26-48 56L2 28z" fill="url(#rfGemC)" />
            <path d="M22 2h56l20 26H2z" fill="url(#rfGemA)" />
            <path d="M22 2l12 26h32l12-26z" fill="#ffffff" opacity=".55" />
            <path d="M2 28h32l16 56z" fill="url(#rfGemB)" />
            <path d="M34 28h32L50 84z" fill="#3fb6ff" />
            <path d="M66 28h32L50 84z" fill="url(#rfGemC)" opacity=".9" />
            <path
              d="M22 2h56l20 26-48 56L2 28z"
              fill="none"
              stroke="#e8fbff"
              strokeWidth="2.5"
              strokeLinejoin="round"
            />
            <path
              d="M2 28h96M34 28L22 2M66 28l12-26M34 28l16 56M66 28L50 84"
              fill="none"
              stroke="#e8fbff"
              strokeWidth="1.4"
              opacity=".7"
            />
            <path d="M30 8l6 12" stroke="#fff" strokeWidth="4" strokeLinecap="round" opacity=".9" />
          </symbol>
        </defs>
      </svg>

      <div className="lvl-rf__box">
        <div className="lvl-rf__in">
          <button type="button" className="lvl-rf__close" aria-label="Cerrar" onClick={dismiss}>
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round">
              <path d="M18 6 6 18M6 6l12 12" />
            </svg>
          </button>

          <div className="lvl-rf__stage">
            <div className="lvl-rf__scene" aria-hidden="true">
              <div className="lvl-rf__rays" />
              <div className="lvl-rf__halo" />
              <svg className="lvl-rf__orbit" viewBox="0 0 100 100">
                <circle
                  cx="50"
                  cy="50"
                  r="47"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth=".8"
                  strokeDasharray="2 4"
                />
                <circle
                  cx="50"
                  cy="50"
                  r="41"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1"
                  strokeDasharray="30 12 4 12"
                  opacity=".7"
                />
              </svg>

              <span className="lvl-rf__gem" style={gemStyle('12%', '62px', '44px', '-18deg', '-.4s', '1')}>
                <svg>
                  <use href="#rfGem" />
                </svg>
              </span>
              <span className="lvl-rf__gem" style={gemStyle('70%', '64px', '48px', '14deg', '-1.2s', '1')}>
                <svg>
                  <use href="#rfGem" />
                </svg>
              </span>

              <div className="lvl-rf__ticket">
                <svg viewBox="0 0 250 120">
                  <defs>
                    <linearGradient id="rfGold" x1="0" y1="0" x2="1" y2="1">
                      <stop offset="0" stopColor="#fff6c2" />
                      <stop offset=".3" stopColor="#ffd54a" />
                      <stop offset=".65" stopColor="#f0a21e" />
                      <stop offset="1" stopColor="#ffd86b" />
                    </linearGradient>
                    <linearGradient id="rfInk" x1="0" y1="0" x2="0" y2="1">
                      <stop offset="0" stopColor="#8a5208" />
                      <stop offset="1" stopColor="#5a3404" />
                    </linearGradient>
                    <pattern
                      id="rfLines"
                      width="8"
                      height="8"
                      patternUnits="userSpaceOnUse"
                      patternTransform="rotate(35)"
                    >
                      <path d="M0 0v8" stroke="#fff" strokeWidth="1.2" opacity=".18" />
                    </pattern>
                  </defs>
                  <path
                    d="M14 0h222a14 14 0 0 0 14 14v30a16 16 0 0 0 0 32v30a14 14 0 0 0-14 14H14A14 14 0 0 0 0 106V76a16 16 0 0 0 0-32V14A14 14 0 0 0 14 0z"
                    fill="url(#rfGold)"
                  />
                  <path
                    d="M14 0h222a14 14 0 0 0 14 14v30a16 16 0 0 0 0 32v30a14 14 0 0 0-14 14H14A14 14 0 0 0 0 106V76a16 16 0 0 0 0-32V14A14 14 0 0 0 14 0z"
                    fill="url(#rfLines)"
                  />
                  <rect
                    x="10"
                    y="10"
                    width="230"
                    height="100"
                    rx="9"
                    fill="none"
                    stroke="#8a5208"
                    strokeWidth="1.6"
                    opacity=".5"
                  />
                  <path
                    d="M182 8v104"
                    stroke="#8a5208"
                    strokeWidth="2"
                    strokeDasharray="4 5"
                    opacity=".7"
                  />
                  <text
                    x="94"
                    y="44"
                    textAnchor="middle"
                    fontSize="10.5"
                    fontWeight="800"
                    letterSpacing="4"
                    fill="url(#rfInk)"
                  >
                    LEVELUP
                  </text>
                  <text
                    x="94"
                    y="72"
                    textAnchor="middle"
                    fontSize="26"
                    fontWeight="900"
                    fontStyle="italic"
                    fill="url(#rfInk)"
                  >
                    GOLDEN
                  </text>
                  <text
                    x="94"
                    y="94"
                    textAnchor="middle"
                    fontSize="15"
                    fontWeight="900"
                    letterSpacing="6"
                    fill="url(#rfInk)"
                  >
                    TICKET
                  </text>
                  <g transform="translate(198 40) scale(.36)">
                    <use href="#rfGem" width="100" height="86" />
                  </g>
                  <text
                    x="216"
                    y="100"
                    textAnchor="middle"
                    fontSize="7"
                    fontWeight="800"
                    letterSpacing="1.5"
                    fill="#8a5208"
                  >
                    SORTEO
                  </text>
                </svg>
                <span className="lvl-rf__shine" />
              </div>

              <span className="lvl-rf__gem" style={gemStyle('4%', '170px', '60px', '-12deg', '-.8s', '4')}>
                <svg>
                  <use href="#rfGem" />
                </svg>
              </span>
              <span className="lvl-rf__gem" style={gemStyle('22%', '200px', '38px', '20deg', '-2s', '4')}>
                <svg>
                  <use href="#rfGem" />
                </svg>
              </span>
              <span className="lvl-rf__gem" style={gemStyle('78%', '172px', '60px', '10deg', '-1.6s', '4')}>
                <svg>
                  <use href="#rfGem" />
                </svg>
              </span>
              <span className="lvl-rf__gem" style={gemStyle('64%', '206px', '34px', '-22deg', '-.2s', '4')}>
                <svg>
                  <use href="#rfGem" />
                </svg>
              </span>
              <span className="lvl-rf__gem" style={gemStyle('44%', '214px', '30px', '6deg', '-2.4s', '4')}>
                <svg>
                  <use href="#rfGem" />
                </svg>
              </span>

              <i className="lvl-rf__spark" style={{ ['--l' as string]: '30%', ['--t' as string]: '56px', ['--s' as string]: '14px' }} />
              <i
                className="lvl-rf__spark"
                style={{
                  ['--l' as string]: '66%',
                  ['--t' as string]: '96px',
                  ['--s' as string]: '10px',
                  ['--d' as string]: '-.8s',
                }}
              />
              <i
                className="lvl-rf__spark"
                style={{
                  ['--l' as string]: '12%',
                  ['--t' as string]: '132px',
                  ['--s' as string]: '9px',
                  ['--d' as string]: '-1.5s',
                }}
              />
              <i
                className="lvl-rf__spark"
                style={{
                  ['--l' as string]: '88%',
                  ['--t' as string]: '128px',
                  ['--s' as string]: '12px',
                  ['--d' as string]: '-1.1s',
                }}
              />
              <i
                className="lvl-rf__spark"
                style={{
                  ['--l' as string]: '52%',
                  ['--t' as string]: '30px',
                  ['--s' as string]: '8px',
                  ['--d' as string]: '-.4s',
                }}
              />
            </div>
          </div>

          <h2 className="lvl-rf__title" id="lvlRfTitle">
            <span>Sorteos</span>
            <strong>todos los días</strong>
          </h2>
          <p className="lvl-rf__sub">
            Recarga con tu cuenta <b>LevelUp</b> y obtén <em>Golden Tickets</em> para participar en
            los sorteos diarios.
          </p>

          <Link className="lvl-rf__cta" href="/sorteos" onClick={dismiss}>
            Ver sorteos
            <svg
              width="15"
              height="15"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="3"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <path d="M5 12h14M13 6l6 6-6 6" />
            </svg>
          </Link>
        </div>
      </div>
    </div>,
    document.body,
  );
}
