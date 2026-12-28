#!/bin/sh
set -eu
umask 022
image=${1:?supply IMAGE}
env=${2:?supply ENV}
postgres=$(sed -n 's/^JOINT_IMAGE_PG := //p' apps/joint/image.mk)
[ -n "$postgres" ] || { echo 'Missing joint PostgreSQL image' >&2; exit 1; }
case "$env" in
  *[!a-zA-Z0-9_.-]*) echo 'Invalid ENV' >&2; exit 2 ;;
  test-?*) ;;
  *) echo 'Use ENV=test-…' >&2; exit 2 ;;
esac

repo=$(pwd)
run=$(mktemp -d)
stack=instance-pages-$env-${run##*.}
pg=$stack-pg host=$stack-serve worker=$stack-worker
suite=$stack-suite prep=$stack-prep sampler=
test_file=scripts/instance/pages-limits.test.mjs
finish() {
  status=$?
  if [ -n "$sampler" ]; then kill "$sampler" 2>/dev/null || true; wait "$sampler" || status=1; fi
  if [ "$status" -ne 0 ]; then
    for container in "$host" "$worker"; do docker logs --tail 30 "$container" >&2 2>&1 || true; done
  fi
  docker rm -f -v "$suite" "$prep" "$worker" "$host" "$pg" >/dev/null 2>&1 || true
  rm -rf "$run"
  exit "$status"
}
trap finish EXIT
trap 'exit 130' INT TERM
mkdir "$run/fixture" "$run/socket"
chmod 777 "$run/socket"
openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj /CN=127.0.0.1 \
  -addext subjectAltName=IP:127.0.0.1 -keyout "$run/fixture/key.pem" -out "$run/fixture/cert.pem" 2>/dev/null
chmod 644 "$run/fixture/key.pem"
node "$test_file" config "$run" > "$run/limits"

docker run -d --name "$pg" --network none --tmpfs /var/lib/postgresql/data \
  --sysctl 'net.ipv4.tcp_wmem=4096 16384 65536' --sysctl 'net.ipv4.tcp_rmem=4096 32768 65536' \
  -e POSTGRES_USER=pages -e POSTGRES_PASSWORD=pages -e POSTGRES_DB=pages "$postgres" >/dev/null
for second in $(seq 1 60); do
  if docker exec -e PGPASSWORD=pages "$pg" psql -h 127.0.0.1 -U pages -d pages -tAc 'SELECT 1' >/dev/null 2>&1; then break; fi
  [ "$second" -lt 60 ] || { docker logs --tail 20 "$pg" >&2; exit 1; }
  sleep 1
done
runner() {
  docker run --rm --name "$1" --network "container:$pg" --pull=never --read-only --user 1000:1000 \
    --cap-drop ALL --security-opt no-new-privileges -e NODE_EXTRA_CA_CERTS=/fixture/cert.pem \
    -v "$run/fixture:/fixture:ro" -v "$run/config.json:/run/instance/config.json:ro" \
    -v "$repo/$test_file:/workspace/$test_file:ro" -v "$repo/packages/pages:/workspace/packages/pages:ro" \
    -v "$repo/packages/remote/deploy/sql:/workspace/packages/remote/deploy/sql:ro" \
    --entrypoint node "$image" "/workspace/$test_file" "$2"
}
runner "$prep" seed

entry=/workspace/host/main.mjs
create() {
  name=$1 cpu=$2 memory=$3 old=$4; shift 4
  role=$1 slot=$2; shift 2
  secrets=$*
  set -- --entrypoint node "$image" "$entry" "$role" --config /run/instance/config.json
  if [ "$role" = worker ]; then set -- "$@" --slot "$slot"; fi
  for secret in $secrets; do set -- -v "$run/secrets/$secret:/run/instance/secrets/$secret:ro" "$@"; done
  echo "$role: $cpu CPUs, $memory MiB memory and swap limit, $old MiB V8 old space"
  docker create --name "$name" --network "container:$pg" --pull=never --read-only --user 1000:1000 \
    --cap-drop ALL --security-opt no-new-privileges --stop-signal SIGTERM \
    --cpus "$cpu" --memory "${memory}m" --memory-swap "${memory}m" \
    -e INSTANCE_ROLE=core -e "NODE_OPTIONS=--import=$entry --max-old-space-size=$old" \
    -e NODE_EXTRA_CA_CERTS=/run/instance/test-ca.pem -v "$run/fixture/cert.pem:/run/instance/test-ca.pem:ro" \
    -v "$run/config.json:/run/instance/config.json:ro" -v "$run/socket:/run/instance/slots/$slot" "$@" >/dev/null
}
{
  read -r cpu memory old slot secrets
  create "$host" "$cpu" "$memory" "$old" serve "$slot" $secrets
  read -r cpu memory old slot secrets
  create "$worker" "$cpu" "$memory" "$old" worker "$slot" $secrets
} < "$run/limits"

node -p 'Date.now()' > "$run/fixture/started"
docker start "$host" "$worker" >/dev/null
node "$test_file" sample "$run/fixture" "$(docker inspect -f '{{.State.Pid}}' "$host" "$worker")" &
sampler=$!
result=0
runner "$suite" run || result=1
for container in "$host" "$worker"; do
  state=$(docker inspect -f '{{.State.Running}} {{.State.OOMKilled}} {{.RestartCount}}' "$container")
  echo "$container before SIGTERM (running OOMKilled restarts): $state"
  [ "$state" = 'true false 0' ] || result=1
done
docker stop --time 30 "$worker" "$host" >/dev/null || result=1
for container in "$host" "$worker"; do
  state=$(docker inspect -f '{{.State.ExitCode}} {{.State.OOMKilled}} {{.RestartCount}}' "$container")
  echo "$container after SIGTERM (exit OOMKilled restarts): $state"
  [ "$state" = '0 false 0' ] || result=1
done
exit "$result"
