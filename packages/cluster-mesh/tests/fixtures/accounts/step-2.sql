-- SPDX-License-Identifier: Apache-2.0

-- What the second version of the tables has added to step-1.sql. This text never changes, and neither does the second step of tables.ts.
  create table withdrawn (
    a text not null references person (id) on delete cascade,
    b text not null references person (id) on delete cascade,
    primary key (a, b),
    check (a < b)
  ) strict;
pragma user_version = 2;
