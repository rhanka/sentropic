import type { DossierReturnSqlDialect, DossierReturnTableName } from './contracts.js';

export const dossierReturnTable = (
  dialect: DossierReturnSqlDialect,
  schema: string | null,
  table: DossierReturnTableName,
): string => (dialect === 'postgres' ? `"${schema}"."${table}"` : `"${table}"`);

const intType = (dialect: DossierReturnSqlDialect): string =>
  dialect === 'postgres' ? 'bigint' : 'INTEGER';

/** Idempotent DDL for server-side dossier-return registrations (SQLite & PostgreSQL). */
export const dossierReturnSchemaStatements = (
  dialect: DossierReturnSqlDialect,
  schema: string,
): readonly string[] => {
  const t = (name: DossierReturnTableName): string =>
    dossierReturnTable(dialect, dialect === 'postgres' ? schema : null, name);
  const int = intType(dialect);
  return [
    `CREATE TABLE IF NOT EXISTS ${t('cm_dossier_mailboxes')} (
      "owner_principal_id" text NOT NULL,
      "relay" text NOT NULL,
      "mailbox_id" text NOT NULL UNIQUE,
      "created_at" text NOT NULL,
      PRIMARY KEY ("owner_principal_id", "relay")
    )`,
    `CREATE TABLE IF NOT EXISTS ${t('cm_dossier_registrations')} (
      "registration_id" text PRIMARY KEY,
      "owner_principal_id" text NOT NULL,
      "artifact_id" text NOT NULL,
      "federation" text NOT NULL,
      "workspace_id" text NOT NULL,
      "relay" text NOT NULL,
      "mailbox_id" text NOT NULL,
      "requester_instance" text NOT NULL,
      "requester_session_id" text NOT NULL,
      "allowed_responders" text NOT NULL CHECK ("allowed_responders" = 'owner'),
      "current_release_id" text NOT NULL,
      "other_comments" ${int} NOT NULL,
      "open" ${int} NOT NULL CHECK ("open" IN (0, 1)),
      "created_at" text NOT NULL,
      "updated_at" text NOT NULL,
      "close_after" text NOT NULL,
      "closed_at" text,
      UNIQUE ("owner_principal_id", "artifact_id", "relay")
    )`,
    `CREATE TABLE IF NOT EXISTS ${t('cm_dossier_registration_releases')} (
      "registration_id" text NOT NULL,
      "release_id" text NOT NULL,
      "document_digest" text NOT NULL,
      "published_at" text NOT NULL,
      "questions_json" text NOT NULL,
      "payload_fingerprint" text NOT NULL,
      PRIMARY KEY ("registration_id", "release_id")
    )`,
    `CREATE INDEX IF NOT EXISTS "cm_dossier_registrations_owner_relay" ON ${t('cm_dossier_registrations')} ("owner_principal_id", "relay", "open")`,
    `CREATE INDEX IF NOT EXISTS "cm_dossier_registrations_mailbox" ON ${t('cm_dossier_registrations')} ("mailbox_id", "open")`,
  ];
};
