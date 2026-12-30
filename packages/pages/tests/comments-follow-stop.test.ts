import assert from 'node:assert/strict';
import { createPublicKey, generateKeyPairSync, sign } from 'node:crypto';
import { test } from 'node:test';
import { commentsClient } from './fixtures/v0/comments-client.ts';
import { startReaderStack } from './fixtures/v0/reader-stack.ts';
import { publishAndRead, readPublishedPage, sameOrigin, site, testHtml } from './fixtures/v0/server-http.ts';

const databaseUrl = process.env.DATABASE_URL;
const expectedHtml = testHtml.replace('<!doctype html>', '<!doctype html><script src="/_reader/agent.js"></script><script src="/_reader/selection.js"></script>');
const { privateKey } = generateKeyPairSync('ed25519');
const key = createPublicKey(privateKey).export({ format: 'jwk' }).x as string;

test('the owner sees the follow state and stops it; another reader sees nothing and gets 403', { skip: !databaseUrl && 'Run test-pages-db', timeout: 240_000 }, async (t) => {
  const { call, sign: signIn, idp } = await startReaderStack(t, 'pages_follow_stop');
  const owner = await signIn('owner', 'Ada Owner');
  const { artifactId, post } = await publishAndRead(call, owner, testHtml, expectedHtml);
  const guestCookie = await signIn('guest', 'Bob Guest');
  assert.equal((await post('/api/artifacts_set_access', { pageId: artifactId, email: 'guest@example.test', role: 'commenter' })).status, 204);
  await readPublishedPage(call, guestCookie, artifactId, { grantConsent: true, expectedHtml });
  const question = await (await commentsClient(call, owner, artifactId)).create('please change this');
  const context = async (cookie: string) => JSON.parse((await call(`/api/comments/${artifactId}/context`,
    { headers: { ...sameOrigin(site), Cookie: cookie } })).body);
  const agent = async (tool: string, args: object = {}) => {
    const token = await idp.accessToken({ sub: 'owner', aud: site + '/api/v1/mcp/apps/pages',
      scope: 'pages:artifacts:read pages:artifacts:write', client_id: 'pages-mcp' });
    const response = await call('/api/v1/mcp/apps/pages', { method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1,
        method: 'tools/call', params: { name: `artifacts_comments_${tool}`, arguments: { artifactId, ...args } } }) });
    return JSON.parse(response.body).result;
  };
  assert.equal((await agent('follow', { key })).structuredContent.stopped, false);
  // No question yet: the key is accepted but no contact since the site started, and no reading invents a number.
  assert.equal((await context(owner)).follow.state, 'quiet');
  assert.equal((await context(owner)).follow.waiting, 'unknown');
  assert.equal((await context(guestCookie)).follow, null);
  const ask = async (stored = '0') => {
    const time = String(Date.now());
    const instance = 'claude:pages-demo:0123456789ab';
    const text = ['pages-follow-v1', 'GET', site, artifactId, instance, key, time, stored].join('\n');
    return call(`/api/follow/${artifactId}`, { headers: { 'x-pages-follow-instance': instance, 'x-pages-follow-key': key,
      'x-pages-follow-time': time, 'x-pages-follow-stored': stored,
      'x-pages-follow-signature': sign(null, Buffer.from(text, 'utf8'), privateKey).toString('base64url') } });
  };
  assert.equal((await ask()).status, 200);
  const shown = await context(owner);
  assert.deepEqual(Object.keys(shown.follow).sort(), ['lastSeen', 'receivedAt', 'refreshedAt', 'session', 'state', 'waiting']);
  assert.deepEqual([shown.follow.state, shown.follow.session, shown.follow.waiting],
    ['on', 'claude:pages-demo:0123456789ab', 1]);
  assert.equal(typeof shown.follow.lastSeen, 'number');
  // The writes mark: it moves with each write, and another reader never sees it.
  const writesBefore = shown.writes;
  assert.equal(typeof writesBefore, 'string');
  assert.equal((await context(guestCookie)).writes, undefined, 'absent for another reader');
  const ownerClient = await commentsClient(call, owner, artifactId);
  assert.equal((await ownerClient.edit(question, 'please change this more')).status, 200);
  const writesAfterEdit = (await context(owner)).writes;
  assert.notEqual(writesAfterEdit, writesBefore, 'an edit in another tab moves the mark');
  const reply = await ownerClient.reply(question, 'an answer');
  assert.equal((await ownerClient.remove({ commentId: reply.commentId })).status, 200);
  assert.notEqual((await context(owner)).writes, writesAfterEdit, 'a deletion moves the mark again');
  // A write since the reading: the number is left out.
  assert.equal((await (await commentsClient(call, owner, artifactId)).thread(question.threadId, 'archive')).status, 200);
  assert.equal((await context(owner)).follow.waiting, 'unknown');
  // Another reader cannot stop; another site cannot either.
  const guestPost = await call(`/api/comments/${artifactId}/follow`, { method: 'POST',
    headers: { ...sameOrigin(site), Cookie: guestCookie, 'Content-Type': 'application/json' }, body: JSON.stringify({ stopped: true }) });
  assert.equal(guestPost.status, 403);
  const crossSite = await call(`/api/comments/${artifactId}/follow`, { method: 'POST',
    headers: { Cookie: owner, Origin: 'https://evil.example', 'Sec-Fetch-Site': 'cross-site', 'Content-Type': 'application/json' },
    body: JSON.stringify({ stopped: true }) });
  assert.equal(crossSite.status, 403);
  // The owner stops and resumes; the stop survives a new acceptance.
  const stop = async (stopped: boolean) => call(`/api/comments/${artifactId}/follow`, { method: 'POST',
    headers: { ...sameOrigin(site), Cookie: owner, 'Content-Type': 'application/json' }, body: JSON.stringify({ stopped }) });
  assert.deepEqual(JSON.parse((await stop(true)).body), { stopped: true });
  assert.equal((await context(owner)).follow.state, 'stopped');
  assert.equal((await agent('follow', { key })).structuredContent.stopped, true);
  assert.deepEqual(JSON.parse((await ask()).body), { state: 'stopped', waiting: 0, latest: 0, stored: 0 });
  assert.deepEqual(JSON.parse((await stop(false)).body), { stopped: false });
  assert.equal((await context(owner)).follow.state, 'on');
  const invalid = await call(`/api/comments/${artifactId}/follow`, { method: 'POST',
    headers: { ...sameOrigin(site), Cookie: owner, 'Content-Type': 'application/json' }, body: JSON.stringify({ stopped: 'yes' }) });
  assert.equal(invalid.status, 400);
});

test('with the sending off, the owner context carries no follow and no writes mark', { skip: !databaseUrl && 'Run test-pages-db', timeout: 240_000 }, async (t) => {
  const { call, sign: signIn } = await startReaderStack(t, 'pages_follow_off', { PAGES_FOLLOW_SENDING: 'off' });
  const owner = await signIn('owner', 'Ada Owner');
  const { artifactId } = await publishAndRead(call, owner, testHtml, expectedHtml);
  const shown = JSON.parse((await call(`/api/comments/${artifactId}/context`,
    { headers: { ...sameOrigin(site), Cookie: owner } })).body);
  assert.equal(shown.follow, null, 'no follow state to show');
  assert.equal(shown.writes, undefined, 'no writes mark to poll');
});
