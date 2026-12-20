// PostgreSQL cluster backend for durable cluster-mesh messaging.
// Reuses the existing `InjectedPgDriver` protocol with SERIALIZABLE
// transactions and bounded 40001/40P01 retries — no new PG driver.
import { PostgresStorageError } from '../storage/postgres/errors.js';
import {
  quotePgIdentifier,
  type InjectedPgDriver,
  type PgSession,
  type SqlValue,
} from '../storage/postgres/protocol.js';
import type { MessageTopicRoutePort, MessagingProductAuthorizationPort } from './product-authorization.js';
import type {
  DurableMessagingOptions,
  MessagingSqlRunner,
  MessagingSqlSession,
} from './durable-contracts.js';
import { DurableMessagingStore } from './durable-messaging-store.js';
import {
  applyMessagingMigrations,
  MESSAGING_SCHEMA_MIGRATIONS,
  messagingTable,
  type MessagingSchemaMigration,
} from './durable-schema.js';

export const MESSAGING_TX_DEADLINE_MS = 5000;
const SERIALIZATION_CODES = new Set(['40001', '40P01']);

const isRetryable = (error: unknown): boolean => {
  if (error instanceof PostgresStorageError && error.retryable) return true;
  const fields = (error ?? {}) as { readonly code?: unknown; readonly sqlState?: unknown };
  return SERIALIZATION_CODES.has(String(fields.code ?? fields.sqlState ?? ''));
};

const schemaReady = new WeakMap<InjectedPgDriver, Map<string, Promise<void>>>();

export const applyPostgresMessagingSchema = async (input: {
  readonly driver: InjectedPgDriver;
  readonly schema: string;
  readonly deadlineMs?: number;
  readonly migrations?: readonly MessagingSchemaMigration[];
}): Promise<number> => {
  const {
    driver, schema, deadlineMs = MESSAGING_TX_DEADLINE_MS,
    migrations = MESSAGING_SCHEMA_MIGRATIONS,
  } = input;
  const quoted = quotePgIdentifier(schema);
  return driver.transaction({ isolation: 'serializable', readOnly: false, deadlineMs }, async (session) => {
    await session.execute({ text: `CREATE SCHEMA IF NOT EXISTS ${quoted}`, values: [] });
    const adapted: MessagingSqlSession = {
      execute: async (statement) => {
        const result = await session.execute({
          text: statement.text,
          values: statement.values as readonly SqlValue[],
        });
        return { rows: result.rows, rowCount: result.rowCount ?? null };
      },
    };
    return applyMessagingMigrations(adapted, 'postgres', schema, migrations);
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
    ready = applyPostgresMessagingSchema({ driver, schema, deadlineMs }).then(() => undefined).catch((error) => {
      bySchema.delete(schema);
      throw error;
    });
    bySchema.set(schema, ready);
  }
  return ready;
};

export const createPostgresMessagingRunner = (input: {
  readonly driver: InjectedPgDriver;
  readonly schema: string;
  readonly deadlineMs?: number;
}): MessagingSqlRunner => {
  const { driver, schema, deadlineMs = MESSAGING_TX_DEADLINE_MS } = input;
  quotePgIdentifier(schema);
  const adapt = (session: PgSession): MessagingSqlSession => ({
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
    table: (name) => messagingTable('postgres', schema, name),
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

export interface PostgresMessagingStoreInput {
  readonly driver: InjectedPgDriver;
  readonly schema: string;
  readonly deadlineMs?: number;
  readonly options: DurableMessagingOptions;
  readonly authorization: MessagingProductAuthorizationPort;
  readonly routes: MessageTopicRoutePort;
}

export const createPostgresMessagingStore = async (
  input: PostgresMessagingStoreInput,
): Promise<DurableMessagingStore> => {
  const deadlineMs = input.deadlineMs ?? MESSAGING_TX_DEADLINE_MS;
  await ensureSchema(input.driver, input.schema, deadlineMs);
  return new DurableMessagingStore({
    runner: createPostgresMessagingRunner({
      driver: input.driver, schema: input.schema, deadlineMs,
    }),
    options: input.options,
    authorization: input.authorization,
    routes: input.routes,
  });
};
