import assert from 'node:assert/strict';
import { test } from 'node:test';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import {
  PG_IMAGE, containerName, projectName, resolveSelectionOrThrow,
  startPostgres, psql, stopPostgres, containerExists,
} from './fixtures/db-runner.mjs';

const ENV = process.env.ENV ?? 'test-a01-local';
const REQUIRE_DB = process.env.PAGES_REQUIRE_DB === '1';
const dockerOK = (() => { try { execFileSync('docker', ['info'], { stdio: 'ignore' }); return true; } catch { return false; } })();
const liveSkip = dockerOK ? false : REQUIRE_DB ? false : 'needs docker + PAGES_REQUIRE_DB=1';

test('empty Pages selections fail instead of passing silently', () => {
  assert.throws(() => resolveSelectionOrThrow([], 'test-pages-db'), /zero test files/);
  assert.deepEqual(resolveSelectionOrThrow(['a.test.ts'], 'sel'), ['a.test.ts']);
});

test('db runner pins the deployed PostgreSQL 17 image', () => {
  const yaml = readFileSync(new URL('../deploy/k8s/db/preprod/statefulset.yaml', import.meta.url), 'utf8');
  const digest = yaml.match(/image: (\S+)/)?.[1];
  assert.ok(digest?.startsWith('postgres:17-alpine@sha256:'));
  assert.equal(PG_IMAGE, digest);
});

test('db cleanup is scoped to its own test project', () => {
  assert.equal(projectName('test-a01-x'), 'sentropic-apps-test-a01-x');
  assert.ok(containerName('test-a01-x').startsWith('sentropic-apps-test-a01-x'));
  assert.ok(!containerName('test-a01-x').includes('prod'));
});

test('pinned postgres boots, answers and is cleaned up', { skip: liveSkip }, () => {
  startPostgres(ENV);
  try {
    assert.equal(psql(ENV, 'SELECT 1;').trim(), '1');
  } finally {
    stopPostgres(ENV);
  }
  assert.equal(containerExists(ENV), false);
});
