'use client';

import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { openGiveawayPopup } from './giveaway-fab-popup';

/**
 * Ticket path in viewBox 0 0 112 50 — true circular cutouts:
 * 4 corner bites (r=7.5) + L/R mid semicircles (r=9.5).
 */
const TICKET_PATH =
  'M 7.5 0 L 104.5 0 A 7.5 7.5 0 0 1 112 7.5 L 112 15.5 A 9.5 9.5 0 0 0 112 34.5 L 112 42.5 A 7.5 7.5 0 0 0 104.5 50 L 7.5 50 A 7.5 7.5 0 0 0 0 42.5 L 0 34.5 A 9.5 9.5 0 0 0 0 15.5 L 0 7.5 A 7.5 7.5 0 0 1 7.5 0 Z';

/**
 * Homepage floating button — opens the sorteos popup.
 * Face matches design ticket cutouts (6 notches from reference).
 */
export function WaFab() {
  const [mounted, setMounted] = useState(false);

  useEffect(() => {
    setMounted(true);
  }, []);

  if (!mounted) return null;

  return createPortal(
    <div className="wa-fab">
      <button
        type="button"
        className="wa-fab-btn gold-ticket"
        aria-label="Ver sorteos"
        onClick={openGiveawayPopup}
      >
        <span className="gt-badge" aria-hidden="true">
          <span className="gt-outer-ring" />
          <span className="gt-inner-ring" />
          <span className="gt-sunburst" />

          <span className="gt-ticket-wrap">
            <svg
              className="gt-ticket-svg"
              viewBox="0 0 112 50"
              width="100%"
              height="100%"
              preserveAspectRatio="none"
            >
              <defs>
                <linearGradient id="gtGoldFill" x1="0" y1="0" x2="1" y2="1">
                  <stop offset="0%" stopColor="#fff28c" />
                  <stop offset="39%" stopColor="#ffd04f" />
                  <stop offset="76%" stopColor="#ffb423" />
                  <stop offset="100%" stopColor="#ffe06a" />
                </linearGradient>
                <linearGradient id="gtShine" x1="0.28" y1="0" x2="0.52" y2="1">
                  <stop offset="0%" stopColor="rgb(255 255 255 / 0)" />
                  <stop offset="42%" stopColor="rgb(255 255 255 / 0.78)" />
                  <stop offset="54%" stopColor="rgb(255 255 255 / 0)" />
                </linearGradient>
              </defs>
              <path d={TICKET_PATH} fill="url(#gtGoldFill)" />
              <path d={TICKET_PATH} fill="url(#gtShine)" />
              <path
                d={TICKET_PATH}
                fill="none"
                stroke="rgb(131 77 4 / 0.58)"
                strokeWidth="2"
                vectorEffect="non-scaling-stroke"
              />
            </svg>
            <span className="gt-ticket-content">
              <span className="gt-ticket-copy">
                <span className="gt-golden">GOLDEN</span>
                <span className="gt-label">TICKET</span>
              </span>
              <span className="gt-perf">
                <i />
                <i />
                <i />
                <i />
                <i />
              </span>
              <span className="gt-star" />
            </span>
          </span>

          <i className="gt-sparkle gt-sparkle-one" />
          <i className="gt-sparkle gt-sparkle-two" />
        </span>
      </button>
    </div>,
    document.body,
  );
}
