#!/bin/sh
# SPDX-License-Identifier: Apache-2.0
set -eu

repo=$1
container=$2
pg_image=postgres:17-alpine@sha256:f9cf3e1f0066f0eb0c48707d864f0ac5941e9ff454a072077d97a4d278d07d73
password=0123456789abcdef0123456789abcdef
id=$(docker run --detach --network none --tmpfs /var/lib/postgresql/data --name "$container" \
  --mount "type=bind,source=$repo/apps/games/db,target=/repo/apps/games/db,readonly" \
  --mount "type=bind,source=$repo/packages/cluster-mesh/assets/storage/postgres/feedbacks,target=/repo/packages/cluster-mesh/assets/storage/postgres/feedbacks,readonly" \
  -e POSTGRES_PASSWORD="$password" -e POSTGRES_DB=games "$pg_image")
trap 'docker rm -f "$id" >/dev/null' EXIT
trap 'exit 1' HUP INT TERM

psql_as() {
  docker exec -i -e PGPASSWORD="$password" "$id" psql -X -h 127.0.0.1 -v ON_ERROR_STOP=1 "$@"
}
for attempt in $(seq 1 60); do
  if psql_as -U postgres -d games -tAc 'SELECT 1' >/dev/null 2>&1; then break; fi
  sleep 1
done
test "$(psql_as -U postgres -d games -tAc 'SELECT 1')" = 1
psql_as -U postgres -d games -c 'CREATE DATABASE remote' >/dev/null

bootstrap() {
  psql_as -U postgres -d "$1" -q -v games_migration_password="$password" -v games_runtime_password="$password" \
    -f /repo/apps/games/db/games-roles.sql
}
migrate() {
  docker exec -e PGPASSWORD="$password" -e PGHOST=127.0.0.1 -e PGDATABASE="$1" -e PGUSER="$2" "$id" \
    sh /repo/apps/games/db/migrate.sh
}
denied() {
  expected=$1
  shift
  if output=$("$@" 2>&1); then
    echo 'Games database boundary unexpectedly allowed an operation' >&2
    exit 1
  fi
  printf '%s\n' "$output" | grep -Fq "$expected"
}

denied 'Games roles: connect as a superuser to games' bootstrap remote
bootstrap games
denied 'Games migration: connect to games as games_migration' migrate remote games_migration
denied 'Games migration: connect to games as games_migration' migrate games games_runtime
migrate games games_migration
migrate games games_migration
test "$(psql_as -U games_runtime -d games -tAc 'SELECT current_database(), current_user')" = 'games|games_runtime'
test "$(psql_as -U games_migration -d games -tAc 'SELECT version FROM games.schema_versions')" = 1
psql_as -U games_runtime -d games -c "INSERT INTO games.adults VALUES ('subject-fixture', gen_random_uuid(), 'declared')" >/dev/null
denied 'permission denied for schema games' psql_as -U games_runtime -d games -c 'CREATE TABLE games.denied (id integer)'
echo 'Games database isolation passed'
