import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

// Committed lock prefixes; each LLnn raises this by one.
const EXPECTED_GROUPS = 13;
const LOCK_URL = new URL('../server/comments/package-lock.json', import.meta.url);
const PLAN_URL = new URL('./fixtures/comments-lock-plan.json', import.meta.url);

interface LockGroup { prefix: string; start: string; end: string; records: number; lines: number; sha256: string }
interface LockPlan { pins: Record<string, string>; recordCount: number; recordLines: number; largestRecord: number; groupCount: number; lockSha256: string; groups: LockGroup[] }
interface LockFile { name: string; lockfileVersion: number; packages: Record<string, Record<string, unknown>> }

const sha256 = (s: string): string => createHash('sha256').update(s).digest('hex');
const canon = (o: unknown): string => JSON.stringify(o, null, 2);
const readPlan = (): LockPlan => JSON.parse(readFileSync(PLAN_URL, 'utf8')) as LockPlan;
const readLock = (): LockFile => JSON.parse(readFileSync(LOCK_URL, 'utf8')) as LockFile;

test('comments lock header pins the exact runtime set', () => {
  const plan = readPlan();
  const lock = readLock();
  assert.equal(lock.name, '@sentropic-apps/pages-comments');
  assert.equal(lock.lockfileVersion, 3);
  assert.deepEqual(lock.packages[''].dependencies, {
    '@sentropic/cluster-mesh': plan.pins['@sentropic/cluster-mesh'],
    '@sentropic/comments': plan.pins['@sentropic/comments'],
    pg: plan.pins.pg,
  });
  assert.deepEqual(lock.packages[''].devDependencies, { '@types/pg': plan.pins['@types/pg'] });
  assert.equal(plan.recordCount, 122);
  assert.equal(plan.groupCount, plan.groups.length);
});

test('committed lock prefixes match the plan', () => {
  const plan = readPlan();
  const lock = readLock();
  const raw = readFileSync(LOCK_URL, 'utf8');
  const keys = Object.keys(lock.packages).filter((k) => k !== '');
  assert.deepEqual(keys, [...keys].sort());
  const expected = plan.groups.slice(0, EXPECTED_GROUPS);
  assert.equal(keys.length, expected.reduce((n, g) => n + g.records, 0));
  let at = 0;
  for (const group of expected) {
    const slice = keys.slice(at, at + group.records);
    assert.equal(slice[0], group.start);
    assert.equal(slice.at(-1), group.end);
    const subset = Object.fromEntries(slice.map((k) => [k, lock.packages[k]]));
    assert.equal(sha256(canon(subset)), group.sha256);
    for (const key of slice) {
      const entry = lock.packages[key] as { resolved?: unknown; integrity?: unknown };
      assert.ok(entry.resolved && entry.integrity, key);
    }
    at += group.records;
  }
  const next = plan.groups[EXPECTED_GROUPS];
  if (next === undefined) {
    assert.equal(keys.length, plan.recordCount);
    assert.equal(sha256(raw), plan.lockSha256);
    // Line spans run key line through closing line: recordLines sums the committed groups' spans, largestRecord is the widest single record's.
    assert.equal(plan.recordLines, expected.reduce((n, g) => n + g.lines, 0));
    assert.equal(plan.largestRecord, Math.max(...raw.match(/\n {4}".+": \{[\s\S]*?\n {4}\},?/g)!.map((record) => record.split('\n').length - 1)));
  } else {
    assert.ok(!keys.includes(next.start), `next prefix ${next.prefix} already present`);
  }
});
