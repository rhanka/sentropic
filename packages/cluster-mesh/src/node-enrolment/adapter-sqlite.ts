import { AsyncLocalStorage } from 'node:async_hooks';
import type { EnrolmentSqlAdapter, EnrolmentSqlSession } from './store-contract.js';

// Structural view of node:sqlite's DatabaseSync — only what the enrolment
// store needs, so tests can substitute a compatible driver.

export interface SqliteEnrolmentDb {
  prepare(sql: string): {
    all(...params: unknown[]): Record<string, unknown>[];
    get(...params: unknown[]): Record<string, unknown> | undefined;
    run(...params: unknown[]): { changes: number | bigint };
  };
  exec(sql: string): void;
}

const asChanges = (value: number | bigint): number => Number(value);

// Single-connection profile: every statement runs through one queue;
// in-transaction statements join it, others wait it out (per-instance ALS).
export const createSqliteEnrolmentAdapter = (
  db: SqliteEnrolmentDb,
): EnrolmentSqlAdapter => {
  const txContext = new AsyncLocalStorage<{ db: SqliteEnrolmentDb }>();
  let tail: Promise<unknown> = Promise.resolve();
  const runExclusive = <T>(operation: () => Promise<T>): Promise<T> => {
    const run = tail.then(operation, operation);
    tail = run.catch(() => undefined);
    return run;
  };
  const direct: EnrolmentSqlSession = {
    async all(sql, params = []) {
      return db.prepare(sql).all(...params);
    },
    async run(sql, params = []) {
      return { changes: asChanges(db.prepare(sql).run(...params).changes) };
    },
  };
  const session: EnrolmentSqlSession = {
    async all(sql, params = []) {
      return txContext.getStore() ? direct.all(sql, params) : runExclusive(() => direct.all(sql, params));
    },
    async run(sql, params = []) {
      return txContext.getStore() ? direct.run(sql, params) : runExclusive(() => direct.run(sql, params));
    },
  };
  return {
    ...session,
    async execDDL(sql) {
      if (txContext.getStore()) {
        db.exec(sql);
        return;
      }
      await runExclusive(async () => {
        db.exec(sql);
      });
    },
    async withTransaction<T>(operation: (session: EnrolmentSqlSession) => Promise<T>): Promise<T> {
      if (txContext.getStore()) {
        return operation(session);
      }
      return runExclusive(async () => {
        db.exec('BEGIN IMMEDIATE');
        try {
          const result = await txContext.run({ db }, () => operation(session));
          db.exec('COMMIT');
          return result;
        } catch (error) {
          try {
            db.exec('ROLLBACK');
          } catch {
            // The original error is the one to surface.
          }
          throw error;
        }
      });
    },
    qualify(table) {
      return table;
    },
    isUniqueViolation(error: unknown): boolean {
      return (
        error instanceof Error &&
        error.message.includes('UNIQUE constraint failed')
      );
    },
  };
};
