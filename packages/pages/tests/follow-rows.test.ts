import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { createFollowRows, FOLLOW_LIMIT } from '../server/v1/follow-rows.ts';
import { startReaderStack } from './fixtures/v0/reader-stack.ts';

const databaseUrl = process.env.DATABASE_URL;
const keyWithUnderscore = `${'a_'.repeat(21)}a`;
const key = (letter = 'a') => letter.repeat(43);

test('a new key replaces the former for the page, a key with _ included', { skip: !databaseUrl && 'Run test-pages-db', timeout: 240_000 }, async (t) => {
  const { db } = await startReaderStack(t, 'pages_follow_rows');
  const rows = createFollowRows(db, 'pages-preprod');
  const artifactId = randomUUID();
  const before = Date.now();
  const accepted = await rows.accept({ artifactId, key: key(), principal: 'owner-principal' });
  assert.equal(accepted.ok, true);
  if (accepted.ok) assert.ok(Math.abs(accepted.until.getTime() - (before + 7 * 24 * 3_600_000)) < 60_000);
  assert.equal((await rows.find(artifactId, key()))?.principal, 'owner-principal');
  assert.equal((await rows.accept({ artifactId, key: keyWithUnderscore, principal: 'owner-principal' })).ok, true);
  assert.equal(await rows.find(artifactId, key()), null, 'the former key is gone');
  assert.equal((await rows.find(artifactId, keyWithUnderscore))?.principal, 'owner-principal');
  assert.equal(await rows.find(randomUUID(), keyWithUnderscore), null, 'another page does not accept the key');
  assert.equal((await rows.accept({ artifactId, key: key('c'), principal: 'other-principal' })).ok, true);
  assert.equal((await rows.find(artifactId, keyWithUnderscore))?.principal, 'owner-principal',
    'a new key of another person replaces only their own former key');
  assert.equal((await rows.find(artifactId, key('c')))?.principal, 'other-principal');
});

test('the eleventh page is refused; expired and revoked rows do not count', { skip: !databaseUrl && 'Run test-pages-db', timeout: 240_000 }, async (t) => {
  const { db } = await startReaderStack(t, 'pages_follow_rows_limit');
  const rows = createFollowRows(db, 'pages-preprod');
  const principal = 'limited-principal';
  const pages: string[] = [];
  for (let index = 0; index < FOLLOW_LIMIT; index += 1) {
    pages.push(randomUUID());
    assert.equal((await rows.accept({ artifactId: pages[index], key: key(), principal })).ok, true);
  }
  assert.deepEqual(await rows.accept({ artifactId: randomUUID(), key: key(), principal }),
    { ok: false, code: 'follow_limit' });
  assert.equal((await rows.accept({ artifactId: pages[0], key: key('b'), principal })).ok, true,
    'a new key for one of the ten pages is not a new page');
  // A second account at nine pages: expired and revoked rows must not use the tenth slot.
  const nine = 'nine-principal';
  for (let index = 0; index < 9; index += 1) {
    assert.equal((await rows.accept({ artifactId: randomUUID(), key: key(), principal: nine })).ok, true);
  }
  const expiredPage = randomUUID();
  for (const [page, expiry, revoked] of [
    [expiredPage, "clock_timestamp()-interval '1 day'", 'NULL'],
    [randomUUID(), "clock_timestamp()-interval '1 day'", 'NULL'],
    [randomUUID(), "clock_timestamp()+interval '7 days'", 'clock_timestamp()'],
  ] as const) {
    await db.query(`INSERT INTO pages_app.reader_sessions (storage_scope_id, session_id, principal_id, expires_at, revoked_at)
      VALUES ('pages-preprod', $1, $2, ${expiry}, ${revoked})`, [`follow:${page}:${key()}`, nine]);
  }
  assert.equal((await rows.accept({ artifactId: randomUUID(), key: key(), principal: nine })).ok, true,
    'the tenth page is accepted: expired and revoked rows do not count');
  assert.equal(await rows.find(expiredPage, key()), null, 'an expired row is not found');
});

test('the stop survives a new follow and only an explicit resume removes it', { skip: !databaseUrl && 'Run test-pages-db', timeout: 240_000 }, async (t) => {
  const { db } = await startReaderStack(t, 'pages_follow_rows_stop');
  const rows = createFollowRows(db, 'pages-preprod');
  const artifactId = randomUUID();
  await rows.accept({ artifactId, key: key(), principal: 'owner-principal' });
  assert.deepEqual(await rows.pageState(artifactId, 'owner-principal'), { stopped: false, accepted: true }, 'an accepted session');
  assert.deepEqual(await rows.pageState(randomUUID(), 'owner-principal'), { stopped: false, accepted: false }, 'none for another page');
  await rows.setStopped(artifactId, 'owner-principal', true);
  assert.deepEqual(await rows.pageState(artifactId, 'owner-principal'), { stopped: true, accepted: true });
  await rows.setStopped(artifactId, 'owner-principal', true);
  assert.equal((await rows.pageState(artifactId, 'owner-principal')).stopped, true, 'stopping twice is one row');
  await rows.accept({ artifactId, key: key('b'), principal: 'owner-principal' });
  assert.equal((await rows.pageState(artifactId, 'owner-principal')).stopped, true, 'a later acceptance stays stopped');
  await rows.setStopped(artifactId, 'owner-principal', false);
  assert.deepEqual(await rows.pageState(artifactId, 'owner-principal'), { stopped: false, accepted: true });
  assert.deepEqual(await rows.pageState(artifactId, 'other-principal'), { stopped: false, accepted: false },
    'another person has neither stop nor accepted session here');
  await rows.setStopped(artifactId, 'other-principal', true);
  assert.deepEqual(await rows.pageState(artifactId, 'other-principal'), { stopped: true, accepted: false });
  assert.deepEqual(await rows.pageState(artifactId, 'owner-principal'), { stopped: false, accepted: true },
    'the stop of one person does not stop the other');
  const { rows: stored } = await db.query<{ session_id: string }>(
    "SELECT session_id FROM pages_app.reader_sessions WHERE session_id LIKE 'follow:%'");
  assert.ok(stored.length > 0);
  for (const { session_id } of stored) assert.equal(/^[0-9a-f]{64}$/.test(session_id), false,
    'a follow identifier is never a browser session identifier (sha256 hex)');
});
