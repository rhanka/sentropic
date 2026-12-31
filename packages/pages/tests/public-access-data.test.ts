import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import type { PageVisibility } from '../core/src/ports/pages.ts';
import { defaultProtection } from '../server/v1/public-checks.ts';
import { startReaderStack } from './fixtures/v0/reader-stack.ts';
import { rawBase, sameOrigin, site, testHtml } from './fixtures/v0/server-http.ts';

const live = { skip: !process.env.DATABASE_URL && 'Run test-pages-db', timeout: 240_000 };
const refusedPage = '<!doctype html><title>Refused</title><input type="password">';

test('page lists and sharing agree on the public state and respect named access', live, async (t) => {
  const { call, sign, db } = await startReaderStack(t, 'pages_public_access_data', { PAGES_PUBLIC_BASE: rawBase });
  const owner = await sign('owner');
  const viewer = await sign('viewer');
  const stranger = await sign('stranger');
  const admin = await sign('admin');
  const post = (path: string, Cookie: string, body?: object) => call(path, {
    method: 'POST', headers: { ...sameOrigin(site), Cookie, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  const publish = async (html = testHtml, Cookie = owner): Promise<string> => {
    const response = await call('/upload/publish?title=Page', {
      method: 'POST', headers: { ...sameOrigin(site), Cookie, 'Content-Type': 'text/html' }, body: html,
    });
    assert.equal(response.status, 201, response.body);
    return JSON.parse(response.body).artifactId;
  };
  const share = (id: string, Cookie = owner) => call(`/p/${id}/visibility`, { headers: { Cookie, Accept: 'application/json' } });
  const choose = (id: string, to: 'neutral' | 'private') => post(`/p/${id}/visibility?to=${to}`, owner);
  const pageList = async (Cookie: string, path = '/api/pages') => {
    const response = await call(path, { headers: { Cookie } });
    assert.equal(response.status, 200, response.body);
    return JSON.parse(response.body) as (PageVisibility & { id: string; isOwner?: true })[];
  };
  const artifactsList = async (Cookie: string) => {
    const response = await post('/api/artifacts_list', Cookie, { workspaceRef: 'personal' });
    assert.equal(response.status, 200, response.body);
    return JSON.parse(response.body).output.artifacts as (PageVisibility & { artifactId: string })[];
  };
  const visibility = (row: PageVisibility | undefined) => {
    assert.ok(row);
    const { visibility, publicState, olderVersionVisible } = row;
    return { visibility, publicState, olderVersionVisible };
  };
  const expectState = async (id: string, expected: PageVisibility) => {
    const response = await share(id);
    assert.equal(response.status, 200, response.body);
    assert.deepEqual(visibility(JSON.parse(response.body)), expected);
    assert.deepEqual(visibility((await pageList(owner)).find((page) => page.id === id)), expected);
  };

  const id = await publish();
  const adminPage = await publish(testHtml, admin);
  const all = await pageList(admin, '/admin/pages');
  assert.equal((await pageList(owner)).find((page) => page.id === id)?.isOwner, true);
  assert.equal(all.find((page) => page.id === id)?.isOwner, undefined);
  assert.equal(all.find((page) => page.id === adminPage)?.isOwner, true);
  await expectState(id, { visibility: 'private', publicState: 'private', olderVersionVisible: false });
  const refused = await publish(refusedPage);
  const firstAttempt = await choose(refused, 'neutral');
  assert.equal(firstAttempt.status, 409, firstAttempt.body);
  assert.equal(JSON.parse(firstAttempt.body).error.code, 'check_refused');
  await expectState(refused, { visibility: 'private', publicState: 'refused', olderVersionVisible: false });
  assert.equal((await choose(id, 'neutral')).status, 200);
  await expectState(id, { visibility: 'neutral', publicState: 'open', olderVersionVisible: false });

  const { checkedReleaseId, openEligibility } = JSON.parse((await share(id)).body);
  assert.equal(openEligibility, 'allowed');
  // With no current pointer the public release still exists, and the periodic check has no current version to process.
  await db.query('DELETE FROM artifacts.artifact_current WHERE artifact_id=$1', [id]);
  await expectState(id, { visibility: 'neutral', publicState: 'waiting', olderVersionVisible: true });
  await db.query('UPDATE pages_app.public_pages SET release_id=NULL WHERE artifact_id=$1', [id]);
  await expectState(id, { visibility: 'neutral', publicState: 'waiting', olderVersionVisible: false });
  await db.query('INSERT INTO artifacts.artifact_current (artifact_id, release_id) VALUES ($1,$2)', [id, checkedReleaseId]);
  await db.query('UPDATE pages_app.public_pages SET release_id=$2 WHERE artifact_id=$1', [id, checkedReleaseId]);

  const updated = await post('/api/artifacts_publish', owner, {
    artifactId: id, expectedCurrentReleaseId: checkedReleaseId, idempotencyKey: randomUUID(),
    files: [{ path: 'index.html', mimeType: 'text/html', text: refusedPage }],
  });
  assert.equal(updated.status, 201, updated.body);
  const visibleOlder: PageVisibility = { visibility: 'neutral', publicState: 'refused', olderVersionVisible: true };
  await expectState(id, visibleOlder);
  assert.deepEqual(visibility((await pageList(admin, '/admin/pages')).find((page) => page.id === id)), visibleOlder);
  const adminData = await share(id, admin);
  assert.equal(adminData.status, 200, adminData.body);
  assert.deepEqual(visibility(JSON.parse(adminData.body)), visibleOlder);
  assert.equal(Object.hasOwn(JSON.parse(adminData.body), 'openEligibility'), false);

  for (const pageId of [id, refused]) {
    assert.equal((await post('/api/artifacts_set_access', owner, { pageId, email: 'viewer@example.test', role: 'viewer' })).status, 204);
  }
  const shared = await artifactsList(viewer);
  const sharedOpen = shared.find((page) => page.artifactId === id);
  assert.ok(sharedOpen);
  assert.deepEqual(visibility(sharedOpen), visibleOlder);
  assert.equal(Object.hasOwn(sharedOpen, 'openEligibility'), false);
  assert.deepEqual(visibility(shared.find((page) => page.artifactId === refused)),
    { visibility: 'private', publicState: 'private', olderVersionVisible: false });
  assert.deepEqual(await pageList(viewer), []);
  assert.deepEqual(await artifactsList(stranger), []);
  for (const Cookie of [viewer, stranger]) assert.equal((await share(id, Cookie)).status, 404);
  assert.equal((await call('/api/pages')).status, 401);

  for (let i = 1; i < defaultProtection.maxOpenPages; i += 1) {
    assert.equal((await choose(await publish(), 'neutral')).status, 200);
  }
  assert.equal(JSON.parse((await share(refused)).body).openEligibility, 'limit_exceeded');
  const atLimit = await choose(refused, 'neutral');
  assert.equal(atLimit.status, 409, atLimit.body);
  assert.equal(JSON.parse(atLimit.body).error.code, 'limit_exceeded');
  assert.equal((await choose(id, 'private')).status, 200);
  assert.equal(JSON.parse((await share(refused)).body).openEligibility, 'allowed');
});
