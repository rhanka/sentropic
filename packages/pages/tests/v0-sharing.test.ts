import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { createKeyMutex } from '@sentropic/artifacts/server/ports';
import { userKeyFor } from '../server/adapters/s3.ts';
import { createPageAccess } from '../server/adapters/sharing-s3.ts';
import type { SiteActor } from '../server/ports.ts';
import { FakeS3Store } from './fixtures/v0/s3.ts';

const month = 30 * 24 * 60 * 60 * 1000;
const reader: SiteActor = {
  iss: 'https://idp.example.test', sub: 'reader', name: 'Test Reader',
  email: 'reader@example.test', emailVerified: true, admin: false, exp: 0,
};
const owner = { ...reader, sub: 'owner', email: 'owner@example.test' };
const principal = userKeyFor(reader.iss, reader.sub);

function setup() {
  const store = new FakeS3Store();
  let time = 1_800_000_000_000;
  const pageWrites = createKeyMutex();
  const access = createPageAccess(store, 'test', pageWrites, () => time);
  const set = (id: string, email = reader.email) => pageWrites.runSerialized(id, () => access.setAccess(id, { email }, owner));
  const put = (key: string, row: unknown) => putJson(key, JSON.stringify(row));
  const putJson = (key: string, json: string) => store.put(key, { contentType: 'application/json', bytes: Buffer.from(json) });
  const get = (key: string) => JSON.parse(Buffer.from(store.objects.get(key)!.bytes).toString());
  return { store, access, set, put, putJson, get, now: () => time, advance: (ms: number) => { time += ms; } };
}

const directoryKey = `test/directory/${principal}.json`;
const grantKey = (pageId: string, grantId: string) => `test/pages/${pageId}/access/${grantId}.json`;
const pointerKey = (pageId: string, grantId: string) =>
  `test/pending-access/${createHash('sha256').update(reader.email).digest('hex')}/${pageId}/${grantId}`;

test('pending grants expire at 30 days and sign-in and listing prune them', async () => {
  const { access, store, set, advance } = setup();
  const signInPage = randomUUID();
  const listPage = randomUUID();
  await set(signInPage);
  await set(listPage);
  advance(month - 1);
  const [signInGrant] = await access.listAccess(signInPage);
  const [listGrant] = await access.listAccess(listPage);
  assert.equal(signInGrant.pending, true);
  assert.equal(listGrant.pending, true);
  advance(1);
  assert.deepEqual(await access.listAccess(listPage), []);
  assert.equal(store.objects.has(grantKey(listPage, listGrant.grantId)), false);
  assert.equal(store.objects.has(pointerKey(listPage, listGrant.grantId)), false);
  await access.recordSignIn(reader);
  assert.equal(await access.readerGrant(signInPage, reader), undefined);
  assert.equal(store.objects.has(grantKey(signInPage, signInGrant.grantId)), false);
  assert.equal(store.objects.has(pointerKey(signInPage, signInGrant.grantId)), false);
});

test('email grants use a fresh verified sign-in and binding preserves the original grant audit', async () => {
  const { access, set, now, advance, get } = setup();
  await access.recordSignIn(reader);
  assert.equal(get(directoryKey).verifiedEmailAt, now());
  advance(month - 1);
  const freshPage = randomUUID();
  await set(freshPage);
  assert.ok(await access.readerGrant(freshPage, reader));
  advance(1);
  const stalePage = randomUUID();
  await set(stalePage);
  const [pending] = await access.listAccess(stalePage);
  assert.equal(pending.pending, true);
  assert.equal(await access.readerGrant(stalePage, reader), undefined);
  const audit = { createdAt: now(), grantedBy: userKeyFor(owner.iss, owner.sub), grantedVia: 'email' };
  const key = grantKey(stalePage, pending.grantId);
  assert.deepEqual(get(key), { email: reader.email, expiresAt: now() + month, role: 'commenter', ...audit });
  await access.setAccess(stalePage, { grantId: pending.grantId, role: 'viewer' }, owner);
  assert.equal((await access.listAccess(stalePage))[0].role, 'viewer');
  const differentPrincipal = { ...reader, sub: 'different-reader' };
  await access.recordSignIn(differentPrincipal);
  assert.equal(await access.readerGrant(stalePage, differentPrincipal), undefined);
  await access.recordSignIn({ ...differentPrincipal, email: 'other@example.test' });
  advance(1);
  await access.recordSignIn({ ...reader, emailVerified: false });
  assert.equal(await access.readerGrant(stalePage, reader), undefined);
  await access.recordSignIn(reader);
  assert.equal(await access.readerGrant(stalePage, reader), pending.grantId);
  assert.deepEqual(get(key), { principalId: principal, grant: 'read', role: 'viewer', ...audit });
  await access.setAccess(stalePage, { grantId: pending.grantId, role: 'commenter' }, owner);
  assert.deepEqual(get(key), { principalId: principal, grant: 'read', role: 'commenter', ...audit });
});

test('legacy pending grants expire and legacy directory rows require a new verified sign-in', async () => {
  const { access, store, set, put } = setup();
  const legacyPage = randomUUID();
  const legacyPending = randomUUID();
  const legacyBound = randomUUID();
  await put(grantKey(legacyPage, legacyPending), { email: reader.email });
  await put(pointerKey(legacyPage, legacyPending), {});
  await put(grantKey(legacyPage, legacyBound), { principalId: principal, grant: 'read' });
  await put(directoryKey, { ...reader, displayName: reader.name, userRef: randomUUID() });
  const page = randomUUID();
  await set(page);
  assert.equal((await access.listAccess(page))[0].pending, true);
  assert.equal(await access.readerGrant(page, reader), undefined);
  await access.recordSignIn(reader);
  assert.ok(await access.readerGrant(page, reader));
  assert.equal(await access.readerGrant(legacyPage, reader), legacyBound);
  assert.equal((await access.listAccess(legacyPage))[0].role, 'commenter');
  assert.equal(store.objects.has(grantKey(legacyPage, legacyPending)), false);
  assert.equal(store.objects.has(pointerKey(legacyPage, legacyPending)), false);
});

test('a renewed invitation replaces an expired invitation for the same email', async () => {
  const { access, store, set, advance } = setup();
  const page = randomUUID();
  await set(page);
  const [old] = await access.listAccess(page);
  advance(month);
  await set(page);
  const [renewed] = await access.listAccess(page);
  assert.notEqual(renewed.grantId, old.grantId);
  assert.equal(store.objects.has(grantKey(page, old.grantId)), false);
  assert.equal(store.objects.has(pointerKey(page, old.grantId)), false);
  await access.recordSignIn(reader);
  assert.equal(await access.readerGrant(page, reader), renewed.grantId);
});

test('email lookup, pending deduplication and binding use the same NFC and IDNA address', async () => {
  const { access, set } = setup();
  const page = randomUUID();
  await set(page, ' E\u0301lise@BÜCHER.example ');
  await set(page, 'élise@xn--bcher-kva.example');
  assert.equal((await access.listAccess(page)).length, 1);
  await access.recordSignIn({ ...reader, email: 'ÉLISE@xn--bcher-kva.example' });
  assert.ok(await access.readerGrant(page, reader));
  const people = await access.lookupPeople('E\u0301LISE@bücher.example');
  assert.equal(people.length, 1);
  assert.equal(people[0].emailHint, 'é***@xn--bcher-kva.example');
  await access.recordSignIn({ ...reader, sub: 'duplicate', email: 'e\u0301lise@bücher.example' });
  await assert.rejects(set(randomUUID(), 'élise@xn--bcher-kva.example'), { code: 'person_not_shareable' });
});

test('directory and access reads skip malformed JSON and invalid sharing rows', async () => {
  const { access, set, put, putJson } = setup();
  const page = randomUUID();
  const badGrant = randomUUID();
  await putJson('test/directory/broken.json', '[');
  await put('test/directory/invalid.json', { email: reader.email, displayName: reader.name });
  await putJson(grantKey(page, randomUUID()), '{');
  await put(grantKey(page, badGrant), { principalId: 42, grant: 'read' });
  assert.equal(await access.hasReaderGrant(page, badGrant), false);
  await access.recordSignIn(reader);
  assert.equal((await access.lookupPeople('test')).length, 1);
  await set(page);
  assert.equal((await access.listAccess(page)).length, 1);
  assert.ok(await access.readerGrant(page, reader));
});
