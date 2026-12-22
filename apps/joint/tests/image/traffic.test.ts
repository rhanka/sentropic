import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { comment, fromPages, functions, publish, startStack } from './fixtures/stack.ts';

type Sample = { second: number; privateMb: number; residentMb: number; connections: number };
type Pool = { query(sql: string): Promise<{ rows: { count: number; log?: string; name?: string }[] }>; end(): Promise<void> };

const minutes = Number(process.env.TRAFFIC_MINUTES);
assert.ok(Number.isFinite(minutes) && minutes > 0, 'TRAFFIC_MINUTES must be a positive number');
const seconds = minutes * 60;
const names = process.env.JOINT_FUNCTIONS!.split(',');
const limitMb = names.includes('remote') ? 1024 : 700;

const median = (values: number[]) => values.toSorted((a, b) => a - b)[Math.floor(values.length / 2)]!;

/** Each function serves, and none ever started again. */
const assertServing = async () => {
  assert.deepEqual(await functions(), Object.fromEntries(names.toSorted().map((name) => [name, 'serving 0'])));
};

test(`${minutes} min of publications, reads and comments with ${names.join(' and ')} keep memory and connections flat`, async (t) => {
  for (let attempt = 0; attempt < 60; attempt += 1) {
    if (await assertServing().then(() => true, () => false)) break;
    await delay(500);
  }
  await assertServing();
  const session = await startStack(t);
  const { Pool } = fromPages('pg') as { Pool: new (options: object) => Pool };
  const database = new Pool({ connectionString: process.env.DATABASE_URL, max: 1, application_name: 'traffic-gate' });
  t.after(() => database.end());
  // A connection that the image never gives back stays open and unused. The pools of Pages close
  // a returned one after 10 s (default of pg), so any that is unused for longer was forgotten.
  // This one is forgotten on purpose: the last check must find it, and only it.
  const { Client } = fromPages('pg') as { Client: new (options: object) => { connect(): Promise<void>; end(): Promise<void> } };
  const forgotten = new Client({ connectionString: process.env.DATABASE_URL, application_name: 'forgotten' });
  await forgotten.connect();
  t.after(() => forgotten.end());
  const unused = async () => (await database.query(`SELECT application_name || ' ' || state AS name FROM pg_stat_activity
    WHERE datname = current_database() AND application_name <> 'traffic-gate' AND backend_type = 'client backend'
      AND state_change < clock_timestamp() - interval '15 seconds'`)).rows.map(({ name }) => name);

  // One text per error: database, severity, SQL state, message, then its statement.
  async function databaseErrors() {
    const { rows } = await database.query('SELECT pg_read_file(pg_current_logfile()) AS log');
    const reports = rows[0]!.log!.split(/\n(?=[^|\s]*\|(?:ERROR|FATAL|PANIC|LOG|WARNING): )/u);
    return reports.filter((report) => /^[^|]*\|(?:ERROR|FATAL|PANIC): /u.test(report));
  }
  // The migration of Remote proves its refusals by causing them, before the image starts.
  const earlier = await databaseErrors();
  // The gate also asks for the database until it is up.
  assert.deepEqual(earlier.filter((line) => line.startsWith('pages|') && !line.includes('57P03: the database system is starting up')), []);

  const samples: Sample[] = [];
  let highest = '';
  let pages = 0;
  let conflicts = 0;
  const threads: (() => Promise<void>)[] = [];
  const started = Date.now();
  const elapsed = () => (Date.now() - started) / 1000;
  const memory = (status: string, name: string) => Number(new RegExp(`^${name}:\\s+(\\d+) kB$`, 'mu').exec(status)![1]) / 1024;
  async function sample() {
    // Process 1 is the image: the suite shares its process namespace.
    const status = readFileSync('/proc/1/status', 'utf8');
    const { rows } = await database.query(`SELECT count(*)::integer AS count FROM pg_stat_activity
      WHERE datname = current_database() AND application_name NOT IN ('traffic-gate', 'forgotten') AND backend_type = 'client backend'`);
    samples.push({ second: elapsed(), privateMb: Math.round(memory(status, 'RssAnon')),
      residentMb: Math.round(memory(status, 'VmRSS')), connections: rows[0]!.count });
    if (samples.some(({ connections }, index) => index < samples.length - 1 && connections >= rows[0]!.count)) return;
    // The pools of Pages have no name: the last statement of each connection tells its pool.
    const last = await database.query(`SELECT state || ' ' || left(regexp_replace(query, '\\s+', ' ', 'g'), 90) AS name FROM pg_stat_activity
      WHERE datname = current_database() AND application_name NOT IN ('traffic-gate', 'forgotten') AND backend_type = 'client backend'`);
    highest = `${rows[0]!.count} connections at second ${Math.round(elapsed())}: ${last.rows.map(({ name }) => name).toSorted().join(' | ')}`;
  }
  // Every tenth page is large, from a few texts only, so that the storage of the test stays small.
  const large = ['a', 'b', 'c', 'd'].map((letter) => letter.repeat(2 * 1024 * 1024));
  async function visitor() {
    while (elapsed() < seconds) {
      const count = pages += 1;
      const page = await publish(session, count % 10 === 0 ? large[(count / 10) % large.length]! : `page ${count}`);
      threads.push(await comment(session, page, `comment ${count}`, () => { conflicts += 1; }));
    }
  }
  async function watch() {
    while (elapsed() < seconds) {
      await sample();
      await assertServing();
      await delay(Math.max(1000, seconds * 1000 / 240));
    }
  }
  await Promise.all([visitor(), visitor(), watch()]);

  // Pages hides the SQL state of a 503, so the database log tells it. Two writers of one
  // scope either conflict (40001) or wait too long for its lock (55P03): cluster-mesh gives
  // up after 250 ms. Nothing else may have failed. The numbers are compared, not each
  // request: the log does not name it.
  const errors = (await databaseErrors()).slice(earlier.length);
  const statement = (report: string) => /\|STATEMENT: \s+([^]*)$/u.exec(report)?.[1]?.replace(/\s+/gu, ' ').trim() ?? 'no statement';
  const conflicted = errors.filter((report) => report.startsWith('pages|ERROR:  40001: '));
  const waited = errors.filter((report) => report.startsWith('pages|ERROR:  55P03: ') && /"?cluster_mesh"?\./u.test(statement(report)));
  const others = errors.filter((report) => !conflicted.includes(report) && !waited.includes(report));
  t.diagnostic(`${conflicts} answers 503; in the database log, ${conflicted.length} conflicts 40001, ${waited.length} lock timeouts 55P03 and ${others.length} other errors`);
  for (const [name, reports] of [['40001', conflicted], ['55P03', waited]] as const) {
    const counts = Map.groupBy(reports, statement);
    for (const [text, same] of counts) t.diagnostic(`${name}, ${same.length} times: ${text.slice(0, 160)}`);
  }
  assert.deepEqual([...new Set(others)], []);
  assert.ok(conflicts <= conflicted.length + waited.length, 'some answers 503 had another cause than the lock of a scope');
  // A run without any conflict would prove nothing about them. Change this line when defect
  // 01MADW3X3SZ8YYBGZCR0BNBC3K (lock of the scope row) is fixed: no 503 is expected then.
  assert.ok(conflicts > 0, 'two writers met on one scope at least once');

  const peakMb = Math.round(memory(readFileSync('/proc/1/status', 'utf8'), 'VmHWM'));
  const quarter = (index: number) => samples.filter(({ second }) => second >= seconds * index / 4 && second < seconds * (index + 1) / 4);
  const of = (rows: Sample[], name: keyof Sample) => rows.map((row) => row[name]);
  t.diagnostic(`${pages} pages published, read and commented; ${conflicts} comment writes answered 503 and sent again; peak ${peakMb} MiB resident`);
  for (const index of [0, 1, 2, 3]) {
    const rows = quarter(index);
    t.diagnostic(`quarter ${index + 1}: private ${median(of(rows, 'privateMb'))} MiB, resident ${median(of(rows, 'residentMb'))} MiB, ` +
      `at most ${Math.max(...of(rows, 'connections'))} connections`);
  }
  await assertServing();
  t.diagnostic(highest);
  assert.ok(pages >= seconds / 10, 'the image kept answering');
  assert.equal(threads.length, pages);
  for (const check of threads) await check();
  t.diagnostic(`${threads.length} threads read again at the end: every comment is there once`);
  // Compare after the warm-up: the first quarter fills caches and compiles code.
  const [early, late] = [quarter(1), quarter(3)];
  const growth = median(of(late, 'privateMb')) - median(of(early, 'privateMb'));
  // On a long run the caches are full by the second quarter, so little may still grow.
  assert.ok(growth <= (minutes >= 30 ? 16 : 64), `private memory grew by ${growth} MiB between the second and the last quarter`);
  assert.ok(peakMb < limitMb * 0.85, `the peak of ${peakMb} MiB stays under 85 % of the pod limit`);
  assert.ok(Math.max(...of(samples, 'connections')) <= 17, 'Pages opens at most 17 connections (design 3.5)');
  // One connection more in the last quarter is only a busier pool. A forgotten one stays.
  await delay(20_000);
  assert.deepEqual(await unused(), ['forgotten idle'], 'every connection of the image went back to its pool');
});
