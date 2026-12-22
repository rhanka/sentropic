import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { call, comment, fromPages, publish, startStack } from './fixtures/stack.ts';

type Sample = { second: number; privateMb: number; residentMb: number; connections: number };
type Pool = { query(sql: string): Promise<{ rows: { count: number }[] }>; end(): Promise<void> };

const minutes = Number(process.env.TRAFFIC_MINUTES);
assert.ok(Number.isFinite(minutes) && minutes > 0, 'TRAFFIC_MINUTES must be a positive number');
const seconds = minutes * 60;

const median = (values: number[]) => values.toSorted((a, b) => a - b)[Math.floor(values.length / 2)]!;

test(`${minutes} min of publications, reads and comments keep memory and connections flat`, async (t) => {
  for (let attempt = 0; attempt < 60; attempt += 1) {
    if (await call('/healthz').then(({ status }: { status: number }) => status === 200, () => false)) break;
    await delay(500);
  }
  const session = await startStack(t);
  const { Pool } = fromPages('pg') as { Pool: new (options: object) => Pool };
  const database = new Pool({ connectionString: process.env.DATABASE_URL, max: 1, application_name: 'traffic-gate' });
  t.after(() => database.end());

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
      await delay(Math.max(1000, seconds * 1000 / 240));
    }
  }
  await Promise.all([visitor(), visitor(), watch()]);

  const peakMb = Math.round(memory(readFileSync('/proc/1/status', 'utf8'), 'VmHWM'));
  const quarter = (index: number) => samples.filter(({ second }) => second >= seconds * index / 4 && second < seconds * (index + 1) / 4);
  const of = (rows: Sample[], name: keyof Sample) => rows.map((row) => row[name]);
  t.diagnostic(`${pages} pages published, read and commented; ${conflicts} comment writes answered 503 and sent again; peak ${peakMb} MiB resident`);
  for (const index of [0, 1, 2, 3]) {
    const rows = quarter(index);
    t.diagnostic(`quarter ${index + 1}: private ${median(of(rows, 'privateMb'))} MiB, resident ${median(of(rows, 'residentMb'))} MiB, ` +
      `at most ${Math.max(...of(rows, 'connections'))} connections`);
  }
  assert.ok(pages >= seconds / 10, 'the image kept answering');
  assert.equal(threads.length, pages);
  for (const check of threads) await check();
  t.diagnostic(`${threads.length} threads read again at the end: every comment is there once`);
  // Compare after the warm-up: the first quarter fills caches and compiles code.
  const [early, late] = [quarter(1), quarter(3)];
  const growth = median(of(late, 'privateMb')) - median(of(early, 'privateMb'));
  assert.ok(growth <= 64, `private memory grew by ${growth} MiB between the second and the last quarter`);
  assert.ok(peakMb < 700 * 0.85, `the peak of ${peakMb} MiB stays under 85 % of the pod limit`);
  assert.ok(Math.max(...of(samples, 'connections')) <= 17, 'Pages opens at most 17 connections (design 3.5)');
  assert.ok(Math.max(...of(late, 'connections')) <= Math.max(...of(early, 'connections')), 'connections do not accumulate');
});
