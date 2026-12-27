-- SPDX-License-Identifier: Apache-2.0

-- A base as the first version of the tables has left it. This text never changes, and neither does the first step of tables.ts.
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
  create index may_play_with_b on may_play_with (b);
pragma user_version = 1;
