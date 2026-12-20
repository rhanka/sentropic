import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { openSqliteEngine } from '../src/storage/sqlite/engine.js';
import {
  applySqliteMessagingSchema,
  createSqliteMessagingRunner,
  DEFAULT_MESSAGING_SQLITE_MODULE_ID,
} from '../src/messaging/sqlite.js';
import {
  applyPostgresMessagingSchema,
  createPostgresMessagingRunner,
} from '../src/messaging/postgres.js';
import { DurableCleanupScheduler } from '../src/messaging/durable-cleanup-scheduler.js';
import { cleanupDurableState } from '../src/messaging/durable-sql-cleanup.js';
import { activeMessagingBackends } from './messaging-durable-fixture.js';
import { testPgDriver } from './storage/pg-driver.js';

const durableBackends = activeMessagingBackends().filter((b) => b !== 'memory');
const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const fn of cleanups.splice(0)) await fn();
});

describe.each(durableBackends)('durable messaging bounded cleanup (%s)', (backend) => {
  it('bounds cleanupDurableState by limit and throttles scheduler runs by intervalMs', async () => {
    const scheduler = new DurableCleanupScheduler(1, 10_000);
    const t0 = Date.parse('2030-01-01T00:00:00.000Z');
    const expireIso = new Date(t0 + 50).toISOString();

    const dir = backend === 'sqlite' ? mkdtempSync(join(tmpdir(), 'cm-msg-cln-')) : undefined;
    const engine = backend === 'sqlite'
      ? openSqliteEngine({ path: join(dir!, 'cln.db'), moduleId: DEFAULT_MESSAGING_SQLITE_MODULE_ID })
      : undefined;
    const pg = backend === 'postgres' ? testPgDriver() : undefined;
    const schema = backend === 'postgres'
      ? `msg_cln_${randomUUID().replaceAll('-', '').slice(0, 12)}`
      : undefined;
    if (engine) {
      applySqliteMessagingSchema(engine);
      cleanups.push(() => { engine.close(); rmSync(dir!, { recursive: true, force: true }); });
    } else if (pg && schema) {
      await applyPostgresMessagingSchema({ driver: pg.driver, schema });
      cleanups.push(async () => {
        await pg.driver.transaction(
          { isolation: 'serializable', readOnly: false, deadlineMs: 5000 },
          (s) => s.execute({ text: `DROP SCHEMA IF EXISTS "${schema}" CASCADE`, values: [] }),
        ).catch(() => undefined);
        await pg.close().catch(() => undefined);
      });
    }
    const runner = engine
      ? createSqliteMessagingRunner(engine, false)
      : createPostgresMessagingRunner({ driver: pg!.driver, schema: schema! });

    await runner.run(false, async (s) => {
      await s.execute({
        text: `INSERT INTO ${runner.table('cm_msg_mailboxes')}
          ("mailbox_id","next_sequence","owner_principal_id","expired_since_last_pop","quarantined_count")
          VALUES ('mb-1', 4, NULL, 0, 0)`,
        values: [],
      });
      for (const n of [1, 2, 3]) {
        await s.execute({
          text: `INSERT INTO ${runner.table('cm_msg_messages')}
            ("message_id","idempotency_scope","producer_principal_id","destination_kind","destination_id",
             "fingerprint","mailbox_ids_json","message_json","bytes","enqueued_at","expires_at","registration_id")
            VALUES ($1,$2,'p','mailbox','mb-1','fp','["mb-1"]','{}',10,$3,$4,NULL)`,
          values: [`m-${n}`, `s-${n}`, new Date(t0).toISOString(), expireIso],
        });
        await s.execute({
          text: `INSERT INTO ${runner.table('cm_msg_deliveries')}
            ("delivery_id","mailbox_id","mailbox_sequence","message_id","bytes","delivery_attempt",
             "lease_id","lease_owner_principal_id","lease_acquired_at","lease_expires_at",
             "lease_subscription_id","enqueued_at","expires_at")
            VALUES ($1,'mb-1',$2,$3,10,0,NULL,NULL,NULL,NULL,NULL,$4,$5)`,
          values: [`d-${n}`, n, `m-${n}`, new Date(t0).toISOString(), expireIso],
        });
      }
      const first = await scheduler.maybeRun(runner, s, t0 + 100, 1000);
      expect(first).toEqual({ cleanedTombstones: 0, releasedLeases: 0, expiredDeliveries: 1 });
      expect(await scheduler.maybeRun(runner, s, t0 + 500, 1000)).toBeNull();
      const second = await cleanupDurableState(runner, s, t0 + 500, 1000, { limit: 1 });
      expect(second).toEqual({ cleanedTombstones: 0, releasedLeases: 0, expiredDeliveries: 1 });
      const remaining = (await s.execute({
        text: `SELECT COUNT(*) AS c FROM ${runner.table('cm_msg_deliveries')}`,
        values: [],
      })).rows[0];
      expect(Number(remaining?.['c'])).toBe(1);
    });
  });
});
