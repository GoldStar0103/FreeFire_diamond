import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { getGiveawayPublic, getMyEntry, getMyProfile, listGiveawayLeaderboard } from '@levelup/db';
import { getDb } from '../../../lib/server';
import { getCustomerSession } from '../../../lib/customer-session';
import { SiteHeader } from '../../site-header';
import { SorteosCountdown } from '../sorteos-countdown';
import { ParticiparSorteo } from './participar-sorteo';
import './sorteo-detail.css';

export const dynamic = 'force-dynamic';

export async function generateMetadata({ params }: { params: Promise<{ id: string }> }): Promise<Metadata> {
  const { id } = await params;
  const giveaway = await getGiveawayPublic(getDb(), id);
  return {
    title: giveaway?.title ?? 'Sorteo',
    alternates: { canonical: `/sorteos/${id}` },
  };
}

const SCHEDULE_TAG: Record<'daily' | 'weekly' | 'monthly' | 'flash', string> = {
  daily: 'SORTEO DIARIO',
  weekly: 'SORTEO SEMANAL',
  monthly: 'SORTEO MENSUAL',
  flash: 'SORTEO FLASH',
};

function parsePrize(desc: string): { amount: string; unit: string } {
  const m = desc.trim().match(/^(\d[\d.,]*)\s*(.*)$/i);
  if (!m) return { amount: desc, unit: '' };
  return { amount: m[1]!, unit: (m[2] || 'diamantes').trim() || 'diamantes' };
}

function maskFfId(id: string): string {
  const digits = id.replace(/\D/g, '');
  if (digits.length >= 7) return `${digits.slice(0, 4)}•••${digits.slice(-3)}`;
  return id;
}

function DetailSvgDefs() {
  return (
    <svg width={0} height={0} className="sd-defs" aria-hidden="true" style={{ position: 'absolute' }}>
      <defs>
        <linearGradient id="sdGemA" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="#e6fbff" />
          <stop offset="1" stopColor="#6fd8ff" />
        </linearGradient>
        <linearGradient id="sdGemB" x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stopColor="#5fd0ff" />
          <stop offset="1" stopColor="#1f5bff" />
        </linearGradient>
        <linearGradient id="sdGemC" x1="1" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="#2ea0ff" />
          <stop offset="1" stopColor="#0d2fae" />
        </linearGradient>
        <linearGradient id="sdGold" x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stopColor="#fff6c2" />
          <stop offset=".3" stopColor="#ffd54a" />
          <stop offset=".65" stopColor="#f0a21e" />
          <stop offset="1" stopColor="#ffd86b" />
        </linearGradient>
        <linearGradient id="sdInk" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="#8a5208" />
          <stop offset="1" stopColor="#5a3404" />
        </linearGradient>
        <symbol id="sdGem" viewBox="0 0 100 86">
          <path d="M22 2h56l20 26-48 56L2 28z" fill="url(#sdGemC)" />
          <path d="M22 2h56l20 26H2z" fill="url(#sdGemA)" />
          <path d="M22 2l12 26h32l12-26z" fill="#fff" opacity=".55" />
          <path d="M2 28h32l16 56z" fill="url(#sdGemB)" />
          <path d="M34 28h32L50 84z" fill="#3fb6ff" />
          <path d="M66 28h32L50 84z" fill="url(#sdGemC)" opacity=".9" />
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
        </symbol>
        <symbol id="sdTicket" viewBox="0 0 250 120">
          <path
            d="M14 0h222a14 14 0 0 0 14 14v30a16 16 0 0 0 0 32v30a14 14 0 0 0-14 14H14A14 14 0 0 0 0 106V76a16 16 0 0 0 0-32V14A14 14 0 0 0 14 0z"
            fill="url(#sdGold)"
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
            fill="url(#sdInk)"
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
            fill="url(#sdInk)"
          >
            TICKET
          </text>
          <path d="M216 38l7 15 16 2-12 11 3 16-14-8-14 8 3-16-12-11 16-2z" fill="url(#sdInk)" />
        </symbol>
        <symbol id="sdTrophy" viewBox="0 0 24 24">
          <g fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
            <path d="M8 21h8M12 17v4M7 4h10v5a5 5 0 0 1-10 0z" />
            <path d="M17 5h3v2a3 3 0 0 1-3 3M7 5H4v2a3 3 0 0 0 3 3" />
          </g>
        </symbol>
        <symbol id="sdUsers" viewBox="0 0 24 24">
          <g fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round">
            <circle cx="9" cy="8" r="3.5" />
            <path d="M2.5 20c.8-3.5 3.3-5.5 6.5-5.5s5.7 2 6.5 5.5" />
            <circle cx="17" cy="9" r="2.5" />
            <path d="M17 14.5c2.3.3 3.9 2 4.5 5" />
          </g>
        </symbol>
      </defs>
    </svg>
  );
}

/**
 * José detail page (`pagina-sorteo-detalle.html`) — open vs done via data-state.
 * Entry still goes through enterGiveawayAction (server validates tickets + FF ID).
 */
export default async function SorteoDetailPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const db = getDb();

  const [giveaway, session, leaderboard] = await Promise.all([
    getGiveawayPublic(db, id),
    getCustomerSession(),
    listGiveawayLeaderboard(db, id, 5),
  ]);
  if (!giveaway) notFound();

  const now = Date.now();
  const isOpenNow =
    giveaway.status === 'open' && now >= giveaway.opensAt.getTime() && now < giveaway.closesAt.getTime();
  const isDone =
    giveaway.status === 'drawn' ||
    giveaway.status === 'delivered' ||
    giveaway.status === 'cancelled' ||
    giveaway.status === 'closed_pending_draw';
  const uiState = isOpenNow ? 'open' : 'done';

  const [profile, myEntry] = await Promise.all([
    session ? getMyProfile(db, session.playerProfileId) : null,
    session ? getMyEntry(db, id, session.playerProfileId) : null,
  ]);

  const prize = parsePrize(giveaway.prizeDescription);
  const cupo = giveaway.maxParticipants;
  const occupiedPct =
    cupo != null && cupo > 0 ? Math.min(100, Math.round((giveaway.totalEntrants / cupo) * 100)) : null;
  const topEntries = leaderboard[0]?.entryCount ?? 1;

  return (
    <main className="page">
      <SiteHeader />
      <DetailSvgDefs />

      <section
        className="lvl-sd"
        id="lvlRaffleDetail"
        data-state={uiState}
        data-end={giveaway.closesAt.toISOString()}
        data-cost={String(giveaway.entryCostTickets)}
        data-tickets={session && profile ? String(profile.ticketBalance) : ''}
        data-max={giveaway.maxEntriesPerPlayer != null ? String(giveaway.maxEntriesPerPlayer) : undefined}
        data-my-entries={String(myEntry?.entryCount ?? 0)}
      >
        <div className="sd-head">
          <div className="sd-tags">
            <span className="sd-tag sd-tag--type">{SCHEDULE_TAG[giveaway.scheduleType]}</span>
            {isOpenNow ? (
              <span className="sd-tag sd-tag--live sd-open-only">
                <i />
                EN VIVO
              </span>
            ) : (
              <span className="sd-tag sd-tag--done sd-done-only">
                {giveaway.status === 'cancelled' ? 'CANCELADO' : 'FINALIZADO'}
              </span>
            )}
          </div>
          <h1 className="sd-title">{giveaway.title}</h1>
        </div>

        <header className="sd-hero">
          <div className="sd-info">
            <div className="sd-info__i sd-info__i--prize">
              <svg className="ico" viewBox="0 0 100 86">
                <use href="#sdGem" />
              </svg>
              <small>PREMIO</small>
              <strong>{prize.amount}</strong>
              <span>{prize.unit || 'diamantes'}</span>
            </div>
            <div className="sd-info__i sd-info__i--gold">
              <svg className="ico" style={{ color: '#ffd54a' }}>
                <use href="#sdTrophy" />
              </svg>
              <small>GANADORES</small>
              <strong>{giveaway.winnerCount}</strong>
              <span>{giveaway.winnerCount === 1 ? 'persona' : 'personas'}</span>
            </div>
            <div className="sd-info__i">
              <svg className="ico" style={{ color: '#4fd8e8' }}>
                <use href="#sdUsers" />
              </svg>
              <small>CUPO</small>
              <strong>{cupo ?? '∞'}</strong>
              <span>lugares</span>
            </div>
            <div className="sd-info__i">
              <svg className="ico" viewBox="0 0 250 120" style={{ width: 34 }}>
                <use href="#sdTicket" />
              </svg>
              <small>ENTRADA</small>
              <strong>{giveaway.entryCostTickets}</strong>
              <span>tickets</span>
            </div>
          </div>

          {cupo != null && (
            <div className="sd-prog">
              <div className="sd-prog__row">
                <span>Lugares ocupados</span>
                <b>
                  {giveaway.totalEntrants}
                  <span> / {cupo}</span>
                </b>
              </div>
              <div className="sd-bar">
                <i style={{ width: `${occupiedPct ?? 0}%` }} />
              </div>
            </div>
          )}

          {giveaway.maxEntriesPerPlayer != null && (
            <div className="sd-limit">
              <svg
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2.4"
                strokeLinecap="round"
                strokeLinejoin="round"
              >
                <circle cx="12" cy="8" r="4" />
                <path d="M4 21c1.5-4 4.5-6 8-6s6.5 2 8 6" />
              </svg>
              <span>Máximo por jugador</span>
              <b>
                <span>{giveaway.maxEntriesPerPlayer}</span> entradas
              </b>
            </div>
          )}

          {isOpenNow && <SorteosCountdown endsAt={giveaway.closesAt.toISOString()} variant="sd" />}
        </header>

        {giveaway.status === 'cancelled' && (
          <div className="sd-alert sd-alert--bad" style={{ marginBottom: 16 }}>
            Este sorteo se canceló{giveaway.cancelReason ? `: ${giveaway.cancelReason}` : ''}. Se devolvieron
            los tickets a quienes participaron.
          </div>
        )}

        {isDone && giveaway.winners.length > 0 && (
          <div className="sd-winners sd-done-only">
            <div className="sd-winners__in">
              <div className="sd-confetti" aria-hidden="true">
                <i style={{ ['--l' as string]: '6%', ['--c' as string]: '#ffd54a', ['--t' as string]: '4.2s' }} />
                <i
                  style={{
                    ['--l' as string]: '18%',
                    ['--c' as string]: '#4fd8e8',
                    ['--t' as string]: '3.6s',
                    ['--d' as string]: '-1s',
                  }}
                />
                <i
                  style={{
                    ['--l' as string]: '31%',
                    ['--c' as string]: '#ff6fcf',
                    ['--t' as string]: '4.8s',
                    ['--d' as string]: '-2s',
                  }}
                />
                <i
                  style={{
                    ['--l' as string]: '47%',
                    ['--c' as string]: '#fff3b0',
                    ['--t' as string]: '3.9s',
                    ['--d' as string]: '-.5s',
                  }}
                />
                <i
                  style={{
                    ['--l' as string]: '60%',
                    ['--c' as string]: '#b08cff',
                    ['--t' as string]: '4.4s',
                    ['--d' as string]: '-1.6s',
                  }}
                />
                <i
                  style={{
                    ['--l' as string]: '74%',
                    ['--c' as string]: '#ffd54a',
                    ['--t' as string]: '3.7s',
                    ['--d' as string]: '-2.6s',
                  }}
                />
                <i
                  style={{
                    ['--l' as string]: '87%',
                    ['--c' as string]: '#4fd8e8',
                    ['--t' as string]: '4.6s',
                    ['--d' as string]: '-.9s',
                  }}
                />
                <i
                  style={{
                    ['--l' as string]: '95%',
                    ['--c' as string]: '#ff6fcf',
                    ['--t' as string]: '4s',
                    ['--d' as string]: '-3s',
                  }}
                />
              </div>
              <h2>
                <svg width="22" height="22" style={{ color: '#ffd54a' }}>
                  <use href="#sdTrophy" />
                </svg>
                ¡Tenemos ganadores!
              </h2>
              <p>Premio entregado directo a su ID de Free Fire.</p>
              <div className="sd-wlist">
                {giveaway.winners.map((w) => (
                  <div key={`${w.position}-${w.freeFireId}`} className="sd-w">
                    <span className="sd-medal">{w.position}</span>
                    <div>
                      <strong>{w.displayName}</strong>
                      <small>ID {maskFfId(w.freeFireId)}</small>
                    </div>
                    <em>
                      {w.deliveryStatus === 'delivered'
                        ? '✓ ENTREGADO'
                        : w.deliveryStatus === 'failed'
                          ? 'FALLÓ'
                          : 'EN CAMINO'}
                    </em>
                  </div>
                ))}
              </div>
            </div>
          </div>
        )}

        {isOpenNow && (
          <ParticiparSorteo
            giveawayId={giveaway.id}
            entryCostTickets={giveaway.entryCostTickets}
            ticketBalance={profile?.ticketBalance ?? 0}
            myEntryCount={myEntry?.entryCount ?? 0}
            maxEntriesPerPlayer={giveaway.maxEntriesPerPlayer}
            myFreeFireId={myEntry?.freeFireId ?? null}
            myFreeFireNickname={myEntry?.freeFireNickname ?? null}
            isGuest={!session}
          />
        )}

        {leaderboard.length > 0 && (
          <div className="sd-board">
            <div className="sd-board__head">
              <h2>
                <svg width="20" height="20" style={{ color: '#ffd54a' }}>
                  <use href="#sdTrophy" />
                </svg>
                <span className="sd-title-board">{isOpenNow ? 'Top de entradas' : 'Participantes'}</span>
              </h2>
              <small>Top {leaderboard.length}</small>
            </div>
            <p>Jugadores con más entradas en este sorteo</p>
            <ol className="sd-rows">
              {leaderboard.map((row, i) => {
                const pct = Math.round((row.entryCount / topEntries) * 100);
                const isMe = session != null && row.playerProfileId === session.playerProfileId;
                return (
                  <li key={row.playerProfileId} className={`sd-row${isMe ? ' is-me' : ''}`}>
                    <span className="sd-row__pos">{i + 1}</span>
                    <div className="sd-row__who">
                      <strong>{row.displayName}</strong>
                      <div className="sd-bar">
                        <i style={{ width: `${pct}%` }} />
                      </div>
                    </div>
                    <span className="sd-row__n">
                      {row.entryCount}
                      <small>entradas</small>
                    </span>
                  </li>
                );
              })}
            </ol>
          </div>
        )}

        <p className="sd-note">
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
