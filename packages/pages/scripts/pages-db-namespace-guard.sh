#!/bin/sh
# Validate and remove only the standalone disposable Pages database stack.
set -eu

project=${1:-}
env_name=${2:-}
docker_bin=${DOCKER:-docker}

if [ -z "$project" ] || [ -z "$env_name" ]; then
  echo "usage: pages-db-namespace-guard.sh <compose-project> <env>" >&2
  exit 2
fi

case "$env_name" in
  *[!a-z0-9_-]*|'')
    echo "refusing destructive cleanup: ENV '$env_name' is not a lowercase test-environment name" >&2
    exit 1
    ;;
  test-[a-z0-9]*)
    ;;
  *)
    echo "refusing destructive cleanup: ENV '$env_name' is not a disposable test-* environment" >&2
    exit 1
    ;;
esac

expected="$env_name-pages-db"
if [ "$project" != "$expected" ]; then
  echo "refusing destructive cleanup: compose project '$project' is not the disposable namespace '$expected'" >&2
  exit 1
fi

refuse() {
  echo "refusing destructive cleanup: $*" >&2
  exit 1
}

model=$("$docker_bin" compose -p "$project" -f docker-compose.pages-test.yml config --format json)
volume="${project}_pg_data"
network="${project}_default"
container="$project-postgres-1"
printf '%s\n' "$model" | node -e '
  const [project, volume, network] = process.argv.slice(1);
  const model = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
  const postgres = model.services?.postgres;
  const data = model.volumes?.pg_data;
  const defaultNetwork = model.networks?.default;
  const [mount] = postgres?.volumes ?? [];
  const only = (collection, key) => Object.keys(collection ?? {}).join() === key;
  if (model.name !== project || !only(model.services, "postgres") || postgres.container_name
      || !only(model.volumes, "pg_data") || data.name !== volume || data.external
      || data.driver_opts || (data.driver && data.driver !== "local")
      || postgres.volumes?.length !== 1 || mount.type !== "volume" || mount.source !== "pg_data"
      || mount.target !== "/var/lib/postgresql/data" || postgres.volumes_from
      || !only(model.networks, "default") || defaultNetwork.name !== network || defaultNetwork.external) {
    process.exitCode = 1;
  }
' "$project" "$volume" "$network" || refuse 'unexpected effective Compose configuration'

label="label=com.docker.compose.project=$project"
volumes=$("$docker_bin" volume ls --filter "$label" --format '{{.Name}}') || refuse "cannot enumerate the volumes of '$project'"
for name in $volumes; do
  [ "$name" = "$volume" ] || refuse "volume '$name' is outside the '$project' namespace cleanup target"
done

containers=$("$docker_bin" container ls --all --filter "$label" --format '{{.Names}}')
[ -z "$containers" ] || [ "$containers" = "$container" ] || refuse "unexpected containers in '$project'"
networks=$("$docker_bin" network ls --filter "$label" --format '{{.Name}}')
[ -z "$networks" ] || [ "$networks" = "$network" ] || refuse "unexpected networks in '$project'"

# Look up the resolved name regardless of labels. Compose can target a named
# volume even when the project did not create it.
existing=$("$docker_bin" volume ls --filter "name=^${volume}$" --format '{{.Name}}')
if [ -n "$existing" ]; then
  [ "$existing" = "$volume" ] || refuse "unexpected volume lookup result for '$volume'"
  owner=$("$docker_bin" volume inspect --format '{{index .Labels "com.docker.compose.project"}}/{{index .Labels "com.docker.compose.volume"}}' "$volume")
  [ "$owner" = "$project/pg_data" ] || refuse "volume '$volume' is not owned by '$project'"
  holders=$("$docker_bin" container ls --all --filter "volume=$volume" --format '{{.Names}}')
  [ -z "$holders" ] || [ "$holders" = "$containers" ] || refuse "volume '$volume' is used by another container"
fi

echo "disposable namespace '$project' verified for ENV '$env_name'"
# Use the validated model and remove only the verified named volume. Compose
# down without -v leaves any other named or anonymous volumes alone.
printf '%s\n' "$model" | "$docker_bin" compose -p "$project" -f - down
if [ -n "$existing" ]; then
  echo "  volume to delete: $volume"
  "$docker_bin" volume rm "$volume"
fi
