'use client';

import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { openGiveawayPopup } from './giveaway-fab-popup';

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
      </button>
    </div>,
    document.body,
  );
}
