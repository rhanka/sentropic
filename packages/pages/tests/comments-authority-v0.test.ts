// TEMPORARY (M2a): v0 authority witnesses.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createKeyMutex } from '@sentropic/artifacts/server/ports';
import { pagePrefix, userKeyFor } from '../server/adapters/s3.ts';
import { createPageAccess } from '../server/adapters/sharing-s3.ts';
import { createV0CommentsAuthority } from '../server/comments-authority-v0.ts';
import { FakeS3Store } from './fixtures/v0/s3.ts';

const pageId = '00000000-0000-4000-8000-000000000001';
// TEMPORARY (M2a): identities from verified site sessions.
const actor = (sub: string, admin = false) => ({ iss: 'https://issuer.example', sub, admin,
  email: `${sub}@example.test`, emailVerified: true, name: `Name ${sub}`, exp: 1 });
const owner = actor('owner', true), commenter = actor('commenter'), viewer = actor('viewer'), admin = actor('admin', true);
// TEMPORARY (M2a): key as stored in v0 grants and the directory.
const key = ({ iss, sub }: ReturnType<typeof actor>) => userKeyFor(iss, sub);

// TEMPORARY (M2a): exercise the real read-only grant scan over in-memory S3.
async function setup(releaseId = 'release-1') {
  const store = new FakeS3Store();
  const page = { id: pageId, ownerIss: owner.iss, ownerSub: owner.sub, ownerEmail: owner.email,
    ownerName: owner.name, releaseId, title: 'Page', createdAt: '', files: [] };
  const authority = createV0CommentsAuthority('pages-preprod', { getPage: async (id) => id === pageId ? page : null },
    createPageAccess(store, 'test', createKeyMutex()), async () => true);
  const access = `${pagePrefix('test', pageId)}/access/`;
  // TEMPORARY (M2a): seed v0 rows, including a pre-role grant and a pending invite.
  const put = (path: string, row: object) => store.put(path, { contentType: 'application/json', bytes: Buffer.from(JSON.stringify(row)) });
  await put(`${access}1.json`, { grant: 'read', principalId: key(commenter) });
  await put(`${access}2.json`, { grant: 'read', principalId: key(viewer), role: 'viewer' });
  await put(`${access}3.json`, { grant: 'read', principalId: key(admin), role: 'commenter' });
  await put(`${access}4.json`, { email: 'invitee@example.test', role: 'commenter' });
  return { authority, put };
}

// TEMPORARY (M2a): CPa1 role and literal witnesses.
test('CPa1 derives owner, admin, commenter and viewer from the page and bound grants', async () => {
  const { authority } = await setup();
  const scope = { tenantId: 'pages-preprod', workspaceId: `personal:${key(owner)}` };
  for (const [caller, role, canComment] of [[owner, 'owner', true], [admin, 'admin', false],
    [commenter, 'commenter', true], [viewer, 'viewer', false]] as const) {
    const page = await authority.open(caller, pageId);
    assert.ok(page);
    assert.deepEqual([page.role, page.canComment, page.principal, page.releaseId], [role, canComment, key(caller), 'release-1']);
    assert.deepEqual(page.resource, { scope, namespace: 'artifacts', kind: 'artifact', id: pageId });
    assert.equal(page.consented, true);
  }
  for (const caller of [actor('stranger'), actor('invitee')]) assert.equal(await authority.open(caller, pageId), null);
});

// TEMPORARY (M2a): CPa2 ports must stay bound to the current request's principal and page.
test('CPa2 denies outside the request and for a different principal or target', async () => {
  const { authority } = await setup();
  const { capabilities, resolver } = authority;
  const page = await authority.open(owner, pageId);
  assert.ok(page);
  const { principal, resource } = page;
  assert.equal(await resolver.resolve(principal, resource), 'unavailable');
  const sibling = { ...resource, id: '00000000-0000-4000-8000-000000000002' };
  const { lateRead } = await page.withContext(async () => {
    for (const [id, target] of [[key(commenter), resource], [principal, sibling]] as const) {
      assert.equal(await capabilities.check(id, 'read', [target]), false);
      assert.equal(await resolver.resolve(id, target), 'unavailable');
    }
    assert.equal(await capabilities.check(principal, 'read', [resource, sibling]), false);
    return { lateRead: new Promise<boolean>((resolve) =>
      setImmediate(() => resolve(capabilities.check(principal, 'read', [resource])))) };
  });
  assert.equal(await lateRead, false);
  await Promise.all([owner, admin, commenter, viewer].map(async (caller) => {
    const opened = await authority.open(caller, pageId);
    assert.ok(opened);
    await opened.withContext(async () => {
      assert.equal(await resolver.resolve(opened.principal, resource), 'exact');
      for (const capability of ['read', 'comment', 'revise', 'tombstone'] as const) {
        const allowed = capability === 'read' || (capability !== 'tombstone' && (caller === owner || caller === commenter));
        assert.equal(await capabilities.check(opened.principal, capability, [resource]), allowed);
      }
    });
  }));
});

// TEMPORARY (M2a): labels intersect page membership and contain display names only.
test('CPa2 projects safe labels only for requested page members inside consented context', async () => {
  const { authority, put } = await setup();
  const outsider = actor('outsider');
  for (const caller of [owner, viewer, outsider, admin]) {
    await put(`test/directory/${key(caller)}.json`, { ...caller, userRef: pageId,
      displayName: caller === admin ? caller.email : caller.name });
  }
  const page = await authority.open(owner, pageId);
  assert.ok(page);
  const principals = new Set([owner, viewer, outsider, admin].map(key));
  assert.deepEqual(await authority.labels(pageId, principals), {});
  await page.withContext(async () => {
    assert.deepEqual(await authority.labels(pageId, principals), { [key(owner)]: owner.name, [key(viewer)]: viewer.name });
    assert.deepEqual(await authority.labels('00000000-0000-4000-8000-000000000002', principals), {});
  });
});

// TEMPORARY (M2a): only a browser opening with a session gets a share digest, bound to its person, session, release and role.
test('the share digest binds person, session, release and role; no session, no digest', async () => {
  const { authority, put } = await setup();
  const other = actor('other-commenter');
  await put(`${pagePrefix('test', pageId)}/access/5.json`, { grant: 'read', principalId: key(other), role: 'commenter' });
  const withSession = (who: ReturnType<typeof actor>, sessionId = 's1') => ({ ...who, sessionId });
  const base = (await authority.open(withSession(commenter), pageId))!.shareId;
  assert.match(base!, /^[0-9a-f]{64}$/);
  assert.equal((await authority.open(withSession(commenter), pageId))!.shareId, base, 'same person, session, release and role');
  assert.notEqual((await authority.open(withSession(other), pageId))!.shareId, base, 'another person, same role');
  assert.notEqual((await authority.open(withSession(commenter, 's2'), pageId))!.shareId, base, 'another session');
  const { authority: otherRelease } = await setup('release-2');
  assert.notEqual((await otherRelease.open(withSession(commenter), pageId))!.shareId, base, 'another release');
  assert.notEqual((await authority.open(withSession(actor('commenter', true)), pageId))!.shareId, base, 'another role');
  assert.equal((await authority.open(commenter, pageId))!.shareId, undefined, 'no session: never shared');
});
