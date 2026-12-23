// One year of one conductor is about 43,500 events. Writing an event must
// cost the same on a journal of that size as on a young one: first counted
// without a clock, then in processor time. The processor time is that of
// both processes, this one and the SQLite one. Real durations depend on how
// busy the disk is: they are printed, not judged.
//
// Memory: the service keeps the whole state resident, as before, so its size
// is of the order of the bytes stored; only the replies of a read are bounded.
// Measured for 50,000 events: a file of 133 MiB, and 372 to 534 MiB for this
// test process, which also built that state to seed the file.

import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { loadavg, tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { afterAll, beforeAll, describe, it } from 'vitest';
import type { RootScopedRuntime } from '../../src/storage/root-facade.js';
import type { SqliteConnection } from '../../src/storage/sqlite/connection.js';
import type { SqliteKernel } from '../../src/storage/sqlite/index.js';
import { SQLITE_SCOPE_ROWS_HEADER, scopeChanges, writeScopeChanges } from '../../src/storage/sqlite/scope-rows.js';
import { JOURNAL_CHAIN, JOURNAL_KEY, JOURNAL_SCOPE, bindJournal, journalState, openJournal, seedJournalFile, writeEvent } from './session-journal-fixture.js';

const YOUNG = 100;
const YEAR = 50_000;
const TIMED = 100;
const FILE_BUDGET_MS = 180_000;
const OPEN_CPU_MS = 15_000;
const EVENT_CPU_MS = 50;

interface Journal { readonly kernel: SqliteKernel; readonly bound: RootScopedRuntime; readonly openMs: number; readonly openCpuMs: number; readonly plan: readonly string[]; readonly path: string; next: number }
const started = performance.now();
let dir: string;
let young: Journal;
let year: Journal;

const ownCpuMs = (): number => { const { user, system } = process.cpuUsage(); return (user + system) / 1000; };
/** utime + stime of the SQLite process, in ticks of 10 ms (Linux USER_HZ). */
const sqliteCpuMs = (kernel: SqliteKernel): number => {
  const stat = readFileSync(`/proc/${kernel.engine.receipt.ownerPid}/stat`, 'utf8');
  const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
  return (Number(fields[11]) + Number(fields[12])) * 10;
};

const openSeeded = (size: number): Journal => {
  const path = join(dir, `${size}.db`);
  seedJournalFile(path, (db) => {
    db.prepare('INSERT INTO cm_scopes(key, state) VALUES(?, ?)').run(JOURNAL_KEY, SQLITE_SCOPE_ROWS_HEADER);
    writeScopeChanges(db as unknown as SqliteConnection, JOURNAL_KEY, scopeChanges(null, journalState(size)));
  });
  const [from, cpu] = [performance.now(), ownCpuMs()];
  const kernel = openJournal(path);
  const { db } = kernel.engine;
  const { prepare } = db;
  let read = '';
  db.prepare = (sql) => { if (sql.includes('entry_key AS entryKey')) read = sql; return prepare(sql); };
  kernel.backend.scopeState(JOURNAL_SCOPE);
  db.prepare = prepare;
  const [openMs, openCpuMs] = [performance.now() - from, ownCpuMs() - cpu + sqliteCpuMs(kernel)];
  const plan = (prepare(`EXPLAIN QUERY PLAN ${read}`).all(0, JOURNAL_KEY) as { detail: string }[]).map((step) => step.detail);
  return { kernel, bound: bindJournal(kernel), openMs, openCpuMs, plan, path, next: size };
};
const write = (journal: Journal): Promise<void> => writeEvent(journal.bound, journal.next++);

/** Calls and bytes sent to the SQLite process, and rows written, by one event. */
const costOf = async (journal: Journal): Promise<{ calls: number; bytes: number; rows: number }> => {
  const db = journal.kernel.engine.db;
  const { exec, prepare } = db;
  const written = (): number => Number((prepare('SELECT total_changes() AS total').get() as { total: number }).total);
  const before = written();
  const cost = { calls: 0, bytes: 0, rows: 0 };
  const sent = (...request: unknown[]): void => { cost.calls += 1; cost.bytes += Buffer.byteLength(JSON.stringify(request)); };
  db.exec = (sql) => { sent(sql); exec(sql); };
  db.prepare = (sql) => {
    const statement = prepare(sql);
    return {
      get: (...args) => { sent(sql, args); return statement.get(...args); },
      all: (...args) => { sent(sql, args); return statement.all(...args); },
      run: (...args) => { sent(sql, args); return statement.run(...args); },
    };
  };
  try { await write(journal); } finally { Object.assign(db, { exec, prepare }); }
  cost.rows = written() - before;
  return cost;
};
const median = (values: readonly number[]): number => [...values].sort((a, b) => a - b)[values.length >> 1]!;

describe('SQLite journal volume', { timeout: 60_000 }, () => {
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'cm-volume-'));
    young = openSeeded(YOUNG);
    year = openSeeded(YEAR);
  }, FILE_BUDGET_MS);
  afterAll(() => {
    young?.kernel.close();
    year?.kernel.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('should open a journal of one year in 15 seconds of processor time, in storage order', async () => {
    console.log(`SQLite volume: opened ${YEAR} events in ${year.openCpuMs.toFixed(0)} ms of processor time, ${year.openMs.toFixed(0)} ms real, memory ${(process.memoryUsage().rss / 2 ** 20).toFixed(0)} MiB,`
      + ` file ${(statSync(year.path).size / 2 ** 20).toFixed(0)} MiB, load ${loadavg()[0]!.toFixed(0)}`);
    assert.equal(await year.bound.readHead(JOURNAL_CHAIN), journalState(YEAR).chains.get(JOURNAL_CHAIN)!.head);
    assert.deepEqual(year.plan.filter((step) => step.includes('cm_scope_rows')), ['SEARCH cm_scope_rows USING INTEGER PRIMARY KEY (rowid>?)']);
    assert.ok(year.openCpuMs <= OPEN_CPU_MS, `opening took ${year.openCpuMs.toFixed(0)} ms of processor time`);
  });

  it('should send the same calls and write the same rows at any size', async () => {
    const [small, large] = [await costOf(young), await costOf(year)];
    console.log(`SQLite volume: one event costs ${JSON.stringify(small)} at ${YOUNG} and ${JSON.stringify(large)} at ${YEAR}`);
    assert.equal(large.calls, small.calls);
    assert.equal(large.rows, small.rows);
    assert.ok(large.rows <= 12, `${large.rows} rows`);
    assert.ok(large.bytes <= small.bytes * 1.2, `${large.bytes} bytes against ${small.bytes}`);
  });

  it('should take the same processor time for an event at any size', async () => {
    const spent = [young, year].map((journal) => ({ journal, times: [] as number[], own: 0, sqlite: sqliteCpuMs(journal.kernel) }));
    // One event on each journal in turn: both meet the same load.
    for (let n = 0; n < TIMED; n += 1) {
      for (const side of spent) {
        const [from, cpu] = [performance.now(), ownCpuMs()];
        await write(side.journal);
        side.own += ownCpuMs() - cpu;
        side.times.push(performance.now() - from);
      }
    }
    const [small, large] = spent.map(({ journal, times, own, sqlite }) => {
      const child = (sqliteCpuMs(journal.kernel) - sqlite) / TIMED;
      const cpu = own / TIMED + child;
      console.log(`SQLite volume: at ${journal.next - TIMED} events, one event takes ${cpu.toFixed(1)} ms of processor time (${child.toFixed(1)} in SQLite),`
        + ` ${median(times).toFixed(1)} ms real at the median, ${Math.max(...times).toFixed(0)} ms at worst, load ${loadavg()[0]!.toFixed(0)}`);
      return cpu;
    }) as [number, number];
    assert.ok(large <= EVENT_CPU_MS, `${large.toFixed(1)} ms of processor time`);
    assert.ok(large <= small * 3, `${large.toFixed(1)} ms of processor time against ${small.toFixed(1)} ms`);
  }, FILE_BUDGET_MS);

  it('should stay within the budget of this file', () => {
    const spent = performance.now() - started;
    console.log(`SQLite volume: ${(spent / 1000).toFixed(1)} s for the whole file`);
    assert.ok(spent <= FILE_BUDGET_MS, `${(spent / 1000).toFixed(1)} s`);
  });
});
