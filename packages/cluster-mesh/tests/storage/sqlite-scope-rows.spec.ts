// One row per record: what a flush writes, what a reopening reads back, and
// what it refuses to read.

import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'vitest';
import type { AtomicUnit } from '../../src/storage/atomic.js';
import { MemoryBackend, createIndexedBackendScopeState } from '../../src/storage/backend.js';
import { createKernel } from '../../src/storage/kernel.js';
import type { ScopedRuntime } from '../../src/storage/scope-runtime.js';
import { createSqliteKernel, type SqliteKernel } from '../../src/storage/sqlite/index.js';
import { grantFor } from './authority-corpus.js';
import { JOURNAL_KEY, JOURNAL_SCOPE as scope, encodeV1Scope, randomFrom } from './session-journal-fixture.js';

let dir: string;
let path: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'cm-rows-')); path = join(dir, 'store.db'); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

const now = () => '2026-12-21T12:00:00.000Z';
const unit = (effects: Partial<AtomicUnit>): AtomicUnit => ({
  guards: [], records: [], appends: [], updates: [], relationships: [], barriers: [], purgeIntents: [], indexWrites: [], ...effects,
});
const text = (data: string) => ({ format: 'utf8' as const, data });
const absent = { kind: 'absent', allocation: '0' } as const;
const open = (moduleId = 'session-db', durable: boolean | object = false): SqliteKernel =>
  createSqliteKernel({ path, moduleId, incarnation: 'rows', cursorSecret: 'rows', now, durable });
const bind = (kernel: { bindNew(grant: ReturnType<typeof grantFor>): unknown }, moduleId = 'session-db') =>
  kernel.bindNew(grantFor({ moduleId, token: 'rows', scope, operations: ['read', 'write', 'publish', 'maintain'] })) as ScopedRuntime;
const dump = (kernel: SqliteKernel): string => encodeV1Scope(kernel.backend.scopeState(scope));
const rowsOf = (kernel: SqliteKernel) =>
  kernel.engine.db.prepare('SELECT rowid, kind, entry_key AS entryKey, seq, value FROM cm_scope_rows ORDER BY kind, entry_key, seq').all() as
    unknown as { rowid: number; kind: string; entryKey: string; seq: number; value: string }[];
/** SQL sent to the SQLite process while `operation` runs. */
const statementsOf = async (kernel: SqliteKernel, operation: () => Promise<unknown>): Promise<string[]> => {
  const db = kernel.engine.db;
  const { exec, prepare } = db;
  const sent: string[] = [];
  db.exec = (sql) => { sent.push(sql); exec(sql); };
  db.prepare = (sql) => { sent.push(sql); return prepare(sql); };
  try { await operation(); } finally { Object.assign(db, { exec, prepare }); }
  return sent;
};
const writes = (sent: string[]): string[] => sent.filter((sql) => /^\s*(BEGIN|INSERT|DELETE|UPDATE|COMMIT)/.test(sql));

const seedEveryKind = async (b: ScopedRuntime): Promise<void> => {
  await b.appendChain('chain', { id: 'r0', bytes: 'zero', hash: 'h0' }, absent);
  await b.appendChain('chain', { id: 'r1', bytes: 'one', hash: 'h1' }, { kind: 'head', hash: 'h0' });
  await b.genesis('workspace', 'w1', 'g1', { nested: [null, 1.5, 'x'] });
  await b.indexPut('index', { digest: 'd', resultIds: ['a'], resultHash: null });
  await b.commitAtomic(unit({
    records: [{ key: 'record', bytes: text('body'), contentHash: 'c' }],
    updates: [{ key: 'aggregate', version: 1, value: text('1') }],
  }), { idempotencyKey: 'operation' });
};
const purgeOf = (kernel: SqliteKernel, intentId: string, target: string) => {
  const ctx = { moduleId: 'engram-live', scope, storeIncarnation: 'rows', requiredOperation: 'maintain' as const, fence: null,
    descriptorDigest: null, kernelClock: now, assertCommitAuthority: async () => undefined };
  return kernel.purge!.executePhysicalDisposal({ scope, intentId, moduleId: 'engram-live', storeIncarnation: 'rows',
    targetViews: [], targetChains: [target], privacy: 'committed', backend: kernel.backend, ctx });
};

describe('SQLite scope rows', { timeout: 60_000 }, () => {
  it('should store each kind of record in its own row and read it back', async () => {
    const first = open();
    await seedEveryKind(bind(first));
    const expected = dump(first);
    assert.deepEqual(rowsOf(first).map(({ kind, entryKey, seq }) => [kind, entryKey, seq]), [
      ['aggregate', '"aggregate"', 0], ['chain', '"chain"', 0], ['chain-record', '"chain"', 0], ['chain-record', '"chain"', 1],
      ['commit', '"operation"', 0], ['genesis', '"workspace:w1"', 0], ['index', '"index"', 0], ['record', '"record"', 0],
    ]);
    assert.deepEqual(first.engine.db.prepare('SELECT key, state FROM cm_scopes').all(), [{ key: JOURNAL_KEY, state: '{"version":"2"}' }]);
    first.close();
    const second = open();
    try { assert.equal(dump(second), expected); } finally { second.close(); }
  });

  it('should write only the rows an operation changed', async () => {
    const kernel = open();
    try {
      const b = bind(kernel);
      await seedEveryKind(b);
      const before = new Map(rowsOf(kernel).map((row) => [row.rowid, JSON.stringify(row)]));
      const changedBy = async (operation: () => Promise<unknown>): Promise<string[]> => {
        await operation();
        const changed = rowsOf(kernel).filter((row) => before.get(row.rowid) !== JSON.stringify(row));
        for (const row of changed) before.set(row.rowid, JSON.stringify(row));
        return changed.map(({ kind, seq }) => `${kind}:${seq}`);
      };
      assert.deepEqual(await changedBy(() => b.appendChain('chain', { id: 'r2', bytes: 'two', hash: 'h2' }, { kind: 'head', hash: 'h1' })), ['chain:0', 'chain-record:2']);
      assert.deepEqual(await changedBy(() => b.indexPut('index', { digest: 'd', resultIds: ['a', 'b'], resultHash: 'x' })), ['index:0']);
      assert.deepEqual(await changedBy(() => b.commitAtomic(unit({ updates: [{ key: 'aggregate', version: 2, value: text('2') }] }))), ['aggregate:0']);
      assert.deepEqual(await changedBy(() => b.disposeChain('chain')), ['chain:0']);
    } finally { kernel.close(); }
  });

  it('should send no write at all for an operation that changes nothing', async () => {
    const kernel = open();
    try {
      const b = bind(kernel);
      const same = unit({ records: [{ key: 'note', bytes: text('same'), contentHash: 'c' }] });
      const written = writes(await statementsOf(kernel, () => b.commitAtomic(same)));
      assert.equal(written.at(0), 'BEGIN IMMEDIATE');
      assert.equal(written.at(-1), 'COMMIT');
      assert.deepEqual(writes(await statementsOf(kernel, () => b.commitAtomic(same))), []);
      assert.deepEqual(writes(await statementsOf(kernel, async () => kernel.backend.flushAll())), []);
    } finally { kernel.close(); }
  });

  it('should still run the pre-commit checks when there is nothing to write', async () => {
    const kernel = open();
    try {
      await bind(kernel).appendChain('chain', { id: 'r0', bytes: 'zero', hash: 'h0' }, absent);
      const order: string[] = [];
      kernel.backend.stagePendingCommitCheck(scope, () => { order.push('staged'); });
      kernel.backend.flushScope(scope, () => { order.push('pre-commit'); });
      assert.deepEqual(order, ['staged', 'pre-commit']);
      assert.throws(() => kernel.backend.flushScope(scope, () => { throw new Error('refused'); }), /refused/);
    } finally { kernel.close(); }
  });

  it('should keep keys and values holding a NUL, a lone surrogate or accents', async () => {
    const odd = ['nul\0key', 'lone\ud800key', 'accentué "quoted" \\ \u2028 \u{1f600}', '\udc00'];
    const kernel = open();
    const b = bind(kernel);
    for (const key of odd) {
      await b.appendChain(key, { id: key, bytes: key, hash: key }, absent);
      await b.commitAtomic(unit({ records: [{ key, bytes: text(key), contentHash: key }] }), { idempotencyKey: key });
    }
    const expected = dump(kernel);
    kernel.close();
    const next = open();
    try {
      assert.equal(dump(next), expected);
      const again = bind(next);
      for (const key of odd) {
        assert.equal((await again.readChain(key))[0]!.bytes, key);
        assert.equal((await again.readRecord(key))!.bytes.data, key);
      }
    } finally { next.close(); }
  });
});
