'use client';

import { useEffect, useState } from 'react';

function pad(n: number) {
  return String(n).padStart(2, '0');
}

function parts(endsAtMs: number, includeDays: boolean) {
  const s = Math.max(0, Math.floor((endsAtMs - Date.now()) / 1000));
  return {
    total: s,
    d: Math.floor(s / 86400),
    h: includeDays ? Math.floor((s % 86400) / 3600) : Math.floor(s / 3600),
    m: Math.floor((s % 3600) / 60),
    sec: s % 60,
  };
}

/** Live HRS/MIN/SEG (and optional DÍAS) countdown for an open raffle card. */
export function SorteosCountdown({ endsAt }: { endsAt: string }) {
  const endsAtMs = new Date(endsAt).getTime();
  const includeDays = endsAtMs - Date.now() >= 86_400_000;
  const [t, setT] = useState(() => parts(endsAtMs, includeDays));

  useEffect(() => {
    const id = window.setInterval(() => setT(parts(endsAtMs, includeDays)), 1000);
    return () => window.clearInterval(id);
  }, [endsAtMs, includeDays]);

  return (
    <div className="sx-cd">
      <span>
        Termina
        <br />
        en
      </span>
      <ol>
        {includeDays && (
          <li>
            <b>{pad(t.d)}</b>
            <small>DÍAS</small>
          </li>
        )}
        <li>
          <b>{pad(t.h)}</b>
          <small>HRS</small>
        </li>
        <li>
          <b>{pad(t.m)}</b>
          <small>MIN</small>
        </li>
        <li>
          <b>{pad(t.sec)}</b>
          <small>SEG</small>
        </li>
      </ol>
    </div>
  );
}
