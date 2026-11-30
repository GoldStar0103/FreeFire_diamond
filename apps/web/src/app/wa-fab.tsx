'use client';

import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { openGiveawayPopup } from './giveaway-fab-popup';

/**
 * Homepage floating button — opens the sorteos popup.
 * Ticket face uses CSS masks for the 6 design cutouts:
 * 4 circular corner bites + L/R mid-height semicircle notches.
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
          {/* Golden Pulse Burst: rings expand from the ticket, clipped inside the medallion. */}
          <span className="gt-pulse">
            <span className="gt-pulse-ring gt-pulse-a" />
            <span className="gt-pulse-ring gt-pulse-b" />
          </span>

          <span className="gt-ticket-wrap">
            <span className="gt-ticket">
              <span className="gt-ticket-border" />
              <span className="gt-ticket-sheen" />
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
          </span>

          <i className="gt-sparkle gt-sparkle-one" />
          <i className="gt-sparkle gt-sparkle-two" />
        </span>
      </button>
    </div>,
    document.body,
  );
}
