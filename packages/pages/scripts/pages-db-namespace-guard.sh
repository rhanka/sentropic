#!/bin/sh
# Pre-condition for the only destructive Compose step in the Pages gates
# (REVIEW-m1c-r3 N3). `compose down -v` deletes the volumes of whichever
# project it addresses, so the address must be a DISPOSABLE namespace:
#
#   1. the environment is a test environment (`test-*`), never empty/dev/other;
#   2. the project is derived from that environment (`<env>-pages-db`), so the
#      shared project of the same environment — the one a developer or a lane
#      actually runs — is never the target;
#   3. every volume Compose reports for that project carries its prefix, so the
#      deletion set is confined to the namespace this gate created.
#
# Any doubt fails closed: without a verifiable namespace nothing is deleted.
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

volumes=$("$docker_bin" volume ls --filter "label=com.docker.compose.project=$project" --format '{{.Name}}') || {
  echo "refusing destructive cleanup: cannot enumerate the volumes of '$project'" >&2
  exit 1
}

for volume in $volumes; do
  case "$volume" in
    "$project"_*)
      ;;
    *)
      echo "refusing destructive cleanup: volume '$volume' is outside the '$project' namespace" >&2
      exit 1
      ;;
  esac
done

echo "disposable namespace '$project' verified for ENV '$env_name'"
if [ -n "$volumes" ]; then
  echo "$volumes" | sed 's/^/  volume to delete: /'
fi
