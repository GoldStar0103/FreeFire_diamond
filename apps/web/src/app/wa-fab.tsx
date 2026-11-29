'use client';

import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { openGiveawayPopup } from './giveaway-fab-popup';

/**
 * Ticket silhouette (objectBoundingBox): 6 equal small semicircle bites
 * (4 corners + L/R mid-edge) — mid punches match corner crop depth.
 */
const TICKET_CLIP =
  'M 0.06 0 L 0.94 0 A 0.06 0.13 0 0 0 1 0.13 L 1 0.37 A 0.06 0.13 0 0 0 1 0.63 L 1 0.87 A 0.06 0.13 0 0 0 0.94 1 L 0.06 1 A 0.06 0.13 0 0 0 0 0.87 L 0 0.63 A 0.06 0.13 0 0 0 0 0.37 L 0 0.13 A 0.06 0.13 0 0 0 0.06 0 Z';

const RAY_COUNT = 12;

/**
 * Homepage floating button — opens the sorteos popup.
 * Face is the Golden Ticket emblem: 12 sunburst rays + 3 staggered rings.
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

          <span className="gt-rays">
            {Array.from({ length: RAY_COUNT }, (_, i) => (
              <i key={i} style={{ ['--i' as string]: i }} />
            ))}
          </span>

          <span className="gt-ring gt-ring-1" />
          <span className="gt-ring gt-ring-2" />
          <span className="gt-ring gt-ring-3" />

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
