// The option PAGES_PUBLIC_BASE, from the environment to the answers of the whole service.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { test } from 'node:test';
import pg from 'pg';
import { createPagesServer } from '../server/app.ts';
import { artifactId, releaseId } from './fixtures/counting-store.ts';
import { client, rawBase, site } from './fixtures/v0/server-http.ts';

const env = {
  PUBLIC_URL: site, PAGES_RAW_BASE: rawBase, OIDC_ISSUER: 'https://idp.example.test',
  SESSION_ENCRYPTION_KEY: '01'.repeat(32), READER_TICKET_HMAC_KEY: '02'.repeat(32),
  PAGES_ARTIFACTS: 'readonly', PAGES_COMMENTS: 'off', DATABASE_URL: 'postgres://localhost/pages',
  PAGES_V0_IMPORT_DIGEST: 'ab'.repeat(32), PAGES_V0_IMPORT_COMPLETION_ID: randomUUID(),
  PAGES_V1_S3_ENDPOINT: 'http://storage.example.test', PAGES_V1_S3_REGION: 'test', PAGES_V1_S3_BUCKET: 'pages',
  PAGES_V1_S3_WRITER_ACCESS_KEY: 'writer', PAGES_V1_S3_WRITER_SECRET_KEY: 'writer-secret',
  PAGES_V1_S3_READER_ACCESS_KEY: 'reader', PAGES_V1_S3_READER_SECRET_KEY: 'reader-secret',
};

test('without the option nothing is asked and nothing is open; with it, both addresses follow the decision', async (t) => {
  let asked = 0;
  let open = true;
  t.mock.method(pg.Pool.prototype, 'query', async (sql: string) => {
    if (typeof sql !== 'string' || !sql.includes('pages_app.public_pages')) return { rows: [], rowCount: 1 };
    asked += 1;
    return { rows: open ? [{ artifactId, releaseId, ownerId: 'owner', visibility: 'neutral' }] : [] };
  });
  const login = [302, `/auth/login?return_to=${encodeURIComponent(`/p/${artifactId}`)}`];
  const address = `https://${artifactId}.${rawBase}/`;
  for (const base of [undefined, rawBase]) {
    const server = createPagesServer({ env: { ...env, ...(base && { PAGES_PUBLIC_BASE: base }) } }).listen(0, '127.0.0.1');
    t.after(() => { server.close(); server.closeAllConnections(); });
    await once(server, 'listening');
    const call = client((server.address() as { port: number }).port);
    const page = async () => { const { status, headers } = await call(`/p/${artifactId}`); return [status, headers.location]; };
    asked = 0;
    open = true;
    assert.deepEqual(await page(), base ? [302, address] : login);
    const tab = () => call('/', { host: new URL(address).host, headers: { 'Sec-Fetch-Dest': 'document' } });
    // The database of this test knows no file: the decision was yes, then the file is missing.
    assert.equal((await tab()).status, base ? 404 : 302);
    assert.equal(asked > 1, !!base);
    open = false;
    assert.deepEqual(await page(), login);
    assert.equal((await tab()).headers.location, `${site}/p/${artifactId}`);
    if (!base) assert.equal(asked, 0);
  }
});
