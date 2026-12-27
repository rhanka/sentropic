#!/bin/sh
# Runs the joint image as its pod does (design 3.5, 3.6), then one test file against
# it. Called by apps/joint/image.mk, never directly.
#
# One network namespace without any outside route holds everything:
#   <stack>-pg      a throwaway PostgreSQL, owner of the namespace
#   <stack>-app     the image: read-only disk, user 1000, limits of the pod
#   <stack>-suite   the test file; it sees the processes of the pod
#
# JOINT_FUNCTIONS=pages,remote also starts Remote, on a second database. Its settings,
# credentials and migration Job are those that Remote's own candidate gate left in
# REMOTE_PREPARED_DIR: run test-joint-image-remote first.
# JOINT_TERMINAL=1 adds a page that watches a terminal of Remote: run browser-joint-image-remote
# first, which leaves the key of the workstation and the certificates.
# JOINT_FUNCTIONS=pages,filling-remote puts a fixture that fills its memory in its place.
# JOINT_PAGES_ALONE_PEAK=1 uses the limits and settings of the Pages-only pod for the peak suite.
set -eu

suite=$1
pg=$JOINT_STACK-pg
app=$JOINT_STACK-app
runner=$JOINT_STACK-suite
run=$JOINT_STACK_RUN_DIR
prepared=$REMOTE_PREPARED_DIR
database=postgres://pages:pages@127.0.0.1:5432/pages
node="--entrypoint /usr/bin/node"
health_port=

case "$JOINT_FUNCTIONS" in
  pages)
    if [ "${JOINT_PAGES_ALONE_PEAK:-}" = 1 ]; then
      cpus=1
      memory_mib=896
      health_port=9092
    else
      cpus=0.5
      memory_mib=700
    fi ;;
  pages,remote)
    cpus=1.5
    memory_mib=1280
    [ -s "$prepared/pod.env" ] || { echo "nothing prepared in $prepared: run test-joint-image-remote first" >&2; exit 1; }
    [ -z "$JOINT_TERMINAL" ] || [ -s "$prepared/gate/tls.key" ] || { echo "no certificate in $prepared: run browser-joint-image-remote first" >&2; exit 1; } ;;
  pages,filling-remote) cpus=1.5; memory_mib=1280 ;;
  *) echo "unknown functions: $JOINT_FUNCTIONS" >&2; exit 2 ;;
esac
# A suite that hangs ends here. Measured: 3 s for the smoke, the asked minutes plus 9 s per
# minute for the traffic (it reads every thread again); the rest is room for a loaded machine.
limit=$((TRAFFIC_MINUTES * 60 + TRAFFIC_MINUTES * 15 + 120))

remove_stack() { docker rm -f -v "$runner" "$app" "$pg" >/dev/null 2>&1 || true; }
finish() {
  status=$?
  if [ "$status" -ne 0 ]; then
    echo "--- image log (last 40 lines)" >&2
    docker logs --tail 40 "$app" >&2 2>&1 || true
    echo "--- database log (last 40 lines)" >&2
    docker exec "$pg" sh -c 'tail -n 40 "$PGDATA"/log/*' >&2 2>&1 || true
  fi
  remove_stack
  exit "$status"
}
trap finish EXIT
trap 'exit 130' INT TERM
remove_stack
rm -rf "$run"
mkdir -p "$run"

# What each image declares and contains. The digest comes from the Dockerfile.
docker image inspect "$REMOTE_PUBLISHED_IMAGE" >/dev/null 2>&1 || docker pull -q "$REMOTE_PUBLISHED_IMAGE" >/dev/null
for side in joint remote; do
  image=$JOINT_IMAGE
  [ "$side" = joint ] || image=$REMOTE_PUBLISHED_IMAGE
  docker image inspect "$image" > "$run/$side-image.json"
  # shellcheck disable=SC2086
  docker run --rm --network none --read-only --user 0 $node \
    --mount "type=bind,source=$JOINT_REPO/apps/joint/tests/image/fixtures,target=/gate,readonly" \
    "$image" /gate/inventory.ts > "$run/$side-files.jsonl"
done

set --
# In both peak gates a 256 KiB response must exceed the combined buffers on
# loopback. Limit TCP buffers in this throwaway network namespace only.
if [ "$suite" = tests/image/peak.test.ts ]; then
  set -- --sysctl 'net.ipv4.tcp_wmem=4096 16384 65536' --sysctl 'net.ipv4.tcp_rmem=4096 32768 65536'
fi
[ "$JOINT_FUNCTIONS" != pages,remote ] || set -- "$@" --mount "type=bind,source=$prepared,target=/run-dir,readonly" \
  --mount "type=bind,source=$prepared/sql,target=/sql,readonly"
# The log is a file of the server, with the SQL state of each error: the traffic suite reads it.
docker run -d --name "$pg" --network none --tmpfs /var/lib/postgresql/data "$@" \
  --add-host preprod.remote.sent-tech.ca:127.0.0.1 --add-host preprod.auth.sent-tech.ca:127.0.0.1 \
  -e POSTGRES_USER=pages -e POSTGRES_PASSWORD=pages -e POSTGRES_DB=pages "$JOINT_PG_IMAGE" \
  -c logging_collector=on -c log_rotation_size=0 -c log_rotation_age=0 -c log_error_verbosity=verbose -c 'log_line_prefix=%d|' >/dev/null
ready=
for _ in $(seq 1 60); do
  if docker exec -e PGPASSWORD=pages "$pg" psql -h 127.0.0.1 -U pages -d pages -tAc 'SELECT 1' >/dev/null 2>&1; then ready=1; break; fi
  sleep 1
done
[ -n "$ready" ] || { echo 'PostgreSQL never became ready' >&2; exit 1; }

if [ "$JOINT_FUNCTIONS" = pages,remote ]; then
  # The database and the roles of the platform, as Remote's gate creates them
  # (packages/remote/tests/fixtures/migration-job-runner.ts), then the real Job script.
  password=$(sed -E 's#^.*//[^:]+:([^@]+)@.*$#\1#' "$prepared/REMOTE_DB_URL")
  docker exec -i "$pg" psql -U pages -d pages -v ON_ERROR_STOP=1 -v "password=$password" -q <<'SQL'
create database remote;
create role remote_owner nologin;
create role audit_owner nologin;
create role remote_migration login password :'password';
create role remote_app login password :'password';
create role remote_audit_writer login password :'password';
grant remote_owner, audit_owner to remote_migration;
grant create on database remote to remote_migration;
SQL
  docker exec -e MIGRATION_URL_FILE=/run-dir/REMOTE_DB_MIGRATION_URL -e AUDIT_WRITER_URL_FILE=/run-dir/REMOTE_AUDIT_DB_URL \
    -e APP_URL_FILE=/run-dir/REMOTE_DB_URL "$pg" sh -ec '. /run-dir/job.sh' >/dev/null
  # The workspace that lets the owner see the workstation of the terminal.
  [ -z "$JOINT_TERMINAL" ] || docker exec -i "$pg" psql -U pages -d remote -v ON_ERROR_STOP=1 -q < "$JOINT_REPO/packages/remote/tests/browser-gate/workspace.sql"
fi

# The suites run on the image itself, with the test files mounted beside its code.
set -- --network "container:$pg" --read-only --user 1000:1000 -e "DATABASE_URL=$database" -e "JOINT_FUNCTIONS=$(echo "$JOINT_FUNCTIONS" | sed 's/filling-//')" \
  --mount "type=bind,source=$JOINT_REPO/apps/joint/tests,target=/srv/joint/tests,readonly" \
  --mount "type=bind,source=$JOINT_REPO/packages/pages/tests,target=/srv/pages/tests,readonly"
# shellcheck disable=SC2086
docker run --rm "$@" $node "$JOINT_IMAGE" /srv/joint/tests/image/fixtures/prepare.ts > "$run/pod.env"

start_app() {
  docker run -d --name "$app" --network "container:$pg" --read-only --user 1000:1000 --cap-drop ALL \
    --security-opt no-new-privileges --cpus "$cpus" --memory "${memory_mib}m" --memory-swap "${memory_mib}m" \
    "$@" --env-file "$run/pod.env" "$JOINT_IMAGE" >/dev/null
}
# The suite keeps its own arguments: the image gets others.
app_with() (
  set --
  case "$JOINT_FUNCTIONS" in
    pages)
      if [ -n "$health_port" ]; then
        unset UV_THREADPOOL_SIZE
        set -- -e "JOINT_HEALTH_PORT=$health_port" -e JOINT_PAGES_MEMORY_MB=448 -e UV_THREADPOOL_SIZE
      fi
      start_app "$@" ;;
    pages,remote)
      [ -z "$JOINT_TERMINAL" ] || set -- -e NODE_EXTRA_CA_CERTS=/remote-gate/ca.crt --mount "type=bind,source=$prepared/gate/ca.crt,target=/remote-gate/ca.crt,readonly"
      start_app "$@" --env-file "$prepared/pod.env" \
      --mount "type=bind,source=$prepared/credentials,target=/run/remote/credentials,readonly" ;;
    pages,filling-remote) start_app -e JOINT_REMOTE_ROOT=/fixtures/filling-remote \
      --mount "type=bind,source=$JOINT_REPO/apps/joint/tests/image/fixtures,target=/fixtures,readonly" ;;
  esac
)
# The page, the edge and the workstation come from the browser gate of Remote.
if [ -n "$JOINT_TERMINAL" ]; then
  set -- "$@" --user "$(id -u):$(id -g)" -e NODE_EXTRA_CA_CERTS=/remote-gate/ca.crt --mount "type=bind,source=$prepared/gate,target=/remote-gate,readonly" \
    --mount "type=bind,source=$JOINT_REPO/packages/remote/tests,target=/app/tests,readonly" \
    --mount "type=bind,source=$JOINT_REPO/packages/remote/deploy/requests,target=/app/deploy/requests,readonly"
fi
if [ -n "$health_port" ]; then
  set -- "$@" -e "JOINT_HEALTH_PORT=$health_port"
fi
app_with
# shellcheck disable=SC2086
timeout "$limit" docker run --rm --name "$runner" --pid "container:$app" "$@" $node -e "TRAFFIC_MINUTES=$TRAFFIC_MINUTES" \
  -e "JOINT_TERMINAL=$JOINT_TERMINAL" -e "JOINT_IMAGE_MEMORY_MIB=$memory_mib" \
  --mount "type=bind,source=$JOINT_REPO,target=/repo,readonly" --mount "type=bind,source=$run,target=/run-dir,readonly" \
  "$JOINT_IMAGE" --disable-warning=ExperimentalWarning --test-reporter=spec "/srv/joint/$suite"

docker stop --time 30 "$app" >/dev/null
code=$(docker inspect --format '{{.State.ExitCode}} {{.State.OOMKilled}}' "$app")
[ "$code" = '0 false' ] || { echo "the image did not stop cleanly on SIGTERM: $code" >&2; exit 1; }
echo "joint image $(docker image inspect --format '{{.Id}} {{.Size}} bytes' "$JOINT_IMAGE") with $JOINT_FUNCTIONS: $suite passed"
