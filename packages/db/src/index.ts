import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import * as schema from './schema.js';

export * from './schema.js';
export * from './adapters/advisory-lock.js';
export * from './adapters/fulfillment-store.js';
export * from './adapters/mapping.js';

/**
 * Provider calls are serialised to one in flight globally (the wallet-delta
 * reconciliation depends on it), so the pool stays small. Raising `max` does
 * not raise fulfilment throughput.
 *
 * The pool does need headroom beyond the worker itself: `PostgresAdvisoryLock`
 * reserves a connection for the whole duration of a combo, so a `max` of 1
 * would deadlock the moment the engine tried to read anything while holding it.
 */
export function createDb(connectionString: string, options?: { max?: number }) {
  // postgres.js already returns NUMERIC as a string rather than coercing it to
  // a float, which is exactly what money needs â€” no custom type override.
  const client = postgres(connectionString, { max: options?.max ?? 10 });
  return { db: drizzle(client, { schema }), client };
}

export type Database = ReturnType<typeof createDb>['db'];
export * from './adapters/recovery-store.js';
export * from './adapters/order-queue.js';
export * from './adapters/ordering-store.js';
export * from './adapters/payment-store.js';
export * from './adapters/catalog-sync-store.js';
export * from './adapters/admin-queries.js';
export * from './adapters/storefront-queries.js';
export * from './adapters/catalog-admin-store.js';
export * from './adapters/testimonials.js';
export * from './adapters/payment-settings.js';
export * from './adapters/emergency-mode.js';
export * from './adapters/provider-routing.js';
export * from './adapters/gateway-payments.js';
export * from './adapters/conversion-store.js';
export * from './adapters/review-store.js';
export * from './adapters/mexico-city-time.js';
export * from './adapters/accounting-queries.js';
export * from './adapters/fx-rate-locks.js';
export * from './adapters/level-pass-settings.js';
export * from './adapters/level-pass-store.js';
export * from './adapters/expiry-reminder-store.js';
export * from './adapters/rocketpass-catalog-store.js';
export * from './adapters/sixoff-catalog-store.js';
export * from './adapters/item-fulfillment-store.js';
export * from './adapters/item-fulfillment-sixoff-store.js';
export * from './adapters/item-ordering-store.js';
export * from './adapters/item-catalog-queries.js';
export * from './adapters/item-catalog-admin-store.js';
export * from './adapters/season-store.js';
export * from './adapters/customer-auth-store.js';
export * from './adapters/season-admin-queries.js';
export * from './adapters/season-funnel-queries.js';
export * from './adapters/order-reversal-store.js';
export * from './adapters/customer-admin-queries.js';
export * from './adapters/lp-override-store.js';
export * from './adapters/manual-ledger-store.js';
export * from './adapters/badge-admin-store.js';
export * from './adapters/vault-admin-store.js';
export * from './adapters/customer-profile-store.js';
export * from './adapters/notifications-store.js';
export * from './adapters/giveaway-admin-store.js';
export * from './adapters/giveaway-entry-store.js';
export * from './adapters/giveaway-queries.js';
