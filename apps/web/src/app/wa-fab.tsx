'use client';

import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { openGiveawayPopup } from './giveaway-fab-popup';

/**
 * Ticket silhouette (objectBoundingBox): 4 small corner semicircle bites +
 * 2 larger mid-edge punches — matches design arrows on the ticket card.
 */
const TICKET_CLIP =
  'M 0.06 0 L 0.94 0 A 0.06 0.13 0 0 0 1 0.13 L 1 0.32 A 0.095 0.18 0 0 0 1 0.68 L 1 0.87 A 0.06 0.13 0 0 0 0.94 1 L 0.06 1 A 0.06 0.13 0 0 0 0 0.87 L 0 0.68 A 0.095 0.18 0 0 0 0 0.32 L 0 0.13 A 0.06 0.13 0 0 0 0.06 0 Z';

/**
 * Homepage floating button — opens the sorteos popup.
 * Face is the full Golden Ticket emblem from Design files/Golden Ticket.zip
 * with design-accurate ticket punch-outs (corners + mid sides).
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
          <svg className="gt-defs" width="0" height="0" aria-hidden="true">
            <defs>
              <clipPath id="gt-ticket-clip" clipPathUnits="objectBoundingBox">
                <path d={TICKET_CLIP} />
              </clipPath>
            </defs>
          </svg>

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
