import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseProfileArgs, selectProfiles } from './update-tool-locks.mjs';

const entries = [
  { catalog: 'tool-locks.json', key: 'npm@11.16.0' },
  { catalog: 'tool-locks.json', key: '@types/node hono@4.10.7 typescript@5.4.5' },
  { catalog: 'consumer-locks.json', key: '@sentropic/auth-hono@0.15.0' },
];

test('should parse repeatable --profile flags in both forms', () => {
  assert.deepEqual(parseProfileArgs(['--write-locks', '--profile', 'hono@4.13.17', '--profile=sdk@1.32.1']),
    ['hono@4.13.17', 'sdk@1.32.1']);
  assert.deepEqual(parseProfileArgs(['--write-locks']), []);
});

test('should select every profile when no pattern is given', () => {
  assert.deepEqual(selectProfiles(entries, []).map(e => e.key),
    ['npm@11.16.0', '@types/node hono@4.10.7 typescript@5.4.5', '@sentropic/auth-hono@0.15.0']);
});

test('should select an exact profile key', () => {
  assert.deepEqual(selectProfiles(entries, ['npm@11.16.0']).map(e => e.key), ['npm@11.16.0']);
});

test('should select by substring across catalogs', () => {
  assert.deepEqual(selectProfiles(entries, ['hono@4.10.7']).map(e => e.key),
    ['@types/node hono@4.10.7 typescript@5.4.5']);
});

test('should select by catalog-qualified key', () => {
  assert.deepEqual(selectProfiles(entries, ['consumer-locks.json:@sentropic/auth-hono@0.15.0']).map(e => e.key),
    ['@sentropic/auth-hono@0.15.0']);
});

test('should deduplicate overlapping patterns', () => {
  assert.deepEqual(selectProfiles(entries, ['hono@4.10.7', '@types/node hono@4.10.7 typescript@5.4.5']).map(e => e.key),
    ['@types/node hono@4.10.7 typescript@5.4.5']);
});

test('should fail closed on an unknown pattern', () => {
  assert.throws(() => selectProfiles(entries, ['vitest@9.9.9']), /No committed tool profile/);
});
