#!/bin/sh
# The trial site of Remote. Called by lab/trial/Makefile, never directly.
#   remote-trial-db    PostgreSQL, its data in memory; owns the network namespace and the one published port
#   remote-trial-site  the API image of the CI run, started as production starts it: the instance host with the module `remote`
#   remote-trial-lab   the edge with its certificate, the test identity provider and the browser at the size of a phone
# No program of a workstation runs here: that side is the sandbox of h2a. Everything written goes to $TRIAL_DIR/run, that
# `down` removes, and to $TRIAL_DIR/out (measures, pictures and logs), that it keeps.
set -eu
umask 077

name=remote-trial
db=$name-db
site=$name-site
lab=$name-lab
run=$TRIAL_DIR/run
shared=$run/shared
out=$TRIAL_DIR/out
host=remote-essai.test
issuer=auth-essai.test
ts='node --disable-warning=ExperimentalWarning'
# The owner's limits: under one of them, everything stops.
least_disk=36000
least_memory=8000
# Only a dry start sets TRIAL_DEADLINE. A machine of GitHub is ours alone and has less disk.
if [ -n "${TRIAL_DEADLINE:-}" ]; then least_memory=6000; fi
if [ "${GITHUB_ACTIONS:-}" = true ]; then least_disk=4000; least_memory=2000; fi
# What the trial takes above them, in MiB (RUNBOOK.md says where the numbers come from).
need_disk=2500
need_memory=2000
# The containers run in kiri, also those of the make target that loads the image. An address in the environment would win over the context.
unset DOCKER_HOST
export DOCKER_CONTEXT=kiri
# The image that this start loaded: known here even when the run folder is already gone.
loaded=

say() { echo "trial: $*"; }
refuse() { echo "trial: $*" >&2; exit 2; }
[ "$LAB_TIER" = prod ] || refuse 'only the rules of the production site are played here (LAB_TIER=prod)'

read_room() {
  disk=$(df -BM --output=avail "$TRIAL_DIR" | tail -1 | tr -dc 0-9)
  memory=$(awk '/MemAvailable/ { print int($2 / 1024) }' /proc/meminfo)
}
# room <disk> <memory>
room() {
  read_room
  say "room: $disk MiB of disk (at least $1), $memory MiB of memory (at least $2)"
  [ "$disk" -ge "$1" ] && [ "$memory" -ge "$2" ]
}
wait_for() {
  label=$1
  shift
  for _ in $(seq 1 120); do
    if "$@" >/dev/null 2>&1; then return 0; fi
    sleep 0.5
  done
  say "$label never became ready" >&2
  return 1
}
in_lab() { docker exec --env-file "$run/tools.env" -w /site "$lab" "$@"; }
logs() {
  for one in "$db" "$site"; do echo "--- $one"; docker logs --tail 40 "$one" 2>&1 || true; done
  if [ -f "$shared/logs/edge.log" ]; then echo '--- edge'; tail -n 40 "$shared/logs/edge.log"; fi
}

runs() {
  for branch in feat/remote-fleet-screen feat/cluster-mesh-pages-follow; do
    for id in $(gh run list -R rhanka/sentropic --workflow ci.yml --branch "$branch" --limit 6 --json databaseId --jq '.[].databaseId'); do
      gh api "repos/rhanka/sentropic/actions/runs/$id/artifacts" \
        --jq ".artifacts[] | select(.name == \"api-image\" and (.expired | not)) | \"RUN=$id $branch \" + .workflow_run.head_sha[0:10] + \" made \" + .created_at + \" gone \" + .expires_at"
    done
  done
}

check() {
  bad=0
  room $((least_disk + need_disk)) $((least_memory + need_memory)) || { say 'TOO LITTLE ROOM to start'; bad=1; }
  for tool in docker gh git jq zstd openssl flock bash node curl ss make timeout; do command -v "$tool" >/dev/null || { say "ABSENT: $tool"; bad=1; }; done
  for image in "$REMOTE_PG_IMAGE" "$REMOTE_BROWSER_IMAGE"; do
    if docker image inspect "$image" >/dev/null 2>&1; then say "present: $image"; else say "ABSENT, to fetch before 10:00: docker --context kiri pull $image"; bad=1; fi
  done
  if ss -ltnH | awk '{ print $4 }' | grep -qxE "($TRIAL_ADDRESS|0\.0\.0\.0|\*):443"; then say "port 443 of $TRIAL_ADDRESS is taken"; bad=1; fi
  if [ -n "$(docker ps -aq --filter "name=^$name-")" ] || [ -d "$run" ]; then say 'a former trial is still there: trial-down first'; bad=1; fi
  if [ -z "$RUN" ]; then say 'no RUN: see trial-runs'; bad=1
  else
    found=$(gh api "repos/rhanka/sentropic/actions/runs/$RUN/artifacts" --jq '.artifacts[] | select(.name == "api-image" and (.expired | not)) | "\(.size_in_bytes) bytes, gone \(.expires_at)"' || true)
    if [ -n "$found" ]; then say "the image of run $RUN: $found"; else say "run $RUN holds no artifact api-image"; bad=1; fi
  fi
  return "$bad"
}

# The image of the run, by the make target of its own commit: the version in its name is a digest of these sources.
image() {
  gh run download "$RUN" -R rhanka/sentropic -n api-image -D "$run/artifact"
  sha=$(jq -r .sourceSha "$run/artifact/api-image.json")
  ref=$(jq -r .ref "$run/artifact/api-image.json")
  id=$(jq -r .imageId "$run/artifact/api-image.json")
  git init -q "$run/source"
  export GIT_TERMINAL_PROMPT=0 # Refused rather than waiting for somebody.
  git -C "$run/source" fetch -q --depth 1 https://github.com/rhanka/sentropic.git "$sha"
  git -C "$run/source" checkout -q --detach FETCH_HEAD
  cp -R "$run/artifact/." "$run/source/"
  if docker image inspect "$ref" >/dev/null 2>&1; then say "already here, so it stays at the end: $ref"; else loaded=$ref; echo "$ref" > "$run/loaded"; fi
  # The number that an engine gives to an image depends on how it stores images, and kiri may not store them as GitHub does. The target
  # then refuses at its last check: the archive is compared by its digest here, and the image by the digest of its settings.
  if ! make -C "$run/source" --no-print-directory load-api GITHUB_RUN_ID="$RUN" ENV=test-remote-trial; then
    here=$(docker image inspect "$ref" --format '{{.Id}}')
    [ "sha256:$(sha256sum "$run/source/api-image.tar.zst" | cut -d' ' -f1)" = "$(jq -r .archiveDigest "$run/artifact/api-image.json")" ] &&
      [ "$here" = "$(jq -r .configDigest "$run/artifact/api-image.json")" ] || { say "the image was not loaded as GitHub made it ($here)"; return 1; }
    say 'the image is the one of the run: only its number differs, because kiri stores images in another way'
  fi
  echo "$ref" > "$run/image"
  echo "run $RUN, commit $sha, image $id" > "$run/site.txt"
  rm -rf "$run/artifact" "$run/source/api-image.tar.zst"
}

up() {
  [ -n "$RUN" ] || refuse 'RUN names the CI run whose image is the site: see trial-runs'
  check || refuse 'nothing was started'
  trap 'code=$?; trap - EXIT; if [ "$code" -ne 0 ]; then say "the start failed: everything is removed" >&2; logs >&2 || true; down; fi; exit "$code"' EXIT
  trap 'exit 130' INT TERM HUP
  mkdir -p "$out"
  new_list
  mkdir -p "$shared/logs" "$shared/sql" "$run/values" "$run/exchange" "$run/sandbox"
  echo "$$" > "$run/up.pid"
  # Before the image: its load is what takes the most room.
  nohup sh "$TRIAL_LAB/trial.sh" guard > "$out/guard.log" 2>&1 < /dev/null &
  image
  source=$run/source/packages/remote
  # What the edge and its identity provider read, and the walks of the lab beside them.
  mkdir -p "$run/site/tests" "$run/site/deploy"
  echo '{"type":"module"}' > "$run/site/package.json"
  cp -R "$source/tests/browser-gate" "$run/site/tests/browser-gate"
  cp -R "$source/deploy/requests" "$run/site/deploy/requests"
  scripts
  cp "$source"/deploy/sql/*.sql "$shared/sql/"
  cp "$source/deploy/k8s/base/migration-job.yaml" "$source/tests/browser-gate/workspace.sql" "$shared/"
  rm -rf "$run/source"
  # The programs of the images run under other numbers than ours.
  chmod 755 "$shared" "$shared/sql"
  chmod 644 "$shared"/sql/*.sql

  # No address translation: from the containers, nothing goes out. The one way in is the loopback of this workstation.
  docker network create -o com.docker.network.bridge.enable_ip_masquerade=false "$name" >/dev/null
  docker run --pull never --init -d --name "$db" --hostname "$name" --network "$name" --publish "$TRIAL_ADDRESS:443:4443" \
    --memory 320m --memory-swap 320m --cpus 1 --tmpfs /var/lib/postgresql/data \
    --add-host "$host:127.0.0.1" --add-host "$issuer:127.0.0.1" -e POSTGRES_USER=postgres -e POSTGRES_PASSWORD=postgres \
    --mount "type=bind,source=$shared/sql,target=/sql,readonly" "$REMOTE_PG_IMAGE" \
    postgres -c listen_addresses=127.0.0.1 -c shared_buffers=32MB -c min_wal_size=32MB -c max_wal_size=64MB >/dev/null
  docker run --pull never --init -d --name "$lab" --network "container:$db" --memory 1300m --memory-swap 1300m --cpus 3 -u "$(id -u):$(id -g)" \
    -e HOME=/tmp --tmpfs /work:mode=1777,exec -w /site \
    --mount "type=bind,source=$run/site,target=/site,readonly" --mount "type=bind,source=$shared,target=/run-dir" \
    --mount "type=bind,source=$run/exchange,target=/exchange" --mount "type=bind,source=$out,target=/out" "$REMOTE_BROWSER_IMAGE" sleep 14400 >/dev/null
  printf 'TRIAL_HOST=%s\nTRIAL_ISSUER=%s\nLAB_LEAST_MIB=%s\nLAB_SITE=%s\nTZ=%s\n' "$host" "$issuer" "$least_disk" "$RUN" "$(readlink /etc/localtime | sed 's|.*zoneinfo/||')" > "$run/tools.env"
  wait_for 'the database' docker exec -e PGPASSWORD=postgres "$db" psql -h 127.0.0.1 -U postgres -tAc 'SELECT 1'

  mkdir "$shared/gate"
  in_lab sh tests/browser-gate/certificates.sh /run-dir/gate
  in_lab sh lab/certificates.sh /run-dir/gate "$host" "$issuer"
  in_lab $ts lab/trial/prepare.mjs
  sql() { docker exec -i "$db" psql -U postgres -d "$1" -v ON_ERROR_STOP=1 -q; }
  sql postgres < "$shared/roles.sql"
  # The job of an installation, as it is deployed.
  docker exec -i "$db" sh -ec 'umask 077; mkdir -p /tmp/job; tar -xf - -C /tmp/job' < "$shared/job.tar"
  docker exec -e MIGRATION_URL_FILE=/tmp/job/REMOTE_DB_MIGRATION_URL -e AUDIT_WRITER_URL_FILE=/tmp/job/REMOTE_AUDIT_DB_URL \
    -e APP_URL_FILE=/tmp/job/REMOTE_DB_URL "$db" sh -ec '. /tmp/job/job.sh' > "$shared/logs/migration.log" 2>&1 || { cat "$shared/logs/migration.log" >&2; return 1; }
  sql remote < "$shared/workspace.sql"

  # First, since the site may ask its identity provider from its start on.
  docker exec -d --env-file "$run/tools.env" -w /site "$lab" sh -c "exec $ts lab/trial/edge.mjs > /run-dir/logs/edge.log 2>&1"
  docker run --pull never --init -d --name "$site" --network "container:$db" --memory 384m --memory-swap 384m --cpus 1 -u "$(id -u):$(id -g)" \
    --read-only --tmpfs /tmp --cap-drop ALL --security-opt no-new-privileges --entrypoint node -w / \
    -e INSTANCE_ROLE=core -e 'NODE_OPTIONS=--import=/workspace/host/main.mjs --max-old-space-size=192' -e NODE_EXTRA_CA_CERTS=/ca.crt \
    --mount "type=bind,source=$shared/instance,target=/run/instance,readonly" --mount "type=bind,source=$shared/gate/ca.crt,target=/ca.crt,readonly" \
    "$(cat "$run/image")" /workspace/host/main.mjs serve --config /run/instance/config.json >/dev/null
  wait_for 'the site' in_lab node -e 'fetch("http://127.0.0.1:9090/healthz/control").then((r) => r.json()).then((s) => process.exit(s.brokerFencePending === false ? 0 : 1), () => process.exit(1))'

  # What the sandbox needs before its approval: no secret, and none of the four names.
  cp "$TRIAL_LAB"/sandbox/* "$run/sandbox/"
  cp "$shared/gate/ca.crt" "$shared/site.json" "$run/sandbox/"
  printf '127.0.0.1 localhost\n::1 localhost\n%s %s\n' "$TRIAL_ADDRESS" "$host" > "$run/sandbox/hosts"
  chmod 644 "$run/sandbox/hosts" "$run/sandbox/ca.crt"
  wait_for 'the site, from this workstation' curl -fsS --noproxy '*' --cacert "$run/sandbox/ca.crt" --resolve "$host:443:$TRIAL_ADDRESS" -o /dev/null "https://$host/auth/login"
  rm -f "$run/up.pid"
  trap - EXIT INT TERM HUP
  say "the site is up, $(date +%H:%M:%S): https://$host on $TRIAL_ADDRESS:443, $(cat "$run/site.txt")"
  say "for h2a: mount $run/sandbox (read only) and $run/exchange, then run ask-approval.mjs in the sandbox while trial-approve waits"
  read_room
  say "room left: $disk MiB of disk, $memory MiB of memory"
}

# Under one of the owner's limits, everything stops at once. So does a dry start after its time, whatever became of it. It ends with the trial.
guard() {
  lowest=
  while [ -d "$run" ]; do
    read_room
    if [ -z "$lowest" ] || [ "${memory:-0}" -lt "$lowest" ]; then lowest=${memory:-0}; echo "$lowest" > "$out/lowest-memory.txt"; fi
    if [ "${disk:-0}" -lt "$least_disk" ] || [ "${memory:-0}" -lt "$least_memory" ] || { [ -n "${TRIAL_DEADLINE:-}" ] && [ "$(date +%s)" -ge "$TRIAL_DEADLINE" ]; }; then
      say "STOPPED at $(date +%H:%M:%S): $disk MiB of disk, $memory MiB of memory${TRIAL_DEADLINE:+, a dry start of 15 minutes at most}"
      touch "$run/exchange/stopped-by-the-limits" || true
      # A start that still goes on would make what is removed here: it ends after the command it is at, and removes the rest itself.
      starts=$(cat "$run/up.pid" 2>/dev/null || true)
      if [ -n "$starts" ] && tr '\0' ' ' < "/proc/$starts/cmdline" 2>/dev/null | grep -qF "$TRIAL_LAB/trial.sh up"; then kill -TERM "$starts" 2>/dev/null || true; fi
      down
      return
    fi
    sleep 3
  done
}

# The scripts of the lab as they are now: a correction needs no new start.
scripts() {
  mkdir -p "$run/site/lab/trial"
  cp "$TRIAL_LAB"/../phone.mjs "$TRIAL_LAB"/../pane.mjs "$TRIAL_LAB"/../certificates.sh "$run/site/lab/"
  cp "$TRIAL_LAB"/*.mjs "$run/site/lab/trial/"
}
# The list of a former trial is kept under its hour.
new_list() { if [ -s "$out/removed.txt" ]; then mv "$out/removed.txt" "$out/removed-$(date -r "$out/removed.txt" +%d-%H%M%S).txt"; fi; }
started() { [ -f "$run/image" ] || refuse 'the site is not started: trial-up first'; }

approve() {
  started
  scripts
  rm -f "$run/exchange/enrolled.json"
  in_lab $ts lab/trial/approve.mjs
  reference=$(jq -r .enrolmentRef "$run/exchange/enrolled.json")
  case "$reference" in er_*[!A-Za-z0-9_-]* | '') refuse 'the reference has not the expected form' ;; er_*) ;; *) refuse 'the reference has not the expected form' ;; esac
  # NAME=value, for this user alone. The file is never shown.
  jq -r --arg reference "$reference" '"H2A_REMOTE_MESH_ID=\(.meshId)\nH2A_REMOTE_TENANT_ID=\(.tenantId)\nH2A_REMOTE_ENDPOINT=\(.trunkUrl)\nH2A_REMOTE_ENROLMENT_REF=\($reference)"' \
    "$shared/site.json" > "$run/values/remote.env.new"
  chmod 600 "$run/values/remote.env.new"
  mv "$run/values/remote.env.new" "$run/values/remote.env"
  rm -f "$run/exchange/enrolled.json" "$run/exchange/approval.json"
  names
}
# The four names, each once with a value, for this user alone, and a file that a shell can load. No value is shown.
names() {
  file=$run/values/remote.env
  [ -f "$file" ] || refuse 'remote.env does not exist'
  [ "$(stat -c %a "$file")" = 600 ] || refuse 'others may read remote.env'
  for one in MESH_ID TENANT_ID ENDPOINT ENROLMENT_REF; do [ "$(grep -c "^H2A_REMOTE_$one=." "$file")" = 1 ] || refuse "H2A_REMOTE_$one is not there exactly once"; done
  [ "$(wc -l < "$file")" = 4 ] || refuse 'remote.env has something else than its four names'
  # shellcheck disable=SC2016 # For the other shell.
  env -i PATH="$PATH" sh -c 'set -aeu; . "$1"; : "$H2A_REMOTE_MESH_ID" "$H2A_REMOTE_TENANT_ID" "$H2A_REMOTE_ENDPOINT" "$H2A_REMOTE_ENROLMENT_REF"' - "$file" >/dev/null 2>&1 || refuse 'a shell cannot load remote.env'
  say "4 names in $file"
}

walk() {
  started
  [ -n "$PART" ] || refuse 'PART names a part of walk.mjs'
  scripts
  # shellcheck disable=SC2086 # The part and its arguments.
  in_lab $ts lab/trial/walk.mjs $PART
}

table() {
  jq -r 'select(.guard) | .guard as $g | [.at[11:19], $g.tool, $g.case, "text \($g.textMs // "-") ms", "return \($g.returnMs // "-") ms", "tap to end \($g.wholeMs // "-") ms", (if $g.underTwoSeconds then "ok" else "OVER 2 s" end)] | @tsv' "$out/measures.jsonl"
}

# left <docker command that lists>: how many, or that nobody knows.
left() { if found=$("$@" 2>/dev/null); then printf '%s' "$found" | grep -c . || true; else echo 'AN UNKNOWN NUMBER OF'; fi; }
# Twice does no harm: the watch, a failed start and a person may all ask for it. One at a time.
down() {
  mkdir -p "$out"
  exec 9> "$out/.down.lock"
  flock -w 90 9 || say 'another removal is still going on' >&2
  dry_tools_stop
  if [ -d "$shared/logs" ]; then
    kept=$out/logs-$(date +%H%M%S)
    cp -R "$shared/logs" "$kept" || true
    if [ -d "$kept" ]; then docker logs "$site" > "$kept/site.log" 2>&1 || true; fi
  fi
  if [ -z "$loaded" ] && [ -f "$run/loaded" ]; then loaded=$(cat "$run/loaded"); fi
  # By their exact names: never a container, a network or an image of somebody else.
  {
    echo "$(date '+%d/%m %H:%M:%S')"
    for one in "$site" "$lab" "$db"; do if docker rm -f -v "$one" >/dev/null 2>&1; then echo "container removed: $one"; fi; done
    if docker network rm "$name" >/dev/null 2>&1; then echo "network removed: $name"; fi
    if [ -n "$loaded" ]; then
      if docker image rm "$loaded" >/dev/null 2>&1; then echo "image removed: $loaded"
      elif docker image inspect "$loaded" >/dev/null 2>&1; then echo "IMAGE STILL THERE: $loaded"; fi
    fi
    # Something may still be writing its last line there.
    rm -rf "$run" 2>/dev/null || { sleep 1; rm -rf "$run"; } || true
    echo "left with our prefix: $(left docker ps -aq --filter "name=^$name-") containers, $(left docker network ls -q --filter "name=^$name\$") networks, $(left docker volume ls -q --filter "name=$name") volumes; run folder: $([ -e "$run" ] && echo THERE || echo gone)"
  } | tee -a "$out/removed.txt"
  exec 9>&-
}

. "$TRIAL_LAB/dry.sh"

case "$1" in
times) table ;;
runs | check | up | guard | approve | walk | logs | down | names | dry | dry_approve | dry_tools_start | dry_tools_check | dry_tools_new) "$1" ;;
*) refuse "unknown step: $1" ;;
esac
