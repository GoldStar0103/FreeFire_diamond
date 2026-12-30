/**
 * Worker configuration.
 *
 * Validated once at boot and then trusted. A fulfilment worker that starts with
 * a missing provider key and discovers it on the first paid order is far worse
 * than one that refuses to start at all.
 */

import { assertDryRunDatabaseIsSafe } from '@levelup/shared';

export interface WorkerConfig {
  databaseUrl: string;
  provider: {
    baseUrl: string;
    apiKey: string;
    lowBalanceUsd: number;
    interCallDelayMs: number;
  };
  /**
   * The backup provider. Null unless `CENTRALONE_API_KEY` is set — Central One
   * never becomes a ready failover target without it, but RA-only operation is
   * otherwise unaffected. Not required for dry run; the simulator stands in.
   */
  centralOne: { baseUrl: string; apiKey: string } | null;
  /**
   * Null unless `ROCKETPASS_API_KEY` is set — the catalog sync and item
   * fulfillment simply never run without it, same shape as `centralOne` and
   * `meta`. Use an `rpk_test_...` key until Module 3 is ready to go live —
   * sandbox returns the same shapes but never charges or ships.
   */
  rocketpass: {
    baseUrl: string;
    apiKey: string;
    syncIntervalMs: number;
    /**
     * Alert when the account's ARS balance drops below this — added
     * 2026-11-27 after it ran dry with nobody warned: the catalog sync
     * already reads this balance every cycle, it just never used to be
     * checked against anything, unlike `provider.lowBalanceUsd` for the
     * diamond providers.
     */
    lowBalanceArs: number;
  } | null;
  /**
   * Null unless `SIXOFF_API_KEY` is set — the catalog sync and item
   * fulfillment simply never run without it, same shape as `rocketpass`.
   * Use an `sf_test_...` key until this vendor is ready to go live — sandbox
   * returns the same shapes but never charges or ships. No low-balance
   * alert here, unlike RocketPass's `lowBalanceArs` — SixoFF's `GET /v2/me`
   * reports no account balance to watch, confirmed live 2026-12-30.
   */
  sixoff: {
    baseUrl: string;
    apiKey: string;
    syncIntervalMs: number;
  } | null;
  fulfillment: {
    maxAttempts: number;
    /** An order left `processing` longer than this is treated as abandoned. */
    staleOrderMs: number;
    /** Pause between polls when the queue is empty. */
    idlePollMs: number;
  };
  sweeps: {
    minAgeMs: number;
    escalateAfterMs: number;
    intervalMs: number;
    batchSize: number;
  };
  catalogSync: {
    /**
     * How often the worker re-reads the provider catalog, and once at startup.
     * `0` switches both off — for freezing the catalog during an incident.
     */
    intervalMs: number;
  };
  levelPass: {
    /**
     * How far back `syncLevelPass` looks for newly completed orders each
     * sweep. Wide enough to absorb any realistic worker downtime, narrow
     * enough that an unconfigured deployment (no active season yet) is not
     * re-scanning years of history every 30 seconds.
     */
    lookbackMs: number;
    batchSize: number;
  };
  telegram: { botToken: string; chatId: string } | null;
  /**
   * Server-side purchase reporting to Meta. Null unless both the pixel id and
   * the Conversions API token are set — the browser Pixel alone needs neither
   * the worker nor this.
   */
  meta: {
    pixelId: string;
    accessToken: string;
    testEventCode: string | undefined;
    siteOrigin: string;
  } | null;
  /**
   * File touched periodically so a container healthcheck can tell a wedged
   * worker from a working one. Unset outside containers.
   */
  heartbeatFile: string | undefined;
  /** Runs against the simulator instead of the real provider. Never in production. */
  dryRun: boolean;
}

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Missing required environment variable: ${name}`);
  return value;
}

function number(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined) return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) throw new Error(`${name} must be a number, got ${JSON.stringify(raw)}`);
  return parsed;
}

function loadMeta(): WorkerConfig['meta'] {
  const pixelId = process.env.META_PIXEL_ID?.trim();
  const accessToken = process.env.META_CAPI_ACCESS_TOKEN?.trim();
  if (!pixelId || !accessToken) return null;

  if (!/^\d{8,20}$/.test(pixelId)) {
    // Refuse to start rather than fail every report quietly for a week.
    throw new Error(`META_PIXEL_ID must be the numeric pixel id, got ${JSON.stringify(pixelId)}`);
  }

  // Bare hostname in the env file, as for the legal pages; Meta wants a URL.
  const domain = (process.env.PUBLIC_DOMAIN?.trim() || 'levelupstore.mx')
    .replace(/^https?:\/\//i, '')
    .replace(/\/+$/, '');

  return {
    pixelId,
    accessToken,
    testEventCode: process.env.META_CAPI_TEST_EVENT_CODE?.trim() || undefined,
    siteOrigin: `https://${domain}`,
  };
}

export function loadConfig(): WorkerConfig {
  const dryRun = process.env.WORKER_DRY_RUN === 'true';
  const databaseUrl = required('DATABASE_URL');

  // The worker's catalog sync runs regardless of dry run and writes to this
  // database whatever the simulator's fake catalog reports — pointed at
  // production by a stale .env, that means real combo recipes re-pointed onto
  // simulator product ids. See packages/shared/src/dry-run.ts.
  assertDryRunDatabaseIsSafe(databaseUrl, dryRun, { flagName: 'WORKER_DRY_RUN' });

  const telegram =
    process.env.TELEGRAM_BOT_TOKEN && process.env.TELEGRAM_ALERT_CHAT_ID
      ? { botToken: process.env.TELEGRAM_BOT_TOKEN, chatId: process.env.TELEGRAM_ALERT_CHAT_ID }
      : null;

  if (!telegram && !dryRun) {
    // Alerts are how a human learns an order needs review. Running without
    // them means failures are silent, which defeats the whole design.
    throw new Error(
      'TELEGRAM_BOT_TOKEN and TELEGRAM_ALERT_CHAT_ID are required. ' +
        'Set WORKER_DRY_RUN=true only for local runs.',
    );
  }

  // Hourly by default. The provider changes ids and prices without notice, and
  // before this ran on its own nobody learnt of a change until customers did.
  const catalogSyncIntervalMs = number('CATALOG_SYNC_INTERVAL_MS', 60 * 60_000);
  if (catalogSyncIntervalMs < 0) {
    throw new Error(
      `CATALOG_SYNC_INTERVAL_MS must be 0 (off) or a positive number, got ${catalogSyncIntervalMs}`,
    );
  }

  return {
    databaseUrl,
    provider: {
      baseUrl: process.env.RA_BASE_URL ?? 'https://panel.recargasamerica.com/api/v1',
      apiKey: dryRun ? (process.env.RA_API_KEY ?? 'dry-run') : required('RA_API_KEY'),
      lowBalanceUsd: number('RA_LOW_BALANCE_USD', 100),
      interCallDelayMs: number('RA_INTER_CALL_DELAY_MS', 1500),
    },
    centralOne: process.env.CENTRALONE_API_KEY
      ? {
          baseUrl: process.env.CENTRALONE_BASE_URL ?? 'https://portal.centraloneglobal.com/api/v1',
          apiKey: process.env.CENTRALONE_API_KEY,
        }
      : null,
    rocketpass: process.env.ROCKETPASS_API_KEY
      ? {
          baseUrl: process.env.ROCKETPASS_BASE_URL ?? 'https://rocketpass.store/api/v1',
          apiKey: process.env.ROCKETPASS_API_KEY,
          // Stock moves fast and RocketPass's own docs warn against caching
          // prices more than a few minutes — far shorter than the diamond
          // catalog's hourly default.
          syncIntervalMs: number('ROCKETPASS_SYNC_INTERVAL_MS', 5 * 60_000),
          // No agreed business threshold yet — 50,000 ARS is a rough
          // starting point (comfortably above a single Booyah Pass/crate),
          // adjustable without a code change later.
          lowBalanceArs: number('ROCKETPASS_LOW_BALANCE_ARS', 50_000),
        }
      : null,
    sixoff: process.env.SIXOFF_API_KEY
      ? {
          baseUrl: process.env.SIXOFF_BASE_URL ?? 'https://api.sixofire.net/v2',
          apiKey: process.env.SIXOFF_API_KEY,
          // Same rationale as RocketPass's own short sync interval — no
          // per-region stock to go stale here, but price/availability still
          // can.
          syncIntervalMs: number('SIXOFF_SYNC_INTERVAL_MS', 5 * 60_000),
        }
      : null,
    fulfillment: {
      maxAttempts: number('FULFILLMENT_MAX_ATTEMPTS', 3),
      staleOrderMs: number('FULFILLMENT_STALE_ORDER_MS', 5 * 60_000),
      idlePollMs: number('FULFILLMENT_IDLE_POLL_MS', 2_000),
    },
    sweeps: {
      minAgeMs: number('SWEEP_MIN_AGE_MS', 30_000),
      escalateAfterMs: number('SWEEP_ESCALATE_AFTER_MS', 15 * 60_000),
      intervalMs: number('SWEEP_INTERVAL_MS', 30_000),
      // How many pending gateway payments (and item orders) the reconcile
      // sweep re-checks per tick. Real incident, 2026-12-13: with this at the
      // old default of 25, the pending-Mercado-Pago backlog grew past 25 at
      // once, and `listPendingGatewayPayments`'s oldest-first ordering meant
      // the newest (and some already-paid) orders were never even looked at
      // — forcing manual admin approval. 300 is comfortably above the volume
      // seen that night; raise further if the backlog ever approaches it.
      batchSize: number('SWEEP_BATCH_SIZE', 300),
    },
    catalogSync: { intervalMs: catalogSyncIntervalMs },
    levelPass: {
      lookbackMs: number('LEVEL_PASS_LOOKBACK_MS', 14 * 24 * 60 * 60_000),
      batchSize: number('LEVEL_PASS_SWEEP_BATCH_SIZE', 50),
    },
    telegram,
    meta: loadMeta(),
    heartbeatFile: process.env.WORKER_HEARTBEAT_FILE?.trim() || undefined,
    dryRun,
  };
}
