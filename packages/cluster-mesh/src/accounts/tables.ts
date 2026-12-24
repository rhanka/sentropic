import type { DatabaseSync } from 'node:sqlite';

/** The SQLite base of the app, which opens it, copies it and closes it. */
export type Base = Pick<DatabaseSync, 'exec' | 'prepare'>;

/**
 * One step for each version of the tables; the base keeps its own in `user_version`. A published step never changes: to change the tables is to add a step.
 * `person`, `may_play_with` and `withdrawn` are the `Person`, `mayPlayWith` and `withdrawn` of families.yaml. Of a sign-in, a cookie and a code, the base has the digest alone.
 */
const STEPS = [`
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
  ) strict`];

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

/** Brings the tables of this base to the version of this program. One that a later version has written is refused. */
export function createTables(base: Base): void {
  base.exec('pragma foreign_keys = on');
  const { user_version: version } = base.prepare('pragma user_version').get() as { user_version: number };
  if (version > STEPS.length) throw new Error('Accounts: a later version of the package has written this base');
  STEPS.slice(version).forEach((step, done) => inOneGo(base, () => base.exec(`${step}; pragma user_version = ${version + done + 1}`)));
}

/** For a base that can be older than a no, a copy that is put back for instance: no device and no yes comes back with it. The people stay, and `withdrawn` keeps who agreed, only to ask them again. */
export function withdrawAll(base: Base): void {
  createTables(base);
  inOneGo(base, () => base.exec(`
    insert or ignore into withdrawn select a, b from may_play_with where yes_a is not null and yes_b is not null;
    delete from session;
    delete from may_play_with`));
}
