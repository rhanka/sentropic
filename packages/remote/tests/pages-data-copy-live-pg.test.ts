import assert from 'node:assert/strict';
import { before, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  blocked, connect, content, fixture, kept, newWork, openComments, page, place, prepare, present, query, release,
  run, secrets, session, shell, skip, url, type Copy,
} from './fixtures/pages-copy.ts';

/** Around the copy: writes, the way back, interruptions, and what stays on disk. */
before(prepare);

test('writes during the copy do not disturb it', { skip }, async () => {
  const copy = await fixture();
  const original = await content(copy.admin);
  const holder = await connect(copy.admin);
  try {
    await holder.query('begin; lock table pages_app.invitations in access exclusive mode');
    const running = run('copy compare', copy);
    await blocked(copy.admin);
    await query(copy.source, `
      insert into pages_app.access_audit (artifact_id, actor_id, action) values ('${page}', 'later', 'invite');
      update pages_app.artifact_principals set display_name = 'later';
      delete from artifacts.blobs where size < 100`);
    await holder.query('commit');
    const { code, out } = await running;
    assert.equal(code, 0, out);
    assert.deepEqual(await content(copy.targetAdmin), original, 'the copy shows one instant');
    assert.match(out, /^sequence\|pages_app\.access_audit_id_seq\|[89]$/mu);
  } finally {
    await holder.end();
  }
});

test('the return copy carries what changed in the new home, and the old database stays as it was', { skip }, async () => {
  const forward = await fixture();
  const frozen = await content(forward.admin);
  assert.equal((await run('copy compare', forward)).code, 0);
  await query(forward.target, `
    insert into pages_app.access_audit (artifact_id, actor_id, action) values ('${page}', 'after', 'invite');
    update artifacts.artifacts set metadata = '{"title": "after"}'`);
  const changed = await content(forward.targetAdmin);
  assert.notDeepEqual(changed, frozen);
  await query(url('old', 'postgres'), 'drop database if exists pages_return');
  await query(url('old', 'postgres'), "create database pages_return owner pages_app template template0 locale_provider icu icu_locale 'fr-FR' locale 'C'");
  // The new database also holds Remote, which is neither copied nor a reason to refuse.
  await query(forward.targetAdmin, 'create schema remote; create table remote.t (id int); create function remote.f() returns int language sql as $$select 1$$');
  const back = { source: forward.target, target: url('old', 'pages_return', 'pages_app') };
  const { code, out } = await run('copy compare', back);
  assert.equal(code, 0, out);
  assert.match(out, /note: the locales differ, \S+ on the source, C\/C\/i\/fr-FR\/\S+ on the target/u);
  assert.deepEqual(await content(url('old', 'pages_return')), changed);
  assert.deepEqual(await content(forward.targetAdmin), changed);
  assert.deepEqual(await content(forward.admin), frozen);
  await openComments(back.target);
  await query(forward.targetAdmin, 'drop schema remote cascade');
});

for (const signal of ['TERM', 'KILL'] as const) {
  test(`SIG${signal} during the restore leaves nothing`, { skip }, async () => {
    const copy = { ...await fixture(), work: newWork() };
    const holder = await connect(copy.targetAdmin);
    try {
      // Invisible until it commits, so the restore starts and then waits here.
      await holder.query('begin; create schema pages_app');
      const running = run('copy compare', copy);
      await blocked(copy.targetAdmin);
      assert.equal((await shell(`ls ${copy.work}/data`)).out, 'pages.sql\n');
      // KILL ends every process of a container; TERM reaches the first one only.
      await shell(`kill -${signal} $(cat ${copy.work}/pid); ${signal === 'KILL' ? `pkill -KILL -f ${copy.work}/` : ''}`);
      const { code } = await running;
      assert.equal(code, signal === 'TERM' ? 143 : 137);
      // Nothing can clean up after KILL: the volume goes with the pod.
      if (signal === 'TERM') assert.deepEqual(await kept(copy.work), []);
      await holder.query('rollback');
      while ((await query(copy.targetAdmin, `select 1 from pg_stat_activity where ${session}`)).length) await sleep(50);
      assert.equal(await present(copy.targetAdmin), 0);
      const again = await run('copy compare', copy);
      assert.equal(again.code, 0, 'the same Job starts again: ' + again.out);
    } finally {
      await holder.end();
    }
  });
}

test('SIGTERM during the comparison removes the copy', { skip }, async () => {
  const copy = { ...await fixture(), work: newWork() };
  assert.equal((await run('copy', copy)).code, 0);
  const holder = await connect(copy.targetAdmin);
  try {
    await holder.query('begin; lock table pages_app.invitations in access exclusive mode');
    const running = run('compare', copy);
    await blocked(copy.targetAdmin);
    await shell(`kill -TERM $(cat ${copy.work}/pid)`);
    await sleep(200);
    await holder.query('rollback');
    const { code, out } = await running;
    assert.equal(code, 143, out);
    assert.match(out, /the target keeps nothing of this run/u);
    assert.equal(await present(copy.targetAdmin), 0);
  } finally {
    await holder.end();
  }
});

test('SIGKILL after the restore leaves a whole copy, which the next run refuses', { skip }, async () => {
  const copy = { ...await fixture(), work: newWork() };
  const original = await content(copy.admin);
  assert.equal((await run('copy', copy)).code, 0);
  const holder = await connect(copy.targetAdmin);
  try {
    await holder.query('begin; lock table pages_app.invitations in access exclusive mode');
    const running = run('compare', copy);
    await blocked(copy.targetAdmin);
    await shell(`kill -KILL $(cat ${copy.work}/pid); pkill -KILL -f ${copy.work}/`);
    assert.equal((await running).code, 137);
    await holder.query('rollback');
  } finally {
    await holder.end();
  }
  assert.deepEqual(await content(copy.targetAdmin), original);
  const { code, out } = await run('copy compare', copy);
  assert.equal(code, 1, out);
  assert.match(out, /the target is not empty: it holds 5 of the 5/u);
  assert.equal(await present(copy.targetAdmin), 5);
});

test('the dump is deleted once used, and on every exit', { skip }, async () => {
  // After a success, and after a failure in the middle of the restore.
  for (const [change, status] of [['', 0], [`set session_replication_role = replica; insert into pages_app.invitations
      (artifact_id, email, grantor_id, role, expires_at) values ('${release}', 'private@example.test', 'g', 'viewer', now())`, 1]] as const) {
    const copy = { ...await fixture(change), work: newWork() };
    const { code, out } = await run('copy compare', copy);
    assert.equal(code, status, out);
    assert.deepEqual(await kept(copy.work), []);
  }
  // A signal right after pg_dump, while the archive is there.
  const copy = { ...await fixture(), work: newWork() };
  const bin = '/work/slow';
  await shell(`mkdir -p ${bin}; printf '#!/bin/sh\\n/usr/local/bin/pg_dump "$@"; touch ${bin}/done; exec sleep 20\\n' > ${bin}/pg_dump; chmod 755 ${bin}/pg_dump`);
  const running = run('copy compare', { ...copy, setup: `export PATH=${bin}:$PATH` });
  const { out } = await shell(`while [ ! -e ${bin}/done ]; do sleep 0.1; done; ls ${copy.work}/data; kill -TERM $(cat ${copy.work}/pid)`);
  assert.equal(out, 'pages.dump\n');
  assert.equal((await running).code, 143);
  assert.deepEqual(await kept(copy.work), []);
  assert.equal(await present(copy.targetAdmin), 0);
});

test('no password reaches an argument, a file or the log, whatever happens', { skip }, async () => {
  const copy = await fixture();
  const bin = '/work/bin';
  assert.equal((await shell(`mkdir -p ${bin}; for tool in psql pg_dump pg_restore; do
    printf '#!/bin/sh\\nprintf "%%s\\\\n" "$0 $*" >> /work/arguments\\nexec /usr/local/bin/%s "$@"\\n' "$tool" > ${bin}/$tool; chmod 755 ${bin}/$tool; done`)).code, 0);
  const setup = `export PATH=${bin}:$PATH`;
  const work = newWork();
  const encoded = encodeURIComponent(secrets.pages_rehearsal);
  const outputs: string[] = [];
  const cases: Partial<Copy>[] = [{ work }, {}, { source: copy.source.replace(encoded, 'wrong-password-0001') },
    { source: copy.source.replace(encoded, secrets.pages_rehearsal) }, { source: copy.source + '?sslmode=disable' },
    { source: copy.source.replace('postgresql:', 'https:') }, { source: copy.source.replace(':5432', ':no') }];
  for (const [index, change] of cases.entries()) {
    const { code, out } = await run('copy compare', { ...copy, setup, expectedSource: place(copy.source), ...change });
    assert.equal(code, index === 0 ? 0 : 1, out);
    outputs.push(out);
  }
  const { out: argv } = await shell('cat /work/arguments');
  assert.match(argv, /bin\/psql .*measure|bin\/psql .*dump\.sql/u);
  assert.match(argv, /bin\/pg_dump --format=custom/u);
  const { out: files } = await shell(`cat ${work}/* | tr -d '\\000'`);
  for (const value of [secrets.pages_rehearsal, encoded, secrets.pages_migration, 'wrong-password-0001', '@ss', 'postgresql://pages']) {
    for (const text of [...outputs, argv, files]) assert.ok(!text.includes(value), 'a password or a URL is visible: ' + value);
  }
});
