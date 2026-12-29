import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { test } from 'node:test';
import pg from 'pg';
import { createPagesServer } from '../server/app.ts';
import { artifactId, releaseId } from './fixtures/counting-store.ts';
import { client, rawBase, site } from './fixtures/v0/server-http.ts';

const publicBase = 'preprod.pages-sent-tech.ca';
const contact = 'reports+pages@example.test';
const env = {
  PUBLIC_URL: site, PAGES_RAW_BASE: rawBase, OIDC_ISSUER: 'https://idp.example.test',
  SESSION_ENCRYPTION_KEY: '01'.repeat(32), READER_TICKET_HMAC_KEY: '02'.repeat(32),
  PAGES_ARTIFACTS: 'readonly', PAGES_COMMENTS: 'off', DATABASE_URL: 'postgres://localhost/pages',
  PAGES_V0_IMPORT_DIGEST: 'ab'.repeat(32), PAGES_V0_IMPORT_COMPLETION_ID: randomUUID(),
  PAGES_V1_S3_ENDPOINT: 'http://storage.example.test', PAGES_V1_S3_REGION: 'test', PAGES_V1_S3_BUCKET: 'pages',
  PAGES_V1_S3_WRITER_ACCESS_KEY: 'writer', PAGES_V1_S3_WRITER_SECRET_KEY: 'writer-secret',
  PAGES_V1_S3_READER_ACCESS_KEY: 'reader', PAGES_V1_S3_READER_SECRET_KEY: 'reader-secret',
  PAGES_PUBLIC_BASE: publicBase, PAGES_REPORT_CONTACT: contact,
};

test('the Pages service routes the old host and the site to the canonical page host', async (t) => {
  let open = true;
  t.mock.method(pg.Pool.prototype, 'query', async (sql: string) => {
    if (typeof sql !== 'string' || !sql.includes('pages_app.public_pages')) return { rows: [], rowCount: 1 };
    return { rows: open ? [{ artifactId, releaseId, ownerId: 'owner', visibility: 'neutral' }] : [] };
  });
  const server = createPagesServer({ env: { ...env } }).listen(0);
  t.after(() => { server.close(); server.closeAllConnections(); });
  await once(server, 'listening');
  const call = client((server.address() as { port: number }).port);
  const host = `${artifactId}.${publicBase}`;
  const document = { 'Sec-Fetch-Dest': 'document', 'Sec-Fetch-Mode': 'navigate' };
  for (const response of [await call(`/p/${artifactId}`), await call('/', { host: `${artifactId}.${rawBase}`, headers: document })]) {
    assert.deepEqual([response.status, response.headers.location], [302, `https://${host}/`]);
  }
  open = false;
  const closed = await call('/', { host });
  const unknown = await call('/', { host: `${randomUUID()}.${publicBase}` });
  assert.deepEqual([closed.status, closed.body, closed.headers['content-type']],
    [404, unknown.body, 'text/html; charset=utf-8']);
  assert.equal(unknown.status, 404);
  assert.match(closed.body, /<\/svg>Page indisponible<\/h1>/);
  assert.match((await call('/', { host, headers: { 'Accept-Language': 'en' } })).body, /<\/svg>Page unavailable<\/h1>/);
  for (const name of [host, `other.${publicBase}`, `${artifactId}.${publicBase}.example.test`]) {
    const response = await call('/', { host: name, headers: document });
    assert.deepEqual([response.status, response.headers.location, response.headers['set-cookie']], [404, undefined, undefined]);
  }

  const root = await call('/', { host: publicBase });
  assert.equal(root.status, 200);
  assert.match(root.body, /Sentropic héberge ces pages\. Leurs propriétaires les écrivent\./);
  assert.ok(root.body.includes(`mailto:reports%2Bpages@example.test?subject=${encodeURIComponent('[Signalement Pages] <page id>')}`));
  assert.doesNotMatch(root.body, /<script|<form/);
  assert.match(String(root.headers['content-security-policy']), /^default-src 'none'; form-action 'none'; frame-ancestors 'none'; base-uri 'none'; style-src 'sha256-/);
  assert.equal(root.headers['referrer-policy'], 'no-referrer');
  assert.equal(root.headers['set-cookie'], undefined);
  assert.deepEqual([(await call('/', { host: publicBase, method: 'HEAD' })).body,
    (await call('/', { host: publicBase, method: 'POST' })).status,
    (await call('/auth/login', { host: publicBase })).status], ['', 404, 404]);
});
