import { env } from './config/env';
import { assertDeploymentSecrets } from './config/deployment-secrets';
import { logger } from './logger';
import { runMigrations } from './db/run-migrations';
import { ensureIndexes } from './db/ensure-indexes';
import { db, pool } from './db/client';
import { objectLocks } from './db/schema';
import { purgeExpiredAuthData } from './services/challenge-purge';
import { drainCmRevocations } from './services/identity/cm-revocation-worker';
import { isInviteDeliveryAutostartEnabled, runInviteDeliveryTick } from './services/identity/cm-invite-delivery';
import { runChatTracePurge } from './services/chat-trace-sweep';
import { runQueueReaperSweep } from './services/queue-reaper-sweep';
import { loadReservationReaperConfig, runReservationReaperSweep, startReservationReaper } from './services/llm-metering/reservation-reaper';
import { runStreamEventsPurge } from './services/chat/stream-purge-sweep';
import { createSessionTurnAdoptionStore } from './services/chat/session-turn-adoption-store';
import { compensationErrorCode } from './services/chat/session-turn-adoption';
import { outboxDispatcher } from './services/outbox/outbox-dispatcher';
import { OPS_SWEEP_INTERVAL_MS, runOpsNotificationSweepSafe } from './services/notifications/ops-sweep';
import { objectTypeRegistry } from './services/object-registry';
import { ensureOpportunityTypeRegistered } from './services/object-registry/opportunity-type';
import { createJwksAdapter } from './services/auth/jwks-adapter';
import { installGracefulShutdown } from './services/graceful-shutdown';
import { lt } from 'drizzle-orm';

const port = env.PORT;
const reservationReaperConfig = loadReservationReaperConfig(process.env, Boolean(process.env.LLM_GATEWAY_PARTITION));

type LockObjectType = 'organization' | 'folder' | 'initiative';

async function notifyLockEvent(workspaceId: string, objectType: LockObjectType, objectId: string): Promise<void> {
  const payload = JSON.stringify({
    workspace_id: workspaceId,
    object_type: objectType,
    object_id: objectId,
  }).replace(/'/g, "''");

  const client = await pool.connect();
  try {
    await client.query(`NOTIFY lock_events, '${payload}'`);
  } finally {
    client.release();
  }
}

async function purgeAllLocksAtStartup(): Promise<void> {
  const rows = await db
    .select({
      workspaceId: objectLocks.workspaceId,
      objectType: objectLocks.objectType,
      objectId: objectLocks.objectId,
    })
    .from(objectLocks);

  if (!rows.length) return;
  await db.delete(objectLocks);
  await Promise.all(
    rows.map((row) => notifyLockEvent(row.workspaceId, row.objectType as LockObjectType, row.objectId))
  );
}

async function purgeExpiredLocksSweep(): Promise<number> {
  const now = new Date();
  const rows = await db
    .select({
      workspaceId: objectLocks.workspaceId,
      objectType: objectLocks.objectType,
      objectId: objectLocks.objectId,
    })
    .from(objectLocks)
    .where(lt(objectLocks.expiresAt, now));

  if (!rows.length) return 0;
  await db.delete(objectLocks).where(lt(objectLocks.expiresAt, now));
  await Promise.all(
    rows.map((row) => notifyLockEvent(row.workspaceId, row.objectType as LockObjectType, row.objectId))
  );
  return rows.length;
}

// A4 restore rehearsal: generate the cutover checkpoint fixture with THIS
// bundle's own mapping implementation, then exit before migrations. The
// mapping digest hashes Function.prototype.toString, which differs between
// the tsx-interpreted source and the esbuild dist — only the bundle itself
// can produce a checkpoint the booted SUT accepts. Boot path untouched:
// active solely with the explicit argv flag (used by `make restore-api-sut`).
if (process.argv.includes('--cm-preprod-verify')) {
  const { runCmPreprodVerification } = await import('./scripts/cm-preprod-verify');
  await runCmPreprodVerification();
  process.exit(process.exitCode ?? 0);
}
if (process.argv.includes('--cm-preprod-checkpoint')) {
  const { runCmPreprodCheckpoint } = await import('./scripts/cm-preprod-checkpoint');
  await runCmPreprodCheckpoint();
  process.exit(process.exitCode ?? 0);
}
if (process.argv.includes('--cm-restore-checkpoint')) {
  const { runCmRestoreCheckpoint } = await import('./scripts/cm-restore-checkpoint');
  await runCmRestoreCheckpoint();
  process.exit(process.exitCode ?? 0);
}
// At-rest re-encryption (docs/secrets.md): runs before the boot gate, since it is how a deployed
// environment reaches a provisioned key. Needs only SECRET_ENCRYPTION_KEY and the source.
if (process.argv.includes('--secret-reencrypt')) {
  const { runSecretReencryptCli } = await import('./scripts/secret-reencrypt');
  await runSecretReencryptCli();
  process.exit(process.exitCode ?? 0);
}

// CMF-S3 placement migration (both directions, never deletes the source).
if (process.argv.includes('--placement-migrate')) {
  const { runPlacementMigrateCli } = await import('./scripts/cm-placement-migrate');
  await runPlacementMigrateCli();
  process.exit(process.exitCode ?? 0);
}

// A served process exits on SIGTERM instead of holding its pod Terminating for the whole grace period.
// Outside production nothing is drained: a development reload must not wait for open event streams.
const shutdown = installGracefulShutdown({ log: logger, drainMs: env.NODE_ENV === 'production' ? undefined : 0 });
let loadedQueueManager: { pause(): void } | null = null;
const sweepTimers: Array<ReturnType<typeof setInterval>> = [];
const trackSweep = (timer: ReturnType<typeof setInterval>) => {
  sweepTimers.push(timer);
  return timer;
};

// Fail closed before serving: a deployed runtime never signs or seals with a missing or public key.
try {
  assertDeploymentSecrets();
} catch (error) {
  logger.error({ err: error }, 'Deployment secret check failed at startup');
  process.exit(1);
}

// Run database migrations at boot (idempotent)
try {
  logger.info('Running database migrations at startup...');
  await runMigrations();
  logger.info('Database migrations completed.');
} catch (error) {
  logger.error({ err: error }, 'Database migration failed at startup');
  process.exit(1);
}

// First queue settings load, after migrations own the settings table. The
// QueueManager constructor never queries (a fresh database has no settings
// table yet); the dynamic import avoids the circular import the lazy reaper
// import below documents. A load failure keeps warn-and-defaults.
try {
  const { queueManager } = await import('./services/queue-manager');
  loadedQueueManager = queueManager;
  await queueManager.reloadSettings();
  logger.info('Queue settings loaded.');
} catch (error) {
  logger.error({ err: error }, 'Queue settings initial load failed, using defaults');
}

// Ensure indexes exist at boot (idempotent)
try {
  logger.info('Ensuring database indexes at startup...');
  await ensureIndexes();
  logger.info('Database indexes ensured.');
} catch (error) {
  logger.error({ err: error }, 'Database index creation failed at startup');
  process.exit(1);
}

// Ensure an OAuth/OIDC signing key exists at boot (idempotent; mirrors the migration
// pattern above). The api owns shared-DB initialization; the standalone IdP reads the
// same JWKS rows. The prod image prunes devDependencies (no `tsx`), so the dev-only
// `oauth:init-keys` script cannot run in-cluster — boot-time init is the prod path.
// Guarded by the KEK: signing keys are encrypted at rest with OAUTH_SIGNING_KEK, so
// when it is absent we skip (OAuth/OIDC simply has no active key) instead of crashing —
// every non-OAuth route stays up. A failure here is logged but never fatal.
if (env.OAUTH_SIGNING_KEK) {
  try {
    const jwks = createJwksAdapter();
    const active = await jwks.getActiveKey();
    if (active) {
      logger.info({ kid: active.kid }, 'OAuth signing key already present.');
    } else {
      const created = await jwks.generateAndStoreNewKey();
      logger.info({ kid: created.kid }, 'OAuth signing key initialized at startup.');
    }
  } catch (error) {
    logger.error({ err: error }, 'OAuth signing key init failed at startup (OAuth/OIDC unavailable until resolved).');
  }
} else {
  logger.warn('OAUTH_SIGNING_KEK not set — skipping OAuth signing key init (OAuth/OIDC has no active signing key).');
}

// Purge expired authentication data (challenges, magic links)
try {
  await purgeExpiredAuthData();
} catch (error) {
  logger.error({ err: error }, 'Failed to purge expired auth data at startup, continuing anyway');
  // Non-critical: don't block startup if purge fails
}

// Purge all locks at startup (safety: locks are session-scoped)
try {
  await purgeAllLocksAtStartup();
} catch (error) {
  logger.error({ err: error }, 'Failed to purge locks at startup, continuing anyway');
}

// CM computes effective approval roles on reads; this worker only delivers committed revocations.
const reservationReaper = startReservationReaper(reservationReaperConfig,
  (limit) => runReservationReaperSweep({ database: db, limit }));
process.once('exit', () => { void reservationReaper.stop(); });
shutdown.onStop(() => {
  for (const timer of sweepTimers.splice(0)) clearInterval(timer);
  loadedQueueManager?.pause();
  void reservationReaper.stop();
  void outboxDispatcher.stop();
});

if (process.env.NODE_ENV !== 'test') {
  const adoptions = createSessionTurnAdoptionStore(db);
  trackSweep(setInterval(() => {
    adoptions.reconcile().catch(error => {
      logger.warn({ errorCode: compensationErrorCode(error) }, 'Session-turn adoption reconciliation failed');
    });
  }, 30_000));

  try {
    await drainCmRevocations();
  } catch (error) {
    logger.error({ err: error }, 'Identity revocation delivery failed at startup');
  }

  trackSweep(setInterval(() => {
    drainCmRevocations().catch((error) => {
      logger.error({ err: error }, 'Identity revocation delivery failed');
    });
  }, 15 * 60 * 1000)); // every 15 minutes

  // Invitation mail delivery (N18): up to 20 due jobs per tick, every 30 seconds.
  // Suppressible (INVITE_DELIVERY_AUTOSTART=false): the api-test stack runs
  // NODE_ENV=development without test-local INVITE_PRODUCT_BINDINGS_JSON, so a
  // background tick would race invitation tests and decline queued rows.
  if (isInviteDeliveryAutostartEnabled()) {
    trackSweep(setInterval(() => {
      runInviteDeliveryTick().then(({ claimed, sent }) => {
        if (claimed > 0) logger.info({ claimed, sent }, 'Invitation mail delivery tick');
      }).catch((error) => {
        logger.error({ err: error }, 'Invitation mail delivery failed');
      });
    }, 30 * 1000));
  }

  // Chat trace purge (retention > 7 days). Run once at boot, then daily.
  try {
    await runChatTracePurge();
  } catch {
    // already logged inside
  }
  trackSweep(setInterval(() => {
    void runChatTracePurge();
  }, 24 * 60 * 60 * 1000));

  // Lock expiry sweep (short TTL). Purge expired locks and notify via SSE.
  trackSweep(setInterval(() => {
    purgeExpiredLocksSweep().catch((error) => {
      logger.error({ err: error }, 'Lock expiry sweep failed');
    });
  }, 30 * 1000));

  // Queue reaper (WI-1): recover stranded `processing` jobs at boot (before any
  // local jobs start → liveJobIds=[]) then every 5 minutes with live ids excluded.
  // Boot sweep runs before any local job starts, so no live ids to skip.
  await runQueueReaperSweep([]);
  trackSweep(setInterval(() => {
    // Import queueManager lazily to avoid circular-import at module load time.
    import('./services/queue-manager').then(({ queueManager }) => {
      loadedQueueManager = queueManager;
      const liveIds = Array.from(queueManager.getLiveJobIds());
      void runQueueReaperSweep(liveIds);
    }).catch((error) => {
      logger.error({ err: error }, 'Queue reaper periodic sweep failed');
    });
  }, 5 * 60 * 1000)); // every 5 minutes

  // Stream events purge (WI-2): purge old chat_stream_events at boot, then daily.
  try {
    await runStreamEventsPurge();
  } catch {
    // already logged inside
  }
  trackSweep(setInterval(() => {
    void runStreamEventsPurge();
  }, 24 * 60 * 60 * 1000));

  // Outbox dispatcher (BR-60 ARCH-14): LISTEN outbox_pending + periodic sweep.
  // Claims control.event_outbox pending rows and emits via EventBusPort (pg NOTIFY).
  // Autostart is suppressible (OUTBOX_DISPATCHER_AUTOSTART=false): the api-test stack
  // runs NODE_ENV=development (not 'test'), so without this flag a background dispatcher
  // would race the explicit-dispatch outbox unit tests and pre-empt their rows (BR70-CI1
  // root cause). Prod/dev leave it unset → the dispatcher starts normally.
  if (process.env.OUTBOX_DISPATCHER_AUTOSTART !== 'false') {
    try {
      await outboxDispatcher.start();
    } catch (error) {
      logger.error({ err: error }, 'Outbox dispatcher failed to start');
    }
  }

  // Ops notification declarations (notify L1): fail-closed boot validation.
  // A typoed operator declaration crashes the boot with a clear message
  // instead of silently changing alert routing.
  try {
    const [
      { parseOpsTargetsDeclarationStrict, parseOpsRecipientsUrlsStrict, assertOpsRecipientsBearerConfigured },
      { parseOpsIngestAllowlistStrict },
    ] = await Promise.all([
      import('./services/notifications/ops-recipients'),
      import('./routes/ops-job-failures'),
    ]);
    parseOpsTargetsDeclarationStrict(env.OPS_JOB_FAILURE_TARGETS_JSON);
    parseOpsIngestAllowlistStrict(env.OPS_JOB_FAILURE_INGEST_CLIENTS_JSON);
    const recipientsUrls = parseOpsRecipientsUrlsStrict(env.OPS_JOB_FAILURE_RECIPIENTS_URLS_JSON);
    assertOpsRecipientsBearerConfigured(recipientsUrls, env.OPS_JOB_FAILURE_RECIPIENTS_BEARER);
  } catch (error) {
    logger.error({ err: error }, 'Ops notification declarations invalid; refusing to boot');
    throw error;
  }

  // Ops notification sweep (notify L1): time-driven mails, dead-man
  // incidents and pending-delivery sends. Suppressible for tests
  // (OPS_NOTIFY_SWEEP_AUTOSTART=false); the sweep itself never throws.
  if (process.env.OPS_NOTIFY_SWEEP_AUTOSTART !== 'false') {
    await runOpsNotificationSweepSafe();
    trackSweep(setInterval(() => {
      void runOpsNotificationSweepSafe();
    }, OPS_SWEEP_INTERVAL_MS));
  }

  // BR-59-act: idempotently register the `opportunity` object type — the
  // registry's first production caller (warn-only ladder, DD2a). Non-fatal:
  // the initiatives route's zod validator is generated from the same
  // in-code JSON Schema regardless of this DB row's presence.
  try {
    await ensureOpportunityTypeRegistered(objectTypeRegistry);
  } catch (error) {
    logger.error({ err: error }, 'Failed to register opportunity object type at startup');
  }
}

const [{ serve }, { app }] = await Promise.all([
  import('@hono/node-server'),
  import('./app')
]);

shutdown.attach(serve({ fetch: app.fetch, port }));
logger.info(`API server listening on http://0.0.0.0:${port}`);
