'use client';

import { useState, type ReactNode } from 'react';

type Filter = 'all' | 'membresia' | 'articulo';

export function ArticulosFilters({
  total,
  memberships,
  articulos,
  children,
}: {
  total: number;
  memberships: number;
  articulos: number;
  children: ReactNode;
}) {
  const [filter, setFilter] = useState<Filter>('all');

  return (
    <>
      <nav className="lvl-filters" aria-label="Filtrar artículos">
        <button
          type="button"
          className={`lvl-chip${filter === 'all' ? ' is-active' : ''}`}
          onClick={() => setFilter('all')}
        >
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" aria-hidden="true">
            <rect x="3" y="3" width="7" height="7" rx="1.5" />
            <rect x="14" y="3" width="7" height="7" rx="1.5" />
            <rect x="3" y="14" width="7" height="7" rx="1.5" />
            <rect x="14" y="14" width="7" height="7" rx="1.5" />
          </svg>
          Todos
          <b>{total}</b>
        </button>
        <button
          type="button"
          className={`lvl-chip${filter === 'membresia' ? ' is-active' : ''}`}
          onClick={() => setFilter('membresia')}
        >
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" aria-hidden="true">
            <rect x="2" y="5" width="20" height="14" rx="2.5" />
            <path d="M2 10h20" />
          </svg>
          Membresías
          <b>{memberships}</b>
        </button>
        <button
          type="button"
          className={`lvl-chip${filter === 'articulo' ? ' is-active' : ''}`}
          onClick={() => setFilter('articulo')}
        >
          <svg
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2.4"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <path d="M12 2 21 7v10l-9 5-9-5V7z" />
            <path d="M3 7l9 5 9-5M12 12v10" />
          </svg>
          Artículos
          <b>{articulos}</b>
        </button>
      </nav>

      <div className="lvl-grid" data-filter={filter}>
        {children}
      </div>
    </>
  );
}
