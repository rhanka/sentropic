import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { openSqliteEngine } from '../src/storage/sqlite/engine.js';
import {
  MESSAGING_SCHEMA_MIGRATIONS,
  MESSAGING_SCHEMA_VERSION,
  messagingTable,
  type MessagingSchemaMigration,
} from '../src/messaging/durable-schema.js';
import {
  applySqliteMessagingSchema,
  DEFAULT_MESSAGING_SQLITE_MODULE_ID,
} from '../src/messaging/sqlite.js';
import { applyPostgresMessagingSchema } from '../src/messaging/postgres.js';
import { productContext, putRequest } from './messaging-fixture.js';
import {
  activeMessagingBackends,
  closeAllMessagingFixtures,
  openMessagingFixture,
} from './messaging-durable-fixture.js';
import { testPgDriver } from './storage/pg-driver.js';

const durableBackends = activeMessagingBackends().filter((b) => b !== 'memory');
const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  await closeAllMessagingFixtures();
  for (const fn of cleanups.splice(0)) await fn();
});

const additiveMigration = (nextVersion: number): MessagingSchemaMigration => ({
  version: nextVersion,
  statements: (dialect, schema) => {
    const tbl = messagingTable(dialect, dialect === 'postgres' ? schema : null, 'cm_msg_mailboxes');
    return [
      dialect === 'postgres'
        ? `ALTER TABLE ${tbl} ADD COLUMN IF NOT EXISTS "test_note" text`
        : `ALTER TABLE ${tbl} ADD COLUMN "test_note" text`,
    ];
  },
});

const expectedIndexes = [
  'cm_msg_deliveries_lease_subscription',
  'cm_msg_deliveries_lease_id',
  'cm_msg_deliveries_lease_expires',
  'cm_msg_deliveries_expires',
  'cm_msg_drains_fence_lease_id',
] as const;

describe.each(durableBackends)('durable messaging schema evolution and retention (%s)', (backend) => {
  it('applies additive column migrations idempotently via cm_msg_schema_version and creates lookup indexes', async () => {
    const extended: readonly MessagingSchemaMigration[] = [
      ...MESSAGING_SCHEMA_MIGRATIONS,
      additiveMigration(MESSAGING_SCHEMA_VERSION + 1),
    ];

    if (backend === 'sqlite') {
      const dir = mkdtempSync(join(tmpdir(), 'cm-msg-mig-'));
      const engine = openSqliteEngine({
        path: join(dir, 'mig.db'),
        moduleId: DEFAULT_MESSAGING_SQLITE_MODULE_ID,
      });
      cleanups.push(() => { engine.close(); rmSync(dir, { recursive: true, force: true }); });
      expect(applySqliteMessagingSchema(engine)).toBe(MESSAGING_SCHEMA_VERSION);
      const indexes = engine.db
        .prepare(`SELECT name FROM sqlite_master WHERE type = 'index'`)
        .all() as Array<{ name: string }>;
      const names = new Set(indexes.map((r) => r.name));
      for (const idx of expectedIndexes) expect(names.has(idx)).toBe(true);
      expect(applySqliteMessagingSchema(engine, extended)).toBe(MESSAGING_SCHEMA_VERSION + 1);
      expect(applySqliteMessagingSchema(engine, extended)).toBe(MESSAGING_SCHEMA_VERSION + 1);
      const cols = engine.db
        .prepare(`PRAGMA table_info("cm_msg_mailboxes")`)
        .all() as Array<{ name: string }>;
      expect(cols.some((c) => c.name === 'test_note')).toBe(true);
      return;
    }

    const pg = testPgDriver();
    const schema = `msg_mig_${randomUUID().replaceAll('-', '').slice(0, 12)}`;
    cleanups.push(async () => {
      await pg.driver.transaction(
        { isolation: 'serializable', readOnly: false, deadlineMs: 5000 },
        (s) => s.execute({ text: `DROP SCHEMA IF EXISTS "${schema}" CASCADE`, values: [] }),
      ).catch(() => undefined);
      await pg.close().catch(() => undefined);
    });
    expect(await applyPostgresMessagingSchema({ driver: pg.driver, schema }))
      .toBe(MESSAGING_SCHEMA_VERSION);
    const indexes = await pg.driver.transaction(
      { isolation: 'serializable', readOnly: true, deadlineMs: 5000 },
      (s) => s.execute({
        text: `SELECT indexname FROM pg_indexes WHERE schemaname = $1`,
        values: [schema],
      }),
    );
    const names = new Set(indexes.rows.map((r) => String(r['indexname'])));
    for (const idx of expectedIndexes) expect(names.has(idx)).toBe(true);
    expect(await applyPostgresMessagingSchema({ driver: pg.driver, schema, migrations: extended }))
      .toBe(MESSAGING_SCHEMA_VERSION + 1);
    expect(await applyPostgresMessagingSchema({ driver: pg.driver, schema, migrations: extended }))
      .toBe(MESSAGING_SCHEMA_VERSION + 1);
    const cols = await pg.driver.transaction(
      { isolation: 'serializable', readOnly: true, deadlineMs: 5000 },
      (s) => s.execute({
        text: `SELECT column_name FROM information_schema.columns
          WHERE table_schema = $1 AND table_name = 'cm_msg_mailboxes'`,
        values: [schema],
      }),
    );
    expect(cols.rows.some((r) => String(r['column_name']) === 'test_note')).toBe(true);
  });

  it('enforces retentionMs ceiling without mutating wire expiresAt', async () => {
    const fixture = await openMessagingFixture(backend, { options: { retentionMs: 100 } });
    await fixture.store.put(putRequest('no-expiry'));
    await fixture.store.put(putRequest('far-expiry', { expiresAt: '2035-01-01T00:00:00.000Z' }));
    const before = await fixture.store.pop({ context: productContext, mailboxId: 'mailbox-1' });
    expect(before).toMatchObject({ ok: true, outcome: 'delivery' });
    if (before.ok && before.outcome === 'delivery') {
      expect(before.delivery.message.expiresAt).toBeUndefined();
    }
    fixture.advance(101);
    await expect(fixture.store.pop({ context: productContext, mailboxId: 'mailbox-1' }))
      .resolves.toEqual({ ok: true, outcome: 'empty' });
    const health = await fixture.durable!.mailboxHealth({
      context: productContext, mailboxId: 'mailbox-1',
    });
    expect(health).toMatchObject({ ok: true, health: { pending: 0, expiredSinceLastPop: 2 } });
  });
});
