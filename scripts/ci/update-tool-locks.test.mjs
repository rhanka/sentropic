import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseAuthoringArgv, parseProfileArgs, renewCatalogs, selectProfiles } from './lock-authoring.mjs';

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

test('should parse repeatable --profile flags on renew-catalog', () => {
  const parsed = parseAuthoringArgv(['--write-locks', 'renew-catalog', '--profile', 'hono@4.13.17', '--profile=sdk@1.32.1']);
  assert.deepEqual(parsed.profiles, ['hono@4.13.17', 'sdk@1.32.1']);
  assert.equal(parseAuthoringArgv(['--write-locks', 'renew-catalog']).profiles.length, 0);
});

test('should renew only selected profiles and rewrite only touched catalogs', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ci-renew-test-'));
  try {
    const write = (name, doc) => fs.writeFileSync(path.join(dir, name), JSON.stringify(doc));
    write('tool-locks.json', { 'a@1.0.0': { manifest: { dependencies: { a: '1.0.0' } }, lock: {} } });
    write('consumer-locks.json', { 'b@2.0.0': { manifest: { dependencies: { b: '2.0.0' } }, lock: {} } });
    const calls = [];
    renewCatalogs({
      writeLocks: true,
      catalogDir: dir,
      profiles: ['a@1.0.0'],
      env: {},
      run: (args) => {
        calls.push(args);
        const prefix = args[args.indexOf('--prefix') + 1];
        fs.writeFileSync(path.join(prefix, 'package-lock.json'), JSON.stringify({ lockfileVersion: 3, packages: {} }));
        return { status: 0 };
      },
    });
    assert.equal(calls.length, 1);
    const toolDoc = JSON.parse(fs.readFileSync(path.join(dir, 'tool-locks.json')));
    assert.deepEqual(toolDoc['a@1.0.0'].lock, { lockfileVersion: 3, packages: {} });
    const consumerText = fs.readFileSync(path.join(dir, 'consumer-locks.json'), 'utf8');
    assert.equal(consumerText, JSON.stringify({ 'b@2.0.0': { manifest: { dependencies: { b: '2.0.0' } }, lock: {} } }));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
