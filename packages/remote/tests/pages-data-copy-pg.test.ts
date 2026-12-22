import assert from 'node:assert/strict';
import { before, test } from 'node:test';
import {
  content, fixture, newWork, openComments, page, prepare, present, query, run, schemaList, schemas, skip,
} from './fixtures/pages-copy.ts';

/** The copy is complete, or it is refused and removed. */
before(prepare);

test('a full copy is equal, belongs to the target login and opens in Pages', { skip }, async () => {
  const copy = await fixture();
  await query(copy.targetAdmin, "create schema remote; create table remote.kept as select n, md5(n::text) as value from generate_series(1, 20) n");
  const remote = () => query(copy.targetAdmin, "select md5(string_agg(k::text, ',' order by n)) as rows, count(*) as n, (select count(*) from pg_class where relnamespace = 'remote'::regnamespace) as objects from remote.kept k");
  const remoteBefore = await remote();
  const original = await content(copy.admin);
  const { code, out } = await run('copy compare', copy);
  assert.equal(code, 0, out);
  assert.doesNotMatch(out, /cannot prove/u, 'the installers of Pages create nothing that is refused');
  assert.match(out, /result: EQUAL, \d+ tables, \d+ rows, \d+ sequences, copy kept, \d+ s/u);
  assert.match(out, /any other way to reach it is not seen/u);
  assert.match(out, /archive: \d+ bytes, sha256 [0-9a-f]{64}/u);
  assert.match(out, /^rows\|artifacts\.blobs\|500\|/mu);
  // Value 7 was used and its row deleted: only the sequence remembers it.
  assert.match(out, /^sequence\|pages_app\.access_audit_id_seq\|8$/mu);
  assert.deepEqual(await content(copy.targetAdmin), original);
  assert.deepEqual(await content(copy.admin), original, 'the source is untouched');

  const owners = await query(copy.targetAdmin, `select distinct pg_get_userbyid(c.relowner) as owner from pg_class c
    join pg_namespace n on n.oid = c.relnamespace where n.nspname in (${schemaList})`);
  assert.deepEqual(owners, [{ owner: 'pages_migration' }]);
  await openComments(copy.target);
  assert.deepEqual(await content(copy.targetAdmin), original, 'Pages had nothing to repair');
  await query(copy.target, `insert into pages_app.access_audit (artifact_id, actor_id, action) values ('${page}', 'x', 'invite')`);
  assert.deepEqual(await remote(), remoteBefore, 'Remote keeps its rows after a copy');

  assert.equal((await run('copy compare', { ...await fixture(), keep: 'no' })).code, 0);
  assert.deepEqual(await remote(), remoteBefore, 'after a removal');
  const failing = { ...await fixture(), work: newWork() };
  assert.equal((await run('copy', failing)).code, 0);
  await query(failing.targetAdmin, 'delete from pages_app.access_audit');
  assert.equal((await run('compare', failing)).code, 1);
  assert.deepEqual(await remote(), remoteBefore, 'after a failure');
  await query(copy.targetAdmin, 'drop schema remote cascade');
});

for (const [label, change, named] of [
  ['a missing row', 'delete from pages_app.access_audit where id = 3', 'pages_app.access_audit'],
  ['a changed value', "update pages_app.artifact_principals set display_name = ' ' where display_name = ''", 'pages_app.artifact_principals'],
  ['an empty text turned into nothing', "update artifacts.artifacts set profile = '{\"a\": null}'", 'artifacts.artifacts'],
  ['a wrong sequence', "select setval('pages_app.access_audit_id_seq', 6)", 'pages_app.access_audit_id_seq'],
  ['a sequence too far', "select setval('pages_app.access_audit_id_seq', 8)", 'pages_app.access_audit_id_seq'],
  ['a missing index', 'drop index pages_app.pages_invitations_by_email', 'pages_invitations_by_email'],
  ['a disabled trigger', 'alter table artifacts.artifact_access disable trigger pages_access_role', 'pages_access_role'],
] as const) {
  test(`${label} fails the comparison and removes the copy`, { skip }, async () => {
    const copy = { ...await fixture(), work: newWork() };
    const copied = await run('copy', copy);
    assert.equal(copied.code, 0, copied.out);
    await query(copy.targetAdmin, change);
    const { code, out } = await run('compare', copy);
    assert.equal(code, 1, out);
    assert.match(out, /the target differs from the source/u);
    assert.ok(out.split('\n').some((line) => line.includes('difference') && line.includes(named)), out);
    assert.match(out, /the target keeps nothing of this run/u);
    assert.equal(await present(copy.targetAdmin), 0);
  });
}

test('a comparison never judges a copy twice, nor one it did not write', { skip }, async () => {
  const copy = { ...await fixture(), work: newWork() };
  assert.equal((await run('copy compare', copy)).code, 0);
  await query(copy.targetAdmin, 'delete from pages_app.access_audit');
  for (const work of [copy.work, newWork()]) {
    const { code, out } = await run('compare', { ...copy, work });
    assert.equal(code, 1, out);
    assert.equal(await present(copy.targetAdmin), 5, 'Pages already lives there: nothing is removed');
  }
  // The same names, written by someone else since the copy.
  const second = { ...await fixture(), work: newWork() };
  assert.equal((await run('copy', second)).code, 0);
  await query(second.targetAdmin, `drop schema ${schemas.join(', ')} cascade; ${schemas.map((name) => `create schema ${name}`).join('; ')}`);
  const { code, out } = await run('compare', second);
  assert.equal(code, 1, out);
  assert.match(out, /THE COPY MAY REMAIN/u);
  assert.equal(await present(second.targetAdmin), 5);
});

test('COPY_KEEP=no compares, then leaves nothing', { skip }, async () => {
  const copy = await fixture();
  const { code, out } = await run('copy compare', { ...copy, keep: 'no' });
  assert.equal(code, 0, out);
  assert.match(out, /result: EQUAL.*copy removed/u);
  assert.equal(await present(copy.targetAdmin), 0);
});
