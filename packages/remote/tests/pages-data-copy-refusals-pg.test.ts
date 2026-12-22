import assert from 'node:assert/strict';
import { before, test } from 'node:test';
import {
  bootstrap, content, fixture, newWork, page, pagesRoles, prepare, present, provision, query, run, schemas,
  secrets, skip, url, type Copy, type Login,
} from './fixtures/pages-copy.ts';

/** What is refused before or during the restore, and what each login may do. */
before(prepare);

test('a wrong name, a target in use or a missing right is refused before any write', { skip }, async () => {
  const copy = await fixture();
  const refusals: [string, Partial<Copy>, RegExp][] = [
    ['source name', { expectedSource: 'old-postgres/pages' }, /the source is old-postgres\/pages_rehearsal_\d+, EXPECTED_SOURCE is old-postgres\/pages$/mu],
    ['target name', { expectedTarget: 'new-postgres/pages_return' }, /the target is new-postgres\/remote/u],
    ['same database', { target: copy.source }, /the same database/u],
    ['target login', { target: copy.targetAdmin }, /is a superuser/u],
    ['target login of Remote', { target: url('new', 'remote', 'remote_migration'), targetLogin: 'pages_migration' },
      /the target login is remote_migration, EXPECTED_TARGET_LOGIN is pages_migration/u],
    ['target right', { target: url('new', 'remote', 'pages_runtime') }, /may not create a schema/u],
    ['COPY_KEEP', { keep: 'maybe' }, /COPY_KEEP/u],
    ['source without Pages', { source: url('old', 'postgres') }, /holds 0 of the 5 Pages schemas/u],
    ['password', { target: copy.target.replace('Password', 'Passwort') }, /the target cannot be read/u],
  ];
  for (const [label, change, message] of refusals) {
    const { code, out } = await run('copy compare', { ...copy, ...change });
    assert.equal(code, 1, label + ': ' + out);
    assert.match(out, message, label);
    assert.equal(await present(copy.targetAdmin), 0, label);
  }
  await query(copy.targetAdmin, 'create schema cluster_mesh_outbox');
  const { code, out } = await run('copy compare', copy);
  assert.equal(code, 1, out);
  assert.match(out, /the target is not empty: it holds 1 of the 5/u);
  assert.equal(await present(copy.targetAdmin), 1, 'the schema that was there stays');
});

test('a restore that fails halfway leaves nothing and quotes no row', { skip }, async () => {
  // A row that breaks its own foreign key: the last step of the restore refuses it.
  const copy = await fixture(`set session_replication_role = replica;
    insert into pages_app.invitations (artifact_id, email, grantor_id, role, expires_at)
      values ('33333333-3333-4333-8333-333333333333', 'private@example.test', 'g', 'viewer', now())`);
  const { code, out } = await run('copy compare', copy);
  assert.equal(code, 1, out);
  assert.match(out, /the restore was rolled back/u);
  assert.doesNotMatch(out, /private@example|33333333/u);
  assert.equal(await present(copy.targetAdmin), 0);
});

test('a definition that the target cannot hold fails, and tables outside the five schemas are named', { skip }, async () => {
  const outside = await fixture(`create table public.forgotten (id int);
    create publication by_table for table pages_app.access_audit; create publication by_schema for tables in schema pages_app`);
  const noted = await run('copy compare', outside);
  assert.equal(noted.code, 0, noted.out);
  assert.match(noted.out, /note: not copied, schema public of the source holds 1 table/u);
  for (const name of ['by_table', 'by_schema']) assert.match(noted.out, new RegExp(`note: not copied, publication ${name} of the source covers Pages tables`, 'u'));
  const dependent = await fixture("create type public.kind as enum ('a'); alter table pages_app.access_audit add column kind public.kind");
  const { code, out } = await run('copy compare', dependent);
  assert.equal(code, 1, out);
  assert.match(out, /cannot prove: table pages_app\.access_audit needs type public\.kind$/mu);
  assert.equal(await present(dependent.targetAdmin), 0);
  // Restored, then unequal: nothing is committed. A restore prints this nested
  // condition otherwise, and Pages would refuse to start on it.
  const unequal = await fixture(`alter table cluster_mesh.scopes add constraint nested
    check (length(scopes::text) between 1 and 999 and length(scopes::text) between 1 and 999)`);
  const refused = await run('copy compare', unequal);
  assert.equal(refused.code, 1, refused.out);
  assert.match(refused.out, /difference: target structure\|constraint\|cluster_mesh\.scopes\.nested/u);
  assert.match(refused.out, /the restore was rolled back/u);
  assert.equal(await present(unequal.targetAdmin), 0);
});

for (const [kind, change, name] of [
  ['materialized view', 'create materialized view pages_app.odd as select 1 as id', /^materialized view pages_app\.odd$/u],
  ['partitioned table', 'create table pages_app.odd (id int) partition by list (id)', /^table pages_app\.odd$/u],
  ['child table', 'create table pages_app.odd () inherits (pages_app.access_audit)', /^table pages_app\.odd$/u],
  ['foreign table', 'create foreign data wrapper w; create server s foreign data wrapper w; create foreign table pages_app.odd (id int) server s', /^foreign table pages_app\.odd, foreign table pages_app\.odd needs server s$/u],
  ['aggregate', "create aggregate pages_app.odd(int) (sfunc = int4pl, stype = int, initcond = '0')", /^function pages_app\.odd\(integer\)$/u],
  ['policy', 'create policy odd on pages_app.access_audit using (actor_id <> $$private@example.test$$)', /^policy odd on table pages_app\.access_audit$/u],
  ['range type', 'create type pages_app.odd as range (subtype = int)', /(^|, )type pages_app\.odd(,|$)/u],
  ['statistics object', 'create statistics pages_app.odd on artifact_id, actor_id from pages_app.access_audit', /^statistics object pages_app\.odd$/u],
  ['operator', 'create operator pages_app.### (leftarg = int, rightarg = int, function = int4pl)', /^operator pages_app\.###\(integer,integer\)$/u],
  ['collation', "create collation pages_app.odd (locale = 'C')", /^collation pages_app\.odd$/u],
  ['text search configuration', 'create text search configuration pages_app.odd (copy = simple)', /^text search configuration pages_app\.odd$/u],
  ['extension', 'create extension pg_trgm schema pages_app', /extension pg_trgm/u],
  ['event trigger', "create function pages_app.odd() returns event_trigger language plpgsql as 'begin end'; create event trigger odd on ddl_command_end execute function pages_app.odd()", /^event trigger odd$/u],
  ['function that calls a helper of another schema', "create function public.helper() returns int language sql as 'select 1'; create function pages_app.odd() returns int language plpgsql as 'begin return public.helper(); end'", /^function pages_app\.odd\(\) names public\.helper$/u],
  ['function that quotes and spaces an outside name', `create schema "odd-space"; create function "odd-space"."Odd+helper"() returns int language sql as 'select 1'; create function pages_app.odd() returns int language plpgsql as 'begin return "odd-space" . "Odd+helper"(); end'`, /^function pages_app\.odd\(\) names odd-space\.Odd\+helper$/u],
  ['trigger that runs a function of another schema', "create function public.helper() returns trigger language plpgsql as 'begin return new; end'; create trigger odd before insert on pages_app.access_audit for each row execute function public.helper()", /^trigger odd on table pages_app\.access_audit needs function public\.helper\(\)$/u],
  ['cast', "create type pages_app.odd as enum ('a'); create cast (pages_app.odd as int) with inout", /^cast from pages_app\.odd to integer$/u],
] as const) {
  test(`a source with a ${kind} is refused: the comparison does not describe it`, { skip }, async () => {
    const copy = await fixture(change);
    const { code, out } = await run('copy compare', copy);
    assert.equal(code, 1, out);
    // Kinds and names only, never a definition.
    const named = /cannot prove: (.+)$/mu.exec(out)?.[1];
    assert.match(named ?? '', name, out);
    assert.doesNotMatch(out, /private/u);
    assert.doesNotMatch(out, /archive:/u);
    assert.equal(await present(copy.targetAdmin), 0);
  });
}

test('a copy that another login owns or may use is refused', { skip }, async () => {
  const copy = await fixture();
  // Every name agrees, but Remote would own the data of Pages.
  const owned = await run('copy compare', { ...copy, target: url('new', 'remote', 'remote_migration') });
  assert.equal(owned.code, 1, owned.out);
  assert.match(owned.out, /the restore was rolled back/u);
  assert.equal(await present(copy.targetAdmin), 0);

  for (const [right, grantee] of [['usage on schemas', 'public'], ['usage on schemas', 'remote_app'],
    ['select on tables', 'remote_app'], ['create on schemas', 'pages_runtime']]) {
    await query(copy.targetAdmin, `alter default privileges for role pages_migration grant ${right} to ${grantee}`);
    const { code, out } = await run('copy compare', copy);
    await query(copy.targetAdmin, `alter default privileges for role pages_migration revoke ${right} from ${grantee}`);
    assert.equal(code, 1, out);
    assert.match(out, /difference: owner or rights on default rights of pages_migration, schema artifact_host, schema artifacts, /u);
    assert.equal(await present(copy.targetAdmin), 0);
  }
  // The same, changed between the copy and the comparison.
  for (const [change, named, undo] of [['grant usage on schema pages_app to remote_app', 'schema pages_app', ''],
    ['alter default privileges for role pages_migration grant create on schemas to pages_runtime', 'default rights of pages_migration',
      'alter default privileges for role pages_migration revoke create on schemas from pages_runtime'],
    [`do $$ begin execute format('alter function %s owner to remote_app', (select oid::regprocedure from pg_proc
        where pronamespace = 'cluster_mesh'::regnamespace and prokind = 'f' limit 1)); end $$`, 'schema cluster_mesh', '']] as const) {
    const late = { ...await fixture(), work: newWork() };
    assert.equal((await run('copy', late)).code, 0);
    await query(late.targetAdmin, change);
    const { code, out } = await run('compare', late);
    if (undo) await query(late.targetAdmin, undo);
    assert.equal(code, 1, out);
    assert.match(out, new RegExp(`difference: owner or rights on ${named}$`, 'mu'));
    assert.equal(await present(late.targetAdmin), 0);
  }
});

test('the reader login copies, writes nothing, and goes away', { skip }, async () => {
  const copy = await fixture();
  const database = new URL(copy.source).pathname.slice(1);
  const create = () => provision('old', database, '/copy/source-reader.sql', { reader_password: 'pages_copy_reader' });
  for (const result of [await create(), await create()]) assert.equal(result.code, 0, result.out);
  await query(copy.admin, 'create table public.open_to_all (id int); grant select on public.open_to_all to public');
  const warned = await create();
  assert.equal(warned.code, 0, warned.out);
  assert.match(warned.out, /also reads, through PUBLIC, .*open_to_all/u);
  const reader = url('old', database, 'pages_copy_reader');
  for (const statement of ['delete from pages_app.access_audit', 'create schema extra', "select nextval('pages_app.access_audit_id_seq')"]) {
    await assert.rejects(query(reader, 'begin read write; ' + statement), { code: '42501' }, statement);
  }
  const { code, out } = await run('copy compare', { ...copy, source: reader });
  assert.equal(code, 0, out);

  await query(copy.admin, 'revoke select on artifacts.blobs from pages_copy_reader');
  await query(copy.targetAdmin, `drop schema ${schemas.join(', ')} cascade`);
  const denied = await run('copy compare', { ...copy, source: reader });
  assert.equal(denied.code, 1, denied.out);
  assert.match(denied.out, /permission denied for table blobs/u);
  assert.equal(await present(copy.targetAdmin), 0);

  const before = await content(copy.admin);
  const removed = await provision('old', database, '/copy/source-reader.sql', {}, '-v remove=yes');
  assert.equal(removed.code, 0, removed.out);
  assert.deepEqual(await query(copy.admin, "select 1 from pg_roles where rolname = 'pages_copy_reader'"), []);
  assert.deepEqual(await content(copy.admin), before);
});

test('the role files pass before and after the copy, and each side is refused on the other', { skip }, async () => {
  const copy = await fixture();
  assert.equal((await run('copy compare', copy)).code, 0);
  await query(copy.target.replace(/pages_migration:[^@]+/u, `remote_migration:${secrets.remote_migration}`),
    'create schema if not exists remote; create table if not exists remote.t (id int)');
  for (const result of [await bootstrap(), await pagesRoles(), await bootstrap()]) assert.equal(result.code, 0, result.out);

  const runtime = url('new', 'remote', 'pages_runtime');
  await query(runtime, `insert into pages_app.access_audit (artifact_id, actor_id, action) values ('${page}', 'r', 'invite');
    delete from pages_app.access_audit where actor_id = 'r'; select * from cluster_mesh.scopes`);
  const denied: [Login, string][] = [
    ['pages_runtime', 'create table pages_app.extra (id int)'], ['pages_runtime', 'create schema extra'],
    ['pages_runtime', 'create temporary table extra (id int)'], ['pages_runtime', 'drop table pages_app.access_audit'],
    ['pages_runtime', 'select * from remote.t'], ['pages_migration', 'select * from remote.t'],
    ...(['remote_migration', 'remote_app', 'remote_audit_writer'] as const)
      .map((login): [Login, string] => [login, 'select * from pages_app.artifact_principals']),
  ];
  for (const [login, statement] of denied) {
    await assert.rejects(query(url('new', 'remote', login), statement), { code: '42501' }, `${login}: ${statement}`);
  }

  await query(copy.targetAdmin, 'grant usage on schema pages_app to remote_app');
  const leaked = await pagesRoles();
  assert.notEqual(leaked.code, 0);
  assert.match(leaked.out, /one side may use a schema of the other: remote_app on pages_app/u);
  await query(copy.targetAdmin, 'revoke usage on schema pages_app from remote_app; drop schema remote cascade');
});
