import type { DatabaseSync } from 'node:sqlite';

/** The SQLite base of the app, which opens it, copies it and closes it. */
export type Base = Pick<DatabaseSync, 'exec' | 'prepare'>;

/** `person` and `may_play_with` are the `Person` and `mayPlayWith` of families.yaml. A session keeps the digest of its cookie, never the cookie. */
const TABLES = `
  pragma foreign_keys = on;
  create table if not exists person (
    id text primary key not null,
    kind text not null check (kind in ('adult', 'child')),
    nickname text,
    guardian text references person (id) on delete cascade,
    declared_at integer,
    wishes text not null,
    sign_in text unique,
    number text unique,
    code text,
    check (case kind when 'child' then guardian is not null and sign_in is null else guardian is null and sign_in is not null end)
  ) strict;
  create table if not exists may_play_with (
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
  create table if not exists session (
    id text primary key not null,
    person text not null references person (id) on delete cascade,
    until integer not null
  ) strict;`;

export const createTables = (base: Base): void => base.exec(TABLES);

/** For a base that can be older than a no, a copy that is put back for instance: no device and no yes comes back with it. The people stay. */
export function withdrawAll(base: Base): void {
  createTables(base);
  base.exec('begin immediate; delete from session; delete from may_play_with; commit');
}
