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
          {/* Ticket silhouette matching design: chamfers + mid-edge semicircle bites */}
          <svg className="gt-defs" width="0" height="0" aria-hidden="true">
            <defs>
              <clipPath id="gt-ticket-clip" clipPathUnits="objectBoundingBox">
                <path d="M 0.07 0 L 0.93 0 L 0.96 0.08 L 0.965 0.13 L 1 0.14 L 1 0.34 A 0.085 0.16 0 0 0 1 0.66 L 1 0.86 L 0.965 0.87 L 0.96 0.92 L 0.93 1 L 0.07 1 L 0.04 0.92 L 0.035 0.87 L 0 0.86 L 0 0.66 A 0.085 0.16 0 0 0 0 0.34 Z" />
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
