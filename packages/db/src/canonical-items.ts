/**
 * LevelUp's own fixed list of the 6 real-world items the item shop sells —
 * added 2026-12-31 per Jose's clarification that SixoFF is a *backup
 * fulfillment source* for these same 6 products, not a second catalog.
 * Both vendors' catalog syncs (`sixoff-catalog-store.ts`,
 * `rocketpass-catalog-store.ts`) resolve a synced SKU to its canonical
 * `catalog_items` row through this list — a SKU that isn't one of the 6
 * known ones (on either side) is a sync bug or a vendor catalog change,
 * not something to silently invent a new canonical item for.
 */

export interface CanonicalItemMapping {
  canonicalKey: string;
  /** Jose's own marketing name — used only to seed `catalog_items.display_name` the first time this canonical item is created; never overwritten by a sync afterwards. */
  displayName: string;
  kind: 'gift' | 'membership';
  rocketpassSku: string;
  sixoffSku: string;
}

export const CANONICAL_ITEMS: readonly CanonicalItemMapping[] = [
  { canonicalKey: 'pase_booyah', displayName: 'Pase Booyah!', kind: 'gift', rocketpassSku: 'pass', sixoffSku: '76828' },
  {
    canonicalKey: 'evo_crate',
    displayName: 'Caja de Fragmentos Universales',
    kind: 'gift',
    rocketpassSku: 'crate',
    sixoffSku: '8816',
  },
  {
    canonicalKey: 'evo_token',
    displayName: 'Fragmento Universal',
    kind: 'gift',
    rocketpassSku: 'token',
    sixoffSku: '17729',
  },
  {
    canonicalKey: 'weekly_basic',
    displayName: 'Tarjeta Semanal Básica',
    kind: 'membership',
    rocketpassSku: 'weekly_basic',
    sixoffSku: '4065',
  },
  { canonicalKey: 'weekly', displayName: 'Tarjeta Semanal', kind: 'membership', rocketpassSku: 'weekly', sixoffSku: '8509' },
  { canonicalKey: 'monthly', displayName: 'Tarjeta Mensual', kind: 'membership', rocketpassSku: 'monthly', sixoffSku: '3752' },
];

export function findCanonicalMapping(vendor: 'rocketpass' | 'sixoff', sku: string): CanonicalItemMapping | undefined {
  return CANONICAL_ITEMS.find((m) => (vendor === 'rocketpass' ? m.rocketpassSku : m.sixoffSku) === sku);
}
