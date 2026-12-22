import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { comment, fromPages, ports, publish, startStack } from './fixtures/stack.ts';

type Sample = { second: number; privateMb: number; residentMb: number; connections: number };
type Pool = { query(sql: string): Promise<{ rows: { count: number; log?: string }[] }>; end(): Promise<void> };

const minutes = Number(process.env.TRAFFIC_MINUTES);
assert.ok(Number.isFinite(minutes) && minutes > 0, 'TRAFFIC_MINUTES must be a positive number');
const seconds = minutes * 60;
const names = process.env.JOINT_FUNCTIONS!.split(',');
const limitMb = names.includes('remote') ? 1024 : 700;

const median = (values: number[]) => values.toSorted((a, b) => a - b)[Math.floor(values.length / 2)]!;

/** What the program says of its functions: each one serves, and none ever started again. */
async function functions() {
  const response = await fetch(`http://127.0.0.1:${ports.health}/functions`, { signal: AbortSignal.timeout(5_000) });
  return (await response.json() as { functions: Record<string, { state: string; restarts: number }> }).functions;
}
const assertServing = async () => {
  const now = Object.entries(await functions()).map(([name, { state, restarts }]) => `${name} ${state} ${restarts}`);
  assert.deepEqual(now.sort(), names.map((name) => `${name} serving 0`).sort());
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

  // One line per error: database, severity, SQL state, message.
  async function databaseErrors() {
    const { rows } = await database.query('SELECT pg_read_file(pg_current_logfile()) AS log');
    return rows[0]!.log!.split('\n').filter((line) => /^[^|]*\|(?:ERROR|FATAL|PANIC): /u.test(line));
  }
  // The migration of Remote proves its refusals by causing them, before the image starts.
  const earlier = await databaseErrors();
  assert.deepEqual(earlier.filter((line) => line.startsWith('pages|')), []);

  const samples: Sample[] = [];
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
      WHERE datname = current_database() AND application_name <> 'traffic-gate' AND backend_type = 'client backend'`);
    samples.push({ second: elapsed(), privateMb: Math.round(memory(status, 'RssAnon')),
      residentMb: Math.round(memory(status, 'VmRSS')), connections: rows[0]!.count });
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

  // Pages hides the SQL state of a 503, so the database log tells it: every refused write
  // must be a conflict of two transactions (40001), and nothing else may have failed.
  const errors = (await databaseErrors()).slice(earlier.length);
  const serialization = errors.filter((line) => line.startsWith('pages|ERROR:  40001: '));
  assert.deepEqual([...new Set(errors.filter((line) => !serialization.includes(line)))], []);
  assert.ok(conflicts <= serialization.length, `${conflicts} answers 503 for ${serialization.length} conflicts: some had another cause`);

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
  assert.ok(Math.max(...of(late, 'connections')) <= Math.max(...of(early, 'connections')), 'connections do not accumulate');
});
