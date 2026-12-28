import test from 'node:test';
import assert from 'node:assert/strict';
import { connect, Socket } from 'node:net';
import { randomInt } from 'node:crypto';
import { networkInterfaces } from 'node:os';
import { Hono } from 'hono';
import { parseConfig } from './config.ts';
import { serve } from './host.ts';
import type { Entry } from './registry.ts';

const port = randomInt(20000, 25998);
const host = { health: port + 1, cpuMilli: 100, memoryMi: 128 };
const slot = {
  id: 'one', use: 'fake', port, mode: 'local', hosts: ['one.test', '{uuid}.one.test'],
  mount: '/', limits: { cpuMilli: 100, memoryMi: 128, oldMi: 64 }, options: {}, bindings: { key: 'secret-v1' }
};
const second = { ...slot, id: 'two', hosts: ['two.test'] };
const file = { version: 1, instance: 'test', replicas: 1, host, modules: [slot], migrations: [] };
const raw = JSON.stringify(file);
let loads = 0, closes = 0;
const generations = new Set();
const cancelled = Promise.withResolvers<void>();
const fake: Entry = {
  bindings: ['key'], namespace: '/chat',
  parse(options) { if (Object.keys(options).length) throw Error('secret'); return options; },
  async load() {
    loads++;
    return async ({ slot }) => ({
      stop() {},
      close: async () => { closes++; }, state: () => 'serving',
      module: {
        namespace: '/chat', enabled: true,
        createRouter({ generationId }) {
          generations.add(generationId);
          return new Hono().get('/x', c => c.text(slot.id + (c.env as { incoming: import('node:http').IncomingMessage; }).incoming.url))
            .post('/echo', c => new Response(c.req.raw.body))
            .post('/api/v1/kill', c => c.text('stop received'))
            .get('/wait', c => {
              c.req.raw.signal.addEventListener('abort', () => cancelled.resolve());
              return new Response(new ReadableStream({ start(controller) { controller.enqueue(new Uint8Array([1])); } }));
            });
        },
        createUpgrade({ generationId }) {
          generations.add(generationId);
          return { paths: ['/ws'], handle(_, { socket, head }) { socket.end('accepted ' + head); } };
        },
      }
    });
  }
};
const registry = new Map([['fake', fake], ['unused', { ...fake, load: async () => { throw Error('disabled'); } }]]);
const parse = (data: unknown) => parseConfig(JSON.stringify(data), registry);
test('closed config, redaction, duplicate keys and references before loading', () => {
  for (const patch of [{ version: 2 }, { secret: true }, { modules: [] }, { host: { ...host, health: port } },
  { migrations: [{ id: 'missing', target: 'secret' }] }]) assert.throws(() => parse({ ...file, ...patch }));
  for (const patch of [{ bindings: {} }, { options: { secret: true } }, { bindings: { key: '../secret' } },
  { use: 'secret' }, { limits: { ...slot.limits, extra: 1 } }, { mount: '/a/..' }, { hosts: ['A'] }, { port: 0 }])
    assert.throws(() => parse({ ...file, modules: [{ ...slot, ...patch }] }), /^(?!.*secret).*invalid/i);
  for (const [patch, msg] of [[{ mode: 'isolated' }, /invalid mode/], [{ use: 'auth' }, /not available yet/]] as const)
    assert.throws(() => parse({ ...file, modules: [{ ...slot, ...patch }] }), msg);
  assert.throws(() => parseConfig(raw.replace('"key"', '"k\\u0065y":"secret","key"'), registry), /duplicate/);
  for (const name of ['one.test', '{uuid}.one.test', '01234567-1234-1234-1234-123456789abc.one.test'])
    assert.throws(() => parse({ ...file, modules: [slot, { ...second, hosts: [name] }] }));
  assert.equal(loads, 0);
});
function wire(name: string, target = '/x?a', extra = '', method = 'GET') {
  return new Promise<string>((resolve, reject) => {
    const s: Socket = connect(port, '127.0.0.1', () => s.write(method + ' ' + target + ' HTTP/1.1\r\nHost: ' + name + '\r\nConnection: ' + (extra ? 'Upgrade' : 'close') + '\r\n' + extra + '\r\n' + (extra ? 'hello' : '')));
    let data = '';
    s.on('data', chunk => data += chunk).on('end', () => resolve(data)).on('error', reject);
  });
}
test('shared listener, raw target, streaming, upgrade, private health and drain', { timeout: 4000 }, async t => {
  const app = await serve(parse({ ...file, modules: [slot, second, { ...second, id: 'three', hosts: ['127.0.0.1'], port: port + 2 }] }));
  t.after(() => app.close());
  assert.match(await wire('one.test'), /one\/x\?a/);
  assert.match(await wire('two.test:' + port), /two\/x/);
  assert.match(await wire('01234567-1234-1234-1234-123456789abc.one.test'), /one\/x/);
  for (const name of ['bad.one.test', 'one.test:12', 'one.test\r\nHost: two.test'])
    assert.match(await wire(name), /^HTTP\/1.1 4/);
  assert.equal(await wire('two.test', '/ws', 'Upgrade: websocket\r\n'), 'accepted hello');
  assert.match(await wire('bad.test', '/ws', 'Upgrade: websocket\r\n'), /^HTTP\/1.1 4/);
  assert.match(await wire('one.test', '/functions'), /^HTTP\/1.1 404/);
  const body = 'stream'.repeat(50000);
  assert.equal(await (await fetch('http://127.0.0.1:' + (port + 2) + '/echo', { method: 'POST', body })).text(), body);
  const pending: Socket = connect(port, "127.0.0.1", () => pending.write("GET /wait HTTP/1.1\r\nHost: one.test\r\n\r\n"));
  pending.once("data", () => pending.destroy());
  await cancelled.promise;
  assert.equal((await probe('/readyz')).status, 200);
  assert.equal((await probe('/livez')).status, 200);
  const status = await (await probe('/functions')).text();
  assert.doesNotMatch(status, /secret/);
  assert.match(status, /[a-f0-9]{64}/);
  assert.equal(generations.size, 1);
  assert.equal(loads, 3);
  await app.close();
  assert.equal(closes, 3);
});

test('disjoint mounts share a host, shadowing and missing migrations fail', async t => {
  const other: Entry = {
    ...fake, namespace: '/gw', migration: true, async load() {
      const factory = await fake.load();
      return async input => {
        const service = await factory(input);
        return { ...service, module: { ...service.module, namespace: '/gw' } };
      };
    }
  };
  const catalog = new Map(registry).set('other', other);
  const modules = [{ ...slot, mount: '/a' }, { ...second, use: 'other', hosts: ['one.test'], mount: '/b' }];
  const config = () => parseConfig(JSON.stringify({ ...file, modules, migrations: [{ id: 'two', target: 'db-v1' }] }), catalog);
  assert.throws(() => parseConfig(JSON.stringify({ ...file, modules }), catalog), /migrations/);
  modules[1].mount = '/a/b';
  assert.throws(config, /mount/);
  modules[1].mount = '/b';
  const app = await serve(config());
  t.after(() => app.close());
  assert.match(await wire('one.test', '/a/x'), /one\/a\/x/);
  assert.match(await wire('one.test', '/b/x'), /two\/b\/x/);
  assert.equal(await wire('one.test', '/b/ws', 'Upgrade: websocket\r\n'), 'accepted hello');
});

const probe = (path: string) => fetch('http://127.0.0.1:' + host.health + path);
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
function pair(entry: Entry) {
  return parseConfig(JSON.stringify({ ...file, modules: [slot, { ...second, use: 'other' }] }),
    new Map(registry).set('other', entry));
}

test('a started but unavailable module receives emergency stop and upgrades', async t => {
  const factory = await fake.load();
  const app = await serve(pair({ ...fake, load: async () => async input => ({
    ...await factory(input), state: () => 'unavailable'
  }) }));
  t.after(() => app.close());
  assert.equal((await probe('/readyz')).status, 503);
  assert.match(await wire('two.test', '/api/v1/kill', '', 'POST'), /stop received/);
  assert.equal(await wire('two.test', '/ws', 'Upgrade: websocket\r\n'), 'accepted hello');
});

