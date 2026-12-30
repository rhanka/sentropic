import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { SiteActor } from '../server/ports.ts';
import { createArtifactCommentsAuthority } from '../server/v1/comments-authority.ts';
import { principalOf } from '../server/v1/sharing.ts';

const pageId = 'c0000000-0000-4000-8000-000000000001';
const releaseId = 'd0000000-0000-4000-8000-000000000001';
const person = (sub: string): SiteActor => ({ iss: 'https://idp.example.test', sub, email: `${sub}@example.test`, name: sub,
  exp: 4_000_000_000, emailVerified: true, admin: false, sessionId: sub });

function rights() {
  const owner = principalOf(person('owner'));
  const allowed = new Set(['owner', 'guest'].map((sub) => principalOf(person(sub))));
  const asked: string[] = [];
  let failure: Error | undefined;
  let release = releaseId;
  const reader = { sessions: { active: async () => true }, evaluateGate: async () => ({ allowed: true }),
    select: async (_: string, principal: string) => {
      asked.push(principal);
      if (failure) throw failure;
      return allowed.has(principal) ? { artifactId: pageId, releaseId: release, acl: { ownerId: owner, grants: [] } } : undefined;
    } };
  const pool = { query: async () => ({ rows: [{}] }) };
  return { asked, allowed, fail: (error?: Error) => { failure = error; }, setRelease: (value: string) => { release = value; }, authority: createArtifactCommentsAuthority({ pool, storageScopeId: 'pages-test', directory: {} } as never, reader as never) };
}

test('one read decides the rights once; the next read of the same request asks again', async () => {
  const { asked, allowed, authority } = rights();
  const guest = principalOf(person('guest'));
  const page = (await authority.open(person('guest'), pageId))!;
  await page.withContext(async () => {
    asked.length = 0;
    const read = () => page.oneRead(async () => {
      const answers = [];
      for (let record = 0; record < 9; record += 1) {
        answers.push(await authority.capabilities.check(guest, 'read', [page.resource]), await authority.resolver.resolve(guest, page.resource));
      }
      return [...new Set(answers)];
    });
    assert.deepEqual(await read(), [true, 'exact']);
    assert.equal(asked.length, 1);
    allowed.delete(guest);
    assert.deepEqual(await read(), [false, 'unavailable']);
    assert.equal(asked.length, 2);
  });
  assert.equal(await authority.open(person('guest'), pageId), null, 'the next request is refused at once');
});

test('a write asks at every check, and nobody receives the decision of somebody else', async () => {
  const { asked, allowed, authority } = rights();
  const [owner, guest] = ['owner', 'guest'].map((sub) => principalOf(person(sub)));
  const mine = (await authority.open(person('owner'), pageId))!;
  const theirs = (await authority.open(person('guest'), pageId))!;
  await mine.withContext(async () => {
    asked.length = 0;
    assert.equal(await authority.capabilities.check(owner, 'comment', [mine.resource]), true);
    assert.equal(await authority.resolver.resolve(owner, mine.resource), 'exact');
    assert.equal(asked.length, 2);
    allowed.delete(owner);
    assert.equal(await authority.capabilities.check(owner, 'comment', [mine.resource]), false, 'the check before the commit sees the removal');
    allowed.add(owner);
  });
  asked.length = 0;
  const read = (page: typeof mine, principal: string) => page.withContext(() => page.oneRead(async () => {
    const other = principal === owner ? guest : owner;
    return [await authority.capabilities.check(principal, 'read', [page.resource]), await authority.capabilities.check(other, 'read', [page.resource])];
  }));
  assert.deepEqual(await Promise.all([read(mine, owner), read(theirs, guest)]), [[true, false], [true, false]]);
  assert.deepEqual(asked.toSorted(), [owner, guest].toSorted());
});

test('a refusal or a failure stays what it is for the whole read, and leaves nothing for the next one', async () => {
  const { asked, allowed, authority, fail } = rights();
  const guest = principalOf(person('guest'));
  const page = (await authority.open(person('guest'), pageId))!;
  const check = () => authority.capabilities.check(guest, 'read', [page.resource]);
  await page.withContext(async () => {
    // Removed during a read: this read goes on with its decision, a write and the next read see the removal.
    await page.oneRead(async () => {
      assert.equal(await check(), true);
      allowed.delete(guest);
      assert.equal(await check(), true);
    });
    assert.equal(await check(), false);
    await page.oneRead(async () => {
      assert.equal(await check(), false);
      allowed.add(guest);
      assert.equal(await check(), false, 'a refusal is not turned into a right');
    });
    asked.length = 0;
    await page.oneRead(async () => {
      fail(new Error('database'));
      await assert.rejects(check(), /database/);
      fail(undefined);
      await assert.rejects(check(), /database/, 'a failure is not turned into a right');
      assert.equal(await authority.resolver.resolve(guest, page.resource).catch(() => 'failed'), 'failed');
    });
    assert.equal(asked.length, 1);
    assert.equal(await page.oneRead(check), true);
  });
});

test('the stored owner reads without a sign-in, another account gets nothing, and never writes', async () => {
  const { authority } = rights();
  const owner = principalOf(person('owner'));
  const page = (await authority.openAsPrincipal(owner, pageId))!;
  assert.ok(page);
  await page.withContext(async () => {
    assert.equal(await authority.capabilities.check(owner, 'read', [page.resource]), true);
    assert.equal(await authority.resolver.resolve(owner, page.resource), 'exact');
    for (const capability of ['comment', 'revise', 'shared-archive', 'tombstone'] as const) {
      assert.equal(await authority.capabilities.check(owner, capability, [page.resource]), false, capability);
    }
  });
  assert.equal(await authority.openAsPrincipal(principalOf(person('guest')), pageId), null);
  assert.equal(await authority.openAsPrincipal(owner, 'c0000000-0000-4000-8000-000000000099'), null);
});

test('approval withdrawn between two checks refuses the stored owner at once', async () => {
  const { authority, allowed } = rights();
  const owner = principalOf(person('owner'));
  const page = (await authority.openAsPrincipal(owner, pageId))!;
  await page.withContext(async () => {
    assert.equal(await authority.capabilities.check(owner, 'read', [page.resource]), true);
    allowed.delete(owner);
    assert.equal(await authority.capabilities.check(owner, 'read', [page.resource]), false,
      'the check before the next record sees the withdrawal');
    assert.equal(await authority.resolver.resolve(owner, page.resource), 'unavailable');
  });
  assert.equal(await authority.openAsPrincipal(owner, pageId), null);
});

test('the share digest binds person, session, release and rights; only a browser opening has one', async () => {
  const { authority, setRelease } = rights();
  const as = (sub: string, over: Partial<SiteActor> = {}) => ({ ...person(sub), ...over });
  const shareIdOf = async (actor: SiteActor) => (await authority.open(actor, pageId))!.shareId;
  const guest = as('guest', { sessionId: 'shared-session' });
  const base = await shareIdOf(guest);
  assert.match(base!, /^[0-9a-f]{64}$/);
  assert.equal(await shareIdOf(guest), base, 'same person, session, release and rights');
  assert.notEqual(await shareIdOf(as('owner', { sessionId: 'shared-session' })), base, 'another person');
  assert.notEqual(await shareIdOf(as('guest', { sessionId: 'other-session' })), base, 'another session');
  setRelease('e0000000-0000-4000-8000-000000000001');
  assert.notEqual(await shareIdOf(guest), base, 'another release');
  setRelease(releaseId);
  assert.notEqual(await shareIdOf(as('guest', { sessionId: 'shared-session', admin: true })), base, 'another right');
  assert.equal((await authority.openTrusted(person('owner'), pageId))!.shareId, undefined, 'a trusted opening never shares');
  assert.equal((await authority.openAsPrincipal(principalOf(person('owner')), pageId))!.shareId, undefined,
    'the follow reading never shares');
});
