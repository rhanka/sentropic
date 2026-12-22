// The real Pages server, in /srv/pages as in the image, under the whole program.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { connect } from 'node:net';
import { request } from 'node:http';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { freePort } from './fixtures/host.ts';
import { pagesSecrets, pagesSettings, startDatabase } from './fixtures/pages.ts';
import { startProgram } from './fixtures/program.ts';

const site = 'pages.sent-tech.ca';
const get = (port: number, path: string, host = site) => new Promise<{ status: number; body: string }>((resolve, reject) => {
  request({ host: '127.0.0.1', port, path, headers: { Host: host }, agent: false }, (response) => {
    let body = '';
    response.on('data', (chunk) => { body += chunk; });
    response.on('end', () => { resolve({ status: response.statusCode!, body }); });
  }).on('error', reject).end();
});
const opens = (port: number) => new Promise<boolean>((resolve) => {
  const socket = connect(port, '127.0.0.1', () => { socket.destroy(); resolve(true); }).on('error', () => { resolve(false); });
});

test('Pages alone serves on its port, loads nothing of Remote and needs none of its settings', { timeout: 60_000 }, async (t) => {
  const database = await startDatabase(t);
  const port = await freePort();
  const started = performance.now();
  const program = await startProgram(t, { ...pagesSettings(database.url), JOINT_FUNCTIONS: 'pages', JOINT_PAGES_PORT: String(port) },
    ['--import', fileURLToPath(new URL('./fixtures/trace-modules.ts', import.meta.url))]);
  await program.reach('pages', 'serving');
  t.diagnostic(`from the start of the process to the first service: ${Math.round(performance.now() - started)} ms`);
  assert.deepEqual(await program.functions(), { pages: { state: 'serving', ready: true, restarts: 0 } });
  assert.deepEqual([(await program.health('/startupz')).status, (await program.health('/readyz')).status], [200, 200]);

  assert.deepEqual(await get(port, '/healthz'), { status: 200, body: '{"status":"ok"}' });
  assert.equal((await get(port, '/healthz', 'other.example.test')).status, 404);
  assert.match((await get(port, '/')).body, /<title>Sentropic Pages<\/title>/u);
  assert.equal((await get(port, '/shell.js')).status, 200);

  const modules = readFileSync(`/tmp/joint-modules-${program.child.pid}`, 'utf8').trim().split('\n');
  assert.ok(modules.some((line) => line.startsWith('main ') && line.endsWith('/apps/joint/src/main.ts')), 'the main thread is traced');
  assert.ok(modules.some((line) => line === 'pages file:///srv/pages/server/app.ts'), 'the Pages thread is traced');
  assert.deepEqual(modules.filter((line) => /^remote | file:\/\/\/app\/|remote-worker|packages\/remote/u.test(line)), []);
  // The ports of Remote. No other suite of this container uses them.
  assert.deepEqual([await opens(8080), await opens(9090)], [false, false]);

  assert.equal(await program.stop(), 0);
  assert.doesNotMatch(program.output(), pagesSecrets);
});

// Known gap of Pages, not of the host: its comments connection pool has no 'error' listener
// (packages/pages/server/comments/driver.ts:81), so a lost connection ends the Pages thread once.
// The design asks for no restart at all: lower the bound to 0 when Pages listens to that error.
test('Pages that loses its database answers 503 while it is away, then serves again, in the same process', { timeout: 60_000 }, async (t) => {
  const database = await startDatabase(t);
  const port = await freePort();
  const program = await startProgram(t, { ...pagesSettings(database.url), JOINT_FUNCTIONS: 'pages', JOINT_PAGES_PORT: String(port) });
  await program.reach('pages', 'serving');
  await database.down();
  await program.reach('pages', 'unavailable');
  assert.equal((await get(port, '/readyz')).status, 503);
  assert.equal((await program.health('/readyz')).status, 503);
  assert.equal((await program.health('/livez')).status, 200);
  const { restarts } = (await program.functions()).pages!;
  assert.ok(restarts <= 1, program.output());
  await delay(3_000);
  await database.up();
  await program.reach('pages', 'serving');
  assert.equal((await program.functions()).pages!.restarts, restarts, 'nothing restarts while the database is away');
  assert.equal(program.child.exitCode, null);
  assert.doesNotMatch(program.output(), pagesSecrets);
});

test('Pages that refuses its settings is reported without any value, and the process stays up', { timeout: 60_000 }, async (t) => {
  const settings = { ...pagesSettings('postgres://pages:database-secret@127.0.0.1:1/x'), SESSION_ENCRYPTION_KEY: 'wrong-key-secret' };
  const program = await startProgram(t, { ...settings, JOINT_FUNCTIONS: 'pages' });
  await program.reach('pages', 'refused');
  assert.deepEqual([(await program.health('/startupz')).status, (await program.health('/readyz')).status], [200, 503]);
  assert.doesNotMatch(program.output() + await (await program.health('/functions')).text(), pagesSecrets);
  assert.equal(await program.stop(), 0);
});

test('without JOINT_FUNCTIONS the process refuses to start', { timeout: 20_000 }, async (t) => {
  const program = await startProgram(t, pagesSettings('postgres://pages:database-secret@127.0.0.1:1/x'));
  assert.equal((await program.exited)[0], 1);
  assert.match(program.output(), /JOINT_FUNCTIONS/u);
  assert.doesNotMatch(program.output(), pagesSecrets);
});
