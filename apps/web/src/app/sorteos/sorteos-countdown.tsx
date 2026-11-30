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

/** Live HRS/MIN/SEG (and optional DÍAS) countdown — `sx` list cards or `sd` detail. */
export function SorteosCountdown({
  endsAt,
  variant = 'sx',
}: {
  endsAt: string;
  variant?: 'sx' | 'sd';
}) {
  const endsAtMs = new Date(endsAt).getTime();
  const includeDays = variant === 'sx' && endsAtMs - Date.now() >= 86_400_000;
  const [t, setT] = useState(() => parts(endsAtMs, includeDays));

  useEffect(() => {
    const id = window.setInterval(() => setT(parts(endsAtMs, includeDays)), 1000);
    return () => window.clearInterval(id);
  }, [endsAtMs, includeDays]);

  const label =
    variant === 'sd' ? (
      <span>Termina en</span>
    ) : (
      <span>
        Termina
        <br />
        en
      </span>
    );

  return (
    <div className={variant === 'sd' ? 'sd-cd' : 'sx-cd'}>
      {label}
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
