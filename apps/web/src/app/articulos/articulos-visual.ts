/**
 * Maps RocketPass storefront rows onto Jose's neon Artículos card themes
 * (pagina-articulos.html). Unknown SKUs get a safe default by kind.
 */

export type ArticuloTheme = 't-gold' | 't-pink' | 't-violet' | 't-cyan' | 't-blue';
export type ArticuloCat = 'articulo' | 'membresia';
export type ArticuloArt =
  | { type: 'image'; src: string; alt: string; rotate?: boolean }
  | { type: 'mcard'; label: string; days: string };

export type ArticuloVisual = {
  theme: ArticuloTheme;
  tag: string;
  cat: ArticuloCat;
  art: ArticuloArt;
};

const ART = {
  pase: '/design/articulos/pase-booyah.webp',
  fragmento: '/design/articulos/fragmento.webp',
  caja: '/design/articulos/caja.webp',
} as const;

function needle(sku: string, name: string): string {
  return `${sku} ${name}`.toLowerCase();
}

export function articuloVisual(sku: string, displayName: string, kind: 'gift' | 'membership'): ArticuloVisual {
  const n = needle(sku, displayName);

  if (/booyah|pase/.test(n) && !/token|crate|caja|fragmento|evo/.test(n.replace('pase', ''))) {
    return {
      theme: 't-gold',
      tag: 'Pase',
      cat: 'articulo',
      art: { type: 'image', src: ART.pase, alt: displayName, rotate: true },
    };
  }
  if (/mensual|monthly/.test(n)) {
    return {
      theme: 't-pink',
      tag: 'Mejor valor',
      cat: 'membresia',
      art: { type: 'mcard', label: 'MENSUAL', days: '30 DÍAS' },
    };
  }
  if (/semanal|weekly/.test(n) && !/mensual/.test(n)) {
    return {
      theme: 't-violet',
      tag: 'Membresía',
      cat: 'membresia',
      art: { type: 'mcard', label: 'SEMANAL', days: '7 DÍAS' },
    };
  }
  if (/crate|caja|universal/.test(n)) {
    return {
      theme: 't-blue',
      tag: 'Caja',
      cat: 'articulo',
      art: { type: 'image', src: ART.caja, alt: displayName },
    };
  }
  if (/token|fragmento|evo/.test(n)) {
    return {
      theme: 't-cyan',
      tag: 'Fragmento',
      cat: 'articulo',
      art: { type: 'image', src: ART.fragmento, alt: displayName },
    };
  }

  if (kind === 'membership') {
    return {
      theme: 't-violet',
      tag: 'Membresía',
      cat: 'membresia',
      art: { type: 'mcard', label: 'MEMBRESÍA', days: '' },
    };
  }

  return {
    theme: 't-cyan',
    tag: 'Artículo',
    cat: 'articulo',
    art: { type: 'image', src: ART.fragmento, alt: displayName },
  };
}

const REGION_SHORT: Record<string, string> = { SAC: 'SUR', US: 'US' };
const REGION_ORDER = ['SAC', 'US'];

export function regionChips(stockByRegion: Record<string, number>): { code: string; qty: number }[] {
  const keys = Object.keys(stockByRegion);
  if (keys.length === 0) return [];
  return [...keys]
    .sort((a, b) => REGION_ORDER.indexOf(a) - REGION_ORDER.indexOf(b))
    .map((r) => ({ code: REGION_SHORT[r] ?? r, qty: stockByRegion[r]! }));
}

export function isSoldOut(stockByRegion: Record<string, number>, kind: 'gift' | 'membership'): boolean {
  if (kind === 'membership') return false;
  const vals = Object.values(stockByRegion);
  return vals.length > 0 && vals.every((n) => n === 0);
}

export function formatMxnPrice(cents: number): string {
  const pesos = Math.round(cents / 100);
  return pesos.toLocaleString('es-MX');
}

export function formatStockQty(n: number): string {
  return n.toLocaleString('es-MX');
}
