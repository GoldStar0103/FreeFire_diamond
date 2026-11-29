'use client';

import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { openGiveawayPopup } from './giveaway-fab-popup';

/**
 * Homepage floating button — above the bottom nav on the right. Opens the
 * sorteos popup. Face is Jose's Golden Ticket medallion asset
 * (`/design/golden-ticket-fab.png` from Design files/Golden Ticket.zip).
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
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img
          className="gt-img"
          src="/design/golden-ticket-fab.png"
          alt=""
          width={78}
          height={78}
          draggable={false}
        />
      </button>
    </div>,
    document.body,
  );
}
