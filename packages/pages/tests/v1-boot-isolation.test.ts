import assert from 'node:assert/strict';
import { once } from 'node:events';
import { test, type TestContext } from 'node:test';
import { createPagesServer } from '../server/app.ts';
import { client, rawBase, site } from './fixtures/v0/server-http.ts';

const PAGE = 'e3ac5ba5-8ee3-47a0-8f82-16ca40c85bbc';
const LIST_XML = '<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">'
  + '<Name>pages</Name><Prefix>preprod/</Prefix><KeyCount>0</KeyCount>'
  + '<MaxKeys>1000</MaxKeys><IsTruncated>false</IsTruncated></ListBucketResult>';
const baseEnv = {
  PUBLIC_URL: site, PAGES_RAW_BASE: rawBase, OIDC_ISSUER: 'https://auth.sent-tech.ca',
  SESSION_ENCRYPTION_KEY: 'aa'.repeat(32), READER_TICKET_HMAC_KEY: 'ab'.repeat(32),
  DATABASE_URL: 'postgres://pages:pages@127.0.0.1:1/pages',
  PAGES_V0_IMPORT_DIGEST: 'cd'.repeat(32), PAGES_V0_IMPORT_COMPLETION_ID: PAGE,
};

async function boot(t: TestContext, env: Record<string, string>, legacyS3: boolean) {
  let s3Calls = 0;
  const s3Fetch = (async () => {
    s3Calls += 1;
    return new Response(LIST_XML, { status: 200, headers: { 'Content-Type': 'application/xml' } });
  }) as typeof fetch;
  const server = createPagesServer({ env: { ...baseEnv, ...env }, s3Fetch, log: () => undefined });
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  return { call: client(address.port), s3Calls: () => s3Calls, legacyS3 };
}

test('fail-closed: PAGES_ARTIFACTS=on with an unreachable import DB answers 503 before dispatch', async (t) => {
  const { call, s3Calls } = await boot(t, {
    PAGES_ARTIFACTS: 'on',
    PAGES_V1_S3_ENDPOINT: 'http://127.0.0.1:1', PAGES_V1_S3_REGION: 'bhs', PAGES_V1_S3_BUCKET: 'pages',
    PAGES_V1_S3_WRITER_ACCESS_KEY: 'writer', PAGES_V1_S3_WRITER_SECRET_KEY: 'test-writer-secret',
    PAGES_V1_S3_READER_ACCESS_KEY: 'reader', PAGES_V1_S3_READER_SECRET_KEY: 'test-reader-secret',
  }, false);
  const health = await call('/healthz');
  assert.deepEqual([health.status, JSON.parse(health.body)], [200, { status: 'ok' }]);
  // Readiness is the v1 import gate (Postgres), not the v0 S3 listing.
  const ready = await call('/readyz');
  assert.deepEqual([ready.status, JSON.parse(ready.body)], [503, { code: 'storage_unavailable' }]);
  const gated = await call('/api/artifacts_list', { method: 'POST', body: '{}' });
  assert.deepEqual([gated.status, JSON.parse(gated.body)], [503, { code: 'storage_unavailable' }]);
  assert.equal(s3Calls(), 0);
});

test('control: PAGES_ARTIFACTS=legacy readiness reaches the v0 S3 store through s3Fetch', async (t) => {
  const { call, s3Calls } = await boot(t, {
    PAGES_ARTIFACTS: 'legacy',
    S3_ENDPOINT: 'http://127.0.0.1:1', S3_REGION: 'bhs', S3_BUCKET: 'pages', S3_PREFIX: 'preprod',
    S3_WRITER_ACCESS_KEY: 'writer', S3_WRITER_SECRET_KEY: 'test-writer-secret',
    S3_READER_ACCESS_KEY: 'reader', S3_READER_SECRET_KEY: 'test-reader-secret',
  }, true);
  const health = await call('/healthz');
  assert.equal(health.status, 200);
  await call('/readyz');
  assert.ok(s3Calls() >= 1, 'legacy readiness must list through the injected S3 fetch');
});

test('control: legacy readiness fails when the injected S3 fetch throws (tripwire is live)', async (t) => {
  let calls = 0;
  const s3Fetch = (async () => {
    calls += 1;
    throw new Error('legacy S3 tripwire');
  }) as typeof fetch;
  const server = createPagesServer({ env: { ...baseEnv,
    PAGES_ARTIFACTS: 'legacy',
    S3_ENDPOINT: 'http://127.0.0.1:1', S3_REGION: 'bhs', S3_BUCKET: 'pages', S3_PREFIX: 'preprod',
    S3_WRITER_ACCESS_KEY: 'writer', S3_WRITER_SECRET_KEY: 'test-writer-secret',
    S3_READER_ACCESS_KEY: 'reader', S3_READER_SECRET_KEY: 'test-reader-secret',
  }, s3Fetch, log: () => undefined });
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const ready = await client(address.port)('/readyz');
  assert.deepEqual([ready.status, JSON.parse(ready.body)], [503, { code: 'storage_unavailable' }]);
  assert.ok(calls >= 1, 'legacy readiness must reach the injected S3 fetch');
});
