import assert from 'node:assert/strict';
import { IncomingMessage } from 'node:http';
import { Socket } from 'node:net';
import { test } from 'node:test';
import { createRawRouter, rawCsp } from '../server/router.ts';
import { streamOf } from './fixtures/counting-store.ts';

const site = 'https://site.example.test';
const origin = 'https://page.example.test';

function request(path: string, headers: Record<string, string[]>, method = 'GET') {
  const req = new IncomingMessage(new Socket());
  req.method = method;
  req.headers = { cookie: '__Host-artifacts_grant=test-grant' };
  req.headersDistinct = headers;
  return { req, target: path, path, origin };
}

function v1Router() {
  const calls: string[] = [];
  const logs: string[] = [];
  const route = createRawRouter(site, { commentsEnabled: false, log: (line) => logs.push(line), artifactReader: {
    grantAge: 55, redeem: async () => undefined,
    raw: async (_id: string, input: { path: string }) => {
      calls.push(input.path);
      return { status: 200, permitted: async () => true, stream: streamOf(Buffer.from('self.onfetch = () => {};')),
        headers: { 'Content-Type': 'text/javascript' } };
    },
  } as never });
  return { route, calls, logs };
}

const serviceWorkerHeaders: Record<string, string[]>[] = [
  { 'service-worker': ['script'] },
  { 'service-worker': [' SCRIPT '], 'sec-fetch-dest': ['script'] },
  { 'sec-fetch-dest': ['serviceworker'] },
  { 'sec-fetch-dest': ['script, ServiceWorker'] },
  { 'sec-fetch-dest': ['script', 'serviceworker'] },
];

test('v1 raw origin refuses service worker script fetches for any file name', async () => {
  for (const headers of serviceWorkerHeaders) {
    for (const path of ['/app.js', '/nested/worker.js', '/sw.js', '/_reader/bridge.js']) {
      const { route, calls, logs } = v1Router();
      const response = await route(request(path, headers), 'page');
      assert.equal(response.status, 404, `${path} ${JSON.stringify(headers)}`);
      assert.equal(response.headers.get('clear-site-data'), '"storage"', 'an installed worker is unregistered');
      assert.deepEqual(calls, [], 'the artifact handler is never reached');
      assert.equal(logs.length, 1);
      const line = JSON.parse(logs[0]);
      assert.deepEqual([line.route, line.status, line.mode, line.pageId], ['raw service worker', 404, 'v1', 'page']);
      assert.ok(!logs[0].includes(path), 'no path in the log');
      assert.ok(!logs[0].includes('test-grant'), 'no grant in the log');
    }
  }
});

test('v1 raw origin still serves ordinary scripts and dedicated worker scripts', async () => {
  for (const dest of ['script', 'worker', 'empty']) {
    const { route, calls, logs } = v1Router();
    const response = await route(request('/app.js', { 'sec-fetch-dest': [dest] }), 'page');
    assert.equal(response.status, 200, dest);
    assert.equal(response.headers.get('clear-site-data'), null);
    assert.deepEqual(calls, ['/app.js']);
    assert.deepEqual(logs, []);
  }
});

test('v1 raw origin refuses HEAD service worker fetches too', async () => {
  const { route, calls } = v1Router();
  const response = await route(request('/app.js', { 'service-worker': ['script'] }, 'HEAD'), 'page');
  assert.equal(response.status, 404);
  assert.deepEqual(calls, []);
});

test('legacy raw origin refuses service worker script fetches before the grant check', async () => {
  let reads = 0;
  const route = createRawRouter(site, {
    commentsEnabled: false,
    reader: { getFile: async () => { reads += 1; return { contentType: 'text/javascript', bytes: Buffer.from('') }; } },
    verifier: { verifyGrant: () => ({ releaseId: 'r1', accessGrantId: null }) } as never,
    access: { hasReaderGrant: async (): Promise<boolean> => true } as never,
    readOnly: false, currentReleaseId: async () => 'r1',
  });
  for (const headers of serviceWorkerHeaders) {
    assert.equal((await route(request('/app.js', headers), 'page')).status, 404);
  }
  assert.equal(reads, 0);
  assert.equal((await route(request('/app.js', { 'sec-fetch-dest': ['script'] }), 'page')).status, 200);
  assert.equal(reads, 1);
});

test('raw CSP names the worker policy explicitly', () => {
  const directives = rawCsp(site).split(';').map((part) => part.trim());
  assert.deepEqual(directives.filter((part) => part.startsWith('worker-src')), ["worker-src 'self'"]);
});
