import assert from 'node:assert/strict';
import { createPublicKey, generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { test } from 'node:test';
import { createFollowRows } from '../server/v1/follow-rows.ts';
import { principalOf } from '../server/v1/sharing.ts';
import type { SiteActor } from '../server/ports.ts';
import { startReaderStack } from './fixtures/v0/reader-stack.ts';
import { publishAndRead, site, testHtml } from './fixtures/v0/server-http.ts';

const databaseUrl = process.env.DATABASE_URL;
const { privateKey, publicKey } = generateKeyPairSync('ed25519');
const key = createPublicKey(privateKey).export({ format: 'jwk' }).x as string;
const instance = 'claude:pages-demo:0123456789ab';
const expectedHtml = testHtml.replace('<!doctype html>', '<!doctype html><script src="/_reader/agent.js"></script><script src="/_reader/selection.js"></script>');

function questionHeaders(artifactId: string, stored = '0') {
  const time = String(Date.now());
  const text = ['pages-follow-v1', 'GET', site, artifactId, instance, key, time, stored].join('\n');
  return { 'x-pages-follow-instance': instance, 'x-pages-follow-key': key, 'x-pages-follow-time': time,
    'x-pages-follow-stored': stored,
    'x-pages-follow-signature': sign(null, Buffer.from(text, 'utf8'), privateKey).toString('base64url') };
}

test('a signed question needs no cookie; an unknown page and a bad signature refuse', { skip: !databaseUrl && 'Run test-pages-db', timeout: 240_000 }, async (t) => {
  const { call, sign: signIn, idp, db } = await startReaderStack(t, 'pages_follow_address');
  const owner = await signIn('owner', 'Ada Owner');
  const { artifactId } = await publishAndRead(call, owner, testHtml, expectedHtml);
  const principal = principalOf({ iss: idp.issuer, sub: 'owner' } as SiteActor);
  const accepted = await createFollowRows(db, 'pages-preprod').accept({ artifactId, key, principal });
  assert.equal(accepted.ok, true);
  const ok = await call(`/api/follow/${artifactId}`, { headers: questionHeaders(artifactId) });
  assert.equal(ok.status, 200, ok.body);
  assert.deepEqual(JSON.parse(ok.body), { state: 'on', waiting: 0, latest: 0, stored: 0 });
  assert.equal(ok.headers['cache-control'], 'no-store');
  const raised = await call(`/api/follow/${artifactId}`, { headers: questionHeaders(artifactId, '1798459140000') });
  assert.deepEqual(JSON.parse(raised.body), { state: 'on', waiting: 0, latest: 0, stored: 1798459140000 });
  const other = randomUUID();
  const unknown = await call(`/api/follow/${other}`, { headers: questionHeaders(other) });
  assert.deepEqual([unknown.status, JSON.parse(unknown.body)], [404, { code: 'follow_unknown' }]);
  const forged = questionHeaders(artifactId);
  const signature = forged['x-pages-follow-signature'];
  forged['x-pages-follow-signature'] = (signature[0] === 'A' ? 'B' : 'A') + signature.slice(1);
  const refused = await call(`/api/follow/${artifactId}`, { headers: forged });
  assert.deepEqual([refused.status, JSON.parse(refused.body)], [403, { code: 'bad_signature' }]);
  const queried = await call(`/api/follow/${artifactId}?x=1`, { headers: questionHeaders(artifactId) });
  assert.deepEqual([queried.status, JSON.parse(queried.body)], [400, { code: 'invalid_request' }]);
});

test('comments off: the address does not exist; read-only host: pages_read_only', { skip: !databaseUrl && 'Run test-pages-db', timeout: 240_000 }, async (t) => {
  const off = await startReaderStack(t, 'pages_follow_off', { PAGES_COMMENTS: 'off' });
  const artifactId = randomUUID();
  const missing = await off.call(`/api/follow/${artifactId}`, { headers: questionHeaders(artifactId) });
  assert.deepEqual([missing.status, JSON.parse(missing.body)], [404, { code: 'not_found' }]);
  const readOnly = await startReaderStack(t, 'pages_follow_readonly', { PAGES_ARTIFACTS: 'readonly' });
  const refused = await readOnly.call(`/api/follow/${artifactId}`, { headers: questionHeaders(artifactId) });
  assert.deepEqual([refused.status, JSON.parse(refused.body)], [503, { code: 'pages_read_only' }]);
});
