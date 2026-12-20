// PostgreSQL cluster backend for dossier-return registrations.
// Reuses `InjectedPgDriver` with SERIALIZABLE transactions and 40001/40P01 retries.
import { PostgresStorageError } from '../storage/postgres/errors.js';
import {
  quotePgIdentifier,
  type InjectedPgDriver,
  type PgSession,
  type SqlValue,
} from '../storage/postgres/protocol.js';
import type { DurableMessagingPort } from '../messaging/durable-contracts.js';
import {
  DOSSIER_RETURN_TABLES,
  type DossierReturnSqlRunner,
  type DossierReturnSqlSession,
} from './contracts.js';
import { dossierReturnSchemaStatements, dossierReturnTable } from './schema.js';
import { DossierReturnRegistrationStore } from './store.js';

export const DOSSIER_RETURN_TX_DEADLINE_MS = 5000;
const SERIALIZATION_CODES = new Set(['40001', '40P01']);

const isRetryable = (error: unknown): boolean => {
  if (error instanceof PostgresStorageError && error.retryable) return true;
  const fields = (error ?? {}) as { readonly code?: unknown; readonly sqlState?: unknown };
  return SERIALIZATION_CODES.has(String(fields.code ?? fields.sqlState ?? ''));
};

const schemaReady = new WeakMap<InjectedPgDriver, Map<string, Promise<void>>>();

export const applyPostgresDossierReturnSchema = async (input: {
  readonly driver: InjectedPgDriver;
  readonly schema: string;
  readonly deadlineMs?: number;
}): Promise<void> => {
  const { driver, schema, deadlineMs = DOSSIER_RETURN_TX_DEADLINE_MS } = input;
  const quoted = quotePgIdentifier(schema);
  await driver.transaction({ isolation: 'serializable', readOnly: false, deadlineMs }, async (session) => {
    await session.execute({ text: `CREATE SCHEMA IF NOT EXISTS ${quoted}`, values: [] });
    const present = await session.execute({
      text: `SELECT count(*)::int AS n FROM information_schema.tables
        WHERE table_schema = $1 AND table_name = ANY($2)`,
      values: [schema, [...DOSSIER_RETURN_TABLES]],
    });
    if (Number(present.rows[0]?.['n']) !== DOSSIER_RETURN_TABLES.length) {
      for (const ddl of dossierReturnSchemaStatements('postgres', schema)) {
        await session.execute({ text: ddl, values: [] });
      }
    }
  });
};

const ensureSchema = (driver: InjectedPgDriver, schema: string, deadlineMs: number): Promise<void> => {
  let bySchema = schemaReady.get(driver);
  if (!bySchema) {
    bySchema = new Map();
    schemaReady.set(driver, bySchema);
  }
  let ready = bySchema.get(schema);
  if (!ready) {
    ready = applyPostgresDossierReturnSchema({ driver, schema, deadlineMs }).catch((error) => {
      bySchema.delete(schema);
      throw error;
    });
    bySchema.set(schema, ready);
  }
  return ready;
};

export const createPostgresDossierReturnRunner = (input: {
  readonly driver: InjectedPgDriver;
  readonly schema: string;
  readonly deadlineMs?: number;
}): DossierReturnSqlRunner => {
  const { driver, schema, deadlineMs = DOSSIER_RETURN_TX_DEADLINE_MS } = input;
  quotePgIdentifier(schema);
  const adapt = (session: PgSession): DossierReturnSqlSession => ({
    execute: async (statement) => {
      const result = await session.execute({
        text: statement.text,
        values: statement.values as readonly SqlValue[],
      });
      return { rows: result.rows, rowCount: result.rowCount ?? null };
    },
  });
  return {
    dialect: 'postgres',
    schema,
    table: (name) => dossierReturnTable('postgres', schema, name),
    run: async (readOnly, operation) => {
      await ensureSchema(driver, schema, deadlineMs);
      const attempt = async (remaining: number): Promise<Awaited<ReturnType<typeof operation>>> => {
        try {
          return await driver.transaction(
            { isolation: 'serializable', readOnly, deadlineMs },
            (session) => operation(adapt(session)),
          );
        } catch (error) {
          if (remaining > 0 && isRetryable(error)) return attempt(remaining - 1);
          throw error;
        }
      };
      return attempt(2);
    },
    close: () => undefined,
  };
};

export interface PostgresDossierReturnStoreInput {
  readonly driver: InjectedPgDriver;
  readonly schema: string;
  readonly deadlineMs?: number;
  readonly retentionMs?: number;
  readonly now?: () => Date;
  readonly id?: (kind: 'registration' | 'mailbox') => string;
  readonly messaging?: DurableMessagingPort;
}

export const createPostgresDossierReturnStore = async (
  input: PostgresDossierReturnStoreInput,
): Promise<DossierReturnRegistrationStore> => {
  const deadlineMs = input.deadlineMs ?? DOSSIER_RETURN_TX_DEADLINE_MS;
  await ensureSchema(input.driver, input.schema, deadlineMs);
  return new DossierReturnRegistrationStore({
    runner: createPostgresDossierReturnRunner({
      driver: input.driver, schema: input.schema, deadlineMs,
    }),
    retentionMs: input.retentionMs,
    now: input.now,
    id: input.id,
    ...(input.messaging ? {
      onBindMailboxOwner: (mailboxId, owner) => input.messaging!.bindMailboxOwner(mailboxId, owner),
      onPurgeRegistration: (regId) => input.messaging!.purgeRegistration(regId),
    } : {}),
  });
};
