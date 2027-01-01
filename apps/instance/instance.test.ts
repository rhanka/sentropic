import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { connect, Server, Socket } from 'node:net';
import { Agent, createServer, request } from 'node:http';
import { once } from 'node:events';
import { channel } from 'node:diagnostics_channel';
import { createHash, randomInt, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import type { Duplex } from 'node:stream';
import { networkInterfaces } from 'node:os';
import { Hono } from 'hono';
import type { HttpBindings } from '@hono/node-server';
import { ChatViews } from '../../packages/remote/src/chat/views.ts';
import { workstationRegistration } from '../../packages/remote/src/config/client-profile.ts';
import { readRemoteConfig } from '../../packages/remote/src/config/startup.ts';
import { mountChatCommands } from '../../packages/remote/src/server/chat-command-routes.ts';
import { createRemoteMeshRouterFromHandler, createRemoteNodeHandler } from '../../packages/remote/src/server/mesh.ts';
import { nodeToWebStream } from '../../packages/remote/src/server/stream-bridge.ts';
import { parseConfig } from './config.ts';
import { serve } from './host.ts';
import { probePath } from './relay.ts';
import { onSigterm } from './shutdown.ts';
import type { Entry } from './registry.ts';
import { pages } from './uses/pages.ts';
import { remote, remoteSettings } from './uses/remote.ts';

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
  bindings: ['key'], namespace: '/chat', contract: 7,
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

test('Pages claims just the site pair or both configured host pairs', () => {
  const siteHost = 'preprod.pages.sent-tech.ca';
  const publicBase = 'preprod.pages-sent-tech.ca';
  const siteHosts = [siteHost, '{uuid}.' + siteHost];
  const hosts = [...siteHosts, publicBase, '{uuid}.' + publicBase];
  const baseOptions = { OIDC_ISSUER: 'https://idp.example.test', PAGES_ARTIFACTS: 'on' };
  const options = { ...baseOptions, PAGES_PUBLIC_BASE: publicBase, PAGES_REPORT_CONTACT: 'reports@example.test' };
  const derived = { PUBLIC_URL: 'https://' + siteHost, PAGES_RAW_BASE: siteHost, PAGES_COMMENTS: 'on' };
  assert.deepEqual(pages.parse({ ...baseOptions, PAGES_PUBLIC_BASE: siteHost }, siteHosts, '/'),
    { ...baseOptions, PAGES_PUBLIC_BASE: siteHost, ...derived });
  assert.deepEqual(pages.parse(options, hosts, '/'), { ...options, ...derived });
  assert.throws(() => pages.parse(baseOptions, hosts, '/'));
  assert.throws(() => pages.parse(options, siteHosts, '/'));
  assert.throws(() => pages.parse(options, [...siteHosts, publicBase, 'other.example.test'], '/'));
  assert.throws(() => pages.parse({ ...options, PAGES_REPORT_CONTACT: '' }, hosts, '/'));
});

test('Remote accepts an absent end date, keeps a given one and refuses empty values', () => {
  const hosts = ['preprod.remote.example.test'];
  const base = {
    REMOTE_CLUSTER_PROFILE: 'qualification',
    REMOTE_MESH_ID: 'example-mesh',
    REMOTE_TENANT_ID: 'example-tenant',
    REMOTE_OWNER_USER_ID: 'subject-439',
    REMOTE_AUTH_ALLOWED_USER_IDS: 'subject-439',
    REMOTE_PINNED_NODE_ID: 'ws-765',
    REMOTE_UTC_ERROR_BOUND_MS: '100',
    REMOTE_OIDC_ISSUER: 'https://identity.example.test',
    REMOTE_OIDC_CLIENT_ID: 'example-broker',
  };
  const derived = {
    REMOTE_PUBLIC_ORIGIN: 'https://' + hosts[0],
    REMOTE_OIDC_REDIRECT_URI: 'https://' + hosts[0] + '/auth/callback',
    REMOTE_AUDIT_BACKEND: 'postgres',
  };
  const endless = remote.parse(base, hosts, '/');
  assert.deepEqual(endless, { ...base, ...derived });
  assert.equal(Object.hasOwn(endless as object, 'REMOTE_V1_EXPIRES_AT'), false);
  const expiresAt = '2027-01-08T00:00:00.000Z';
  assert.deepEqual(remote.parse({ ...base, REMOTE_V1_EXPIRES_AT: expiresAt }, hosts, '/'),
    { ...base, REMOTE_V1_EXPIRES_AT: expiresAt, ...derived });
  for (const bad of ['', '   ', null]) {
    assert.throws(() => remote.parse({ ...base, REMOTE_V1_EXPIRES_AT: bad }, hosts, '/'), /invalid options/);
  }
});

test('Remote takes the workstation client and refuses a bad one by name', async () => {
  const data = JSON.parse(await readFile(new URL('./examples/preproduction.json', import.meta.url), 'utf8'));
  const options = data.modules[0].options;
  delete options.REMOTE_V1_EXPIRES_AT;
  const read = () => readRemoteConfig(remoteSettings(parseConfig(JSON.stringify(data)).modules[0]));
  assert.equal(read().workstationClientId, undefined);
  options.REMOTE_WORKSTATION_CLIENT_ID = 'remote-workstation';
  const site = read();
  const registration = workstationRegistration(site, Date.now)!;
  assert.equal(registration.clientId, 'remote-workstation');
  assert.equal(registration.audience, site.publicOrigin + '/enrolment/v1');
  assert.equal(JSON.parse(registration.profile()).clusterId, site.meshId);
  for (const bad of ['', 'two words', null, 7, options.REMOTE_OIDC_CLIENT_ID]) {
    options.REMOTE_WORKSTATION_CLIENT_ID = bad;
    assert.throws(read, { message: 'invalid options.REMOTE_WORKSTATION_CLIENT_ID' });
  }
});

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
function wire(name: string, target = '/x?a', extra = '', method = 'GET', targetPort = port) {
  return new Promise<string>((resolve, reject) => {
    const s: Socket = connect(targetPort, '127.0.0.1', () => s.write(method + ' ' + target + ' HTTP/1.1\r\nHost: ' + name + '\r\nConnection: ' + (extra ? 'Upgrade' : 'close') + '\r\n' + extra + '\r\n' + (extra ? 'hello' : '')));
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
  const contract = '/assets/instance-contract.json';
  const response = await wire('one.test', contract);
  assert.match(response, /^HTTP\/1.1 200/);
  assert.deepEqual(JSON.parse(response.split('\r\n\r\n')[1]), { id: 'one', contract: 7 });
  assert.match(await wire('01234567-1234-1234-1234-123456789abc.one.test', contract), /^HTTP\/1.1 404/);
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

test('{domain} is tried last, for one module, and never takes a name of the platform', async t => {
  const open = { ...second, hosts: ['{domain}', 'pages.example.test', '{uuid}.pages.example.test'],
    refusedDomains: ['Example.test.', 'one.test'] };
  const third = { ...second, id: 'three', hosts: ['control.example.test'], port: port + 2 };
  for (const other of [third, { ...third, port }, { ...third, port, mount: '/b' }])
    assert.throws(() => parse({ ...file, modules: [{ ...open, mount: other.mount === '/b' ? '/a' : '/' },
      { ...other, hosts: ['{domain}'], refusedDomains: ['example.test'] }] }), /hosts/);
  for (const name of ['{domain}.example.test', 'www.{domain}', '{domain}{uuid}', '{Domain}'])
    assert.throws(() => parse({ ...file, modules: [{ ...second, hosts: [name] }] }), /hosts/);
  assert.throws(() => parse({ ...file, modules: [{ ...open, hosts: ['{domain}', '{domain}'] }] }), /hosts/);
  // The list goes with {domain}, is made of names, and covers each host of the instance.
  for (const modules of [[{ ...open, refusedDomains: undefined }], [{ ...second, refusedDomains: ['example.test'] }],
    ...[[], 'example.test', ['test'], ['https://example.test'], [7], ['pages.example.test', 'one.test']]
      .map(refusedDomains => [{ ...open, refusedDomains }, slot, third])])
    assert.throws(() => parse({ ...file, modules }), /invalid (modules fields|modules\.|refusedDomains)/);
  assert.deepEqual(parse({ ...file, modules: [open, slot, third] }).modules[0].refusedDomains, ['example.test', 'one.test']);
  // {domain} comes first in the file: the order of the file must not matter.
  const app = await serve(parse({ ...file, modules: [open, slot, third] }));
  t.after(() => app.close());
  const id = '01234567-1234-1234-1234-123456789abc';
  for (const name of ['www.other.test', 'other.test', 'xn--caf-dma.test', id + '.other.test', 'www.other.test:' + port,
    'pages.example.test', id + '.pages.example.test']) assert.match(await wire(name), /two\/x\?a/, name);
  for (const name of ['one.test', id + '.one.test']) assert.match(await wire(name), /one\/x\?a/, name);
  const long = ('a'.repeat(63) + '.').repeat(4);
  for (const name of ['control.example.test', 'example.test', 'new.example.test', 'x.pages.example.test', 'www.one.test',
    'localhost', '127.0.0.1', '[::1]', 'other.test.', 'Other.test', 'other.0a', '-a.test', 'a..test', 'a_b.test', '*.other.test',
    '{domain}', '{uuid}.other.test', 'a'.repeat(64) + '.test', long + 'test', ''])
    assert.match(await wire(name), /^HTTP\/1.1 4/, name);
  assert.match(await wire('www.other.test', '/x', '', 'GET', port + 2), /^HTTP\/1.1 421/);
  assert.equal(await wire('www.other.test', '/ws', 'Upgrade: websocket\r\n'), 'accepted hello');
  assert.match(await wire('www.other.test', '/assets/instance-contract.json'), /^HTTP\/1.1 404/);
});

test('the Pages slot requires its own domains host, namespace and public base together', () => {
  const site = 'pages.sent-tech.ca';
  const fixed = [site, '{uuid}.' + site];
  const open = [...fixed, '{domain}'];
  const base = { OIDC_ISSUER: 'https://issuer.example', PAGES_ARTIFACTS: 'on', PAGES_PUBLIC_BASE: site };
  const enabled = { ...base, PAGES_OWN_DOMAINS: 'pages-domains-prod' };
  assert.doesNotThrow(() => pages.parse(base, fixed, '/'));
  assert.doesNotThrow(() => pages.parse(enabled, open, '/'));
  assert.throws(() => pages.parse(enabled, fixed, '/'));
  assert.throws(() => pages.parse(base, open, '/'));
  const { PAGES_PUBLIC_BASE: _publicBase, ...withoutBase } = enabled;
  assert.throws(() => pages.parse(withoutBase, open, '/'));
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

async function uploadHost(t: TestContext) {
  const socketPath = '/tmp/' + randomUUID();
  const calls: string[] = [];
  const refused = Promise.withResolvers<void>();
  const worker = createServer((req, res) => {
    if (req.url === probePath) return res.writeHead(204).end();
    calls.push(req.url!);
    if (req.url === '/held') return res.write('held');
    if (req.method === 'GET') return res.end('ok');
    if (req.url === '/complete') return req.resume().once('end', () => res.end('ok'));
    if (req.url === '/partial' || req.url === '/partial-chunked') {
      res.writeHead(403, req.url === '/partial' ? { 'Content-Length': 30 } : { 'Transfer-Encoding': 'chunked' });
      return res.write('partial', () => res.destroy());
    }
    res.once('finish', refused.resolve);
    res.writeHead(403, { Connection: 'close', 'Content-Length': 7 }).end('refused');
  });
  await once(worker.listen(socketPath), 'listening');
  t.after(() => { worker.close(); worker.closeAllConnections(); });
  const local: Entry = { ...fake, namespace: '/apps', load: async () => async () => ({
    state: () => 'serving', stop() {}, async close() {},
    module: { enabled: true, namespace: '/apps', createRouter(authority) {
      const router = createRemoteMeshRouterFromHandler(async () => assert.fail('unexpected admission'),
        ['/deny'], { ...authority, generationId: authority.generationId! });
      return router.post('/unread', c => {
        // Remote can also refuse after creating its Fetch body, without consuming it.
        nodeToWebStream((c.env as HttpBindings).incoming);
        return c.text('refused', 403);
      });
    } }
  }) };
  const site = { ...second, mode: 'worker', limits: { ...slot.limits, connections: 1, bufferKiB: 32 } };
  const modules = [{ ...slot, use: 'remote' }, site];
  const config = parseConfig(JSON.stringify({ ...file, modules }), new Map<string, Entry>([
    ['remote', local], ['fake', { ...fake, async worker() { throw Error('worker in host'); } }]
  ]));
  config.modules[1].relay!.socketPath = socketPath;
  const app = await serve(config);
  t.after(app.close);
  return { app, calls, refused: refused.promise };
}

test('a streaming TCP proxy can finish writing after the worker refuses an upload', { timeout: 3000 }, async t => {
  const { calls, refused } = await uploadHost(t);
  const agent = new Agent({ keepAlive: true });
  const proxy = createServer((req, res) => {
    const out = request({ host: '127.0.0.1', port, agent, method: 'POST', path: '/upload',
      headers: { Host: 'two.test', 'Content-Length': req.headers['content-length']! } });
    // Delay reading the answer until the proxy has sent the remaining bytes.
    out.on('socket', socket => socket.pause());
    out.on('finish', () => out.socket!.resume());
    out.on('response', reply => { res.writeHead(reply.statusCode!); reply.pipe(res); });
    out.on('error', () => { if (!res.headersSent) res.writeHead(502).end(); });
    req.pipe(out);
  });
  await once(proxy.listen(0, '127.0.0.1'), 'listening');
  t.after(() => { agent.destroy(); proxy.close(); proxy.closeAllConnections(); });
  const address = proxy.address();
  assert.ok(address && typeof address !== 'string');
  const size = 1024 * 1024;
  const client = request({ host: '127.0.0.1', port: address.port, method: 'POST', headers: { 'Content-Length': size } });
  const response = once(client, 'response');
  client.write('x');
  await refused;
  await sleep(10);
  client.end(Buffer.alloc(size - 1));
  const [reply] = await response;
  let body = '';
  for await (const chunk of reply) body += chunk;
  assert.equal(reply.statusCode, 403);
  assert.equal(body, 'refused');
  assert.deepEqual(calls, ['/upload']);
});

test('early refusals close after the upload, without holding a slot or accepting another request', { timeout: 3000 }, async t => {
  const { calls } = await uploadHost(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const [name, path, status] of [
    ['two.test', '/upload', 403], ['one.test', '/deny', 403], ['two.test', probePath, 404],
    ['two.test', '/invalid', 400], ['unknown.test', '/', 421], ['two.test', '/busy', 503]
  ] as const) {
    if (status === 503) {
      const held = connect(port, '127.0.0.1');
      t.after(() => { held.destroy(); });
      held.write('GET /held HTTP/1.1\r\nHost: two.test\r\n\r\n');
      await once(held, 'data');
    }
    const socket = connect(port, '127.0.0.1');
    t.after(() => { socket.destroy(); });
    const ended = once(socket, 'end');
    const connection = status === 400 ? 'Host' : 'keep-alive';
    socket.write(`POST ${path} HTTP/1.1\r\nHost: ${name}\r\nConnection: ${connection}\r\nContent-Length: 2\r\n\r\nx`);
    let reply = '';
    socket.on('data', chunk => { reply += chunk; });
    await once(socket, 'data');
    if (status !== 503) assert.match(await wire('two.test', '/next'), /^HTTP\/1.1 200/);
    else assert.equal((await probe('/readyz')).status, 200);
    assert.equal(socket.readableEnded, false);
    socket.write('yGET /unwanted HTTP/1.1\r\nHost: two.test\r\n\r\n');
    await ended;
    assert.ok(reply.startsWith('HTTP/1.1 ' + status));
    assert.match(reply, /connection: close/i);
    if (name === 'one.test') assert.match(reply, /authority_refused/);
    assert.equal(reply.split('HTTP/1.1').length, 2);
  }
  assert.deepEqual(calls, ['/upload', ...Array(5).fill('/next'), '/held']);
});

test('a trickling upload cannot extend the deadline or delay SIGTERM', { timeout: 2000 }, async t => {
  const { app } = await uploadHost(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  async function open() {
    const socket = connect(port, '127.0.0.1');
    t.after(() => { socket.destroy(); });
    socket.write('POST /upload HTTP/1.1\r\nHost: two.test\r\nTransfer-Encoding: chunked\r\n\r\n1\r\nx\r\n');
    const [reply] = await once(socket, 'data');
    assert.match(reply.toString(), /^HTTP\/1.1 403/);
    return socket;
  }
  const first = await open();
  const ended = once(first, 'end');
  t.mock.timers.tick(499);
  first.write('1\r\ny\r\n');
  assert.match(await wire('two.test'), /^HTTP\/1.1 200/);
  assert.equal(first.readableEnded, false);
  t.mock.timers.tick(1);
  await ended;
  const abandoned = await open();
  let extra = '';
  abandoned.on('data', chunk => { extra += chunk; });
  abandoned.end();
  await once(abandoned, 'end');
  assert.doesNotMatch(extra, /HTTP\/1\.1/);
  const second = await open();
  const stopped = once(second, 'end');
  t.after(onSigterm(app.close));
  process.emit('SIGTERM');
  await Promise.all([app.close(), stopped]);
});

test('discard drains an unread Remote stream', { timeout: 3000 }, async t => {
  await uploadHost(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const remote = await unfinished(t, '/unread', 'Content-Length: 1048577', 'x', 'one.test');
  assert.match(remote.reply, /^HTTP\/1.1 403/);
  const ended = once(remote.socket, 'end');
  remote.socket.write(Buffer.alloc(1024 * 1024));
  await ended;
});

function onResponseFinish(t: TestContext, watch: (socket: Socket, status: number) => void) {
  const finishes = channel('http.server.response.finish');
  const observe = (event: unknown) => {
    const { socket, response } = event as { socket: Socket; response: HttpBindings['outgoing'] };
    watch(socket, response.statusCode);
  };
  finishes.subscribe(observe);
  t.after(() => { finishes.unsubscribe(observe); });
}

for (const [status, chunked, mib] of [
  [403, false, 64], [403, true, 64], [421, false, 2], [400, false, 2], [404, false, 2], [404, true, 2]
] as const) {
  test(`${status} has a ${mib} MiB wire budget for a ${chunked ? 'chunked' : 'fixed'} upload`, async t => {
    await uploadHost(t);
    t.mock.timers.enable({ apis: ['setTimeout'] });
    let peer: Socket;
    onResponseFinish(t, socket => { if (socket.localPort === port) peer = socket; });
    const block = Buffer.alloc(64 * 1024);
    if (chunked) {
      // 65,528 bytes of payload and eight of chunk framing in each 64 KiB.
      block.write('fff8\r\n');
      block.write('\r\n', block.length - 2);
    }
    const path = status === 404 ? probePath : '/unread';
    const name = status === 421 ? 'unknown.test' : status === 403 ? 'one.test' : 'two.test';
    const headers = chunked ? 'Transfer-Encoding: chunked' : 'Content-Length: 100000000';
    const upload = await unfinished(t, path, headers + (status === 400 ? '\r\nConnection: Host' : ''),
      chunked ? '1\r\nx\r\n' : 'x', name);
    const { socket } = upload;
    assert.ok(upload.reply.startsWith('HTTP/1.1 ' + status));
    const server = peer!;
    const limit = mib * 1024 * 1024;
    const threshold = server.bytesRead + limit;
    for (let sent = 0; sent < limit - block.length; sent += block.length) {
      if (!socket.write(block)) await once(socket, 'drain');
    }
    assert.equal(socket.readableEnded, false);
    socket.write(block.subarray(0, -1));
    while (server.bytesRead < threshold - 1 && !server.destroyed) await once(server, 'data');
    assert.equal(server.bytesRead, threshold - 1);
    assert.equal(server.destroyed, false);
    const closed = new Promise<void>(resolve => socket.once('close', () => resolve()));
    socket.on('error', (error: NodeJS.ErrnoException) => assert.ok(['EPIPE', 'ECONNRESET'].includes(error.code!)));
    const crossing = once(server, 'data');
    socket.write(block.subarray(-1));
    await crossing;
    assert.equal(server.bytesRead, threshold);
    assert.ok(server.destroyed, 'connection still open at the wire limit');
    await closed;
  });
}

test('completed uploads reuse the connection and a truncated refusal stays incomplete', { timeout: 2000 }, async t => {
  await uploadHost(t);
  const agent = new Agent({ keepAlive: true, maxSockets: 1 });
  t.after(() => agent.destroy());
  const options = { host: '127.0.0.1', port, agent, method: 'POST', headers: { Host: 'two.test', 'Content-Length': 4 } };
  for (const reused of [false, true]) {
    const client = request({ ...options, path: '/complete' });
    client.end('body');
    const [reply] = await once(client, 'response');
    reply.resume();
    await once(reply, 'end');
    assert.equal(reply.statusCode, 200);
    assert.equal(client.reusedSocket, reused);
  }
  for (const path of ['/partial', '/partial-chunked']) {
    const client = request({ ...options, path });
    client.write('x');
    const [reply] = await once(client, 'response');
    assert.equal(reply.statusCode, 403);
    reply.resume();
    await assert.rejects(once(reply, 'end'), { code: 'ECONNRESET' });
    assert.equal(reply.complete, false);
  }
});

function pair(entry: Entry) {
  return parseConfig(JSON.stringify({ ...file, modules: [slot, { ...second, use: 'other' }] }),
    new Map(registry).set('other', entry));
}

async function localHost(t: TestContext, router: Hono) {
  const app = await serve(pair({ ...fake, load: async () => async () => ({
    state: () => 'serving', stop() {}, async close() {},
    module: { namespace: '/chat', enabled: true, createRouter: () => router }
  }) }));
  t.after(app.close);
  return app;
}

async function unfinished(t: TestContext, path: string, headers = 'Content-Length: 2', body = 'x', name = 'two.test', method = 'POST') {
  const socket = connect(port, '127.0.0.1');
  t.after(() => { socket.destroy(); });
  let reply = '';
  const head = Promise.withResolvers<void>();
  socket.on('data', chunk => {
    reply += chunk;
    if (reply.includes('\r\n\r\n')) head.resolve();
  });
  const closed = () => head.reject(Error('closed before response headers'));
  socket.once('close', closed);
  socket.once('error', head.reject);
  socket.write(`${method} ${path} HTTP/1.1\r\nHost: ${name}\r\n${headers}\r\n\r\n${body}`);
  await head.promise;
  socket.off('close', closed);
  socket.off('error', head.reject);
  return { socket, get reply() { return reply; } };
}

for (const status of [200, 302]) {
  test(`an early ${status} keeps its promised connection for the next request`, async t => {
    await localHost(t, new Hono().post('/redirect', c => c.redirect('/x')));
    const agent = new Agent({ keepAlive: true, maxSockets: 1 });
    t.after(() => agent.destroy());
    const options = { host: '127.0.0.1', port, agent };
    const client = request({ ...options, method: 'POST', path: status === 200 ? '/api/v1/kill' : '/redirect',
      headers: { Host: status === 200 ? 'one.test' : 'two.test', 'Content-Length': 2 } });
    client.write('x');
    const [reply] = await once(client, 'response');
    reply.resume();
    await once(reply, 'end');
    assert.equal(reply.statusCode, status);
    assert.equal(reply.headers.connection, 'keep-alive');
    client.end('y');
    await once(client, 'close');
    const next = request({ ...options, path: '/x', headers: { Host: 'one.test' } });
    next.end();
    const [again] = await once(next, 'response');
    again.resume();
    await once(again, 'end');
    assert.equal(again.statusCode, 200);
    assert.ok(next.reusedSocket);
  });
}

test('an early success with Connection: close uses the normal Node close', async t => {
  await nativeHost(t, ({ outgoing }) => outgoing.writeHead(204, { Connection: 'close' }).end());
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const upload = await unfinished(t, '/');
  assert.match(upload.reply, /^HTTP\/1.1 204/);
  await wire('one.test');
  assert.ok(upload.socket.readableEnded);
});

test('96 unfinished contract GETs leave room for a refused upload', async t => {
  await uploadHost(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const contracts = [];
  for (let i = 0; i < 96; i++) {
    const contract = await unfinished(t, '/assets/instance-contract.json', 'Content-Length: 1000', 'x', 'two.test', 'GET');
    assert.match(contract.reply, /^HTTP\/1.1 200/);
    contracts.push(contract.socket);
  }
  const upload = await unfinished(t, '/upload');
  assert.match(upload.reply, /^HTTP\/1.1 403/);
  await wire('two.test');
  t.mock.timers.tick(499);
  assert.equal(upload.socket.readableEnded, false);
  const ended = once(upload.socket, 'end');
  t.mock.timers.tick(1);
  await ended;
  assert.ok(contracts.every(socket => !socket.readableEnded));
  for (const socket of contracts) socket.end('x'.repeat(999));
});

test('Remote answers 413 after cancelling the reader of an oversized chunked chat message', async t => {
  const origin = 'https://two.test';
  const session = { siteSessionId: 'session', expiresAt: Date.now() + 60000, meshId: 'mesh', tenantId: 't', userId: 'u' };
  const root = new Hono();
  mountChatCommands(root, {
    origin, views: new ChatViews(), verifyOwnerSession: async () => session,
    resolveChatView: () => ({ ...session, nodeId: 'node', enrolmentRef: 'enrolled', sid: 'sid', generation: 'one',
      incarnation: 'one', chatViewRef: 'view', channelId: 'a', connectionId: 'c', ch: 1 }),
    submit: async () => assert.fail('oversized message submitted')
  });
  const handler = createRemoteNodeHandler(root, { origin });
  let cancelled = false, incoming: HttpBindings['incoming'];
  await localHost(t, createRemoteMeshRouterFromHandler(async (req, res) => {
    incoming = req;
    res.once('finish', () => { cancelled = req.destroyed && !req.complete && req.socket === null; });
    await handler(req, res);
  }, ['/api/v1/chat'], {
    generationId: 'test', receipts: { async append() {} },
    context: { verify: async input => ({ ...input,
      principal: { principalId: 'u', kind: 'human', verifierId: 'test' },
      workspace: { bindingId: 'b', workspaceId: 'w', revision: '1' },
      scopes: ['remote.control'], policyRevision: '1', issuedAt: new Date().toISOString()
    }) }
  }));
  const headers = ['Transfer-Encoding: chunked', 'Origin: ' + origin, 'Content-Type: application/json',
    'X-Remote-View: view', 'X-Remote-Epoch: 1', 'X-Remote-Revision: 1', 'Idempotency-Key: message'];
  const message = JSON.stringify({ content: 'x'.repeat(16_385) });
  const upload = await unfinished(t, '/api/v1/chat/sessions/sid/messages', headers.join('\r\n'),
    message.length.toString(16) + '\r\n' + message + '\r\n');
  assert.match(upload.reply, /^HTTP\/1.1 413/);
  assert.match(upload.reply, /Sentropic-Chat-Protocol: 1/i);
  assert.ok(cancelled);
  const ended = once(upload.socket, 'end');
  // Further chunks cause the HTTP parser to pause again on the destroyed stream.
  upload.socket.write('20000\r\n' + ' '.repeat(128 * 1024) + '\r\n0\r\n\r\n');
  await ended;
  assert.equal(incoming!.complete, true);
  assert.match(upload.reply, /"reason":"too-large"/);
  assert.match(await wire('one.test'), /^HTTP\/1.1 200/);
});

function nativeHost(t: TestContext, send: (bindings: HttpBindings) => unknown) {
  return localHost(t, new Hono().post('*', async c => {
    await send(c.env as HttpBindings);
    return new Response(null, { headers: { 'x-hono-already-sent': 'true' } });
  }));
}

for (const mode of ['keep-alive', 'Upgrade', 'tuple headers', 'retry', 'double', 'implicit write', 'implicit end']) {
  test(`early refusal with ${mode} leaves the socket methods intact`, async t => {
    let intact = false;
    await nativeHost(t, ({ incoming: req, outgoing: res }) => {
      const socket = req.socket, original = socket.destroySoon;
      res.once('finish', () => { intact = socket.destroySoon === original; });
      res.statusCode = 403;
      if (mode === 'keep-alive') res.writeHead(403, { Connection: mode });
      if (mode === 'Upgrade') res.writeHead(403, 'Forbidden', ['Connection', mode]);
      if (mode === 'tuple headers') res.writeHead(403, [['Connection', 'keep-alive']]);
      if (mode === 'retry') {
        assert.throws(() => res.writeHead(42), { code: 'ERR_HTTP_INVALID_STATUS_CODE' });
        res.writeHead(403);
      }
      if (mode === 'double') {
        res.writeHead(403);
        assert.throws(() => res.writeHead(500), { code: 'ERR_HTTP_HEADERS_SENT' });
      }
      if (mode === 'implicit write') res.write('early ');
      res.end('refused');
    });
    const upload = await unfinished(t, '/');
    assert.ok(intact, 'destroySoon changed after finish');
    assert.match(upload.reply, /^HTTP\/1.1 403/);
    assert.match(upload.reply, /connection: close/i);
    const ended = once(upload.socket, 'end');
    upload.socket.write('y');
    await ended;
    assert.match(upload.reply, /refused/);
  });
}

test('a half-closed refusal schedules only one cleanup deadline', async t => {
  await nativeHost(t, ({ outgoing }) => outgoing.writeHead(403).end());
  t.mock.timers.enable({ apis: ['setTimeout'] });
  // Node's mock clock needs an explicit delay for the adapter's setTimeout(fn).
  const schedule = globalThis.setTimeout;
  const scheduled = t.mock.method(globalThis, 'setTimeout',
    (callback: () => void, ms = 1) => schedule(callback, ms));
  const cleared = t.mock.method(globalThis, 'clearTimeout');
  const upload = await unfinished(t, '/');
  // The adapter can schedule its cleanup two timer turns after response close.
  t.mock.timers.tick(1);
  t.mock.timers.tick(1);
  const ended = once(upload.socket, 'end');
  upload.socket.end();
  await ended;
  await wire('one.test');
  const deadlines = scheduled.mock.calls.filter(c => c.arguments[1] === 500);
  assert.equal(deadlines.length, 1);
  assert.ok(cleared.mock.calls.some(c => c.arguments[0] === deadlines[0].result));
});

test('unknown hosts and invalid requests cannot take any of the 96 drains from real refusals', async t => {
  const { calls } = await uploadHost(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const premature: number[] = [];
  onResponseFinish(t, (socket, status) => { if (socket.destroyed) premature.push(status); });
  const strangers = [];
  for (let i = 0; i < 96; i++) {
    const upload = await unfinished(t, '/', 'Content-Length: 1000', 'x', 'unknown.test');
    assert.match(upload.reply, /^HTTP\/1.1 421/);
    strangers.push(upload.socket);
  }
  await wire('one.test');
  assert.equal(strangers.filter(socket => !socket.readableEnded).length, 8);
  const invalid = [];
  for (let i = 0; i < 96; i++) {
    const upload = i % 2 ? await unfinished(t, probePath) : await unfinished(t, '/', 'Content-Length: 2\r\nConnection: Host');
    assert.ok(upload.reply.startsWith(i % 2 ? 'HTTP/1.1 404' : 'HTTP/1.1 400'));
    invalid.push(upload.socket);
  }
  await wire('one.test');
  assert.ok(strangers.every(socket => socket.readableEnded));
  assert.ok(invalid.every(socket => !socket.readableEnded));
  const uploads = [];
  for (let i = 0; i < 97; i++) {
    const upload = await unfinished(t, '/upload');
    assert.match(upload.reply, /^HTTP\/1.1 403/);
    uploads.push(upload.socket);
  }
  const overflow = uploads.pop()!;
  await wire('one.test');
  assert.ok(overflow.readableEnded);
  t.mock.timers.tick(499);
  assert.equal(calls.length, 97);
  assert.equal(uploads.filter(socket => !socket.readableEnded).length, 96);
  assert.ok(invalid.every(socket => socket.readableEnded));
  const ends = uploads.map(socket => once(socket, 'end'));
  t.mock.timers.tick(1);
  await Promise.all(ends);
  assert.deepEqual(premature, [], 'overflow destroyed before Node could finish the response');
});

test('expired 421 uploads release capacity before their socket close events', async t => {
  const app = await serve(parse(file));
  t.after(app.close);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const open = () => unfinished(t, '/', 'Content-Length: 2', 'x', 'unknown.test');
  const previous = await Promise.all(Array.from({ length: 8 }, open));
  // Expire all eight in the same event loop turn as the next request.
  const starts = channel('http.server.request.start');
  const expire = () => {
    starts.unsubscribe(expire);
    t.mock.timers.tick(500);
  };
  starts.subscribe(expire);
  t.after(() => { starts.unsubscribe(expire); });
  const next = await open();
  assert.match(next.reply, /^HTTP\/1.1 421/);
  await wire('one.test');
  assert.ok(previous.every(upload => upload.socket.readableEnded));
  assert.equal(next.socket.readableEnded, false);
  const ended = once(next.socket, 'end');
  next.socket.write('y');
  await ended;
});

test('a refusal during shutdown leaves the close to Node', async t => {
  const app = await nativeHost(t, ({ outgoing }) => {
    void app.close();
    outgoing.writeHead(403).end();
  });
  const premature: number[] = [];
  onResponseFinish(t, (socket, status) => { if (socket.destroyed) premature.push(status); });
  const upload = await unfinished(t, '/');
  assert.match(upload.reply, /^HTTP\/1.1 403/);
  await once(upload.socket, 'end');
  assert.deepEqual(premature, []);
});

test('malformed chunk framing after a refusal does not append a 400', async t => {
  await nativeHost(t, ({ outgoing }) => outgoing.writeHead(403).end());
  const upload = await unfinished(t, '/', 'Transfer-Encoding: chunked', '1\r\nx\r\n');
  const ended = once(upload.socket, 'end');
  upload.socket.write('bad-chunk\r\n');
  await ended;
  assert.match(upload.reply, /^HTTP\/1.1 403/);
  assert.equal(upload.reply.match(/HTTP\/1\.1/g)?.length, 1);
  assert.match(await wire('one.test\r\nBad Header'), /^HTTP\/1.1 400/);
  assert.match(await wire('one.test\r\nX-Large: ' + 'x'.repeat(18000)), /^HTTP\/1.1 431/);
});

test('an upgrade sent with the final upload byte cannot enter a module', async t => {
  await nativeHost(t, ({ outgoing }) => outgoing.writeHead(403).end());
  assert.equal(await wire('one.test', '/ws', 'Upgrade: websocket\r\n'), 'accepted hello');
  const upload = await unfinished(t, '/');
  const ended = once(upload.socket, 'end');
  upload.socket.write('yGET /ws HTTP/1.1\r\nHost: one.test\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\nhello');
  await ended;
  assert.match(upload.reply, /^HTTP\/1.1 403/);
  assert.doesNotMatch(upload.reply, /accepted|101 Switching/);
});

for (const expect of ['100-continue', 'unknown']) {
  test(`Expect: ${expect} with the final upload byte cannot append a second response`, async t => {
    const { calls } = await uploadHost(t);
    // Node can also reply 400 for a missing Host before it checks Expect.
    for (const host of ['Host: two.test\r\n', '']) {
      const upload = await unfinished(t, '/upload');
      assert.match(upload.reply, /^HTTP\/1.1 403/);
      assert.match(upload.reply, /connection: close/i);
      const ended = once(upload.socket, 'end');
      upload.socket.write(`yPOST /next HTTP/1.1\r\n${host}Expect: ${expect}\r\nContent-Length: 5\r\n\r\n`);
      await ended;
      assert.deepEqual(upload.reply.match(/HTTP\/1\.1 \d+/g), ['HTTP/1.1 403']);
    }
    assert.deepEqual(calls, ['/upload', '/upload']);
    const normal = await wire('two.test\r\nExpect: ' + expect, '/next');
    assert.deepEqual(normal.match(/HTTP\/1\.1 \d+/g), expect === '100-continue'
      ? ['HTTP/1.1 100', 'HTTP/1.1 200'] : ['HTTP/1.1 417']);
  });
}

test('a leftover readable listener cannot stall an upload paused by backpressure', async t => {
  let request: HttpBindings['incoming'];
  await nativeHost(t, async ({ incoming, outgoing }) => {
    request = incoming;
    incoming.on('readable', () => {});
    await once(incoming.socket, 'pause');
    outgoing.writeHead(403).end();
  });
  const block = 'x'.repeat(512 * 1024);
  const upload = await unfinished(t, '/', 'Content-Length: 1048576', block);
  assert.equal(request!.readableFlowing, true);
  const ended = once(upload.socket, 'end');
  upload.socket.write(block);
  await ended;
  assert.equal(request!.complete, true);
});

test('a full-duplex echo keeps the connection when the body finishes before the response', async t => {
  const app = await serve(parse(file));
  t.after(app.close);
  const agent = new Agent({ keepAlive: true, maxSockets: 1 });
  t.after(() => agent.destroy());
  const options = { agent, host: '127.0.0.1', port, headers: { Host: 'one.test' } };
  const client = request({ ...options, method: 'POST', path: '/echo' });
  const response = once(client, 'response');
  client.write('first');
  const [reply] = await response;
  const [first] = await once(reply, 'data');
  assert.equal(first.toString(), 'first');
  const last = once(reply, 'data'), ended = once(reply, 'end');
  client.end('last');
  assert.equal((await last)[0].toString(), 'last');
  await ended;
  assert.equal(reply.headers.connection, 'keep-alive');
  const next = request({ ...options, path: '/x' });
  next.end();
  const [again] = await once(next, 'response');
  again.resume();
  await once(again, 'end');
  assert.ok(next.reusedSocket);
});

test('cleanup errors close just the refused connection', async t => {
  await nativeHost(t, ({ incoming, outgoing }) => {
    t.mock.method(incoming, 'unpipe', () => { throw Error('cannot detach'); });
    outgoing.writeHead(403).end();
  });
  const upload = await unfinished(t, '/');
  await once(upload.socket, 'end');
  assert.match(upload.reply, /^HTTP\/1.1 403/);
  assert.match(await wire('one.test'), /^HTTP\/1.1 200/);
});

test('cancellation before reading the body still drains the upload', async t => {
  let req: HttpBindings['incoming'];
  await nativeHost(t, ({ incoming, outgoing }) => {
    req = incoming;
    void nodeToWebStream(incoming).cancel().catch(() => {});
    outgoing.writeHead(413).end();
  });
  const upload = await unfinished(t, '/');
  const ended = once(upload.socket, 'end');
  upload.socket.write('y');
  await ended;
  assert.match(upload.reply, /^HTTP\/1.1 413/);
  assert.equal(req!.complete, true);
});

test('a failed resume after cancellation closes only that upload', async t => {
  let failed = false;
  await nativeHost(t, async ({ incoming, outgoing }) => {
    const socket = incoming.socket;
    const reader = nodeToWebStream(incoming).getReader();
    await reader.read();
    await reader.cancel().catch(() => {});
    outgoing.once('finish', () => t.mock.method(socket, 'resume', () => {
      failed = true;
      throw Error('resume failed');
    }));
    outgoing.writeHead(413).end();
  });
  const upload = await unfinished(t, '/', 'Content-Length: 1000');
  const ended = once(upload.socket, 'end');
  upload.socket.write('y');
  await ended;
  assert.ok(failed);
  assert.match(upload.reply, /^HTTP\/1.1 413/);
  assert.match(await wire('one.test'), /^HTTP\/1.1 200/);
});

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

test('one failed factory retries independently, including upgrade admission', async t => {
  const lines: string[] = [];
  t.mock.method(console, 'error', (...args: unknown[]) => lines.push(args.join(' ')));
  let attempts = 0;
  const factory = await fake.load();
  const app = await serve(pair({ ...fake, load: async () => async input => {
    if (++attempts === 1) throw Error('secret');
    return factory(input);
  }}));
  t.after(() => app.close());
  assert.match(await wire('one.test'), /one\/x/);
  assert.match(await wire('two.test'), /^HTTP\/1.1 503/);
  assert.match(await wire('two.test', '/ws', 'Upgrade: websocket\r\n'), /^HTTP\/1.1 503/);
  assert.equal((await probe('/livez')).status, 200);
  assert.equal((await probe('/readyz')).status, 503);
  assert.deepEqual((await (await probe('/functions')).json()).functions, [
    { id: 'one', state: 'serving', ready: true, contract: 7 }, { id: 'two', state: 'unavailable', ready: false, contract: 7 }
  ]);
  assert.deepEqual(lines, ['instance: two start failed']);
  await sleep(1100);
  assert.equal(attempts, 2);
  assert.match(await wire('two.test'), /two\/x/);
  assert.equal((await probe('/readyz')).status, 200);
});

test('timed out starts are cancelled and late services disposed', { timeout: 2000 }, async t => {
  const pending = Promise.withResolvers<void>();
  const events: string[] = [];
  const factory = await fake.load();
  const app = await serve(pair({ ...fake, load: async () => async input => {
    input.signal.onabort = () => events.push('abort');
    await pending.promise;
    return { ...await factory(input), stop() { events.push('stop'); }, async close() { events.push('close'); } };
  }}), { startMs: 50 });
  t.after(() => app.close());
  assert.match(await wire('one.test'), /one\/x/);
  await sleep(80);
  pending.resolve();
  assert.match(await wire('two.test'), /^HTTP\/1.1 503/);
  assert.deepEqual(events, ['abort', 'stop', 'close']);
});

test('local shutdown starts immediately and accepted kill and logout responses can flush', async t => {
  const release = Promise.withResolvers<void>(), started = Promise.withResolvers<void>();
  const events: string[] = [];
  const app = await serve(pair({ ...fake, load: async () => async () => ({
    state: () => 'serving', stop() { events.push('stop'); }, async close() { events.push('close'); },
    module: { namespace: '/chat', enabled: true, createRouter: () => new Hono().post('*', async c => {
      events.push(c.req.path);
      if (events.length === 2) started.resolve();
      await release.promise;
      events.push('response');
      return c.text('finished');
    }) }
  }) }));
  t.after(() => app.close());
  const responses = ['/api/v1/kill', '/auth/logout'].map(path => wire('two.test', path, '', 'POST'));
  await started.promise;
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const closing = app.close();
  t.mock.timers.tick(1900);
  release.resolve();
  for (const response of await Promise.all(responses)) assert.match(response, /finished/);
  await closing;
  assert.deepEqual(events.slice(2), ['stop', 'close', 'response', 'response']);
});

for (const sitePort of [port + 2, port]) {
  test('SIGTERM with a stalled relay preserves local close frames on ' +
    (sitePort === port ? 'a shared listener' : 'separate listeners'), { timeout: 4000 }, async t => {
    const socketPath = '/tmp/' + randomUUID();
    const stalled = Promise.withResolvers<void>(), cancelled = Promise.withResolvers<void>();
    const events: string[] = [];
    const worker = createServer((req, res) => {
      if (req.method === 'HEAD') return res.writeHead(204).end();
      res.once('close', () => { events.push('cancelled'); cancelled.resolve(); });
      res.write('partial');
      stalled.resolve();
    });
    await once(worker.listen(socketPath), 'listening');
    t.after(() => { worker.close(); worker.closeAllConnections(); });

    const peers = new Map<string, Duplex>();
    const goingAway = Buffer.from([0x88, 2, 0x03, 0xe9]); // WebSocket Close 1001
    const local: Entry = { ...fake, load: async () => async () => ({
      state: () => 'locked', stop() { events.push('stop'); },
      async close() {
        events.push('close');
        peers.get('/trunk/v1')!.end(goingAway);
        await sleep(14_800);
        peers.get('/ws/v1')!.end(goingAway);
      },
      module: { namespace: '/chat', enabled: true, createRouter: () => new Hono(),
        createUpgrade: () => ({ paths: ['/trunk/v1', '/ws/v1'], handle({ path }, { request, socket }) {
          const accept = createHash('sha1').update(request.headers['sec-websocket-key'] +
            '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
          peers.set(path, socket);
          socket.resume();
          socket.write('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n');
        } })
      }
    }) };
    const site = { ...second, port: sitePort, use: 'worker', mode: 'worker',
      limits: { ...slot.limits, connections: 1, bufferKiB: 16 } };
    const modules = [{ ...slot, hosts: ['127.0.0.1'] }, site];
    const config = parseConfig(JSON.stringify({ ...file, modules }), new Map<string, Entry>([
      ['fake', local], ['worker', { ...fake, async worker() { throw Error('worker in host'); } }]
    ]));
    config.modules[1].relay!.socketPath = socketPath;
    const app = await serve(config);
    t.after(app.close);
    const clients = ['/trunk/v1', '/ws/v1'].map(path => new WebSocket('ws://127.0.0.1:' + port + path));
    await Promise.all(clients.map(client => once(client, 'open')));
    const [trunk, browser] = clients.map(client => once(client, 'close'));
    const page = wire('two.test', '/', '', 'GET', sitePort);
    await stalled.promise;
    t.mock.timers.enable({ apis: ['setTimeout'] });
    t.after(onSigterm(app.close));
    process.emit('SIGTERM');
    assert.deepEqual(events, ['stop', 'close']);
    assert.equal((await trunk)[0].code, 1001);
    t.mock.timers.tick(4999);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(events, ['stop', 'close']);
    t.mock.timers.tick(1);
    await Promise.all([page, cancelled.promise]);
    assert.equal(clients[1].readyState, WebSocket.OPEN);
    t.mock.timers.tick(9800);
    assert.equal((await browser)[0].code, 1001);
    await app.close();
  });
}

test('pod probes and reset during upgrade refusal', async t => {
  const app = await serve(parse(file));
  t.after(() => app.close());
  const pod = Object.values(networkInterfaces()).flat().find(a => a?.family === 'IPv4' && !a.internal);
  if (pod) assert.equal((await fetch('http://' + pod.address + ':' + host.health + '/livez')).status, 200);
  const end = Socket.prototype.end;
  let reset = false;
  t.mock.method(Socket.prototype, 'end', function(this: Socket, ...args: unknown[]) {
    if (String(args[0]).startsWith('HTTP/1.1 421')) {
      reset = this.emit('error', Error('reset'));
    }
    return Reflect.apply(end, this, args);
  });
  await wire('unknown.test', '/ws', 'Upgrade: websocket\r\n');
  assert.ok(reset);
});

test('load, namespace and cleanup errors reveal only id and phase', async t => {
  const lines: string[] = [];
  t.mock.method(console, 'error', (...args: unknown[]) => lines.push(args.join(' ')));
  const broken: Entry = { ...fake, async load() { throw Error('secret'); } };
  const wrong: Entry = { ...fake, load: async () => async () => ({
    module: { namespace: '/chat', enabled: true, createRouter() { throw Error('secret'); } },
    state: () => 'serving', stop() {}, async close() { throw Error('secret'); }
  }) };
  const modules = [{ ...slot, mount: '/a' }, { ...second, use: 'bad', hosts: ['one.test'], mount: '/b' },
    { ...second, id: 'three', use: 'wrong' }];
  const catalog = new Map(registry).set('bad', { ...broken, namespace: '/gw' }).set('wrong', wrong);
  const app = await serve(parseConfig(JSON.stringify({ ...file, modules }), catalog));
  t.after(() => app.close());
  assert.match(await wire('one.test', '/a/x'), /one\/a\/x/);
  assert.match(await wire('one.test', '/b/x'), /^HTTP\/1.1 503/);
  assert.deepEqual(lines, ['instance: two load failed', 'instance: three namespace failed', 'instance: three close failed']);
  await assert.rejects(serve(parse({ ...file, host: { ...host, health: port + 2 } })), /^Error: instance: one listen failed$/);
});

test('drain cuts an unfinished stream at the deadline', { timeout: 1500 }, async t => {
  const app = await serve(parse(file), { drainMs: 40 });
  t.after(() => app.close());
  const socket = connect(port, '127.0.0.1');
  socket.write('GET /wait HTTP/1.1\r\nHost: one.test\r\n\r\n');
  await new Promise(resolve => socket.once('data', resolve));
  const ended = new Promise(resolve => socket.once('end', resolve));
  await app.close();
  await ended;
});

test('only disabled sign-in is skipped and worker limits are closed before mode validation', () => {
  const disabled = { use: 'sign-in', enabled: false };
  const withExtra = (...extra: unknown[]) => parse({ ...file, modules: [...extra, slot] });
  assert.deepEqual(withExtra(disabled).modules.map(m => m.id), ['one']);
  assert.throws(() => withExtra(disabled, disabled), /duplicate/);
  assert.throws(() => withExtra({ ...disabled, enabled: true }), /not available yet/);
  assert.throws(() => withExtra({ ...disabled, options: {} }));
  assert.throws(() => withExtra({ ...disabled, use: 'fake' }));
  assert.throws(() => withExtra({ ...second, enabled: false }));
  const limits = { ...slot.limits, connections: 96, bufferKiB: 64 };
  const worker = { ...second, mode: 'worker', limits };
  assert.throws(() => withExtra(worker), /invalid mode|invalid use/);
  assert.throws(() => parseConfig(JSON.stringify({ ...file, modules: [worker] })), /invalid mode|invalid use/);
  assert.throws(() => withExtra({ ...second, limits }), /limits/);
  for (const invalid of [slot.limits, { ...limits, extra: 1 }, { ...limits, connections: 0 }, { ...limits, bufferKiB: 1.5 }])
    assert.throws(() => withExtra({ ...worker, limits: invalid }), /invalid/);
});

test('health and logs share one state sample per second, including locked and probe failure', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const lines: string[] = [];
  t.mock.method(console, 'log', (line: string) => lines.push(line));
  let polls = 0;
  const factory = await fake.load();
  const config = pair({ ...fake, load: async () => async input => ({
    ...await factory(input),
    state() {
      polls++;
      if (polls === 3) throw Error('secret');
      return polls < 3 ? 'locked' : 'serving';
    }
  }) });
  const app = await serve(config);
  t.after(() => app.close());
  assert.equal((await probe('/readyz')).status, 200);
  assert.deepEqual((await (await probe('/functions')).json()).functions[1],
    { id: 'two', state: 'locked', ready: true, contract: 7 });
  assert.match(await wire('two.test'), /two\/x/);
  t.mock.timers.tick(999);
  assert.equal(polls, 1);
  t.mock.timers.tick(1);
  assert.equal(polls, 2);
  t.mock.timers.tick(1000);
  assert.equal((await probe('/readyz')).status, 503);
  assert.match(await wire('two.test'), /two\/x/);
  t.mock.timers.tick(1000);
  assert.equal((await probe('/readyz')).status, 200);
  await app.close();
  t.mock.timers.tick(1000);
  assert.equal(polls, 4);
  const events = lines.map(line => JSON.parse(line));
  for (const [id, states] of [
    ['one', ['starting', 'serving', 'stopped']],
    ['two', ['starting', 'locked', 'unavailable', 'serving', 'stopped']]
  ] as const) {
    assert.deepEqual(events.filter(e => e.id === id), states.map(state => ({ event: 'module', id, state, hash: config.hash })));
  }
});

for (const early of [false, true]) {
  test('supersession ' + (early ? 'during' : 'after') + ' startup retires only that module permanently', async t => {
    let supersede!: () => void;
    const events: string[] = [];
    const factory = await fake.load();
    const app = await serve(pair({ ...fake, load: async () => async input => {
      events.push('start');
      supersede = input.onSuperseded;
      input.signal.onabort = () => events.push('abort');
      if (early) supersede();
      return { ...await factory(input), stop() { events.push('stop'); }, async close() { events.push('close'); } };
    }}));
    t.after(() => app.close());
    if (!early) assert.match(await wire('two.test'), /two\/x/);
    supersede();
    supersede();
    assert.match(await wire('two.test'), /^HTTP\/1.1 503/);
    assert.match(await wire('two.test', '/ws', 'Upgrade: websocket\r\n'), /^HTTP\/1.1 503/);
    await sleep(1100);
    assert.match(await wire('one.test'), /one\/x/);
    assert.equal((await (await probe('/functions')).json()).functions[1].state, 'unavailable');
    assert.deepEqual(events, ['start', 'abort', 'stop', 'close']);
    await app.close();
    assert.equal(events.length, 4);
  });
}

test('activation waits for health bind, runs once, and control probes stay private', async t => {
  let activations = 0;
  const config = parseConfig(raw, new Map([['fake', {
    ...fake,
    async load() {
      const build = await fake.load();
      return async input => ({
        ...await build(input),
        activate() { activations++; },
        probe: async request => new Response(new URL(request.url).pathname),
      });
    }
  }]]));
  const blocker = createServer();
  await new Promise<void>(resolve => blocker.listen(host.health, '0.0.0.0', resolve));
  try {
    const listen = t.mock.method(Server.prototype, 'listen');
    await assert.rejects(serve(config), /health listen failed/);
    assert.deepEqual(listen.mock.calls.map(call => call.arguments[0]), [host.health]);
    listen.mock.restore();
    assert.equal(activations, 0);
  } finally { blocker.close(); }
  const app = await serve(config);
  t.after(() => app.close());
  for (const path of ['/healthz/control', '/readyz/control']) {
    assert.equal(await (await probe(path)).text(), path);
    assert.match(await wire('one.test', path), /^HTTP\/1.1 404/);
  }
  assert.equal(activations, 1);
});
