'use client';

import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { openGiveawayPopup } from './giveaway-fab-popup';

/** Ticket silhouette: chamfered corners + mid-edge semicircle punch-outs. */
const TICKET_PATH =
  'M 8 0 L 104 0 L 112 8 L 112 16 A 9 9 0 0 0 112 34 L 112 42 L 104 50 L 8 50 L 0 42 L 0 34 A 9 9 0 0 0 0 16 Z';

/**
 * Homepage floating button — above the bottom nav on the right. Opens the
 * sorteos popup. Face is Jose's Golden Ticket stub only (no medallion).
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
        <span className="gt-ticket" aria-hidden="true">
          <svg className="gt-ticket-svg" viewBox="0 0 112 50" width="112" height="50">
            <defs>
              <linearGradient id="gtGoldFill" x1="0" y1="0" x2="1" y2="1">
                <stop offset="0%" stopColor="#fff28c" />
                <stop offset="39%" stopColor="#ffd04f" />
                <stop offset="76%" stopColor="#ffb423" />
                <stop offset="100%" stopColor="#ffe06a" />
              </linearGradient>
              <linearGradient id="gtShine" x1="0.3" y1="0" x2="0.55" y2="1">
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
              strokeWidth="2.2"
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
      </button>
    </div>,
    document.body,
  );
}
