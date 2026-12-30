import assert from 'node:assert/strict';
import { createPublicKey, generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { test } from 'node:test';
import { createFollowRows } from '../server/v1/follow-rows.ts';
import { principalOf } from '../server/v1/sharing.ts';
import type { SiteActor } from '../server/ports.ts';
import { commentsClient } from './fixtures/v0/comments-client.ts';
import { startReaderStack } from './fixtures/v0/reader-stack.ts';
import { publishAndRead, readPublishedPage, site, testHtml } from './fixtures/v0/server-http.ts';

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

test('through the routes: a reader comment keeps the number, a reopening by the owner changes it', { skip: !databaseUrl && 'Run test-pages-db', timeout: 240_000 }, async (t) => {
  const { call, sign: signIn, idp, db } = await startReaderStack(t, 'pages_follow_named');
  const owner = await signIn('owner', 'Ada Owner');
  const { artifactId, post } = await publishAndRead(call, owner, testHtml, expectedHtml);
  const guestCookie = await signIn('guest', 'Bob Guest');
  assert.equal((await post('/api/artifacts_set_access', { pageId: artifactId, email: 'guest@example.test', role: 'commenter' })).status, 204);
  await readPublishedPage(call, guestCookie, artifactId, { grantConsent: true, expectedHtml });
  const ownerClient = await commentsClient(call, owner, artifactId);
  const guestClient = await commentsClient(call, guestCookie, artifactId);
  const question = await ownerClient.create('please change this');
  const principal = principalOf({ iss: idp.issuer, sub: 'owner' } as SiteActor);
  assert.equal((await createFollowRows(db, 'pages-preprod').accept({ artifactId, key, principal })).ok, true);
  const askLatest = async (stored: number) => {
    const answer = await call(`/api/follow/${artifactId}`, { headers: questionHeaders(artifactId, String(stored)) });
    assert.equal(answer.status, 200, answer.body);
    return JSON.parse(answer.body) as { waiting: number; latest: number };
  };
  const first = await askLatest(0);
  assert.deepEqual([first.waiting, first.latest > 0], [1, true]);
  await guestClient.reply(question, 'I agree');
  assert.equal((await askLatest(first.latest)).latest, first.latest, 'a reader comment in the thread keeps the number');
  const closedByOwner = await ownerClient.thread(question.threadId, 'archive');
  assert.equal(closedByOwner.status, 200, closedByOwner.body);
  const reopenedByOwner = await ownerClient.thread(question.threadId, 'restore', JSON.parse(closedByOwner.body).hash);
  assert.equal(reopenedByOwner.status, 200, reopenedByOwner.body);
  const reopened = await askLatest(first.latest);
  assert.ok(reopened.latest > first.latest, 'a reopening by the owner renumbers the waiting comment');
  assert.equal(reopened.waiting, 1);
  const closedAgain = await ownerClient.thread(question.threadId, 'archive', JSON.parse(reopenedByOwner.body).hash);
  assert.equal(closedAgain.status, 200, closedAgain.body);
  assert.equal((await guestClient.thread(question.threadId, 'restore', JSON.parse(closedAgain.body).hash)).status, 200);
  assert.equal((await askLatest(reopened.latest)).latest, reopened.latest, 'a reopening by a reader does not renumber');
});

test('through the routes: a reopening by the owner AI changes the number, a reopening by a reader does not',
  { skip: !databaseUrl && 'Run test-pages-db', timeout: 240_000 }, async (t) => {
    const { call, sign: signIn, idp, db } = await startReaderStack(t, 'pages_follow_named_ai');
    const owner = await signIn('owner', 'Ada Owner');
    const { artifactId, post } = await publishAndRead(call, owner, testHtml, expectedHtml);
    const guestCookie = await signIn('guest', 'Bob Guest');
    assert.equal((await post('/api/artifacts_set_access', { pageId: artifactId, email: 'guest@example.test', role: 'commenter' })).status, 204);
    await readPublishedPage(call, guestCookie, artifactId, { grantConsent: true, expectedHtml });
    const ownerClient = await commentsClient(call, owner, artifactId);
    const guestClient = await commentsClient(call, guestCookie, artifactId);
    const question = await ownerClient.create('please change this');
    const principal = principalOf({ iss: idp.issuer, sub: 'owner' } as SiteActor);
    assert.equal((await createFollowRows(db, 'pages-preprod').accept({ artifactId, key, principal })).ok, true);
    const askLatest = async (stored: number) => {
      const answer = await call(`/api/follow/${artifactId}`, { headers: questionHeaders(artifactId, String(stored)) });
      assert.equal(answer.status, 200, answer.body);
      return JSON.parse(answer.body) as { waiting: number; latest: number };
    };
    const token = await idp.accessToken({ sub: 'owner', aud: site + '/api/v1/mcp/apps/pages',
      scope: 'pages:artifacts:write', client_id: 'pages-mcp' });
    const reopenByAi = async (threadId: string) => {
      const response = await call('/api/v1/mcp/apps/pages', { method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call',
          params: { name: 'artifacts_comments_reopen', arguments: { artifactId, threadId } } }) });
      assert.equal(response.status, 200, response.body);
      return JSON.parse(response.body).result;
    };
    const first = await askLatest(0);
    assert.deepEqual([first.waiting, first.latest > 0], [1, true]);
    const closedByOwner = await ownerClient.thread(question.threadId, 'archive');
    assert.equal(closedByOwner.status, 200, closedByOwner.body);
    const reopenedByAi = await reopenByAi(question.threadId);
    assert.deepEqual(reopenedByAi.structuredContent, { threadId: question.threadId, threadState: 'open', changed: true });
    const afterAi = await askLatest(first.latest);
    assert.ok(afterAi.latest > first.latest, 'a reopening by the owner AI renumbers the waiting comment');
    assert.equal(afterAi.waiting, 1);
    const chain = await ownerClient.get(`/threads/${question.threadId}/lifecycle`);
    assert.equal(chain.status, 200, chain.body);
    assert.equal(JSON.parse(chain.body).records.at(-1).action, 'restore');
    const closedAgain = await ownerClient.thread(question.threadId, 'archive', JSON.parse(chain.body).records.at(-1).hash);
    assert.equal(closedAgain.status, 200, closedAgain.body);
    assert.equal((await guestClient.thread(question.threadId, 'restore', JSON.parse(closedAgain.body).hash)).status, 200);
    assert.equal((await askLatest(afterAi.latest)).latest, afterAi.latest, 'a reopening by a reader does not renumber');
  });
