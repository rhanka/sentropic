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

const txContext = new AsyncLocalStorage<{ db: SqliteEnrolmentDb }>();

const asChanges = (value: number | bigint): number => Number(value);

const sqliteSession = (db: SqliteEnrolmentDb): EnrolmentSqlSession => ({
  async all(sql, params = []) {
    return db.prepare(sql).all(...params);
  },
  async run(sql, params = []) {
    return { changes: asChanges(db.prepare(sql).run(...params).changes) };
  },
});

/**
 * SQLite adapter over node:sqlite. Transactions use BEGIN IMMEDIATE so a
 * writer acquires the lock up front; nested calls join the outer
 * transaction (single-connection profile: concurrent transactions
 * serialize instead of interleaving).
 */
export const createSqliteEnrolmentAdapter = (
  db: SqliteEnrolmentDb,
): EnrolmentSqlAdapter => {
  const session = sqliteSession(db);
  return {
    ...session,
    async execDDL(sql) {
      db.exec(sql);
    },
    async withTransaction<T>(operation: (session: EnrolmentSqlSession) => Promise<T>): Promise<T> {
      const outer = txContext.getStore();
      if (outer) {
        return operation(session);
      }
      db.exec('BEGIN IMMEDIATE');
      try {
        const result = await txContext.run({ db }, () => operation(session));
        db.exec('COMMIT');
        return result;
      } catch (error) {
        try {
          db.exec('ROLLBACK');
        } catch {
          // Connection may already be in a broken state; the original error
          // is the one to surface.
        }
        throw error;
      }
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
