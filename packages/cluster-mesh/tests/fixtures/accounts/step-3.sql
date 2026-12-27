-- SPDX-License-Identifier: Apache-2.0

-- What the third version of the tables has added to step-2.sql. This text never changes, and neither does the third step of tables.ts.
  create table erased (
    id text primary key not null
  ) strict;
pragma user_version = 3;
