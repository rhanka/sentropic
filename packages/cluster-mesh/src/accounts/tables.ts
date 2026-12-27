// SPDX-License-Identifier: Apache-2.0

import type { DatabaseSync } from 'node:sqlite';
import type { ChildRevision } from './child-rights.js';

/** The SQLite base of the app, which opens it, copies it and closes it. */
export type Base = Pick<DatabaseSync, 'exec' | 'prepare'>;

/**
 * One step for each version of the tables; the base keeps its own in `user_version`. A published step never changes: to change the tables is to add a step.
 * `person`, `may_play_with` and `withdrawn` are the `Person`, `mayPlayWith` and `withdrawn` of families.yaml. Of a sign-in, a cookie and a code, the base has the digest alone.
 * `erased` has the id of whoever is gone, and nothing else, until the app has marked it outside the base.
 * The fourth step changes no table. Its number stops the archives that know three steps, and look at nothing that a later one keeps outside the base.
 */
export const STEPS = [`
  create table person (
    id text primary key not null,
    kind text not null check (kind in ('adult', 'child')),
    nickname text,
    guardian text references person (id) on delete cascade,
    declared_at integer,
    wishes text not null,
    sign_in text unique,
    number text unique,
    code text,
    check (case kind when 'child' then guardian <> id and nickname is not null and declared_at is not null and coalesce(sign_in, number, code) is null
      else guardian is null and sign_in is not null and number is not null end is true)
  ) strict;
  create table may_play_with (
    id text primary key not null,
    a text not null references person (id) on delete cascade,
    b text not null references person (id) on delete cascade,
    yes_a integer,
    yes_b integer,
    back integer,
    until integer,
    unique (a, b),
    check (a < b),
    check (case when yes_a is null or yes_b is null then back is not null and until is not null else coalesce(back, until) is null end)
  ) strict;
  create table session (
    id text primary key not null,
    person text not null references person (id) on delete cascade,
    until integer not null
  ) strict;
  create index person_guardian on person (guardian);
  create index session_person on session (person);
  create index may_play_with_b on may_play_with (b)`, `
  create table withdrawn (
    a text not null references person (id) on delete cascade,
    b text not null references person (id) on delete cascade,
    primary key (a, b),
    check (a < b)
  ) strict`, `
  create table erased (
    id text primary key not null
  ) strict`, '', `
  create table child_rights (
    child text primary key not null references person (id) on delete cascade,
    revision integer not null default 1 check (revision > 0),
    suspended integer not null default 0 check (suspended in (0, 1)),
    scores_at integer,
    stars_at integer,
    check (suspended = 0 or (scores_at is null and stars_at is null))
  ) strict;
  create table child_notice (
    child text not null references child_rights (child) on delete cascade,
    revision integer not null check (revision > 0),
    version text not null check (length(version) > 0),
    accepted_at integer not null,
    primary key (child, revision)
  ) strict;
  insert into child_rights (child) select id from person where kind = 'child';
  create trigger child_rights_on_insert after insert on person when new.kind = 'child'
  begin
    insert into child_rights (child) values (new.id);
  end;
  -- V4 did not distinguish explicit same-family play from automatic consent.
  delete from may_play_with where exists (
    select 1 from person a, person b where a.id = may_play_with.a and b.id = may_play_with.b
      and coalesce(a.guardian, a.id) = coalesce(b.guardian, b.id)
  );
  delete from withdrawn where exists (
    select 1 from person a, person b where a.id = withdrawn.a and b.id = withdrawn.b
      and coalesce(a.guardian, a.id) = coalesce(b.guardian, b.id)
  )`, `
  drop trigger child_rights_on_insert;
  alter table child_notice rename to child_notice_v5;
  alter table child_rights rename to child_rights_v5;
  create table child_rights (
    child text primary key not null references person (id) on delete cascade,
    revision integer not null default 1 check (revision > 0),
    suspended integer not null default 0 check (suspended in (0, 1))
  ) strict;
  create table child_notice (
    child text not null references child_rights (child) on delete cascade,
    revision integer not null check (revision > 0),
    version text not null check (length(version) > 0),
    accepted_at integer not null,
    primary key (child, revision)
  ) strict;
  create table child_grant (
    child text not null references child_rights (child) on delete cascade,
    right text not null check (length(right) > 0 and right <> 'all'),
    granted_at integer not null,
    primary key (child, right)
  ) strict;
  insert into child_rights select child, revision, suspended from child_rights_v5;
  insert into child_notice select child, revision, version, accepted_at from child_notice_v5;
  insert into child_grant select child, 'scores', scores_at from child_rights_v5 where scores_at is not null;
  insert into child_grant select child, 'stars', stars_at from child_rights_v5 where stars_at is not null;
  drop table child_notice_v5;
  drop table child_rights_v5;
  create trigger child_rights_on_insert after insert on person when new.kind = 'child'
  begin
    insert into child_rights (child) values (new.id);
  end`];

/** All or nothing. */
export function inOneGo<T>(base: Base, act: () => T): T {
  base.exec('begin immediate');
  try {
    const done = act();
    base.exec('commit');
    return done;
  } catch (error) {
    try { base.exec('rollback'); } catch { /* SQLite has done it already */ }
    throw error;
  }
}

/** Brings the tables of this base to the version of this program. One that a later version has written is refused. `steps`: those of an older archive, for the tests. */
export function createTables(base: Base, steps: readonly string[] = STEPS): void {
  base.exec('pragma foreign_keys = on');
  const { user_version: version } = base.prepare('pragma user_version').get() as { user_version: number };
  if (version > steps.length) throw new Error('Accounts: a later version of the package has written this base');
  steps.slice(version).forEach((step, done) => inOneGo(base, () => base.exec(`${step}; pragma user_version = ${version + done + 1}`)));
}

/** For a base that can be older than a no, a copy that is put back for instance: no device and no yes comes back with it. The people stay, and `withdrawn` keeps who agreed, only to ask them again. */
export function withdrawAll(base: Base, suspensions: readonly ChildRevision[] = []): void {
  if (!suspensions.every(({ childId, revision }) => isId.test(childId) && Number.isSafeInteger(revision) && revision > 0 && revision < Number.MAX_SAFE_INTEGER)) {
    throw new Error('Accounts: invalid suspension mark');
  }
  createTables(base);
  inOneGo(base, () => {
    base.exec(`
      insert or ignore into withdrawn select a, b from may_play_with where yes_a is not null and yes_b is not null;
      delete from session;
      update child_rights set revision = revision + 1;
      delete from child_grant;
      delete from may_play_with`);
    const suspend = base.prepare('update child_rights set suspended = 1, revision = max(revision, ?) where child = ?');
    const dropWithdrawn = base.prepare('delete from withdrawn where a = ? or b = ?');
    for (const { childId, revision } of suspensions) {
      suspend.run(revision + 1, childId);
      dropWithdrawn.run(childId, childId);
    }
  });
}

/** The ids of those who were erased here, and that `eraseAgain` has not had yet: the app still has to mark them outside the base. */
export function erasedIn(base: Base): string[] {
  createTables(base);
  return (base.prepare('select id from erased').all() as { id: string }[]).map(({ id }) => id);
}

/** An id as `createAccounts` draws it. The marks are read outside the base, where anything can be. */
const isId = /^[\w-]{16}$/;

/** Includes children that SQLite will delete with a marked guardian. */
export function erasureIds(base: Base, ids: readonly string[]): string[] {
  const children = base.prepare('select id from person where guardian = ?');
  const affected = new Set(ids);
  for (const id of ids) {
    for (const row of children.all(id)) affected.add(row.id as string);
  }
  return [...affected];
}

/**
 * For the ids that are marked outside the base, and for no other. Whoever has come back with a copy goes again, an adult with their whole family, and the base keeps the id no longer.
 * Twice, or for somebody who is not here, it changes nothing. If one id has another form, all are refused and nothing changes either. Whether a mark is a true one is not known here.
 */
export function eraseAgain(base: Base, ids: readonly string[], onErase?: (ids: readonly string[]) => undefined): void {
  if (!ids.every((id) => isId.test(id))) throw new Error('Accounts: this is not the id of a person');
  createTables(base);
  const dropPerson = base.prepare('delete from person where id = ?');
  const dropErased = base.prepare('delete from erased where id = ?');
  inOneGo(base, () => {
    const affected = erasureIds(base, ids);
    if (affected.length) onErase?.(affected);
    for (const id of affected) { dropPerson.run(id); dropErased.run(id); }
  });
}
