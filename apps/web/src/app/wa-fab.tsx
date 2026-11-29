'use client';

import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { openGiveawayPopup } from './giveaway-fab-popup';

/**
 * Homepage floating button — opens the sorteos popup.
 * Face is the ticket from Design files/Golden Ticket.zip (Figma Make
 * `.ticket` / `.ticket-wrap`), without the medallion rings/sunburst/sparkles.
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
        {/* Markup mirrors .tmp Make App.tsx ticket block */}
        <span className="gt-ticket-wrap" aria-hidden="true">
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
      </button>
    </div>,
    document.body,
  );
}
