#!/usr/bin/env bash
# Lot-0 bench: pinned nginx + MinIO over TLS + store double + socket app.
# Usage: run.sh <ENV>   (via bench.mk: make ... test-private-files ENV=test-...)
set -euo pipefail
ENV=${1:?ENV required, e.g. test-ci-private-files}
case "$ENV" in test-*) ;; *) echo "ENV=test-... required" >&2; exit 1 ;; esac
HERE=$(cd "$(dirname "$0")" && pwd); NGX=$(cd "$HERE/.." && pwd)
STATE=$(mktemp -d /tmp/pfbench.XXXXXX)
mkdir -p "$STATE/certs" "$STATE/minio-data" "$STATE/sock"
: > "$STATE/signed.log"; : > "$STATE/store-seen.jsonl"
chmod -R a+rwX "$STATE"
NET="pf-$ENV"; PFX="pf-$ENV"
WEB='ghcr.io/rhanka/base/web@sha256:e57c04b74900e2d844742ff579429b2d0c1cc05d681d3d2ff1ccaf1c9b41df70'
NODE='ghcr.io/rhanka/base/node-dev:26@sha256:11975b72663ddc26496810c2619c41b4cdd398ec5bade50847f222264242f2dd'
MINIO='cgr.dev/chainguard/minio:latest@sha256:bd014394a80898e68c149f2311fdf8d5a2c2f3bb2c33b9327ae6d02b4b065ae1'
MC='cgr.dev/chainguard/minio-client:latest-dev@sha256:614e083a12c6dc779f13f97e01b13afda4021a8ce3f4021a2fcf23ec86f46837'
cleanup() {
  local s=$?
  if [ "$s" -ne 0 ]; then
    for c in nginx app store minio; do echo "--- logs $c"; docker logs --tail 60 "$PFX-$c" 2>&1 | tail -60 || true; done
  fi
  docker rm -f "$PFX-nginx" "$PFX-app" "$PFX-store" "$PFX-minio" >/dev/null 2>&1 || true
  docker network rm "$NET" >/dev/null 2>&1 || true
  docker run --rm -v "$STATE:/state" "$NODE" rm -rf /state/browsers /state/node_modules /state/package.json /state/package-lock.json >/dev/null 2>&1 || true
  rm -rf "$STATE"; exit "$s"
}
trap cleanup EXIT
docker rm -f "$PFX-nginx" "$PFX-app" "$PFX-store" "$PFX-minio" >/dev/null 2>&1 || true
docker network rm "$NET" >/dev/null 2>&1 || true
docker network create "$NET" >/dev/null
ngx_args() {
  NGXARGS=(-v "$NGX/nginx.conf:/etc/nginx/nginx.conf:ro" -v "$NGX/private-files.conf:/etc/nginx/private-files.conf:ro"
    -v "$1:/etc/nginx/installation.conf:ro" -v "$STATE/sock:/run/instance/slots/site:ro" -v "$STATE/certs/ca.crt:/bench-ca/ca.crt:ro")
}
start_nginx() {
  ngx_args "$HERE/installation.conf"
  docker run -d --name "$PFX-nginx" --network "$NET" --network-alias nginx --read-only --tmpfs /tmp:rw,size=16m \
    --user 1000 --ulimit nofile=8192:8192 -p 127.0.0.1:18082:8082 -p 127.0.0.1:19092:9092 \
    "${NGXARGS[@]}" --entrypoint nginx "$WEB" -c /etc/nginx/nginx.conf -g 'daemon off;' >/dev/null
}
start_app() {
  docker run -d --name "$PFX-app" --network "$NET" --user 1000 \
    -e SOCK=/state/sock/files.sock -e CA_FILE=/state/certs/ca.crt -e VECTORS=/pkg/contract-vectors.json \
    -v "$STATE:/state" -v "$NGX:/pkg:ro" "$NODE" node /pkg/bench/app.mjs >/dev/null
}
start_store() { # $1 cert $2 key
  docker run -d --name "$PFX-store" --network "$NET" --network-alias minio --user 1000 \
    -e CERT="/certs/$1" -e KEY="/certs/$2" -v "$STATE/certs:/certs:ro" -v "$STATE:/state" \
    "$NODE" node /pkg/bench/store.mjs >/dev/null
}
start_minio() {
  docker run -d --name "$PFX-minio" --network "$NET" --network-alias minio --user 1000 \
    -e MINIO_ROOT_USER=minioadmin -e MINIO_ROOT_PASSWORD=minioadmin -e MINIO_SERVER_URL=https://minio:9000 \
    -v "$STATE/certs:/home/nonroot/.minio/certs:ro" -v "$STATE/certs:/root/.minio/certs:ro" -v "$STATE/minio-data:/data" \
    -p 127.0.0.1:19000:9000 "$MINIO" server /data --address :9000 --console-address :9001 >/dev/null
}
wait_nginx() {
  for _ in $(seq 1 30); do curl -fs http://127.0.0.1:19092/livez >/dev/null 2>&1 && return 0; sleep 1; done
  echo 'nginx never became live'; return 1
}
wait_app() {
  for _ in $(seq 1 60); do curl -fs --unix-socket "$STATE/sock/files.sock" http://app/ping >/dev/null 2>&1 && return 0; sleep 1; done
  echo 'app never seeded'; return 1
}
restart_store() { # $1 cert $2 key
  docker rm -f "$PFX-store" "$PFX-nginx" >/dev/null 2>&1 || true
  start_store "$1" "$2"; start_nginx; wait_nginx
}
run_test() { # $1 PHASE $2 file
  echo "== tests phase=$1 file=$2"
  docker run --rm --network "$NET" --user 1000 -v "$NGX:/pkg:ro" -v "$STATE:/state" \
    -e PHASE="$1" -e APP_SOCK=/state/sock/files.sock -e NODE_EXTRA_CA_CERTS=/state/certs/ca.crt -e HOME=/tmp \
    "$NODE" node --test "/pkg/bench/$2"
}
echo '== certificates (bench CA, minio cert, bad CA cert)'
docker run --rm --user 1000 -v "$STATE/certs:/certs" -w /certs --entrypoint /bin/sh "$MC" -c 'set -eu
openssl req -x509 -newkey rsa:2048 -nodes -keyout ca.key -out ca.crt -days 2 -subj /CN=bench-ca
mk(){ openssl req -newkey rsa:2048 -nodes -keyout "$1.key" -out "$1.csr" -subj /CN=minio; printf "subjectAltName=DNS:minio\n" > "$1.ext"; openssl x509 -req -in "$1.csr" -CA "$2.crt" -CAkey "$2.key" -CAcreateserial -out "$1.crt" -days 2 -extfile "$1.ext"; }
mk minio ca
openssl req -x509 -newkey rsa:2048 -nodes -keyout badca.key -out badca.crt -days 2 -subj /CN=bad-ca
mk bad badca
cp minio.crt public.crt; cp minio.key private.key'
start_minio
ready=; for _ in $(seq 1 60); do curl -sk https://127.0.0.1:19000/minio/health/live >/dev/null 2>&1 && { ready=1; break; }; sleep 1; done
[ -n "$ready" ] || { echo 'MinIO never became ready'; exit 1; }
echo '== T1 load: nginx -t as user 1000 on a read-only root'
ngx_args "$HERE/installation.conf"
docker run --rm --network "$NET" --read-only --tmpfs /tmp --user 1000 "${NGXARGS[@]}" --entrypoint nginx "$WEB" -t -c /etc/nginx/nginx.conf
head -3 "$HERE/installation.conf" > "$STATE/bad-installation.conf"
ngx_args "$STATE/bad-installation.conf"
if docker run --rm --network "$NET" --read-only --tmpfs /tmp --user 1000 "${NGXARGS[@]}" --entrypoint nginx "$WEB" -t -c /etc/nginx/nginx.conf 2>/dev/null; then
  echo 'T1 FAIL: incomplete installation file was accepted'; exit 1
else echo 'T1 incomplete installation refused: PASS'; fi
ngx_args /dev/null
if docker run --rm --network "$NET" --read-only --tmpfs /tmp --user 1000 "${NGXARGS[@]}" --entrypoint nginx "$WEB" -t -c /etc/nginx/nginx.conf 2>/dev/null; then
  echo 'T1 FAIL: missing installation file was accepted'; exit 1
else echo 'T1 missing installation refused: PASS'; fi
docker run --rm --entrypoint nginx "$WEB" -V 2>&1 | head -2 | sed 's/^/T1 nginx -V: /'
start_app; start_nginx; wait_nginx; wait_app
run_test minio start.test.mjs
run_test minio files.test.mjs
run_test minio contract.test.mjs
echo '== T7 browser install (Playwright 1.60.0, pinned in e2e/package-lock.json) and pages test'
docker run --rm --network "$NET" -v "$NGX:/pkg:ro" -v "$STATE:/state" -e PHASE=minio -e HOME=/tmp \
  -e PLAYWRIGHT_BROWSERS_PATH=/state/browsers -e npm_config_cache=/tmp/npm-cache \
  "$NODE" sh -c 'npm install --prefix /state --no-audit --no-fund playwright@1.60.0 && /state/node_modules/.bin/playwright install --with-deps chromium && node --test /pkg/bench/pages.test.mjs'
echo '== T5 store double phase'
docker rm -f "$PFX-minio" >/dev/null; restart_store minio.crt minio.key
run_test double files.test.mjs
run_test double contract.test.mjs
echo '== T5 bad certificate phase'
restart_store bad.crt bad.key
run_test badcert contract.test.mjs
echo '== T8 ceilings phase'
restart_store minio.crt minio.key
run_test limits limits-logs.test.mjs
echo '== T10 stop: a transfer in progress ends within the shutdown timeout'
curl -s -o /dev/null http://127.0.0.1:18082/file/benchbucket/double/slow & CPID=$!
sleep 3; T0=$(date +%s); docker stop -t 40 "$PFX-nginx" >/dev/null; wait "$CPID" || true; T1=$(date +%s)
echo "T10 stop elapsed: $((T1-T0))s"
[ $((T1-T0)) -le 35 ] || { echo 'T10 FAIL: transfer outlived the shutdown timeout'; exit 1; }
docker logs "$PFX-nginx" > "$STATE/nginx.log" 2>&1 || true
run_test logs limits-logs.test.mjs
echo 'BENCH PASS'
