#!/usr/bin/env bash
# The full test of private files: real Pages behind its two sockets, the host relay (8081), nginx (8082), MinIO and PostgreSQL.
# Started by `make -f packages/pages/Makefile test-pages-nginx ENV=test-...`, which checks ENV and gives the pinned images.
set -euo pipefail
ROOT=$(cd "$(dirname "$0")/../../../.." && pwd); NGINX="$ROOT/packages/artifacts/nginx"
pinned() { sed -nE "s/^$1='([^']+@sha256:[0-9a-f]{64})'$/\1/p" "$NGINX/bench/run.sh"; }
WEB=$(pinned WEB); MINIO=$(pinned MINIO)
[ -n "$WEB" ] && [ -n "$MINIO" ] || { echo 'No pinned nginx or MinIO image in the bench' >&2; exit 1; }
P="$PROJECT"; STATE=$(mktemp -d); done=

clean() {
  [ -n "$done" ] || for c in pg minio store nginx; do echo "--- last lines of $c"; docker logs --tail 30 "$P-$c" 2>&1 | cut -c1-300; done
  docker rm -f -v "$P-suite" "$P-nginx" "$P-pg" "$P-store" "$P-minio" >/dev/null 2>&1
  docker network rm "$P" >/dev/null 2>&1
  docker run --rm --user 0 -v "$STATE:/state" "$NODE_IMAGE" sh -c 'rm -rf /state/*'; rm -rf "$STATE"
}
trap 'set +e; clean' EXIT; trap 'exit 130' INT TERM

mkdir "$STATE/sock" "$STATE/certs" "$STATE/etc"
cp "$NGINX/nginx.conf" "$NGINX/private-files.conf" "$STATE/etc/"
# The installation of the bench; only the port of the store differs, because Pages signs the host name without a port.
sed 's/server minio:9000 resolve/server minio:443 resolve/' "$NGINX/bench/installation.conf" >"$STATE/etc/installation.conf"
grep -q 'server minio:443 resolve' "$STATE/etc/installation.conf"
chmod -R a+rwX "$STATE"; docker network create "$P" >/dev/null
VISITOR=(--user 1000:1000 -v "$STATE:/state")
docker run --rm "${VISITOR[@]}" -v "$NGINX:/pkg:ro" "$NODE_IMAGE" node /pkg/bench/certs.mjs /state/certs

docker run -d --name "$P-minio" --network "$P" --network-alias plainminio "${VISITOR[@]}" \
  -e MINIO_ROOT_USER=minioadmin -e MINIO_ROOT_PASSWORD=minioadmin "$MINIO" server /state/minio --address :9000 >/dev/null
docker run -d --name "$P-store" --network "$P" --network-alias minio "${VISITOR[@]}" --sysctl net.ipv4.ip_unprivileged_port_start=0 \
  -v "$NGINX:/pkg:ro" -e MODE=front -e PORT=443 "$NODE_IMAGE" node /pkg/bench/store.mjs >/dev/null
# As in the pod and in the bench: user 1000, no capability, read-only root, 256 MiB, the socket directory read-only.
docker run -d --name "$P-nginx" --network "$P" --user 1000:1000 --cap-drop ALL --security-opt no-new-privileges --read-only \
  --tmpfs /tmp:size=16m --memory 256m --memory-swap 256m --ulimit nofile=1024:4096 -v "$STATE/etc:/etc/nginx:ro" \
  -v "$STATE/sock:/run/instance/slots/site:ro" -v "$STATE/certs/ca.crt:/bench-ca/ca.crt:ro" "$WEB" >/dev/null
address() { docker inspect -f '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' "$P-$1"; }
# The suite shares the network of PostgreSQL, and the names are written down: Docker DNS stalled on a loaded host (test-pages-db).
docker run -d --name "$P-pg" --network "$P" --add-host "minio:$(address store)" --add-host "nginx:$(address nginx)" \
  --tmpfs /var/lib/postgresql/data --memory 2g --memory-swap 2g \
  -e POSTGRES_USER=pages -e POSTGRES_PASSWORD=pages -e POSTGRES_DB=pages "$PG_IMAGE" >/dev/null
ready=
for _ in $(seq 60); do
  if docker exec -e PGPASSWORD=pages "$P-pg" psql -h 127.0.0.1 -U pages -d pages -tAc 'SELECT 1' >/dev/null 2>&1; then ready=1; break; fi; sleep 2
done
[ -n "$ready" ] || { echo 'PostgreSQL never became ready. This is not a test result: run the target again.' >&2; exit 1; }

TARBALL=()
[ -z "${ARTIFACTS_TGZ:-}" ] || TARBALL=(-v "$(realpath "$ARTIFACTS_TGZ"):/artifacts.tgz:ro")
docker run --name "$P-suite" --network "container:$P-pg" "${VISITOR[@]}" "${TARBALL[@]}" --memory 6g --memory-swap 6g \
  -e HOME=/tmp -e npm_config_cache=/tmp/npm-cache -e DATABASE_URL=postgres://pages:pages@127.0.0.1:5432/pages \
  -v "$ROOT/packages/pages:/work:ro" -v "$ROOT/packages/site-header:/site-header:ro" -v "$ROOT/apps/instance:/instance:ro" \
  "$NODE_IMAGE" sh -euc 'mkdir -p /tmp/ws/packages /tmp/ws/apps; cp -a /work /tmp/ws/packages/pages; cp -a /site-header /tmp/ws/packages/site-header
    cp -a /instance /tmp/ws/apps/instance; cd /tmp/ws/packages/pages; rm -rf dist; npm ci --no-audit --no-fund
    [ ! -f /artifacts.tgz ] || npm install --no-save --no-audit --no-fund /artifacts.tgz
    npm run build; export NODE_EXTRA_CA_CERTS=/state/certs/ca.crt
    exec node --disable-warning=ExperimentalWarning --test-reporter=spec --test tests/nginx/full.test.mjs' &
suite=$!
# The last test asks for nginx to be stopped, then goes on without it.
while kill -0 "$suite" 2>/dev/null; do
  if [ -e "$STATE/stop-nginx" ]; then docker stop -t 40 "$P-nginx" >/dev/null; touch "$STATE/nginx-stopped"; break; fi
  sleep 0.5
done
wait "$suite"; done=1
