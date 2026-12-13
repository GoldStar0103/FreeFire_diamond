/**
 * Auto-resume orders the balance pre-check paused.
 *
 * `fulfillOrder`'s pre-flight balance check (its own doc comment, `fulfillment.ts`)
 * parks an order in `needs_review` the moment a provider's wallet can't cover
 * it yet, on purpose — it would rather stop than start an order it cannot
 * finish. Nothing before this ever un-paused that order once the wallet was
 * topped up again: an admin had to click "Resume" on every single one by
 * hand. Confirmed in production (2026-12-12): hundreds of individual manual
 * resumes in a single day, every one of them an order whose items were still
 * `queued` with zero attempts.
 *
 * That `queued`+zero-attempts fingerprint is also the proof this sweep is
 * safe to automate: it is the ONLY way `needs_review` is reached with every
 * item on the order completely untouched. Every other path into
 * `needs_review` (an `unknown` wallet-delta outcome, a permanent provider
 * failure, exhausted retries, a deactivated product) always leaves at least
 * one item in some other state — so this module can never wrongly resume an
 * order a human genuinely needs to look at.
 *
 * This is the automatic counterpart to that manual click: once a provider's
 * wallet can cover an order again, resume it — the exact same transition
 * (`needs_review -> payment_confirmed`) the admin's "Resume" button already
 * performs — so the regular claim query picks it back up on its own.
 */

import type { ProviderName, TopupProvider, UsdTenK } from '@levelup/provider';
import type { Alerter } from './ports.js';

export interface BalanceHeldOrder {
  id: string;
  orderNumber: string;
  /**
   * Total remaining cost per provider this order still needs to spend.
   * Almost always one entry — see `fulfillOrder`'s own note on the rare
   * mixed-provider case (a failover repoint landing mid-order).
   */
  costByProvider: Partial<Record<ProviderName, UsdTenK>>;
}

export interface BalanceRecoveryStore {
  /** Orders in `needs_review` whose every item is still `queued` with 0 attempts, oldest first. */
  listBalanceHeldOrders(): Promise<BalanceHeldOrder[]>;
  /**
   * `needs_review -> payment_confirmed`, compare-and-set.
   * Returns `false` if the order had already moved (an admin resumed it by
   * hand in the meantime) — not an error, just nothing left to do here.
   */
  resumeBalanceHeldOrder(orderId: string): Promise<boolean>;
}

export interface BalanceRecoveryDeps {
  store: BalanceRecoveryStore;
  providers: Record<ProviderName, TopupProvider>;
  alerter: Alerter;
  /** Same floor `fulfillOrder` reserves, so a resumed order doesn't immediately re-hit the same wall. */
  reserveFloorUsd?: UsdTenK;
}

export interface BalanceRecoveryResult {
  resumed: number;
  /** Held orders left exactly where they were — the provider still can't cover them. */
  stillHeld: number;
}

export async function recoverBalanceHeldOrders(deps: BalanceRecoveryDeps): Promise<BalanceRecoveryResult> {
  const { store, providers, alerter } = deps;
  const reserveFloorUsd = deps.reserveFloorUsd ?? (0 as UsdTenK);

  const held = await store.listBalanceHeldOrders();
  if (held.length === 0) return { resumed: 0, stillHeld: 0 };

  // One balance read per provider, then spent down in memory as orders are
  // provisionally approved below — oldest order first (the store's own
  // ordering), so if the wallet can only cover some of the backlog, the
  // longest-held orders are the ones that get resumed, not an arbitrary
  // subset. `fulfillOrder` re-checks the real balance itself right before it
  // actually sends anything, so this is a courtesy ordering, not the last
  // word — an order resumed here that the wallet can no longer afford by the
  // time the worker claims it simply halts back into `needs_review` again,
  // exactly as if it had never been resumed.
  const remaining = new Map<ProviderName, UsdTenK>();
  const balanceErrors = new Set<ProviderName>();

  let resumed = 0;
  let stillHeld = 0;

  for (const order of held) {
    const providersNeeded = Object.keys(order.costByProvider) as ProviderName[];

    let coversAll = true;
    for (const providerName of providersNeeded) {
      if (balanceErrors.has(providerName)) {
        coversAll = false;
        continue;
      }

      let balance = remaining.get(providerName);
      if (balance === undefined) {
        try {
          balance = await providers[providerName].getBalance();
        } catch (err) {
          balanceErrors.add(providerName);
          await alerter.send('warn', 'Could not check provider balance for held-order recovery', {
            provider: providerName,
            error: String(err),
          });
          coversAll = false;
          continue;
        }
        remaining.set(providerName, balance);
      }

      const cost = order.costByProvider[providerName] ?? (0 as UsdTenK);
      if (balance - reserveFloorUsd < cost) coversAll = false;
    }

    if (!coversAll) {
      stillHeld += 1;
      continue;
    }

    const ok = await store.resumeBalanceHeldOrder(order.id);
    if (!ok) continue; // Already resumed by hand — nothing more to do, and nothing to charge against the balance below.

    resumed += 1;
    for (const providerName of providersNeeded) {
      const balance = remaining.get(providerName)!;
      const cost = order.costByProvider[providerName] ?? (0 as UsdTenK);
      remaining.set(providerName, (balance - cost) as UsdTenK);
    }
  }

  if (resumed > 0) {
    await alerter.send('info', 'Auto-resumed orders held for low provider balance', {
      resumed,
      stillHeld,
    });
  }

  return { resumed, stillHeld };
}
