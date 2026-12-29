#!/usr/bin/env bash
# Private files bench (DESIGN.md section 11). Usage: run.sh <ENV> [phase...]; all phases by default.
# Each phase is a process of its own, with its own network, containers, certificates and state: a failure never hides the next phase.
set -u
ENV=${1:?ENV required, for example test-ci-private-files}; shift
case "$ENV" in test-*) ;; *) echo 'ENV=test-... required' >&2; exit 2 ;; esac
HERE=$(cd "$(dirname "$0")" && pwd); PACKAGE=$(dirname "$HERE")
WEB='ghcr.io/rhanka/base/web@sha256:e57c04b74900e2d844742ff579429b2d0c1cc05d681d3d2ff1ccaf1c9b41df70'
NODE='ghcr.io/rhanka/base/node-dev:26@sha256:11975b72663ddc26496810c2619c41b4cdd398ec5bade50847f222264242f2dd'
MINIO='cgr.dev/chainguard/minio:latest@sha256:bd014394a80898e68c149f2311fdf8d5a2c2f3bb2c33b9327ae6d02b4b065ae1'
BROWSER='mcr.microsoft.com/playwright:v1.63.0-noble@sha256:eff16c30e6f3f4af0a03fa4b706120d5e9b0891c344a27d64559aff5900a4a27'

if [ -z "${BENCH_PHASE:-}" ]; then
  [ $# -gt 0 ] || set -- load files store absent ceilings limits stop
  summary=; status=0
  for phase; do
    echo "=== phase $phase"
    if BENCH_PHASE=$phase bash "$0" "$ENV"; then summary+="PASS phase $phase"$'\n'; else summary+="FAIL phase $phase"$'\n'; status=1; fi
  done
  printf '=== summary\n%s' "$summary"; exit "$status"
fi

P="pf-$ENV-$BENCH_PHASE"; STATE=$(mktemp -d); failed=0
check() { if "${@:2}"; then echo "PASS $1"; else echo "FAIL $1"; failed=1; fi; }
clean() {
  [ "$failed" -eq 0 ] || for c in nginx app store minio; do echo "--- last lines of $c"; docker logs --tail 30 "$P-$c" 2>&1 | cut -c1-300; done
  docker ps -aq --filter "name=^$P-" | xargs -r docker rm -f >/dev/null
  docker network rm "$P" >/dev/null 2>&1
  docker run --rm --user 0 -v "$STATE:/state" "$NODE" sh -c 'rm -rf /state/*'; rm -rf "$STATE"
}
trap 'clean; exit "$failed"' EXIT

VISITOR=(--network "$P" --user 1000:1000 -v "$PACKAGE:/pkg:ro" -v "$STATE:/state")
service() { docker run -d --name "$P-$1" "${VISITOR[@]}" "${@:2}" >/dev/null; }
app() { service app "$@" "$NODE" node /pkg/bench/app.mjs; }
store() { service store --network-alias minio -e MODE="$1" "$NODE" node /pkg/bench/store.mjs; }
tests() { docker run --rm "${VISITOR[@]}" -e HOME=/tmp "${2:-$NODE}" node --test --test-reporter=spec --test-timeout=240000 "/pkg/bench/$1.test.mjs"; }
expect() { docker run --rm "${VISITOR[@]}" "$NODE" node /pkg/bench/expect.mjs "$@"; }
# The three files as one directory, like the ConfigMap of the pod.
etc() { mkdir -p "$STATE/$1"; cp "$PACKAGE/nginx.conf" "$PACKAGE/private-files.conf" "$STATE/$1/"; cp "$2" "$STATE/$1/installation.conf"; chmod -R a+rX "$STATE/$1"; }
# As in the pod: the image's own start line, user 1000, no capability, read-only root, 16 MiB in /tmp, 128 MiB in all.
nginx() {
  docker run --network "$P" --user 1000:1000 --cap-drop ALL --security-opt no-new-privileges --read-only --tmpfs /tmp:size=16m \
    --memory 128m --memory-swap 128m --ulimit nofile=1024:4096 -v "$STATE/$1:/etc/nginx:ro" \
    -v "$STATE/sock:/run/instance/slots/site:ro" -v "$STATE/certs/ca.crt:/bench-ca/ca.crt:ro" "${@:2}"
}
start() { nginx "$1" -d --name "$P-nginx" --network-alias nginx "${@:2}" "$WEB" >/dev/null; }
retire() { docker logs "$P-nginx" >>"$STATE/nginx.log" 2>&1; docker rm -f "$P-nginx" >/dev/null; }

measure() { # what the kernel counted for nginx since its start
  local group; group=/sys/fs/cgroup/system.slice/docker-$(docker inspect -f '{{.Id}}' "$P-nginx" 2>/dev/null).scope
  [ ! -r "$group/memory.peak" ] || echo "MEASURE $BENCH_PHASE $*: memory peak $(($(cat "$group/memory.peak") >> 20)) MiB, $(grep -h -E '^(oom_kill|usage_usec|throttled_usec) ' "$group/memory.events" "$group/cpu.stat" | tr '\n' ' ')"
}

phase_load() {
  local i line
  docker run --rm "$WEB" -V 2>&1 | sed 's/^/T1 /'
  check 'T1 the image starts nginx itself, and stops it with SIGQUIT' test '["/usr/sbin/nginx","-e","stderr"] ["-g","daemon off;"] SIGQUIT' = \
    "$(docker image inspect -f '{{json .Config.Entrypoint}} {{json .Config.Cmd}} {{.Config.StopSignal}}' "$WEB")"
  check 'T1 rules of the files, and the tools of the bench' tests load
  check 'T1 the bench installation loads' nginx etc --rm "$WEB" -t
  etc pages "$PACKAGE/installation.example.conf"
  check 'T1 the Pages installation loads' nginx pages --rm --add-host kube-dns.kube-system.svc.cluster.local:127.0.0.1 "$WEB" -t
  store double; app; start etc; check 'T1 the complete installation serves a file' expect served; retire
  for i in $(seq "$(wc -l <"$HERE/installation.conf")"); do
    line=$(sed -n "${i}p" "$HERE/installation.conf" | cut -c1-45); sed "${i}d" "$HERE/installation.conf" >"$STATE/part"; etc "etc$i" "$STATE/part"
    if nginx "etc$i" --rm "$WEB" -t >"$STATE/out" 2>&1; then
      start "etc$i"; check "T1 without \"$line\": loads, but never ready with a file" expect not-served /file/double/ok 4; retire
    else check "T1 without \"$line\": does not load" grep -m1 emerg "$STATE/out"; fi
  done
}
phase_files() {
  service minio --network-alias plainminio -e MINIO_ROOT_USER=minioadmin -e MINIO_ROOT_PASSWORD=minioadmin "$MINIO" server /state/minio --address :9000
  store front; app -e SEED=1; start etc; check 'MinIO holds the objects' expect served /file/file.txt 90
  check 'T2 T3 T4 files' tests files; check 'T6 contract' tests contract; check 'T7 pages' tests pages; check 'T7 browser' tests browser "$BROWSER"
}
phase_store() { store double; app; start etc; check 'nginx and the application answer' expect refused /vector/bad-no-csp; check 'T2 T4 T5 T7 store' tests store; }
phase_absent() {
  start etc; check 'T5 the application never started: refused' expect refused
  app; check 'the application answers' expect answered; check 'T5 the store has no address in DNS: refused' expect refused
  store double; check 'T5 the store appears: served without a restart' expect served /file/double/ok 60
  docker rm -f "$P-app" >/dev/null; check 'T5 the application stopped: refused' expect refused
  app; check 'the application answers again' expect answered; docker rm -f "$P-store" >/dev/null; check 'T5 the store stopped: refused' expect refused
}
phase_ceilings() { store double; app; start etc; check 'ready' expect served; check 'T8 ceilings' tests ceilings; }
phase_limits() {
  local cpus; store double; app
  for cpus in 0.1 0.5 2; do start etc --cpus "$cpus"; check "ready with $cpus CPU" expect served; check "120 files with $cpus CPU" tests limits; measure "$cpus CPU"; retire; done
}
phase_probe() {
  local name visit group; store double; app
  for name in designed k64 k32 k32off; do
    etc "$name" "$HERE/installation.conf"
    case $name in k64) k=64k ;; k32*) k=32k ;; *) k= ;; esac
    [ -z "$k" ] || { sed -i "s/listen 8082;/listen 8082 sndbuf=$k;/" "$STATE/$name/installation.conf"; sed -i "1i proxy_socket_rcvbuf $k;" "$STATE/$name/private-files.conf"; }
    [ "$name" != k32off ] || sed -i '1i proxy_buffering off;' "$STATE/$name/private-files.conf"
    for visit in '500 1' '100 4000000' '1 100000000'; do
      start "$name" --memory 2g --memory-swap 2g; check "$name ready" expect served
      group=/sys/fs/cgroup/system.slice/docker-$(docker inspect -f '{{.Id}}' "$P-nginx").scope
      docker run -d --name "$P-visitors" "${VISITOR[@]}" "$NODE" node /pkg/bench/probe.mjs $visit >/dev/null
      for _ in $(seq 150); do docker logs "$P-visitors" 2>&1 | grep -q stalled && break; sleep 0.2; done; sleep 2
      echo "PROBE $name visitors and bytes read [$visit]: $(docker logs "$P-visitors" 2>&1 | tail -1); current $(($(cat "$group/memory.current") >> 10)) KiB, peak $(($(cat "$group/memory.peak") >> 10)) KiB, $(grep -E '^(anon|sock|slab|shmem) ' "$group/memory.stat" | awk '{printf "%s %d KiB, ", $1, $2 / 1024}')"
      docker rm -f "$P-visitors" >/dev/null; retire
    done
  done
}
phase_stop() {
  local visitors from took
  store double; app; start etc; check 'ready' expect served
  tests stop >"$STATE/stop.out" 2>&1 & visitors=$!
  for _ in $(seq 100); do [ -e "$STATE/started" ] && break; sleep 0.2; done
  touch "$STATE/stopping"; from=$(date +%s%3N); docker stop -t 40 "$P-nginx" >/dev/null; took=$(($(date +%s%3N) - from))
  echo "T10 nginx ended $took ms after the stop signal, exit code $(docker inspect -f '{{.State.ExitCode}}' "$P-nginx")"
  check 'T10 nginx ends by itself after 25 s, within the 30 s of the pod' test "$took" -gt 23000 -a "$took" -lt 29000
  check 'T10 visitors' wait "$visitors"; cat "$STATE/stop.out"
}

mkdir "$STATE/sock" "$STATE/certs"; chmod -R a+rwX "$STATE"; docker network create "$P" >/dev/null
docker run --rm "${VISITOR[@]}" "$NODE" node /pkg/bench/certs.mjs /state/certs; etc etc "$HERE/installation.conf"
"phase_$BENCH_PHASE"
measure
[ -z "$(docker ps -aq --filter "name=^$P-nginx$")" ] || retire
check 'T9 logs' tests logs
