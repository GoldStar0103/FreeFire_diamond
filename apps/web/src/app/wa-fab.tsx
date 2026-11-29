'use client';

import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { openGiveawayPopup } from './giveaway-fab-popup';

/**
 * Homepage floating button — sits above the bottom nav on the right.
 * Opens the sorteos popup (`giveaway-fab-popup.tsx`). Jose's gold-medallion
 * Golden Ticket face (IMG_7203 reference): metallic rim, sunburst, tilted
 * ticket with GOLDEN/TICKET + stub star — vector, no raster asset required.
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
        <span className="gt-halo" aria-hidden="true" />
        <span className="gt-ring gt-ring--a" aria-hidden="true" />
        <span className="gt-ring gt-ring--b" aria-hidden="true" />
        <svg className="gt-face" viewBox="0 0 100 100" aria-hidden="true">
          <defs>
            <linearGradient id="gtRim" x1="0" y1="0" x2="1" y2="1">
              <stop offset="0" stopColor="#fff6c2" />
              <stop offset=".28" stopColor="#ffd54a" />
              <stop offset=".62" stopColor="#c88612" />
              <stop offset="1" stopColor="#ffe27a" />
            </linearGradient>
            <linearGradient id="gtRimInner" x1="1" y1="0" x2="0" y2="1">
              <stop offset="0" stopColor="#8a5a08" />
              <stop offset=".5" stopColor="#f0c14a" />
              <stop offset="1" stopColor="#6a4206" />
            </linearGradient>
            <radialGradient id="gtDisk" cx="50%" cy="42%" r="58%">
              <stop offset="0" stopColor="#5a3a14" />
              <stop offset=".55" stopColor="#2a1808" />
              <stop offset="1" stopColor="#120c06" />
            </radialGradient>
            <linearGradient id="gtTicket" x1="0" y1="0" x2="1" y2="1">
              <stop offset="0" stopColor="#fff4b8" />
              <stop offset=".35" stopColor="#ffd24a" />
              <stop offset=".7" stopColor="#e09a18" />
              <stop offset="1" stopColor="#ffd86b" />
            </linearGradient>
            <linearGradient id="gtInk" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0" stopColor="#3a2208" />
              <stop offset="1" stopColor="#1a1006" />
            </linearGradient>
          </defs>

          {/* Outer metallic rim */}
          <circle cx="50" cy="50" r="46.5" fill="url(#gtRim)" />
          <circle cx="50" cy="50" r="41.5" fill="url(#gtRimInner)" />
          <circle cx="50" cy="50" r="38.5" fill="url(#gtDisk)" />

          {/* Sunburst */}
          <g opacity=".55">
            {Array.from({ length: 18 }, (_, i) => {
              const a = (i * 20 * Math.PI) / 180;
              const x2 = 50 + Math.cos(a) * 38;
              const y2 = 50 + Math.sin(a) * 38;
              return (
                <line
                  key={i}
                  x1="50"
                  y1="50"
                  x2={x2}
                  y2={y2}
                  stroke="#c9952e"
                  strokeWidth={i % 2 === 0 ? 3.2 : 1.6}
                  opacity={i % 2 === 0 ? 0.35 : 0.18}
                />
              );
            })}
          </g>

          {/* Golden ticket (tilted) */}
          <g transform="translate(50 52) rotate(-18) translate(-50 -40)">
            <path
              d="M12 18h58a6 6 0 0 1 6 6v8a7 7 0 0 0 0 14v8a6 6 0 0 1-6 6H12a6 6 0 0 1-6-6v-8a7 7 0 0 0 0-14v-8a6 6 0 0 1 6-6z"
              fill="url(#gtTicket)"
              filter="drop-shadow(0 2px 3px rgba(0,0,0,.45))"
            />
            <path
              d="M12 18h58a6 6 0 0 1 6 6v8a7 7 0 0 0 0 14v8a6 6 0 0 1-6 6H12a6 6 0 0 1-6-6v-8a7 7 0 0 0 0-14v-8a6 6 0 0 1 6-6z"
              fill="none"
              stroke="#8a5208"
              strokeWidth="1.1"
              opacity=".45"
            />
            <path d="M58 20v40" stroke="#8a5208" strokeWidth="1.4" strokeDasharray="2.5 3" opacity=".65" />
            <text
              x="34"
              y="38"
              textAnchor="middle"
              fill="url(#gtInk)"
              fontSize="9.5"
              fontWeight="900"
              fontFamily="inherit"
              letterSpacing="0.6"
            >
              GOLDEN
            </text>
            <text
              x="34"
              y="50"
              textAnchor="middle"
              fill="url(#gtInk)"
              fontSize="6.2"
              fontWeight="800"
              fontFamily="inherit"
              letterSpacing="2.2"
            >
              TICKET
            </text>
            <path
              d="M64.5 38.5l1.3 2.6 2.9.4-2.1 2.1.5 2.9-2.6-1.4-2.6 1.4.5-2.9-2.1-2.1 2.9-.4z"
              fill="#2a1808"
            />
            {/* Shine sweep clip shape is handled in CSS overlay */}
          </g>

          {/* Sparkles */}
          <g fill="#fff" opacity=".95">
            <path d="M22 28l1.2 2.4 2.4 1.2-2.4 1.2L22 35l-1.2-2.4-2.4-1.2 2.4-1.2z" />
            <path d="M78 30l1 2 2 1-2 1-1 2-1-2-2-1 2-1z" />
            <path d="M72 70l.9 1.8 1.8.9-1.8.9L72 76l-.9-1.8-1.8-.9 1.8-.9z" />
            <path d="M28 68l.7 1.4 1.4.7-1.4.7L28 72.5l-.7-1.4-1.4-.7 1.4-.7z" />
            <path d="M50 18l.8 1.6 1.6.8-1.6.8L50 22.8l-.8-1.6-1.6-.8 1.6-.8z" />
          </g>
        </svg>
        <span className="gt-shine" aria-hidden="true" />
      </button>
    </div>,
    document.body,
  );
}
