import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer, type RequestListener, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test, type TestContext } from 'node:test';
import { checkPages, checkRemote, checkTimeoutMs, createHealthServer } from '../src/health.ts';
import { runStandIns } from './fixtures/host.ts';

async function listen(t: TestContext, server: Server): Promise<number> {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); server.closeAllConnections(); });
  return (server.address() as AddressInfo).port;
}
const answering = (t: TestContext, listener: RequestListener) => listen(t, createServer(listener));

test('the addresses follow the supervisor', async (t) => {
  const supervisor = { started: () => started, ready: () => ready, status: () => ({ pages: { state: 'serving', ready: true, restarts: 2 } as const }),
    heap: () => ({ pages: { usedMb: 80, peakMb: 120, cutMb: 384 } }) };
  let started = false;
  let ready = false;
  const port = await listen(t, createHealthServer(supervisor));
  const status = async (path: string, method = 'GET') => (await fetch(`http://127.0.0.1:${port}${path}`, { method })).status;
  assert.deepEqual([await status('/livez'), await status('/startupz'), await status('/readyz')], [200, 503, 503]);
  started = true;
  ready = true;
  assert.deepEqual([await status('/livez'), await status('/startupz'), await status('/readyz')], [200, 200, 200]);
  assert.deepEqual([await status('/other'), await status('/livez', 'POST')], [404, 405]);
  assert.deepEqual(await (await fetch(`http://127.0.0.1:${port}/functions`)).json(),
    { functions: { pages: { state: 'serving', ready: true, restarts: 2 } } });
  assert.deepEqual(await (await fetch(`http://127.0.0.1:${port}/heap`)).json(), { functions: { pages: { usedMb: 80, peakMb: 120, cutMb: 384 } } });
});

test('one function is enough to be ready, a stop ends it, and no value is shown', { timeout: 20_000 }, async (t) => {
  const host = await runStandIns(t, [{ name: 'pages', env: { STAND_IN_SECRET: 'secret-value' } }, { name: 'remote', env: { STAND_IN_START: 'refuse' } }]);
  const port = await listen(t, createHealthServer(host.supervisor));
  const get = (path: string) => fetch(`http://127.0.0.1:${port}${path}`);
  await host.reach('pages', 'serving');
  await host.reach('remote', 'refused');
  assert.deepEqual([(await get('/startupz')).status, (await get('/readyz')).status], [200, 200]);
  assert.doesNotMatch(await (await get('/functions')).text(), /secret-value|STAND_IN/u);
  const stopping = host.supervisor.stop();
  assert.equal((await get('/readyz')).status, 503);
  assert.equal((await get('/livez')).status, 200);
  await stopping;
});

test('Pages is asked with the Host header of its site', async (t) => {
  const hosts: unknown[] = [];
  const port = await answering(t, (req, res) => { hosts.push([req.url, req.headers.host]); res.end(); });
  assert.deepEqual(await checkPages({ port, host: 'pages.sent-tech.ca' }), { state: 'serving', ready: true });
  assert.deepEqual(hosts, [['/healthz', 'pages.sent-tech.ca'], ['/readyz', 'pages.sent-tech.ca']]);
});

test('Pages without its database is unavailable, never silent, even when its readiness hangs', async (t) => {
  const refusing = await answering(t, (req, res) => { res.writeHead(req.url === '/readyz' ? 503 : 200).end(); });
  assert.deepEqual(await checkPages({ port: refusing }), { state: 'unavailable', ready: false });
  const hanging = await answering(t, (req, res) => { if (req.url === '/healthz') res.end(); });
  assert.deepEqual(await checkPages({ port: hanging }, 200), { state: 'unavailable', ready: false });
});

test('silence is a closed port or a late answer', async (t) => {
  const mute = await answering(t, () => {});
  const closed = createServer();
  const port = await listen(t, closed);
  closed.close();
  for (const check of [checkPages, checkRemote]) {
    assert.equal(await check({ port: mute }, 200), undefined);
    assert.equal(await check({ port }, 200), undefined);
  }
  assert.equal(checkTimeoutMs, 5_000);
});

test('only status 200 on the first request counts as an answer', async (t) => {
  for (const status of [204, 404, 500]) {
    const port = await answering(t, (req, res) => {
      res.writeHead(req.url === '/healthz' || req.url === '/livez' ? status : 200).end();
    });
    for (const check of [checkPages, checkRemote]) assert.equal(await check({ port }), undefined, String(status));
  }
});

test('Remote is serving, locked or unavailable according to its own health', async (t) => {
  const good = { pg: true, audit: true, brokerGeneration: '7', latches: [] as string[] };
  let ready = true;
  let control: unknown = good;
  const port = await answering(t, (req, res) => {
    if (req.url === '/healthz/control') { res.end(typeof control === 'string' ? control : JSON.stringify(control)); return; }
    res.writeHead(req.url === '/readyz' && !ready ? 503 : 200).end();
  });
  const check = () => checkRemote({ port });
  assert.deepEqual(await check(), { state: 'serving', ready: true });
  control = { ...good, latches: ['recovery_required'] };
  assert.deepEqual(await check(), { state: 'locked', ready: true });
  for (const broken of [{ ...good, pg: false }, { ...good, audit: false }, { ...good, brokerGeneration: null }, 'not json']) {
    control = broken;
    assert.deepEqual(await check(), { state: 'unavailable', ready: true });
  }
  control = good;
  ready = false;
  assert.deepEqual(await check(), { state: 'unavailable', ready: false });
});
