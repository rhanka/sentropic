import type {
  MessagingSqlDialect,
  MessagingSqlSession,
  MessagingTableName,
} from './durable-contracts.js';

export const MESSAGING_SCHEMA_VERSION = 2;

export interface MessagingSchemaMigration {
  readonly version: number;
  readonly statements: (dialect: MessagingSqlDialect, schema: string) => readonly string[];
}

export const messagingTable = (
  dialect: MessagingSqlDialect,
  schema: string | null,
  table: MessagingTableName,
): string => (dialect === 'postgres' ? `"${schema}"."${table}"` : `"${table}"`);

const intType = (dialect: MessagingSqlDialect): string =>
  dialect === 'postgres' ? 'bigint' : 'INTEGER';

export const schemaVersionTableDdl = (dialect: MessagingSqlDialect, schema: string): string => {
  const t = messagingTable(dialect, dialect === 'postgres' ? schema : null, 'cm_msg_schema_version');
  return `CREATE TABLE IF NOT EXISTS ${t} (
    "version" ${intType(dialect)} PRIMARY KEY,
    "applied_at" text NOT NULL
  )`;
};

/** Baseline tables and indexes (v1). */
const baselineStatements = (
  dialect: MessagingSqlDialect,
  schema: string,
): readonly string[] => {
  const t = (name: MessagingTableName): string =>
    messagingTable(dialect, dialect === 'postgres' ? schema : null, name);
  const int = intType(dialect);
  return [
    `CREATE TABLE IF NOT EXISTS ${t('cm_msg_messages')} (
      "message_id" text PRIMARY KEY,
      "idempotency_scope" text NOT NULL UNIQUE,
      "producer_principal_id" text NOT NULL,
      "destination_kind" text NOT NULL,
      "destination_id" text NOT NULL,
      "fingerprint" text NOT NULL,
      "mailbox_ids_json" text NOT NULL,
      "message_json" text NOT NULL,
      "bytes" ${int} NOT NULL,
      "enqueued_at" text NOT NULL,
      "expires_at" text,
      "registration_id" text
    )`,
    `CREATE TABLE IF NOT EXISTS ${t('cm_msg_mailboxes')} (
      "mailbox_id" text PRIMARY KEY,
      "next_sequence" ${int} NOT NULL,
      "owner_principal_id" text,
      "expired_since_last_pop" ${int} NOT NULL,
      "quarantined_count" ${int} NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS ${t('cm_msg_deliveries')} (
      "delivery_id" text PRIMARY KEY,
      "mailbox_id" text NOT NULL,
      "mailbox_sequence" ${int} NOT NULL,
      "message_id" text NOT NULL,
      "bytes" ${int} NOT NULL,
      "delivery_attempt" ${int} NOT NULL,
      "lease_id" text,
      "lease_owner_principal_id" text,
      "lease_acquired_at" text,
      "lease_expires_at" text,
      "lease_subscription_id" text,
      "enqueued_at" text NOT NULL,
      "expires_at" text,
      UNIQUE ("mailbox_id", "mailbox_sequence")
    )`,
    `CREATE TABLE IF NOT EXISTS ${t('cm_msg_ack_tombstones')} (
      "delivery_id" text PRIMARY KEY,
      "lease_id" text NOT NULL,
      "ack_idempotency_key" text NOT NULL,
      "disposition_json" text NOT NULL,
      "mailbox_id" text NOT NULL,
      "message_id" text NOT NULL,
      "acked_at_ms" ${int} NOT NULL,
      "bytes" ${int} NOT NULL,
      "is_quarantined" ${int} NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS ${t('cm_msg_drains')} (
      "source_id" text PRIMARY KEY,
      "generation" ${int} NOT NULL,
      "fence_json" text,
      "cursor_json" text,
      "source_epoch" text
    )`,
    `CREATE INDEX IF NOT EXISTS "cm_msg_deliveries_mailbox_seq" ON ${t('cm_msg_deliveries')} ("mailbox_id", "mailbox_sequence")`,
    `CREATE INDEX IF NOT EXISTS "cm_msg_deliveries_message" ON ${t('cm_msg_deliveries')} ("message_id")`,
    `CREATE INDEX IF NOT EXISTS "cm_msg_messages_registration" ON ${t('cm_msg_messages')} ("registration_id") WHERE "registration_id" IS NOT NULL`,
    `CREATE INDEX IF NOT EXISTS "cm_msg_tombstones_acked" ON ${t('cm_msg_ack_tombstones')} ("acked_at_ms", "delivery_id")`,
  ];
};

/** Additive indexes and drain fence_lease_id column (v2). */
const v2Statements = (
  dialect: MessagingSqlDialect,
  schema: string,
): readonly string[] => {
  const t = (name: MessagingTableName): string =>
    messagingTable(dialect, dialect === 'postgres' ? schema : null, name);
  const addFenceLeaseId = dialect === 'postgres'
    ? `ALTER TABLE ${t('cm_msg_drains')} ADD COLUMN IF NOT EXISTS "fence_lease_id" text`
    : `ALTER TABLE ${t('cm_msg_drains')} ADD COLUMN "fence_lease_id" text`;
  return [
    addFenceLeaseId,
    `CREATE INDEX IF NOT EXISTS "cm_msg_deliveries_lease_subscription" ON ${t('cm_msg_deliveries')} ("lease_subscription_id") WHERE "lease_subscription_id" IS NOT NULL`,
    `CREATE INDEX IF NOT EXISTS "cm_msg_deliveries_lease_id" ON ${t('cm_msg_deliveries')} ("lease_id") WHERE "lease_id" IS NOT NULL`,
    `CREATE INDEX IF NOT EXISTS "cm_msg_deliveries_lease_expires" ON ${t('cm_msg_deliveries')} ("lease_expires_at", "delivery_id") WHERE "lease_expires_at" IS NOT NULL`,
    `CREATE INDEX IF NOT EXISTS "cm_msg_deliveries_expires" ON ${t('cm_msg_deliveries')} ("expires_at", "delivery_id") WHERE "lease_expires_at" IS NULL AND "expires_at" IS NOT NULL`,
    `CREATE INDEX IF NOT EXISTS "cm_msg_drains_fence_lease_id" ON ${t('cm_msg_drains')} ("fence_lease_id") WHERE "fence_lease_id" IS NOT NULL`,
  ];
};

export const MESSAGING_SCHEMA_MIGRATIONS: readonly MessagingSchemaMigration[] = [
  { version: 1, statements: baselineStatements },
  { version: 2, statements: v2Statements },
];

/** All DDL statements across all schema migrations (SQLite & PostgreSQL). */
export const messagingSchemaStatements = (
  dialect: MessagingSqlDialect,
  schema: string,
): readonly string[] => [
  schemaVersionTableDdl(dialect, schema),
  ...MESSAGING_SCHEMA_MIGRATIONS.flatMap((m) => m.statements(dialect, schema)),
];

/** Applies pending versioned migrations idempotently inside the caller's transaction. */
export const applyMessagingMigrations = async (
  session: MessagingSqlSession,
  dialect: MessagingSqlDialect,
  schema: string,
  migrations: readonly MessagingSchemaMigration[] = MESSAGING_SCHEMA_MIGRATIONS,
  nowIso: string = new Date().toISOString(),
): Promise<number> => {
  const versionTable = messagingTable(
    dialect, dialect === 'postgres' ? schema : null, 'cm_msg_schema_version',
  );
  await session.execute({ text: schemaVersionTableDdl(dialect, schema), values: [] });
  const currentRow = (await session.execute({
    text: `SELECT COALESCE(MAX("version"), 0) AS v FROM ${versionTable}`,
    values: [],
  })).rows[0];
  let currentVersion = Number(currentRow?.['v'] ?? 0);
  const ordered = [...migrations].sort((a, b) => a.version - b.version);
  for (const migration of ordered) {
    if (migration.version <= currentVersion) continue;
    for (const ddl of migration.statements(dialect, schema)) {
      await session.execute({ text: ddl, values: [] });
    }
    await session.execute({
      text: `INSERT INTO ${versionTable} ("version", "applied_at") VALUES ($1, $2) ON CONFLICT ("version") DO NOTHING`,
      values: [migration.version, nowIso],
    });
    currentVersion = migration.version;
  }
  return currentVersion;
};
