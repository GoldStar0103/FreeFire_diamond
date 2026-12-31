import type { Metadata } from 'next';
import Link from 'next/link';
import { listStorefrontItems } from '@levelup/db';
import { getDb } from '../../lib/server';
import { SiteHeader } from '../site-header';
import { ArticulosFilters } from './articulos-filters';
import {
  articuloVisual,
  formatMxnPrice,
  formatStockQty,
  isSoldOut,
  regionChips,
} from './articulos-visual';

export const metadata: Metadata = {
  title: 'Artículos',
  description: 'Cajas, fragmentos y membresías de Free Fire, con stock limitado.',
  alternates: { canonical: '/articulos' },
};

export const dynamic = 'force-dynamic';

export default async function ArticulosPage() {
  const items = await listStorefrontItems(getDb());
  const memberships = items.filter((i) => i.kind === 'membership').length;
  const articulos = items.filter((i) => i.kind === 'gift').length;

  return (
    <main className="page pr art-shop">
      <SiteHeader />

      <svg width="0" height="0" className="lvl-shop-defs" aria-hidden="true">
        <defs>
          <pattern
            id="lvlHex"
            width="28"
            height="48.5"
            patternUnits="userSpaceOnUse"
            patternTransform="scale(.8)"
          >
            <path
              d="M14 0l14 8.1v16.2L14 32.4 0 24.3V8.1zM14 32.4v16.1M0 48.5"
              fill="none"
              stroke="currentColor"
              strokeWidth="1"
            />
          </pattern>
          <linearGradient id="lvlGem" x1="0" y1="0" x2="1" y2="1">
            <stop offset="0" stopColor="#e6fbff" />
            <stop offset=".45" stopColor="#6fdcff" />
            <stop offset="1" stopColor="#2a7dff" />
          </linearGradient>
          <symbol id="lvlDiamond" viewBox="0 0 64 52">
            <path d="M14 2h36l12 15-30 33L2 17z" fill="url(#lvlGem)" />
            <path
              d="M2 17h60M14 2l7 15 11 33 11-33 7-15M21 17l11-15 11 15"
              fill="none"
              stroke="#fff"
              strokeWidth="1.6"
              opacity=".85"
            />
          </symbol>
          <symbol id="lvlRing" viewBox="0 0 100 100">
            <circle
              cx="50"
              cy="50"
              r="46"
              fill="none"
              stroke="currentColor"
              strokeWidth="1"
              strokeDasharray="3 6"
            />
            <circle
              cx="50"
              cy="50"
              r="38"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.5"
              strokeDasharray="40 20 8 20"
            />
          </symbol>
          <symbol id="lvlInfo" viewBox="0 0 24 24">
            <circle cx="12" cy="12" r="10" fill="none" stroke="currentColor" strokeWidth="2" />
            <path
              d="M12 11v6M12 7.5v.5"
              stroke="currentColor"
              strokeWidth="2.4"
              strokeLinecap="round"
            />
          </symbol>
          <symbol id="lvlArrow" viewBox="0 0 24 24">
            <path
              d="M5 12h14M13 6l6 6-6 6"
              fill="none"
              stroke="currentColor"
              strokeWidth="2.6"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </symbol>
        </defs>
      </svg>

      <section className="lvl-shop">
        <header className="lvl-hero">
          <svg className="lvl-hero__bg" style={{ color: '#4fd8e8', opacity: 0.18 }} width="100%" height="100%">
            <rect width="100%" height="100%" fill="url(#lvlHex)" />
          </svg>
          <span className="lvl-hero__pill">
            <i aria-hidden="true" />
            ARTÍCULOS
          </span>
          <h1>
            Cajas, fragmentos <span>y membresías</span>
          </h1>
          <p>Stock limitado, vendido tal cual lo reporta el proveedor. Vuelve seguido.</p>
          <div className="lvl-hero__art" aria-hidden="true">
            <img className="a1" src="/design/articulos/pase-booyah.webp" alt="" />
            <img className="a2" src="/design/articulos/fragmento.webp" alt="" />
            <img className="a3" src="/design/articulos/caja.webp" alt="" />
          </div>
          <div className="lvl-hero__perks">
            <div className="lvl-perk" style={{ ['--c' as string]: '#4fd8e8' }}>
              <svg
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2.4"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
              >
                <path d="M13 2 4 14h7l-1 8 9-12h-7z" />
              </svg>
              Directo a tu ID
            </div>
            <div className="lvl-perk" style={{ ['--c' as string]: '#b08cff' }}>
              <svg
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2.4"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
              >
                <path d="M12 2 4 6v6c0 5 3.5 8.5 8 10 4.5-1.5 8-5 8-10V6z" />
                <path d="m9 12 2 2 4-4" />
              </svg>
              Compra segura
            </div>
            <div className="lvl-perk" style={{ ['--c' as string]: '#ffcf4a' }}>
              <svg
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2.4"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
              >
                <circle cx="12" cy="13" r="8" />
                <path d="M12 9v4l2.5 2M9 2h6" />
              </svg>
              Stock limitado
            </div>
          </div>
        </header>

        {items.length === 0 ? (
          <div className="card empty">Estamos preparando el catálogo de artículos. Vuelve pronto.</div>
        ) : (
          <ArticulosFilters total={items.length} memberships={memberships} articulos={articulos}>
            {items.map((item) => {
              const visual = articuloVisual(item.canonicalKey, item.displayName, item.kind);
              const soldOut = isSoldOut(item.stockByRegion, item.kind);
              const regions = regionChips(item.stockByRegion);
              const className = `lvl-p ${visual.theme}${soldOut ? ' is-out' : ''}`;

              return (
                <article key={item.canonicalKey} className={className} data-cat={visual.cat}>
                  <div className="lvl-p__in">
                    <div className="lvl-p__media">
                      <svg className="lvl-p__hex" aria-hidden="true">
                        <rect width="100%" height="100%" fill="url(#lvlHex)" />
                      </svg>
                      <svg className="lvl-p__ring" aria-hidden="true">
                        <use href="#lvlRing" />
                      </svg>
                      <i className="lvl-p__corner tl" aria-hidden="true" />
                      <i className="lvl-p__corner br" aria-hidden="true" />
                      <span className="lvl-p__tag">{visual.tag}</span>
                      {visual.art.type === 'image' ? (
                        // eslint-disable-next-line @next/next/no-img-element
                        <img
                          src={visual.art.src}
                          alt={visual.art.alt}
                          loading="lazy"
                          style={visual.art.rotate ? { rotate: '-6deg' } : undefined}
                        />
                      ) : (
                        <div className="lvl-mcard">
                          <small>MEMBRESÍA</small>
                          <strong>{visual.art.label}</strong>
                          {visual.art.days ? <em>{visual.art.days}</em> : null}
                          <svg aria-hidden="true">
                            <use href="#lvlDiamond" />
                          </svg>
                        </div>
                      )}
                      <span className="lvl-p__seal">AGOTADO</span>
                    </div>
                    <div className="lvl-p__body">
                      <h3 className="lvl-p__name">{item.displayName}</h3>
                      <div className="lvl-p__regions">
                        {item.kind === 'membership' || regions.length === 0 ? (
                          <span className="lvl-rg is-any">
                            <i aria-hidden="true" />
                            Disponible
                          </span>
                        ) : (
                          regions.map((r) => (
                            <span
                              key={r.code}
                              className={`lvl-rg${r.qty === 0 ? ' is-zero' : ''}`}
                              data-region={r.code}
                              data-stock={r.qty}
                            >
                              <i aria-hidden="true" />
                              {r.code}
                              <b>{formatStockQty(r.qty)}</b>
                            </span>
                          ))
                        )}
                      </div>
                      <div className="lvl-p__row">
                        <div className="lvl-p__price">
                          ${formatMxnPrice(item.salePriceMxnCents)}
                          <small>MXN</small>
                        </div>
                      </div>
                      {soldOut ? (
                        <button type="button" className="lvl-p__btn" disabled>
                          Agotado
                        </button>
                      ) : (
                        <Link className="lvl-p__btn" href={`/comprar-articulo/${item.canonicalKey}`}>
                          Comprar{' '}
                          <svg width="14" height="14" aria-hidden="true">
                            <use href="#lvlArrow" />
                          </svg>
                        </Link>
                      )}
                    </div>
                  </div>
                </article>
              );
            })}
          </ArticulosFilters>
        )}

        <p className="lvl-shop__note">
          <svg width="14" height="14" aria-hidden="true">
            <use href="#lvlInfo" />
          </svg>
          El stock se actualiza según el proveedor. Si algo aparece agotado, vuelve más tarde.
        </p>
      </section>
    </main>
  );
}
