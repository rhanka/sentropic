#!/bin/sh
# Runs the candidate image the way the rendered preprod pod would, then one gate
# against it. Called by packages/remote/Makefile, never directly:
#   candidate-gate.sh image     startup, durable append, restart, wrong writer DSN
#   candidate-gate.sh browser   the step-up ceremonies in a real Chromium
#   candidate-gate.sh interop   the trunk contract against the published h2a client
#
# One network namespace holds everything, so the pod listens on its real ports
# and both tier hosts resolve to this machine:
#   <stack>-pg     PostgreSQL, namespace owner, runs the real migration Job script
#   <stack>-tools  the locked test closure: setup, probes, browser counterparties
#   <stack>-app    the candidate, with the flags, env and files of the render
set -eu

mode=$1
pg=$REMOTE_STACK-pg
tools=$REMOTE_STACK-tools
app=$REMOTE_STACK-app
credentials=$REMOTE_STACK-credentials
run=$REMOTE_STACK_RUN_DIR
job_files="--env MIGRATION_URL_FILE=/run-dir/REMOTE_DB_MIGRATION_URL --env AUDIT_WRITER_URL_FILE=/run-dir/REMOTE_AUDIT_DB_URL --env APP_URL_FILE=/run-dir/REMOTE_DB_URL"

remove_stack() {
  docker rm -f "$app" "$tools" "$pg" >/dev/null 2>&1 || true
  docker volume rm -f "$credentials" "$credentials-wrong" >/dev/null 2>&1 || true
}
finish() {
  status=$?
  if [ "$status" -ne 0 ]; then
    echo "--- candidate log (last 40 lines)" >&2
    docker logs --tail 40 "$app" >&2 2>&1 || true
    echo "--- candidate audit (last 20 events)" >&2
    docker exec "$pg" psql -U postgres -d remote -c 'select * from (select * from audit.events order by 1 desc limit 20) t order by 1' >&2 2>&1 || true
  fi
  remove_stack
  exit "$status"
}
trap finish EXIT
trap 'exit 130' INT TERM
remove_stack

wait_for() {
  label=$1
  shift
  for _ in $(seq 1 120); do
    if "$@" >/dev/null 2>&1; then return 0; fi
    sleep 1
  done
  echo "$label never became ready" >&2
  return 1
}

# Copies the credential files into a volume with the ownership and mode the
# kubelet gives a projected volume under fsGroup 1000.
project_credentials() {
  docker run --init --rm --network none \
    --mount "type=bind,source=$run/credentials,target=/from,readonly" \
    --mount "type=volume,source=$1,target=/to" "$REMOTE_PG_IMAGE" \
    sh -ec 'cp /from/* /to/; if [ -n "$1" ]; then cp "/from/$1" "/to/$2"; fi; chown 0:1000 /to/*; chmod 0440 /to/*' sh "${2:-}" "${3:-}"
}

# start_app <credential volume> [extra docker flags...]
start_app() {
  volume=$1
  shift
  # One flag per line and no blanks inside: word splitting is intended.
  # shellcheck disable=SC2046
  docker run --init -d --name "$app" --network "container:$pg" $(cat "$run/pod.flags") --env-file "$run/pod.env" \
    --mount "type=volume,source=$volume,target=/run/remote/credentials,readonly" "$@" "$REMOTE_IMAGE" >/dev/null
}

# A pod that does not stop cleanly inside the grace period locks its successor.
stop_app() {
  docker stop --time 30 "$app" >/dev/null
  code=$(docker inspect --format '{{.State.ExitCode}}' "$app")
  [ "$code" = 0 ] || { echo "the candidate exited $code on SIGTERM" >&2; return 1; }
}

utc_in() { date -u -d "@$(($(date +%s) + $1))" +%Y-%m-%dT%H:%M:%SZ; }

mkdir -p "$run/renders" "$run/sql" "$run/credentials" "$run/gate"
# The data directory stays in memory: the broker fences itself after 6 s without a
# committed heartbeat, and a busy build host can hold an fsync for longer.
docker run --init -d --name "$pg" --hostname remote-candidate --tmpfs /var/lib/postgresql/data \
  --add-host preprod.remote.sent-tech.ca:127.0.0.1 --add-host preprod.auth.sent-tech.ca:127.0.0.1 \
  -e POSTGRES_USER=postgres -e POSTGRES_PASSWORD=postgres \
  --mount "type=bind,source=$run/sql,target=/sql,readonly" \
  --mount "type=bind,source=$run,target=/run-dir,readonly" "$REMOTE_PG_IMAGE" >/dev/null
docker run -d --name "$tools" --network "container:$pg" --init -u "$(id -u):$(id -g)" \
  -e HOME=/tmp -e npm_config_cache=/tmp/npm-cache --tmpfs /work:mode=1777,exec -w /work \
  -e DATABASE_URL=postgres://postgres:postgres@127.0.0.1:5432/postgres -e REMOTE_JOB_DATABASE=remote \
  -e REMOTE_DATABASE_URL=postgres://postgres:postgres@127.0.0.1:5432/remote -e REMOTE_JOB_RUN_DIR=/run-dir \
  --mount "type=bind,source=$REMOTE_PACKAGE_DIR,target=/pkg,readonly" \
  --mount "type=bind,source=$CHAT_SERVER_DIR,target=/chat-server,readonly" \
  --mount "type=bind,source=$REMOTE_PACKAGE_DIR/../auth-hono,target=/auth-hono,readonly" \
  --mount "type=bind,source=$CLUSTER_MESH_DIR,target=/cluster-mesh,readonly" \
  --mount "type=bind,source=$run,target=/run-dir" "$REMOTE_TOOLS_IMAGE" \
  sh -ec "pkg=/pkg; $REMOTE_STANDALONE; touch /tmp/tools-ready; exec sleep 3600" >/dev/null
in_tools() { docker exec -w /work/pkg "$tools" "$@"; }

wait_for 'the candidate database' docker exec -e PGPASSWORD=postgres "$pg" psql -h 127.0.0.1 -U postgres -tAc 'SELECT 1'
wait_for 'the test closure' docker exec "$tools" test -f /tmp/tools-ready

# The interop gate enrolls the identity the h2a client creates for itself.
node_id=gate-node
node_key_file=
# Keep each workstation's disposable home on the tools tmpfs. Synchronous
# state writes on a busy host can otherwise consume the six-second authority.
interop() {
  in_tools env TMPDIR=/work REMOTE_H2A_CLIENT_DIR=/tmp/h2a NODE_EXTRA_CA_CERTS=/run-dir/gate/ca.crt \
    INTEROP_STRICT="${INTEROP_STRICT:-}" REMOTE_INTEROP_STOP_CONTRACT="${REMOTE_INTEROP_STOP_CONTRACT-strict}" \
    node --disable-warning=ExperimentalWarning tests/interop-gate/gate-driver.ts "$@"
}
if [ "$mode" = interop ]; then
  docker run --init --rm --network none -u "$(id -u):$(id -g)" --mount "type=bind,source=$REMOTE_PACKAGE_DIR,target=/pkg,readonly" \
    --mount "type=bind,source=$run,target=/run-dir" "$REMOTE_CERTIFICATE_IMAGE" sh /pkg/tests/browser-gate/certificates.sh /run-dir/gate
  # Exact version and integrity from the lock, no lifecycle script.
  in_tools sh -ec 'mkdir /tmp/h2a; cp tests/interop-gate/h2a-client/package*.json /tmp/h2a/; cd /tmp/h2a; npm ci --ignore-scripts --no-audit --no-fund --loglevel=error'
  node_id=$(interop identity)
  node_key_file=/run-dir/gate/h2a-node.pub
fi

# Both renders are activations, so the candidate reads what a deployment would: the
# issued values reach it through the generated ConfigMap and nowhere else.
cat > "$run/activation.env" <<EOF
REMOTE_V1_EXPIRES_AT=$(utc_in 604800)
REMOTE_UTC_ERROR_BOUND_MS=100
REMOTE_OWNER_USER_ID=gate-owner
REMOTE_AUTH_ALLOWED_USER_IDS=gate-owner
REMOTE_PINNED_NODE_ID=$node_id
EOF
for tier in preprod prod; do
  KUSTOMIZE="$KUSTOMIZE" sh "$REMOTE_PACKAGE_DIR/scripts/render-activation.sh" "$tier" "$run/activation.env" "$run/renders/$tier.yaml"
done
in_tools node --disable-warning=ExperimentalWarning tests/fixtures/migration-job-runner.ts
# shellcheck disable=SC2086
docker exec $job_files "$pg" sh -ec '. /run-dir/job.sh'
in_tools env REMOTE_GATE_NODE_PUBLIC_KEY_FILE="$node_key_file" node --disable-warning=ExperimentalWarning tests/candidate/prepare.ts
project_credentials "$credentials"

case "$mode" in
image)
  smoke() { in_tools node --disable-warning=ExperimentalWarning tests/candidate/image-smoke.ts "$1"; }
  start_app "$credentials"
  # The smoke runs in the tools container. Inspect the actual runtime filesystem, without its mounts.
  docker export "$app" | tar -tf - > "$run/image-paths"
  smoke startup
  stop_app
  docker start "$app" >/dev/null
  smoke restart
  stop_app
  docker rm "$app" >/dev/null
  project_credentials "$credentials-wrong" REMOTE_DB_URL REMOTE_AUDIT_DB_URL
  start_app "$credentials-wrong"
  smoke wrong-writer
  ;;
browser)
  in_tools sh tests/browser-gate/certificates.sh /run-dir/gate
  docker exec -i "$pg" psql -U postgres -d remote -v ON_ERROR_STOP=1 -q < "$REMOTE_PACKAGE_DIR/tests/browser-gate/workspace.sql"
  # The one addition to the pod: trust in the gate's certificate authority.
  start_app "$credentials" -e NODE_EXTRA_CA_CERTS=/gate/ca.crt \
    --mount "type=bind,source=$run/gate/ca.crt,target=/gate/ca.crt,readonly"
  docker exec -d -w /work/pkg "$tools" sh -c 'exec node tests/browser-gate/gate-server.ts >/tmp/gate-server.log 2>&1'
  in_tools node tests/browser-gate/gate-driver.mjs || { in_tools tail -n 40 /tmp/gate-server.log >&2; exit 1; }
  ;;
interop)
  # One life of the candidate per phase: a kill and a hard expiry both end it. The
  # latches are lifted as superuser in between, for want of the owner's passkey.
  for phase in $(interop phases); do
    echo "--- $phase"
    rm -f "$run/gate/stop-requested"
    docker exec "$pg" psql -U postgres -d remote -v ON_ERROR_STOP=1 -qc \
      "update remote.v1_control_state set killed = false, quarantined = false, recovery_required = false, overlap_observed = false, revoked_node_fingerprints = '{}'"
    set -- -e NODE_EXTRA_CA_CERTS=/gate/ca.crt --mount "type=bind,source=$run/gate/ca.crt,target=/gate/ca.crt,readonly"
    # The one issued value a phase changes: an expiry the link lives to see.
    case "$phase" in expiry*) set -- "$@" -e "REMOTE_V1_EXPIRES_AT=$(utc_in 45)" ;; esac
    start_app "$credentials" "$@"
    interop run "$phase" &
    driver=$!
    while kill -0 "$driver" 2>/dev/null && [ ! -e "$run/gate/stop-requested" ]; do sleep 1; done
    stop_app
    wait "$driver"
    docker rm "$app" >/dev/null
  done
  interop report
  ;;
*)
  echo "unknown candidate gate: $mode" >&2
  exit 2
  ;;
esac

echo "candidate $(docker image inspect --format '{{.Id}}' "$REMOTE_IMAGE"): $mode gate passed"
