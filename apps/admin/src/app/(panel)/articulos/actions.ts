'use server';

import { revalidatePath } from 'next/cache';
import { redirect } from 'next/navigation';
import { DrizzleItemCatalogAdminStore } from '@levelup/db';
import { getDb } from '../../../lib/db';
import { requireSession } from '../../../lib/session';

/** A server action is a public endpoint; the panel layout's gate does not cover it. */
export async function toggleItemActive(formData: FormData): Promise<void> {
  const session = await requireSession();
  const sku = String(formData.get('sku') ?? '');
  const active = formData.get('active') === 'true';

  await new DrizzleItemCatalogAdminStore(getDb()).setItemActive(sku, active, session.adminUserId);

  revalidatePath('/articulos');
}

export async function renameItem(formData: FormData): Promise<void> {
  const session = await requireSession();
  const sku = String(formData.get('sku') ?? '');
  const displayName = String(formData.get('displayName') ?? '').trim();
  if (!displayName) return;

  await new DrizzleItemCatalogAdminStore(getDb()).setItemDisplayName(sku, displayName, session.adminUserId);

  revalidatePath('/articulos');
}

export async function setItemPrice(formData: FormData): Promise<void> {
  const session = await requireSession();
  const sku = String(formData.get('sku') ?? '');
  const priceMxn = Number(String(formData.get('priceMxn') ?? '').trim().replace(',', '.'));
  if (!Number.isFinite(priceMxn) || priceMxn <= 0) return;

  await new DrizzleItemCatalogAdminStore(getDb()).setItemPriceMxnCents(
    sku,
    Math.round(priceMxn * 100),
    session.adminUserId,
  );

  revalidatePath('/articulos');
}

/** Minimum order quantity — Jose's own ask 2026-11-27. 1 means no minimum. */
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
