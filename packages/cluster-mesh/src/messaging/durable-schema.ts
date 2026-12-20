import type { MessagingSqlDialect, MessagingTableName } from './durable-contracts.js';

export const messagingTable = (
  dialect: MessagingSqlDialect,
  schema: string | null,
  table: MessagingTableName,
): string => (dialect === 'postgres' ? `"${schema}"."${table}"` : `"${table}"`);

const intType = (dialect: MessagingSqlDialect): string =>
  dialect === 'postgres' ? 'bigint' : 'INTEGER';

/** Idempotent DDL for durable cluster-mesh messaging (SQLite & PostgreSQL). */
export const messagingSchemaStatements = (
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
