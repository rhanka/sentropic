// The Remote thread entry with a small Remote product, under the whole program.
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { freePort, until } from './fixtures/host.ts';
import { startProgram } from './fixtures/program.ts';

const root = fileURLToPath(new URL('./fixtures/remote', import.meta.url));
const secret = 'remote-secret-value';

async function start(t: TestContext, name = 'good', extra: Record<string, string> = {}) {
  const port = await freePort();
  const program = await startProgram(t, {
    ...extra, JOINT_FUNCTIONS: 'remote', JOINT_REMOTE_ROOT: root, REMOTE_CASE: name, REMOTE_SECRET: secret, REMOTE_HEALTH_PORT: String(port),
  });
  return { ...program, call: (path: string) => fetch(`http://127.0.0.1:${port}${path}`) };
}

test('Remote alone serves with its own pages and stops cleanly', { timeout: 30_000 }, async (t) => {
  const program = await start(t);
  await program.reach('remote', 'serving');
  assert.deepEqual(Object.keys(await program.functions()), ['remote']);
  assert.match(program.output(), new RegExp(`ui ${root}/dist/ui live true`, 'u'));
  assert.equal(await program.stop(), 0);
  assert.match(program.output(), /clean stop/u);
});

test('a locked Remote is shown as locked and stays reachable', { timeout: 30_000 }, async (t) => {
  const program = await start(t, 'locked');
  await program.reach('remote', 'locked');
  assert.equal((await program.health('/readyz')).status, 200);
});

test('an expired activation is a refusal: the setting is named, nothing restarts', { timeout: 30_000 }, async (t) => {
  const program = await start(t, 'expired');
  await program.reach('remote', 'refused');
  assert.match(program.output(), /remote refused its configuration: .*REMOTE_V1_EXPIRES_AT/u);
  assert.equal((await program.functions()).remote!.restarts, 0);
  assert.equal(await program.stop(), 0);
});

test('a start failure that is not a configuration refusal is retried, and its text is not logged', { timeout: 30_000 }, async (t) => {
  const program = await start(t, 'opaque');
  await program.reach('remote', 'restarting');
  await until('a second attempt', async () => (await program.functions()).remote!.restarts >= 2);
  assert.doesNotMatch(program.output(), /refused/u);
  assert.doesNotMatch(program.output(), new RegExp(secret, 'u'));
});

test('a Remote whose credential file is missing for a moment serves once the file is back', { timeout: 30_000 }, async (t) => {
  const file = join(mkdtempSync(join(tmpdir(), 'joint-')), 'credential');
  const program = await start(t, 'good', { REMOTE_CREDENTIAL_FILE: file });
  await program.reach('remote', 'restarting');
  assert.match(program.output(), /ENOENT/u);
  writeFileSync(file, secret);
  await program.reach('remote', 'serving');
  assert.equal(await program.stop(), 0);
});

test('a superseded Remote stops cleanly and never comes back', { timeout: 30_000 }, async (t) => {
  const program = await start(t);
  await program.reach('remote', 'serving');
  await program.call('/case/superseded').catch(() => undefined);
  await program.reach('remote', 'superseded');
  await delay(1_500);
  assert.match(program.output(), /clean stop/u);
  assert.deepEqual(await program.functions(), { remote: { state: 'superseded', ready: false, restarts: 0 } });
});

test('a Remote that throws comes back after one second, and the log does not quote the error', { timeout: 30_000 }, async (t) => {
  const program = await start(t);
  await program.reach('remote', 'serving');
  await program.call('/case/throw');
  await program.reach('remote', 'restarting');
  await program.reach('remote', 'serving');
  assert.equal((await program.functions()).remote!.restarts, 1);
  assert.match(program.output(), /restart in 1000 ms/u);
  assert.doesNotMatch(program.output(), new RegExp(secret, 'u'));
});

test('a Remote that does not stop is cut after 15 s, within the grace of the pod', { timeout: 30_000 }, async (t) => {
  const program = await start(t, 'stuck');
  await program.reach('remote', 'serving');
  const asked = performance.now();
  assert.equal(await program.stop(), 1);
  const waited = performance.now() - asked;
  assert.ok(waited > 14_000 && waited < 25_000, `${waited} ms`);
});
