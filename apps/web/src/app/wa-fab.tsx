'use client';

import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { openGiveawayPopup } from './giveaway-fab-popup';

/**
 * Homepage floating button — opens the sorteos popup.
 * Face is the full Golden Ticket emblem from Design files/Golden Ticket.zip
 * (Figma Make `.badge`: rings + sunburst + ticket + sparkles).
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
            <span className="gt-ticket">
              <span className="gt-ticket-border" />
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
