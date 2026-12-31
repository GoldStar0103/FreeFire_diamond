'use server';

import { revalidatePath } from 'next/cache';
import { redirect } from 'next/navigation';
import { DrizzleItemCatalogAdminStore } from '@levelup/db';
import { getDb } from '../../../lib/db';
import { requireSession } from '../../../lib/session';

/** A server action is a public endpoint; the panel layout's gate does not cover it. */
export async function toggleItemActive(formData: FormData): Promise<void> {
  const session = await requireSession();
  const canonicalKey = String(formData.get('canonicalKey') ?? '');
  const active = formData.get('active') === 'true';

  await new DrizzleItemCatalogAdminStore(getDb()).setCanonicalActive(canonicalKey, active, session.adminUserId);

  revalidatePath('/articulos');
}

export async function renameItem(formData: FormData): Promise<void> {
  const session = await requireSession();
  const canonicalKey = String(formData.get('canonicalKey') ?? '');
  const displayName = String(formData.get('displayName') ?? '').trim();
  if (!displayName) return;

  await new DrizzleItemCatalogAdminStore(getDb()).setCanonicalDisplayName(canonicalKey, displayName, session.adminUserId);

  revalidatePath('/articulos');
}

export async function setItemPrice(formData: FormData): Promise<void> {
  const session = await requireSession();
  const canonicalKey = String(formData.get('canonicalKey') ?? '');
  const priceMxn = Number(String(formData.get('priceMxn') ?? '').trim().replace(',', '.'));
  if (!Number.isFinite(priceMxn) || priceMxn <= 0) return;

  await new DrizzleItemCatalogAdminStore(getDb()).setCanonicalPriceMxnCents(
    canonicalKey,
    Math.round(priceMxn * 100),
    session.adminUserId,
  );

  revalidatePath('/articulos');
}

/**
 * The manual vendor-failover toggle Jose asked for 2026-12-31 — picks which
 * synced vendor source actually fulfills a purchase of this canonical item.
 */
export async function setActiveVendor(formData: FormData): Promise<void> {
  const session = await requireSession();
  const canonicalKey = String(formData.get('canonicalKey') ?? '');
  const vendor = String(formData.get('vendor') ?? '');
  if (vendor !== 'rocketpass' && vendor !== 'sixoff') return;

  await new DrizzleItemCatalogAdminStore(getDb()).setActiveVendor(canonicalKey, vendor, session.adminUserId);

  revalidatePath('/articulos');
}

/** Minimum order quantity — Jose's own ask 2026-11-27. 1 means no minimum. Keyed by the vendor source's own sku, not the canonical item — see schema's doc comment on why. */
export async function setItemMinQuantity(formData: FormData): Promise<void> {
  const session = await requireSession();
  const sku = String(formData.get('sku') ?? '');
  const minQuantity = Math.trunc(Number(formData.get('minQuantity') ?? ''));
  if (!Number.isFinite(minQuantity) || minQuantity < 1) return;

  const result = await new DrizzleItemCatalogAdminStore(getDb()).setItemMinQuantity(
    sku,
    minQuantity,
    session.adminUserId,
  );

  revalidatePath('/articulos');

  if (!result.ok && result.reason === 'EXCEEDS_MAX_QUANTITY') {
    redirect(`/articulos?motivo=min_excede_max&sku=${encodeURIComponent(sku)}&max=${result.maxQuantity}`);
  }
}
