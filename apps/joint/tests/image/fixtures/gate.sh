#!/bin/sh
# Runs the joint image as the pod of step 2 does (design 3.5, 3.6), then one test
# file against it. Called by apps/joint/image.mk, never directly.
#
# One network namespace without any outside route holds everything:
#   <stack>-pg      a throwaway PostgreSQL, owner of the namespace
#   <stack>-app     the image: read-only disk, user 1000, limits of the pod
#   <stack>-suite   the test file; it sees the processes of the pod
set -eu

suite=$1
pg=$JOINT_STACK-pg
app=$JOINT_STACK-app
runner=$JOINT_STACK-suite
run=$JOINT_STACK_RUN_DIR
database=postgres://pages:pages@127.0.0.1:5432/pages
node="--entrypoint /usr/bin/node"

remove_stack() { docker rm -f -v "$runner" "$app" "$pg" >/dev/null 2>&1 || true; }
finish() {
  status=$?
  if [ "$status" -ne 0 ]; then
    echo "--- image log (last 40 lines)" >&2
    docker logs --tail 40 "$app" >&2 2>&1 || true
    echo "--- database log (last 40 lines)" >&2
    docker logs --tail 40 "$pg" >&2 2>&1 || true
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

docker run -d --name "$pg" --network none --tmpfs /var/lib/postgresql/data \
  -e POSTGRES_USER=pages -e POSTGRES_PASSWORD=pages -e POSTGRES_DB=pages "$JOINT_PG_IMAGE" >/dev/null
ready=
for _ in $(seq 1 60); do
  if docker exec -e PGPASSWORD=pages "$pg" psql -h 127.0.0.1 -U pages -d pages -tAc 'SELECT 1' >/dev/null 2>&1; then ready=1; break; fi
  sleep 1
done
[ -n "$ready" ] || { echo 'PostgreSQL never became ready' >&2; exit 1; }

# The suites run on the image itself, with the test files mounted beside its code.
set -- --network "container:$pg" --read-only --user 1000:1000 -e "DATABASE_URL=$database" \
  --mount "type=bind,source=$JOINT_REPO/apps/joint/tests,target=/srv/joint/tests,readonly" \
  --mount "type=bind,source=$JOINT_REPO/packages/pages/tests,target=/srv/pages/tests,readonly"
# shellcheck disable=SC2086
docker run --rm "$@" $node "$JOINT_IMAGE" /srv/joint/tests/image/fixtures/prepare.ts > "$run/pod.env"

docker run -d --name "$app" --network "container:$pg" --read-only --user 1000:1000 --cap-drop ALL \
  --security-opt no-new-privileges --cpus 0.5 --memory 700m --memory-swap 700m --env-file "$run/pod.env" "$JOINT_IMAGE" >/dev/null
# shellcheck disable=SC2086
docker run --rm --name "$runner" --pid "container:$app" "$@" $node -e "TRAFFIC_MINUTES=$TRAFFIC_MINUTES" \
  --mount "type=bind,source=$JOINT_REPO,target=/repo,readonly" --mount "type=bind,source=$run,target=/run-dir,readonly" \
  "$JOINT_IMAGE" --disable-warning=ExperimentalWarning --test-reporter=spec "/srv/joint/$suite"

docker stop --time 30 "$app" >/dev/null
code=$(docker inspect --format '{{.State.ExitCode}} {{.State.OOMKilled}}' "$app")
[ "$code" = '0 false' ] || { echo "the image did not stop cleanly on SIGTERM: $code" >&2; exit 1; }
echo "joint image $(docker image inspect --format '{{.Id}} {{.Size}} bytes' "$JOINT_IMAGE"): $suite passed"
