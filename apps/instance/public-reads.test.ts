import assert from 'node:assert/strict';
import { randomInt } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, request, type IncomingMessage, type OutgoingHttpHeaders, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { parseConfig } from './config.ts';
import type { ReadReason, ReadStart } from './read-log.ts';
import { publicReads, visitorDigest } from './public-reads.ts';

const base = 'preprod.pages-sent-tech.ca', site = 'preprod.pages.sent-tech.ca';
const page = '01234567-1234-1234-1234-123456789abc', host = page + '.' + base;
const policy = readFileSync(new URL('./deploy/public-reads/pages-public-content.v1.json', import.meta.url), 'utf8');
const slot = { hosts: [site, '{uuid}.' + site, base, '{uuid}.' + base],
  options: { PAGES_RAW_BASE: site, PAGES_PUBLIC_BASE: base, PAGES_PUBLIC_READS_JSON: policy } };

class Response extends EventEmitter {
  status?: number;
  headers?: OutgoingHttpHeaders;
  body?: string;
  writeHead(status: number, headers: OutgoingHttpHeaders) {
    this.status = status;
    this.headers = headers;
    return this;
  }
  end(body?: string) {
    this.body = body;
    this.emit('finish');
  }
}

function fixture(json: string | undefined, digest = visitorDigest(() => 0)) {
  const starts: ReadStart[] = [], reasons: ReadReason[] = [], bytes: (number | undefined)[] = [];
  const gate = publicReads({ ...slot, options: { ...slot.options, PAGES_PUBLIC_READS_JSON: json } },
    { begin: (_, start) => { starts.push(start); return { refuse: reason => reasons.push(reason) }; } },
    (_, note) => bytes.push(note.bytes), digest, () => 0)!;
  function ask(name: string, method = 'GET', headersDistinct: IncomingMessage['headersDistinct'] = {}) {
    const label = gate.match(name), response = new Response();
    const refused = label === undefined ? undefined : gate.refuse({
      method, headersDistinct, url: '/asset?q=private',
    } as IncomingMessage, response as unknown as ServerResponse, label);
    return { response, refused };
  }
  return { ask, starts, reasons, bytes, gate };
}

test('matches one separate content label and buckets invalid labels together', () => {
  const limits = JSON.parse(policy);
  limits.page = { perSecond: 1, burst: 1, inFlight: 1 };
  const { ask, starts, reasons, gate } = fixture(JSON.stringify(limits));
  for (const name of [base, page + '.' + site, site, 'a.b.' + base, host + '.elsewhere']) {
    assert.equal(gate.match(name), undefined);
    assert.equal(ask(name).refused, undefined);
  }
  assert.equal(starts.length, 0);
  const first = ask('first.' + base, 'POST');
  assert.equal(first.refused, false);
  first.response.emit('finish');
  const second = ask('another.' + base, 'DELETE');
  assert.equal(second.refused, true);
  assert.equal(second.response.status, 429);
  assert.deepEqual(starts.map(r => r.page), [null, null]);
  assert.deepEqual(reasons, ['page_rate']);
  assert.equal(ask(host).refused, false);
});

test('closes missing or invalid policy and records each local denial before answering', () => {
  for (const option of [undefined, '', '{}', policy.replace('"version": 1', '"version": 1, "version": 1')]) {
    const { ask, starts, reasons, bytes } = fixture(option);
    const get = ask(host, 'GET', { 'sec-fetch-dest': ['document'] });
    const head = ask(host, 'HEAD');
    assert.equal(get.refused, true);
    assert.equal(head.refused, true);
    assert.equal(get.response.status, 503);
    assert.equal(head.response.status, 503);
    assert.equal(head.response.body, undefined);
    assert.equal(get.response.headers?.['Retry-After'], 5);
    assert.equal(get.response.headers?.['Cache-Control'], 'no-store');
    assert.equal(get.response.headers?.['Referrer-Policy'], 'no-referrer');
    assert.match(String(get.response.headers?.['Content-Security-Policy']), /default-src 'none'/);
    assert.equal(get.response.headers?.['Set-Cookie'], undefined);
    assert.deepEqual(reasons, ['unavailable', 'unavailable']);
    assert.deepEqual(bytes, [get.response.body?.length, 0]);
    assert.deepEqual(starts.map(r => [r.page, r.method, r.visitor]), [[page, 'GET', null], [page, 'HEAD', null]]);
  }
});

test('off ignores address evidence and admitted requests release on either end event', () => {
  const limits = JSON.parse(policy);
  limits.page.inFlight = 1;
  const { ask, starts } = fixture(JSON.stringify(limits), () => { throw Error('read an address'); });
  const headers = {
    'sec-fetch-dest': ['document'],
    get 'x-real-ip'(): string[] { throw Error('read an address header'); },
  };
  const first = ask(host, 'GET', headers);
  assert.equal(first.refused, false);
  assert.equal(ask(host, 'HEAD').response.status, 503);
  first.response.emit('close');
  const next = ask(host, 'GET', { 'sec-fetch-dest': ['document'], range: ['bytes=0-7'] });
  assert.equal(next.refused, false);
  first.response.emit('finish');
  assert.equal(ask(host).response.status, 503);
  next.response.emit('finish');
  assert.equal(ask(host).refused, false);
  assert.deepEqual(starts.slice(0, 3).map(r => [r.visitor, r.document]), [[null, true], [null, false], [null, false]]);
});

test('a public tunnel without a writable response records a close and frees its place', () => {
  const limits = JSON.parse(policy);
  limits.page.inFlight = 1;
  const { ask, gate, starts } = fixture(JSON.stringify(limits));
  const response = new Response();
  let closed = false;
  response.once('close', () => { closed = true; });
  assert.equal(gate.refuse({ method: 'CONNECT', headersDistinct: {} } as IncomingMessage,
    response as unknown as ServerResponse, page, false), true);
  assert.equal(closed, true);
  assert.equal(response.status, undefined);
  assert.deepEqual(starts, [{ method: 'CONNECT', page, visitor: null, document: false }]);
  assert.equal(ask(host).refused, false);
});

test('verified mode uses one canonical address, shares its quota and falls back to shared limits', () => {
  const limits = JSON.parse(policy);
  limits.addressSource = 'traefik-real-ip';
  limits.visitor = { perSecond: 1, burst: 1, inFlight: 1 };
  const { ask, starts, reasons } = fixture(JSON.stringify(limits));
  const otherPage = '11234567-1234-1234-1234-123456789abc.' + base;
  ask(host, 'GET', { 'x-real-ip': ['192.0.2.1'] }).response.emit('finish');
  assert.equal(ask(otherPage, 'GET', { 'x-real-ip': ['::ffff:192.0.2.1'] }).refused, true);
  assert.equal(ask(otherPage, 'GET', { 'x-real-ip': ['192.0.2.2'] }).refused, false);
  assert.equal(ask(host, 'GET', { 'x-real-ip': ['192.0.2.1', '192.0.2.1'], 'x-forwarded-for': ['192.0.2.1'] }).refused, false);
  assert.deepEqual(reasons, ['visitor_rate']);
  assert.equal(starts[0].visitor, starts[1].visitor);
  assert.notEqual(starts[0].visitor, starts[2].visitor);
  assert.equal(starts[3].visitor, null);
});

test('digest changes at UTC midnight and at restart, and rejects ambiguous literals', () => {
  let wall = Date.parse('2026-12-30T23:59:59.999Z');
  const digest = visitorDigest(() => wall);
  const first = digest(['2001:0DB8:0000:0000:0:0000:0000:1']);
  assert.match(first ?? '', /^[0-9a-f]{32}$/);
  assert.equal(first, digest(['2001:db8::1']));
  for (const addresses of [undefined, [], ['1.2.3.4:443'], ['[::1]'], ['fe80::1%eth0'],
    ['192.0.2.1, 192.0.2.2'], ['192.0.2.1', '192.0.2.1'], ['garbage']]) {
    assert.equal(digest(addresses), null);
  }
  wall++;
  assert.notEqual(first, digest(['2001:db8::1']));
  assert.notEqual(digest(['2001:db8::1']), visitorDigest(() => wall)(['2001:db8::1']));
});

test('the instance refuses a paused wildcard before the worker and keeps the report root reachable',
  { timeout: 5000 }, async t => {
    const { serve } = await import('./host.ts');
    const { probePath } = await import('./relay.ts');
    const dir = await mkdtemp(join(tmpdir(), 'public-reads-'));
    const socketPath = join(dir, 'worker.sock');
    let wireRequests = 0;
    const worker = createServer((req, res) => {
      if (req.url === probePath) return res.writeHead(204).end();
      wireRequests++;
      res.end('worker');
    });
    let app: Awaited<ReturnType<typeof serve>> | undefined;
    t.after(async () => {
      await app?.close();
      if (worker.listening) await new Promise<void>(resolve => worker.close(() => resolve()));
      await rm(dir, { recursive: true, force: true });
    });
    worker.listen(socketPath);
    await once(worker, 'listening');

    const example = JSON.parse(readFileSync(new URL('./examples/preproduction.json', import.meta.url), 'utf8'));
    const port = randomInt(26000, 30000);
    example.host.health = port + 1;
    example.modules = [example.modules[1]];
    example.migrations = [example.migrations[1]];
    example.modules[0].port = port;
    example.modules[0].options.PAGES_PUBLIC_READS_JSON = JSON.stringify({ ...JSON.parse(policy), paused: true });
    const config = parseConfig(JSON.stringify(example));
    config.modules[0].relay!.socketPath = socketPath;
    app = await serve(config);

    const hit = (name: string, path: string, method = 'GET', targetPort = port, headers = {}) =>
      new Promise<number | undefined>((resolve, reject) => {
        const req = request({ host: '127.0.0.1', port: targetPort, path, method,
          headers: { Host: name, ...headers }, agent: false }, res => {
          res.resume();
          res.once('end', () => resolve(res.statusCode));
        });
        req.once('error', reject);
        req.end();
      });
    assert.equal(await hit(base, '/'), 200);
    assert.equal(wireRequests, 1);
    assert.equal(await hit(host, '/missing?secret=test', 'HEAD'), 503);
    assert.equal(await hit(host, '/asset', 'POST'), 503);
    assert.equal(await hit(host, '/asset', 'GET', port, { Connection: 'Upgrade', Upgrade: 'websocket' }), 503);
    assert.equal(await hit(host, '/livez', 'GET', config.host.health), 200);
    assert.equal(wireRequests, 1);
  });
