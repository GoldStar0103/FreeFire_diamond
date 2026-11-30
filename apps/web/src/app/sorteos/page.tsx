import type { Metadata } from 'next';
import type { CSSProperties } from 'react';
import Link from 'next/link';
import {
  listMyGiveawayEntries,
  listOpenGiveaways,
  listRecentCompletedGiveaways,
} from '@levelup/db';
import { getDb } from '../../lib/server';
import { getCustomerSession } from '../../lib/customer-session';
import { SiteHeader } from '../site-header';
import { SorteosCountdown } from './sorteos-countdown';
import './sorteos-page.css';

export const metadata: Metadata = {
  title: 'Sorteos',
  description: 'Sorteos con premios reales, pagados con tus Golden Tickets.',
  alternates: { canonical: '/sorteos' },
};

export const dynamic = 'force-dynamic';

const SCHEDULE_TAG: Record<'daily' | 'weekly' | 'monthly' | 'flash', string> = {
  daily: 'SORTEO DIARIO',
  weekly: 'SORTEO SEMANAL',
  monthly: 'SORTEO MENSUAL',
  flash: 'SORTEO FLASH',
};

function gemStyle(
  l: string,
  t: string,
  w: string,
  r: string,
  d: string,
  z: string,
): CSSProperties {
  return {
    ['--l' as string]: l,
    ['--t' as string]: t,
    ['--w' as string]: w,
    ['--r' as string]: r,
    ['--d' as string]: d,
    ['--z' as string]: z,
  };
}

function sparkStyle(l: string, t: string, s: string, d?: string): CSSProperties {
  return {
    ['--l' as string]: l,
    ['--t' as string]: t,
    ['--s' as string]: s,
    ...(d ? { ['--d' as string]: d } : {}),
  };
}

/** Split "570 diamantes" into big number + unit for the raffle card. */
function parsePrize(desc: string): { amount: string; unit: string } {
  const m = desc.trim().match(/^(\d[\d.,]*)\s*(.*)$/i);
  if (!m) return { amount: desc, unit: '' };
  return { amount: m[1]!, unit: (m[2] || 'Diamantes').trim() || 'Diamantes' };
}

/** Privacy mask for numeric IDs (first 4 + last 3); leave display names alone. */
function maskWinner(name: string): string {
  const digits = name.replace(/\D/g, '');
  if (digits.length >= 7) return `${digits.slice(0, 4)}•••${digits.slice(-3)}`;
  return name;
}

function formatWinDate(d: Date): string {
  return d.toLocaleDateString('es-MX', { day: 'numeric', month: 'short', year: 'numeric' });
}

function SorteosSvgDefs() {
  return (
    <svg width={0} height={0} className="sx-defs" aria-hidden="true">
      <defs>
        <linearGradient id="sxGemA" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="#e6fbff" />
          <stop offset="1" stopColor="#6fd8ff" />
        </linearGradient>
        <linearGradient id="sxGemB" x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stopColor="#5fd0ff" />
          <stop offset="1" stopColor="#1f5bff" />
        </linearGradient>
        <linearGradient id="sxGemC" x1="1" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="#2ea0ff" />
          <stop offset="1" stopColor="#0d2fae" />
        </linearGradient>
        <linearGradient id="sxGold" x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stopColor="#fff6c2" />
          <stop offset=".3" stopColor="#ffd54a" />
          <stop offset=".65" stopColor="#f0a21e" />
          <stop offset="1" stopColor="#ffd86b" />
        </linearGradient>
        <linearGradient id="sxInk" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="#8a5208" />
          <stop offset="1" stopColor="#5a3404" />
        </linearGradient>
        <pattern
          id="sxLines"
          width="8"
          height="8"
          patternUnits="userSpaceOnUse"
          patternTransform="rotate(35)"
        >
          <path d="M0 0v8" stroke="#fff" strokeWidth="1.2" opacity=".18" />
        </pattern>
        <symbol id="sxGem" viewBox="0 0 100 86">
          <path d="M22 2h56l20 26-48 56L2 28z" fill="url(#sxGemC)" />
          <path d="M22 2h56l20 26H2z" fill="url(#sxGemA)" />
          <path d="M22 2l12 26h32l12-26z" fill="#fff" opacity=".55" />
          <path d="M2 28h32l16 56z" fill="url(#sxGemB)" />
          <path d="M34 28h32L50 84z" fill="#3fb6ff" />
          <path d="M66 28h32L50 84z" fill="url(#sxGemC)" opacity=".9" />
          <path
            d="M22 2h56l20 26-48 56L2 28z"
            fill="none"
            stroke="#e8fbff"
            strokeWidth="2.5"
            strokeLinejoin="round"
          />
          <path
            d="M2 28h96M34 28L22 2M66 28l12-26M34 28l16 56M66 28L50 84"
            fill="none"
            stroke="#e8fbff"
            strokeWidth="1.4"
            opacity=".7"
          />
          <path d="M30 8l6 12" stroke="#fff" strokeWidth="4" strokeLinecap="round" opacity=".9" />
        </symbol>
        <symbol id="sxTicketMini" viewBox="0 0 250 120">
          <path
            d="M14 0h222a14 14 0 0 0 14 14v30a16 16 0 0 0 0 32v30a14 14 0 0 0-14 14H14A14 14 0 0 0 0 106V76a16 16 0 0 0 0-32V14A14 14 0 0 0 14 0z"
            fill="url(#sxGold)"
          />
          <rect x="12" y="12" width="226" height="96" rx="8" fill="none" stroke="#8a5208" strokeWidth="4" opacity=".5" />
          <path d="M182 10v100" stroke="#8a5208" strokeWidth="5" strokeDasharray="9 9" opacity=".7" />
          <text
            x="96"
            y="64"
            textAnchor="middle"
            fontFamily="inherit"
            fontSize="36"
            fontWeight="900"
            fontStyle="italic"
            fill="url(#sxInk)"
          >
            GOLDEN
          </text>
          <text
            x="96"
            y="96"
            textAnchor="middle"
            fontFamily="inherit"
            fontSize="19"
            fontWeight="900"
            letterSpacing="7"
            fill="url(#sxInk)"
          >
            TICKET
          </text>
          <path d="M216 38l7 15 16 2-12 11 3 16-14-8-14 8 3-16-12-11 16-2z" fill="url(#sxInk)" />
        </symbol>
        <symbol id="sxArrow" viewBox="0 0 24 24">
          <path
            d="M5 12h14M13 6l6 6-6 6"
            fill="none"
            stroke="currentColor"
            strokeWidth="2.8"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </symbol>
      </defs>
    </svg>
  );
}

function GiftSvg({ gid }: { gid: string }) {
  return (
    <svg className="sx-gift" viewBox="0 0 120 120" aria-hidden="true">
      <defs>
        <linearGradient id={`${gid}-box`} x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stopColor="#5fd0ff" />
          <stop offset=".55" stopColor="#2f6bff" />
          <stop offset="1" stopColor="#1a2f9e" />
        </linearGradient>
        <linearGradient id={`${gid}-lid`} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="#9fe6ff" />
          <stop offset="1" stopColor="#3f8dff" />
        </linearGradient>
        <radialGradient id={`${gid}-glow`}>
          <stop offset="0" stopColor="#ffd54a" stopOpacity=".55" />
          <stop offset="1" stopColor="#ffd54a" stopOpacity="0" />
        </radialGradient>
      </defs>
      <circle cx="60" cy="64" r="56" fill={`url(#${gid}-glow)`} />
      <path d="M22 56h76v48a6 6 0 0 1-6 6H28a6 6 0 0 1-6-6z" fill={`url(#${gid}-box)`} />
      <path d="M22 56h76v10H22z" fill="#0d2a8a" opacity=".35" />
      <rect x="16" y="42" width="88" height="18" rx="5" fill={`url(#${gid}-lid)`} />
      <path d="M16 47a5 5 0 0 1 5-5h78a5 5 0 0 1 5 5v2H16z" fill="#fff" opacity=".35" />
      <rect x="52" y="42" width="16" height="68" fill="url(#sxGold)" />
      <rect x="52" y="42" width="5" height="68" fill="#fff" opacity=".35" />
      <path d="M60 42c-6-14-26-22-30-12-3 8 12 13 30 12z" fill="url(#sxGold)" />
      <path d="M60 42c6-14 26-22 30-12 3 8-12 13-30 12z" fill="url(#sxGold)" />
      <path d="M60 42c-5-9-18-15-21-9" fill="none" stroke="#8a5208" strokeWidth="2" opacity=".5" />
      <path d="M60 42c5-9 18-15 21-9" fill="none" stroke="#8a5208" strokeWidth="2" opacity=".5" />
      <ellipse cx="60" cy="42" rx="7" ry="6" fill="#ffd54a" stroke="#b8730f" strokeWidth="1.5" />
      <path d="M30 64v34" stroke="#fff" strokeWidth="5" strokeLinecap="round" opacity=".45" />
      <path d="M98 20l2.5 5.5 5.5 2.5-5.5 2.5L98 36l-2.5-5.5L90 28l5.5-2.5z" fill="#fff" />
      <path d="M14 30l1.8 4 4 1.8-4 1.8-1.8 4-1.8-4-4-1.8 4-1.8z" fill="#fff" opacity=".85" />
    </svg>
  );
}

export default async function SorteosPage() {
  const db = getDb();
  const session = await getCustomerSession();
  const [giveaways, myEntries, recent] = await Promise.all([
    listOpenGiveaways(db),
    session ? listMyGiveawayEntries(db, session.playerProfileId) : Promise.resolve([]),
    listRecentCompletedGiveaways(db, 8),
  ]);

  const myEntryById = new Map(myEntries.map((e) => [e.giveawayId, e]));
  const isEmpty = giveaways.length === 0;

  return (
    <main className="page">
      <SiteHeader />
      <SorteosSvgDefs />

      <section className="lvl-sx" id="lvlSorteosPage">
        <header className="sx-hero">
          <div className="sx-stage" aria-hidden="true">
            <div className="sx-scene">
              <div className="sx-rays" />
              <div className="sx-halo" />
              <svg className="sx-orbit" viewBox="0 0 100 100">
                <circle
                  cx="50"
                  cy="50"
                  r="47"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth=".8"
                  strokeDasharray="2 4"
                />
                <circle
                  cx="50"
                  cy="50"
                  r="41"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1"
                  strokeDasharray="30 12 4 12"
                  opacity=".7"
                />
              </svg>
              <span className="sx-gem" style={gemStyle('12%', '62px', '44px', '-18deg', '-.4s', '1')}>
                <svg>
                  <use href="#sxGem" />
                </svg>
              </span>
              <span className="sx-gem" style={gemStyle('70%', '64px', '48px', '14deg', '-1.2s', '1')}>
                <svg>
                  <use href="#sxGem" />
                </svg>
              </span>
              <div className="sx-ticket">
                <svg viewBox="0 0 250 120">
                  <path
                    d="M14 0h222a14 14 0 0 0 14 14v30a16 16 0 0 0 0 32v30a14 14 0 0 0-14 14H14A14 14 0 0 0 0 106V76a16 16 0 0 0 0-32V14A14 14 0 0 0 14 0z"
                    fill="url(#sxGold)"
                  />
                  <path
                    d="M14 0h222a14 14 0 0 0 14 14v30a16 16 0 0 0 0 32v30a14 14 0 0 0-14 14H14A14 14 0 0 0 0 106V76a16 16 0 0 0 0-32V14A14 14 0 0 0 14 0z"
                    fill="url(#sxLines)"
                  />
                  <rect
                    x="10"
                    y="10"
                    width="230"
                    height="100"
                    rx="9"
                    fill="none"
                    stroke="#8a5208"
                    strokeWidth="1.6"
                    opacity=".5"
                  />
                  <path d="M182 8v104" stroke="#8a5208" strokeWidth="2" strokeDasharray="4 5" opacity=".7" />
                  <text
                    x="94"
                    y="44"
                    textAnchor="middle"
                    fontFamily="inherit"
                    fontSize="10.5"
                    fontWeight="800"
                    letterSpacing="4"
                    fill="url(#sxInk)"
                  >
                    LEVELUP
                  </text>
                  <text
                    x="94"
                    y="72"
                    textAnchor="middle"
                    fontFamily="inherit"
                    fontSize="26"
                    fontWeight="900"
                    fontStyle="italic"
                    fill="url(#sxInk)"
                  >
                    GOLDEN
                  </text>
                  <text
                    x="94"
                    y="94"
                    textAnchor="middle"
                    fontFamily="inherit"
                    fontSize="15"
                    fontWeight="900"
                    letterSpacing="6"
                    fill="url(#sxInk)"
                  >
                    TICKET
                  </text>
                  <g transform="translate(198 40) scale(.36)">
                    <use href="#sxGem" width="100" height="86" />
                  </g>
                  <text
                    x="216"
                    y="100"
                    textAnchor="middle"
                    fontFamily="inherit"
                    fontSize="7"
                    fontWeight="800"
                    letterSpacing="1.5"
                    fill="#8a5208"
                  >
                    SORTEO
                  </text>
                </svg>
                <span className="sx-shine" />
              </div>
              <span className="sx-gem" style={gemStyle('4%', '170px', '60px', '-12deg', '-.8s', '4')}>
                <svg>
                  <use href="#sxGem" />
                </svg>
              </span>
              <span className="sx-gem" style={gemStyle('22%', '200px', '38px', '20deg', '-2s', '4')}>
                <svg>
                  <use href="#sxGem" />
                </svg>
              </span>
              <span className="sx-gem" style={gemStyle('78%', '172px', '60px', '10deg', '-1.6s', '4')}>
                <svg>
                  <use href="#sxGem" />
                </svg>
              </span>
              <span className="sx-gem" style={gemStyle('64%', '206px', '34px', '-22deg', '-.2s', '4')}>
                <svg>
                  <use href="#sxGem" />
                </svg>
              </span>
              <span className="sx-gem" style={gemStyle('44%', '214px', '30px', '6deg', '-2.4s', '4')}>
                <svg>
                  <use href="#sxGem" />
                </svg>
              </span>
              <i className="sx-spark" style={sparkStyle('30%', '56px', '14px')} />
              <i className="sx-spark" style={sparkStyle('66%', '96px', '10px', '-.8s')} />
              <i className="sx-spark" style={sparkStyle('88%', '128px', '12px', '-1.1s')} />
              <i className="sx-spark" style={sparkStyle('52%', '30px', '8px', '-.4s')} />
            </div>
          </div>

          <div className="sx-hero__body">
            <span className="sx-pill">
              <i />
              SORTEOS
            </span>
            <h1>
              Gana premios con <span>tus Golden Tickets</span>
            </h1>
            <p className="sx-hero__sub">
              Ganas Golden Tickets <b>automáticamente con cada recarga</b>. Úsalos para participar aquí,{' '}
              <b>sin gastar dinero extra</b>.
            </p>
          </div>
        </header>

        <div className="sx-steps">
          <div className="sx-step sx-step--b">
            <b>1</b>
            <div className="sx-step__ico">
              <svg viewBox="0 0 100 86">
                <use href="#sxGem" />
              </svg>
            </div>
            <h4>Recarga</h4>
            <p>Compra diamantes con tu cuenta LevelUp</p>
          </div>
          <div className="sx-step sx-step--g">
            <b>2</b>
            <div className="sx-step__ico">
              <svg viewBox="0 0 250 120" style={{ width: 34 }}>
                <use href="#sxTicketMini" />
              </svg>
            </div>
            <h4>Gana tickets</h4>
            <p>Se suman solos a tu cuenta</p>
          </div>
          <div className="sx-step sx-step--g">
            <b>3</b>
            <div className="sx-step__ico">
              <svg
                viewBox="0 0 24 24"
                fill="none"
                stroke="#ffd54a"
                strokeWidth="2.2"
                strokeLinecap="round"
                strokeLinejoin="round"
              >
                <path d="M8 21h8M12 17v4M7 4h10v5a5 5 0 0 1-10 0z" />
                <path d="M17 5h3v2a3 3 0 0 1-3 3M7 5H4v2a3 3 0 0 0 3 3" />
              </svg>
            </div>
            <h4>Participa</h4>
            <p>Entra a los sorteos diarios y gana</p>
          </div>
        </div>

        <div className="sx-head">
          <h2>
            Sorteos abiertos{' '}
            {!isEmpty && (
              <span className="sx-live">
                <i />
                EN VIVO
              </span>
            )}
          </h2>
        </div>

        <div className={`sx-open${isEmpty ? ' is-empty' : ''}`} id="sxOpenList">
          {giveaways.map((g) => {
            const prize = parsePrize(g.prizeDescription);
            const mine = myEntryById.get(g.id);
            const closed = g.closesAt.getTime() <= Date.now();
            return (
              <article
                key={g.id}
                className={`sx-raffle${mine ? ' is-in' : ''}`}
                data-end={g.closesAt.toISOString()}
              >
                <div className="sx-raffle__in">
                  <div className="sx-raffle__top">
                    <div className="sx-prize" aria-hidden="true">
                      <GiftSvg gid={`gift-${g.id}`} />
                    </div>
                    <div className="sx-raffle__info">
                      <span className="sx-raffle__tag">{SCHEDULE_TAG[g.scheduleType]}</span>
                      <h3 className="sx-raffle__name">{g.title}</h3>
                      <div className="sx-raffle__amount">
                        <b>{prize.amount}</b>
                        {prize.unit ? <span>{prize.unit}</span> : null}
                      </div>
                    </div>
                  </div>

                  <SorteosCountdown endsAt={g.closesAt.toISOString()} />

                  <div className="sx-meta">
                    <div>
                      <svg viewBox="0 0 250 120" style={{ width: 32 }}>
                        <use href="#sxTicketMini" />
                      </svg>
                      <span>
                        <strong>
                          {g.entryCostTickets} ticket{g.entryCostTickets === 1 ? '' : 's'}
                        </strong>
                        <small>por entrada</small>
                      </span>
                    </div>
                    <div>
                      <svg
                        viewBox="0 0 24 24"
                        fill="none"
                        stroke="#4fd8e8"
                        strokeWidth="2.2"
                        strokeLinecap="round"
                      >
                        <circle cx="9" cy="8" r="3.5" />
                        <path d="M2.5 20c.8-3.5 3.3-5.5 6.5-5.5s5.7 2 6.5 5.5" />
                        <circle cx="17" cy="9" r="2.5" />
                        <path d="M17 14.5c2.3.3 3.9 2 4.5 5" />
                      </svg>
                      <span>
                        <strong>{g.totalEntrants}</strong>
                        <small>participantes</small>
                      </span>
                    </div>
                    <div className="is-win">
                      <svg
                        viewBox="0 0 24 24"
                        fill="none"
                        stroke="#ffd54a"
                        strokeWidth="2.2"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                      >
                        <path d="M8 21h8M12 17v4M7 4h10v5a5 5 0 0 1-10 0z" />
                        <path d="M17 5h3v2a3 3 0 0 1-3 3M7 5H4v2a3 3 0 0 0 3 3" />
                      </svg>
                      <span>
                        <strong>{g.winnerCount}</strong>
                        <small>{g.winnerCount === 1 ? 'ganador' : 'ganadores'}</small>
                      </span>
                    </div>
                  </div>

                  <div className="sx-raffle__foot">
                    {mine ? (
                      <span className="sx-mine">
                        <svg
                          width="14"
                          height="14"
                          viewBox="0 0 24 24"
                          fill="none"
                          stroke="currentColor"
                          strokeWidth="3"
                          strokeLinecap="round"
                          strokeLinejoin="round"
                        >
                          <path d="M20 6 9 17l-5-5" />
                        </svg>
                        Ya participas ×{mine.entryCount}
                      </span>
                    ) : null}
                    {closed ? (
                      <button className="sx-btn-gold" type="button" disabled>
                        Cerrado
                      </button>
                    ) : (
                      <Link className="sx-btn-gold" href={`/sorteos/${g.id}`}>
                        Participar{' '}
                        <svg width="15" height="15">
                          <use href="#sxArrow" />
                        </svg>
                      </Link>
                    )}
                  </div>
                </div>
              </article>
            );
          })}

          <div className="sx-empty">
            <div className="sx-empty__ico">
              <svg viewBox="0 0 250 120">
                <use href="#sxTicketMini" />
              </svg>
            </div>
            <h3>Todavía no hay sorteos abiertos</h3>
            <p>
              Sigue recargando y guarda tus Golden Tickets.
              <br />
              ¡El próximo sorteo llega pronto!
            </p>
          </div>
        </div>

        {recent.length > 0 && (
          <>
            <div className="sx-head">
              <h2>
                Últimos ganadores{' '}
                <svg
                  width="20"
                  height="20"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="#ffd54a"
                  strokeWidth="2.2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                >
                  <path d="M8 21h8M12 17v4M7 4h10v5a5 5 0 0 1-10 0z" />
                  <path d="M17 5h3v2a3 3 0 0 1-3 3M7 5H4v2a3 3 0 0 0 3 3" />
                </svg>
              </h2>
            </div>

            <div className="sx-winners">
              {recent.map((g) => {
                const prize = parsePrize(g.prizeDescription);
                const winner =
                  g.status === 'cancelled'
                    ? '—'
                    : maskWinner(g.winnerDisplayNames[0] ?? 'Jugador LevelUp');
                const badge =
                  g.status === 'delivered'
                    ? '✓ ENTREGADO'
                    : g.status === 'drawn'
                      ? '✓ SORTEADO'
                      : 'CANCELADO';
                return (
                  <article key={g.id} className="sx-win">
                    <span className="sx-win__gem">
                      <svg>
                        <use href="#sxGem" />
                      </svg>
                    </span>
                    <span className="sx-win__badge">{badge}</span>
                    <h3 className="sx-win__name">{g.title}</h3>
                    <div className="sx-win__amount">
                      {prize.amount}
                      <span>{(prize.unit || 'DIAMANTES').toUpperCase()}</span>
                    </div>
                    <div className="sx-win__who">
                      <svg
                        viewBox="0 0 24 24"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="2.2"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                      >
                        <path d="M12 15l-3.5 2 1-4-3-2.8 4-.3L12 6l1.5 3.9 4 .3-3 2.8 1 4z" />
                        <circle cx="12" cy="12" r="10" />
                      </svg>
                      <div>
                        <small>{g.winnerDisplayNames.length > 1 ? 'GANADORES' : 'GANADOR'}</small>
                        <strong>
                          {g.winnerDisplayNames.length > 1
                            ? g.winnerDisplayNames.map(maskWinner).join(', ')
                            : winner}
                        </strong>
                      </div>
                    </div>
                    <Link className="sx-win__link" href={`/sorteos/${g.id}`}>
                      Ver detalle{' '}
                      <svg width="14" height="14">
                        <use href="#sxArrow" />
                      </svg>
                    </Link>
                    <p className="sx-win__date">{formatWinDate(g.closesAt)}</p>
                  </article>
                );
              })}
            </div>
          </>
        )}

        <p className="sx-note">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4">
            <path d="M12 2 4 6v6c0 5 3.5 8.5 8 10 4.5-1.5 8-5 8-10V6z" />
            <path d="m9 12 2 2 4-4" />
          </svg>
          Los premios se entregan directo al ID de Free Fire del ganador.
        </p>
      </section>
    </main>
  );
}
