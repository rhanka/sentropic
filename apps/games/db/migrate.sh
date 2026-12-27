#!/bin/sh
# SPDX-License-Identifier: Apache-2.0
# Use PGHOST/PGDATABASE/PGUSER and a mounted PGPASSFILE in the Job.
set -eu
here=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
asset="$here/../../../packages/cluster-mesh/assets/storage/postgres/feedbacks/001-ratings.sql"
# Materialize the canonical asset for the psql include before connecting.
sql=$(mktemp)
trap 'rm -f "$sql"' EXIT
sed -e '/^CREATE SCHEMA IF NOT EXISTS __FEEDBACKS_SCHEMA__;/d' -e 's/__FEEDBACKS_SCHEMA__/games/g' "$asset" > "$sql"
psql -X -q -v ON_ERROR_STOP=1 -v feedbacks_sql="$sql" -f "$here/games-tables.sql"
