import assert from 'node:assert/strict';
import { once } from 'node:events';
import { IncomingMessage } from 'node:http';
import { Socket } from 'node:net';
import { test, type TestContext } from 'node:test';
import { createPagesServer } from '../server/app.ts';
import { createReaderGrant } from '../server/reader-grant.ts';
import { createRawRouter } from '../server/router.ts';
import type { PageMetadata } from '../server/ports.ts';
import { createFakeS3Fetch, FakeS3Store } from './fixtures/v0/s3.ts';
import { client, rawBase, site } from './fixtures/v0/server-http.ts';

// B1 — production activation. The raw host serves a release file through the
// pinned reader the production composition wires: one versioned storage read,
// streamed to the client. A reader that can only read whole objects, or a page
// loader that returns nothing, serves no bytes at all.

const PAGE = 'e3ac5ba5-8ee3-47a0-8f82-16ca40c85bbc';
const RELEASE = 'b2c46f6c-1f4a-4a2b-9f36-3f1c2f5f9f11';
const GRANT = 'a1b2c3d4-0000-4000-8000-000000000001';
const NONCE = 'a'.repeat(43);
const HTML = Buffer.from('<!doctype html><title>pinned</title><p>release bytes</p>');
const READER_KEY = Buffer.from('ab'.repeat(32), 'hex');
const PREFIX = 'preprod';
const FILE_KEY = `${PREFIX}/pages/${PAGE}/releases/${RELEASE}/files/index.html`;
const ENDPOINT = 'http://127.0.0.1:1';

const metadata = (files: PageMetadata['files']): PageMetadata => ({
  id: PAGE, title: 'Pinned page', createdAt: '2026-12-11T00:00:00.000Z', releaseId: RELEASE, files,
  ownerIss: 'https://auth.sent-tech.ca', ownerSub: 'owner-subject', ownerEmail: 'owner@example.test', ownerName: 'Owner',
});

async function grantCookie() {
  const { issuer, verifier } = createReaderGrant(READER_KEY);
  const ticket = await issuer.mint({ pageId: PAGE, releaseId: RELEASE, nonce: NONCE, accessGrantId: GRANT });
  const grant = verifier.redeem(ticket, PAGE, NONCE);
  assert.ok(grant, 'the fixture mints a redeemable ticket');
  return grant.value;
}

function storage(store = new FakeS3Store()) {
  store.objects.set(`${PREFIX}/pages/${PAGE}/access/${GRANT}.json`, {
    contentType: 'application/json',
    bytes: Buffer.from(JSON.stringify({ principalId: 'f'.repeat(64), grant: 'read' })),
  });
  store.objects.set(FILE_KEY, { contentType: 'text/html', bytes: HTML });
  return createFakeS3Fetch(store, { endpoint: ENDPOINT, bucket: 'pages', writerKey: 'writer', readerKey: 'reader' });
}

async function boot(t: TestContext) {
  const store = new FakeS3Store();
  store.objects.set(`${PREFIX}/pages/${PAGE}/meta.json`, {
    contentType: 'application/json',
    bytes: Buffer.from(JSON.stringify(metadata([
      { path: 'index.html', mime: 'text/html', size: HTML.length, versionId: 'v-index' },
    ]))),
  });
  const s3Fetch = storage(store);
  const server = createPagesServer({
    env: {
      PUBLIC_URL: site, PAGES_RAW_BASE: rawBase, OIDC_ISSUER: 'https://auth.sent-tech.ca',
      SESSION_ENCRYPTION_KEY: 'aa'.repeat(32), READER_TICKET_HMAC_KEY: READER_KEY.toString('hex'),
      DATABASE_URL: 'postgres://pages:pages@127.0.0.1:1/pages',
      S3_ENDPOINT: ENDPOINT, S3_REGION: 'bhs', S3_BUCKET: 'pages', S3_PREFIX: PREFIX,
      S3_WRITER_ACCESS_KEY: 'writer', S3_WRITER_SECRET_KEY: 'writer-secret',
      S3_READER_ACCESS_KEY: 'reader', S3_READER_SECRET_KEY: 'reader-secret',
    },
    s3Fetch,
    log: () => undefined,
  });
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  return { call: client(address.port), requests: s3Fetch.requests };
}

const rawHost = `${PAGE}.${rawBase}`;
const rawRead = (cookie: string) => ({ host: rawHost, headers: { Cookie: cookie, 'sec-fetch-dest': 'iframe' } });

test('the production raw host reads the pinned version of a release file', async (t) => {
  const { call, requests } = await boot(t);
  const response = await call('/index.html', rawRead(`__Host-artifacts_grant=${await grantCookie()}`));
  assert.equal(response.status, 200, response.body);
  assert.equal(response.body, HTML.toString());
  const fileReads = requests.filter(({ op, key }) => op === 'GET' && key === FILE_KEY);
  assert.deepEqual(fileReads.map(({ versionId }) => versionId), ['v-index']);
  assert.ok(fileReads.every(({ accessKey }) => accessKey === 'reader'), 'release bytes use the reader identity');
});

function routeFor(options: { page?: (id: string) => Promise<PageMetadata | null>;
  reader: Record<string, unknown> }) {
  // A missing loader is delivered as-is: the router must fail closed on it.
  const page = options.page as (id: string) => Promise<PageMetadata | null>;
  return createRawRouter(site, {
    readOnly: true, commentsEnabled: false, currentReleaseId: async () => RELEASE,
    verifier: { verifyGrant: () => ({ releaseId: RELEASE, accessGrantId: GRANT }) } as never,
    access: { hasReaderGrant: async () => true } as never,
    reader: options.reader as never,
    page,
  });
}

const rawRequest = (route: ReturnType<typeof routeFor>) => {
  const req = new IncomingMessage(new Socket());
  req.method = 'GET';
  req.headers = { cookie: '__Host-artifacts_grant=grant' };
  req.headersDistinct = { 'sec-fetch-dest': ['iframe'] };
  return route({ req, target: '/index.html', path: '/index.html', origin: site }, PAGE);
};

test('the raw host refuses a reader that can only read whole objects', async () => {
  let whole = 0;
  const route = routeFor({
    page: async () => metadata([{ path: 'index.html', mime: 'text/html', size: HTML.length, versionId: 'v-index' }]),
    reader: {
      async getFile() {
        whole += 1;
        return { contentType: 'text/html', bytes: HTML };
      },
    },
  });
  const response = await rawRequest(route);
  assert.equal(response.status, 404);
  assert.equal(whole, 0, 'no whole-object read is reachable from the raw host');
});

test('the raw host refuses a page loader that resolves no page', async () => {
  let whole = 0;
  let opened = 0;
  const route = routeFor({
    page: async () => null,
    reader: {
      async getFile() { whole += 1; return { contentType: 'text/html', bytes: HTML }; },
      async openFile() { opened += 1; return null; },
    },
  });
  const response = await rawRequest(route);
  assert.equal(response.status, 404);
  assert.deepEqual([whole, opened], [0, 0]);
});
