// SQLite local backend for dossier-return registrations.
// Reuses `openSqliteEngine` (node:sqlite, WAL/FULL/EXCLUSIVE, isolated owner process).
import type { SqliteEngine, SqliteOpenOptions } from '../storage/sqlite/engine.js';
import { openSqliteEngine } from '../storage/sqlite/engine.js';
import type { DurableMessagingPort } from '../messaging/durable-contracts.js';
import type {
  DossierReturnSqlResult,
  DossierReturnSqlRunner,
  DossierReturnSqlSession,
  DossierReturnSqlValue,
} from './contracts.js';
import { dossierReturnSchemaStatements, dossierReturnTable } from './schema.js';
import { DossierReturnRegistrationStore } from './store.js';

export const DEFAULT_DOSSIER_RETURN_SQLITE_MODULE_ID = 'cluster-mesh-dossier-return';

const rewriteSql = (
  text: string,
  values: readonly DossierReturnSqlValue[],
): { readonly sql: string; readonly params: DossierReturnSqlValue[] } => {
  const params: DossierReturnSqlValue[] = [];
  const sql = text.replace(/\$(\d+)/g, (_match, rawIndex: string) => {
    const index = Number(rawIndex) - 1;
    if (index < 0 || index >= values.length) throw new RangeError(`SQL parameter $${rawIndex} out of range`);
    params.push(values[index]!);
    return '?';
  });
  return { sql, params };
};

export const applySqliteDossierReturnSchema = (engine: SqliteEngine): void => {
  engine.assertOwnership();
  engine.db.exec('BEGIN IMMEDIATE');
  try {
    for (const ddl of dossierReturnSchemaStatements('sqlite', '')) engine.db.exec(ddl);
    engine.db.exec('COMMIT');
  } catch (error) {
    try { engine.db.exec('ROLLBACK'); } catch { /* already rolled back */ }
    throw error;
  }
};

export const createSqliteDossierReturnRunner = (
  engine: SqliteEngine,
  ownsEngine: boolean,
): DossierReturnSqlRunner => {
  const session: DossierReturnSqlSession = {
    execute: async ({ text, values }): Promise<DossierReturnSqlResult> => {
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
    table: (name) => dossierReturnTable('sqlite', null, name),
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
    close: () => { if (ownsEngine) engine.close(); },
  };
};

export interface SqliteDossierReturnStoreInput {
  readonly path?: string;
  readonly engine?: SqliteEngine;
  readonly moduleId?: string;
  readonly open?: Omit<SqliteOpenOptions, 'path' | 'moduleId'>;
  readonly retentionMs?: number;
  readonly now?: () => Date;
  readonly id?: (kind: 'registration' | 'mailbox') => string;
  readonly messaging?: DurableMessagingPort;
}

export const openSqliteDossierReturnStore = (
  input: SqliteDossierReturnStoreInput,
): DossierReturnRegistrationStore => {
  const ownsEngine = input.engine === undefined;
  if (!input.engine && (!input.path || input.path.length === 0)) {
    throw new RangeError('openSqliteDossierReturnStore requires either path or engine');
  }
  const engine = input.engine ?? openSqliteEngine({
    ...(input.open ?? {}),
    path: input.path!,
    moduleId: input.moduleId ?? DEFAULT_DOSSIER_RETURN_SQLITE_MODULE_ID,
  });
  try {
    applySqliteDossierReturnSchema(engine);
    return new DossierReturnRegistrationStore({
      runner: createSqliteDossierReturnRunner(engine, ownsEngine),
      retentionMs: input.retentionMs,
      now: input.now,
      id: input.id,
      ...(input.messaging ? {
        onBindMailboxOwner: (mailboxId, owner) => input.messaging!.bindMailboxOwner(mailboxId, owner),
        onPurgeRegistration: (regId) => input.messaging!.purgeRegistration(regId),
      } : {}),
    });
  } catch (error) {
    if (ownsEngine) engine.close();
    throw error;
  }
};
