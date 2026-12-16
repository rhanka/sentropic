// Row 17 (S3) — Durable SQLite visibility barriers and indexed coverage
// relationships (SPEC_L3A §§10.1-10.2, 16.1). One parent barrier denies all
// covered descendants immediately without enumerating descendants in the commit.

import { backendScopeKey } from '../backend.js';
import type { StorageScope } from '../contracts.js';
import { StorageInvalidCommandError } from '../errors.js';
import { CanonicalOwnershipError } from '../instance-ownership.js';
import type { SqliteEngine } from './engine.js';

const isBusyError = (error: unknown): boolean => /busy|locked/i.test((error as Error)?.message ?? '');

const checkName = (value: string, what: string): void => {
  if (typeof value !== 'string' || value.length === 0 || value.length > 4096) {
    throw new StorageInvalidCommandError(`invalid ${what}`);
  }
};

export class SqliteBarrierStore {
  constructor(
    private readonly engine: SqliteEngine,
    private readonly clock: () => string = () => new Date().toISOString(),
  ) {}

  #withImmediateTx<T>(inTx: boolean, operation: () => T): T {
    if (inTx) {
      this.engine.assertOwnership();
      const result = operation();
      this.engine.assertOwnership();
      return result;
    }
    const db = this.engine.db;
    try {
      db.exec('BEGIN IMMEDIATE');
    } catch (error) {
      if (!isBusyError(error)) throw error;
      throw new CanonicalOwnershipError('instance-busy', `SQLite barrier tx could not start: ${(error as Error).message}`);
    }
    try {
      this.engine.assertOwnership();
      const result = operation();
      this.engine.assertOwnership();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      try {
        db.exec('ROLLBACK');
      } catch {
        /* already rolled back */
      }
      throw error;
    }
  }

  #parentOf(scopeKey: string, subject: string): string | undefined {
    const row = this.engine.db
      .prepare('SELECT parent FROM cm_coverage_edges WHERE scope_key = ? AND child = ?')
      .get(scopeKey, subject) as { parent: string } | undefined;
    return row?.parent;
  }

  #hasBarrierRow(scopeKey: string, boundary: string): boolean {
    const row = this.engine.db
      .prepare('SELECT 1 AS present FROM cm_visibility_barriers WHERE scope_key = ? AND boundary = ?')
      .get(scopeKey, boundary) as { present: number } | undefined;
    return row !== undefined;
  }

  /** Returns the covering barrier boundary for subject (or null if accessible). */
  coveredBy(scope: StorageScope, subject: string): string | null {
    this.engine.assertOwnership();
    const scopeKey = backendScopeKey(scope);
    let current: string | undefined = subject;
    const seen = new Set<string>();
    while (current !== undefined && !seen.has(current)) {
      seen.add(current);
      if (this.#hasBarrierRow(scopeKey, current)) return current;
      current = this.#parentOf(scopeKey, current);
    }
    return null;
  }

  isAccessible(scope: StorageScope, subject: string): boolean {
    return this.coveredBy(scope, subject) === null;
  }

  declareCoverage(scope: StorageScope, parent: string, child: string, inTx = false): void {
    checkName(parent, 'coverage parent');
    checkName(child, 'coverage child');
    const scopeKey = backendScopeKey(scope);
    this.#withImmediateTx(inTx, () => {
      const existingParent = this.#parentOf(scopeKey, child);
      if (this.coveredBy(scope, child) !== null && existingParent !== parent) {
        throw new StorageInvalidCommandError('covered child cannot be reparented');
      }
      // Reject cycles
      let ancestor: string | undefined = parent;
      const seen = new Set<string>([child]);
      while (ancestor !== undefined) {
        if (seen.has(ancestor)) throw new StorageInvalidCommandError('coverage cycle');
        seen.add(ancestor);
        ancestor = this.#parentOf(scopeKey, ancestor);
      }
      this.engine.db
        .prepare(
          `INSERT INTO cm_coverage_edges(scope_key, child, parent)
           VALUES(?, ?, ?)
           ON CONFLICT(scope_key, child) DO UPDATE SET parent = excluded.parent`,
        )
        .run(scopeKey, child, parent);
    });
  }

  activateBarrier(scope: StorageScope, boundary: string, reason: string, inTx = false): void {
    checkName(boundary, 'barrier boundary');
    checkName(reason, 'barrier reason');
    const scopeKey = backendScopeKey(scope);
    const nowIso = this.clock();
    this.#withImmediateTx(inTx, () => {
      this.engine.db
        .prepare(
          `INSERT INTO cm_visibility_barriers(scope_key, boundary, reason, created_at)
           VALUES(?, ?, ?, ?)
           ON CONFLICT(scope_key, boundary) DO UPDATE SET reason = excluded.reason`,
        )
        .run(scopeKey, boundary, reason, nowIso);
    });
  }

  clearBarrier(scope: StorageScope, boundary: string): void {
    checkName(boundary, 'barrier boundary');
    const scopeKey = backendScopeKey(scope);
    this.#withImmediateTx(false, () => {
      this.engine.db
        .prepare('DELETE FROM cm_visibility_barriers WHERE scope_key = ? AND boundary = ?')
        .run(scopeKey, boundary);
    });
  }

  /** Removes private view names from barriers and coverage edges during private physical purge. */
  scrubPrivateReferences(scope: StorageScope, subjects: readonly string[]): void {
    if (subjects.length === 0) return;
    const scopeKey = backendScopeKey(scope);
    this.#withImmediateTx(false, () => {
      const delBarrier = this.engine.db.prepare('DELETE FROM cm_visibility_barriers WHERE scope_key = ? AND boundary = ?');
      const delChild = this.engine.db.prepare('DELETE FROM cm_coverage_edges WHERE scope_key = ? AND child = ?');
      const delParent = this.engine.db.prepare('DELETE FROM cm_coverage_edges WHERE scope_key = ? AND parent = ?');
      for (const subject of subjects) {
        delBarrier.run(scopeKey, subject);
        delChild.run(scopeKey, subject);
        delParent.run(scopeKey, subject);
      }
    });
  }

  hasRelationship(scope: StorageScope, relation: string, fromKey: string, toKey: string): boolean {
    this.engine.assertOwnership();
    const scopeKey = backendScopeKey(scope);
    const row = this.engine.db
      .prepare('SELECT 1 AS present FROM cm_scope_relationships WHERE scope_key = ? AND relation = ? AND from_key = ? AND to_key = ?')
      .get(scopeKey, relation, fromKey, toKey) as { present: number } | undefined;
    return row !== undefined;
  }

  applyRelationship(
    scope: StorageScope,
    change: { readonly kind: 'add' | 'remove'; readonly relation: string; readonly from: string; readonly to: string },
    inTx = false,
  ): void {
    checkName(change.relation, 'relationship relation');
    checkName(change.from, 'relationship from');
    checkName(change.to, 'relationship to');
    const scopeKey = backendScopeKey(scope);
    this.#withImmediateTx(inTx, () => {
      if (change.relation === 'coverage-parent-v1') {
        if (change.kind !== 'add') throw new StorageInvalidCommandError('coverage removal is not supported');
        this.declareCoverage(scope, change.from, change.to, true);
      }
      if (change.kind === 'add') {
        this.engine.db
          .prepare(
            `INSERT INTO cm_scope_relationships(scope_key, relation, from_key, to_key)
             VALUES(?, ?, ?, ?)
             ON CONFLICT(scope_key, relation, from_key, to_key) DO NOTHING`,
          )
          .run(scopeKey, change.relation, change.from, change.to);
      } else {
        const res = this.engine.db
          .prepare('DELETE FROM cm_scope_relationships WHERE scope_key = ? AND relation = ? AND from_key = ? AND to_key = ?')
          .run(scopeKey, change.relation, change.from, change.to) as { changes?: number };
        if (Number(res.changes ?? 0) === 0) {
          throw new StorageInvalidCommandError('relationship target missing');
        }
      }
    });
  }

  /** Walks ancestors of subject (including subject itself) for hold evaluation. */
  ancestryOf(scope: StorageScope, subject: string): readonly string[] {
    this.engine.assertOwnership();
    const scopeKey = backendScopeKey(scope);
    const chain: string[] = [];
    let current: string | undefined = subject;
    const seen = new Set<string>();
    while (current !== undefined && !seen.has(current)) {
      seen.add(current);
      chain.push(current);
      current = this.#parentOf(scopeKey, current);
    }
    return chain;
  }
}
