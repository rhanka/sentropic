// SQLite local backend for durable cluster-mesh messaging.
// Reuses the existing `openSqliteEngine` (node:sqlite, WAL/FULL/EXCLUSIVE,
// isolated owner process, module identity gating) — no new DB layer.
import type { SqliteOpenOptions, SqliteEngine } from '../storage/sqlite/engine.js';
import { openSqliteEngine } from '../storage/sqlite/engine.js';
import type { MessageTopicRoutePort, MessagingProductAuthorizationPort } from './product-authorization.js';
import type {
  DurableMessagingOptions,
  MessagingSqlResult,
  MessagingSqlRunner,
  MessagingSqlSession,
  MessagingSqlValue,
} from './durable-contracts.js';
import { DurableMessagingStore } from './durable-messaging-store.js';
import {
  MESSAGING_SCHEMA_MIGRATIONS,
  messagingTable,
  schemaVersionTableDdl,
  type MessagingSchemaMigration,
} from './durable-schema.js';

export const DEFAULT_MESSAGING_SQLITE_MODULE_ID = 'cluster-mesh-messaging';

const rewriteSql = (
  text: string,
  values: readonly MessagingSqlValue[],
): { readonly sql: string; readonly params: MessagingSqlValue[] } => {
  const params: MessagingSqlValue[] = [];
  const sql = text.replace(/\$(\d+)/g, (_match, rawIndex: string) => {
    const index = Number(rawIndex) - 1;
    if (index < 0 || index >= values.length) {
      throw new RangeError(`SQL parameter $${rawIndex} out of range`);
    }
    params.push(values[index]!);
    return '?';
  });
  return { sql, params };
};

export const applySqliteMessagingSchema = (
  engine: SqliteEngine,
  migrations: readonly MessagingSchemaMigration[] = MESSAGING_SCHEMA_MIGRATIONS,
  nowIso: string = new Date().toISOString(),
): number => {
  engine.assertOwnership();
  const db = engine.db;
  const versionTable = messagingTable('sqlite', null, 'cm_msg_schema_version');
  db.exec('BEGIN IMMEDIATE');
  try {
    db.exec(schemaVersionTableDdl('sqlite', ''));
    const row = db.prepare(`SELECT COALESCE(MAX("version"), 0) AS v FROM ${versionTable}`).get() as
      | { v?: number | bigint }
      | undefined;
    let current = Number(row?.v ?? 0);
    const ordered = [...migrations].sort((a, b) => a.version - b.version);
    const insert = db.prepare(
      `INSERT INTO ${versionTable} ("version", "applied_at") VALUES (?, ?) ON CONFLICT ("version") DO NOTHING`,
    );
    for (const migration of ordered) {
      if (migration.version <= current) continue;
      for (const ddl of migration.statements('sqlite', '')) db.exec(ddl);
      insert.run(migration.version, nowIso);
      current = migration.version;
    }
    db.exec('COMMIT');
    return current;
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch { /* already rolled back */ }
    throw error;
  }
};

export const createSqliteMessagingRunner = (
  engine: SqliteEngine,
  ownsEngine: boolean,
): MessagingSqlRunner => {
  const session: MessagingSqlSession = {
    execute: async ({ text, values }): Promise<MessagingSqlResult> => {
      const { sql, params } = rewriteSql(text, values);
      const stmt = engine.db.prepare(sql);
      if (/^\s*SELECT\b/i.test(text)) {
        return { rows: stmt.all(...params) as readonly Readonly<Record<string, unknown>>[] };
      }
      const info = stmt.run(...params) as { changes: number | bigint };
      return { rows: [], rowCount: Number(info.changes) };
    },
  };
  return {
    dialect: 'sqlite',
    schema: null,
    table: (name) => messagingTable('sqlite', null, name),
    run: async (readOnly, operation) => {
      engine.assertOwnership();
      if (readOnly) return operation(session);
      engine.db.exec('BEGIN IMMEDIATE');
      try {
        const value = await operation(session);
        engine.assertOwnership();
        engine.db.exec('COMMIT');
        return value;
      } catch (error) {
        try { engine.db.exec('ROLLBACK'); } catch { /* already rolled back */ }
        throw error;
      }
    },
    close: () => {
      if (ownsEngine) engine.close();
    },
  };
};

export interface SqliteMessagingStoreInput {
  readonly path?: string;
  readonly engine?: SqliteEngine;
  readonly moduleId?: string;
  readonly open?: Omit<SqliteOpenOptions, 'path' | 'moduleId'>;
  readonly options: DurableMessagingOptions;
  readonly authorization: MessagingProductAuthorizationPort;
  readonly routes: MessageTopicRoutePort;
}

export const openSqliteMessagingStore = (input: SqliteMessagingStoreInput): DurableMessagingStore => {
  const ownsEngine = input.engine === undefined;
  if (!input.engine && (!input.path || input.path.length === 0)) {
    throw new RangeError('openSqliteMessagingStore requires either path or engine');
  }
  const engine = input.engine ?? openSqliteEngine({
    ...(input.open ?? {}),
    path: input.path!,
    moduleId: input.moduleId ?? DEFAULT_MESSAGING_SQLITE_MODULE_ID,
  });
  try {
    applySqliteMessagingSchema(engine);
    return new DurableMessagingStore({
      runner: createSqliteMessagingRunner(engine, ownsEngine),
      options: input.options,
      authorization: input.authorization,
      routes: input.routes,
    });
  } catch (error) {
    if (ownsEngine) engine.close();
    throw error;
  }
};
