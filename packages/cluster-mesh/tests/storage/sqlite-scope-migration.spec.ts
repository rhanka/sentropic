// A file written by 0.45.0 or earlier holds each scope as one JSON text. It
// reads the same, turns into rows with its first write, and a death at any
// point leaves one of the two forms, complete.

import { copyFileSync, mkdtempSync, rmSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'vitest';
import type { SqliteKernel } from '../../src/storage/sqlite/index.js';
import { decodeScopeState } from '../../src/storage/sqlite/backend.js';
import { SQLITE_SCOPE_ROWS_HEADER } from '../../src/storage/sqlite/scope-rows.js';
import {
  JOURNAL_SCOPE as scope, bindJournal, encodeV1Scope, journalState, openJournal, seedV1Journal, writeEvent,
} from './session-journal-fixture.js';

let dir: string;
let path: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'cm-v1-')); path = join(dir, 'store.db'); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

/** What the closed file holds, read without the store. */
const onDisk = (file: string): { header: string; rows: number } => {
  const db = new DatabaseSync(file);
  try {
    const { state } = db.prepare('SELECT state FROM cm_scopes').get() as { state: string };
    return { header: state, rows: Number((db.prepare('SELECT COUNT(*) AS count FROM cm_scope_rows').get() as { count: number }).count) };
  } finally { db.close(); }
};
const reopenedState = (file: string): string => {
  const kernel = openJournal(file);
  try { return encodeV1Scope(kernel.backend.scopeState(scope)); } finally { kernel.close(); }
};
/** Rows of a journal of `count` events: five for each, the chain, the cursor and the note. */
const rowCount = (count: number): number => 5 * count + 3;

/** Kill the SQLite process just before its call number `call`, or just after it. */
const killAtCall = (kernel: SqliteKernel, call: number, when: 'before' | 'after'): { readonly sent: string[] } => {
  const { db, receipt } = kernel.engine;
  const { exec, prepare } = db;
  const sent: string[] = [];
  const guarded = <T>(sql: string, run: () => T): T => {
    sent.push(sql);
    const strike = sent.length === call;
    if (strike && when === 'before') process.kill(receipt.ownerPid, 'SIGKILL');
    const result = run();
    if (strike && when === 'after') process.kill(receipt.ownerPid, 'SIGKILL');
    return result;
  };
  db.exec = (sql) => guarded(sql, () => exec(sql));
  db.prepare = (sql) => {
    const statement = prepare(sql);
    return {
      get: (...args) => guarded(sql, () => statement.get(...args)),
      all: (...args) => guarded(sql, () => statement.all(...args)),
      run: (...args) => guarded(sql, () => statement.run(...args)),
    };
  };
  return { sent };
};
const closeDead = (kernel: SqliteKernel): void => { try { kernel.close(); } catch { /* the SQLite process is dead */ } };

describe('SQLite version 1 scopes', { timeout: 60_000 }, () => {
  it('should read a version 1 file unchanged and leave it unchanged', () => {
    const before = seedV1Journal(path, journalState(30));
    assert.equal(reopenedState(path), before);
    assert.deepEqual(onDisk(path), { header: before, rows: 0 }, 'reading and closing convert nothing');
  });

  it('should convert on the first write, in one transaction', async () => {
    seedV1Journal(path, journalState(250));
    const kernel = openJournal(path);
    const { sent } = killAtCall(kernel, -1, 'before');
    await writeEvent(bindJournal(kernel), 250);
    kernel.close();
    assert.equal(sent.filter((sql) => sql === 'BEGIN IMMEDIATE').length, 2, 'the repeated note writes nothing, the turn converts');
    assert.deepEqual(onDisk(path), { header: SQLITE_SCOPE_ROWS_HEADER, rows: rowCount(251) });
    assert.equal(reopenedState(path), encodeV1Scope(journalState(251)));
  });

  it('should be refused by the version 1 reader once converted', async () => {
    seedV1Journal(path, journalState(2));
    const kernel = openJournal(path);
    await writeEvent(bindJournal(kernel), 2);
    kernel.close();
    // The reader of 0.45.0, unchanged: a clear refusal, never an empty scope.
    assert.throws(() => decodeScopeState(onDisk(path).header), { code: 'open-refused', message: /unknown version/ });
  });

  it('should refuse a version 1 header beside rows', () => {
    const header = seedV1Journal(path, journalState(1));
    const db = new DatabaseSync(path);
    db.exec(`INSERT INTO cm_scope_rows SELECT key, 'record', '"stray"', 0, '{}' FROM cm_scopes`);
    db.close();
    assert.throws(() => reopenedState(path), { code: 'open-refused' });
    assert.deepEqual(onDisk(path), { header, rows: 1 });
  });

  // 110 events make 553 rows: two statements in the converting transaction.
  for (const form of ['version 1', 'rows'] as const) {
    it(`should hold the old or the new state whole after a death at any call (${form})`, async () => {
      const count = 110;
      seedV1Journal(path, journalState(form === 'rows' ? count - 1 : count));
      if (form === 'rows') {
        const kernel = openJournal(path);
        await writeEvent(bindJournal(kernel), count - 1);
        kernel.close();
      }
      const write = (kernel: SqliteKernel) =>
        bindJournal(kernel).appendChain('other', { id: 'r0', bytes: 'new', hash: 'h0' }, { kind: 'absent', allocation: '0' });
      const old = { ...onDisk(path), state: reopenedState(path) };
      const attempt = async (call: number, when: 'before' | 'after') => {
        const file = join(dir, `${when}-${call}.db`);
        copyFileSync(path, file);
        const kernel = openJournal(file);
        await bindJournal(kernel).readHead('other');
        const { sent } = killAtCall(kernel, call, when);
        const failed = await write(kernel).then(() => false, () => true);
        closeDead(kernel);
        return { file, sent, failed };
      };
      const whole = await attempt(-1, 'before');
      assert.equal(whole.failed, false);
      const next = { ...onDisk(whole.file), state: reopenedState(whole.file) };
      assert.equal(next.header, SQLITE_SCOPE_ROWS_HEADER);
      assert.equal(next.rows, rowCount(count) + 2);
      const calls = whole.sent.length;
      const commit = whole.sent.indexOf('COMMIT') + 1;
      assert.ok(whole.sent.indexOf('BEGIN IMMEDIATE') >= 0 && commit > 0);
      for (let call = whole.sent.indexOf('BEGIN IMMEDIATE') + 1; call <= calls; call += 1) {
        for (const when of ['before', 'after'] as const) {
          const { file, failed } = await attempt(call, when);
          const expected = call > commit || (call === commit && when === 'after') ? next : old;
          assert.deepEqual({ ...onDisk(file), state: reopenedState(file) }, expected, `${when} call ${call}: ${whole.sent[call - 1]}`);
          if (expected === old) assert.ok(failed, 'a write that was lost is never answered as done');
        }
      }
    }, 120_000);
  }
});
