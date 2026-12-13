#!/bin/sh
# Materialize a scratch copy of a read-only source tree and run a command in it
# (REVIEW-m1c-r3 N4). The workspace gate has to install dependencies, and an
# install is a write, so the gate never addresses the mounted repository: the
# sources are copied into a scratch directory, the copy is the working tree, and
# only the copy is removed afterwards. A host `node_modules` — present or absent
# — is neither created nor deleted by a gate run.
#
set -eu

src=${1:-}
parent=${2:-}
if [ -z "$src" ] || [ -z "$parent" ] || [ "$#" -lt 3 ]; then
  echo "usage: workspace-scratch.sh <source-dir> <scratch-parent> <command> [args...]" >&2
  exit 2
fi
shift 2

for path in "$src" "$parent"; do
  case "$path" in
    /?*) ;;
    *)
      echo "refusing: '$path' is not an absolute path" >&2
      exit 1
      ;;
  esac
  [ -d "$path" ] || {
    echo "refusing: '$path' is not a directory" >&2
    exit 1
  }
done
src=$(cd "$src" && pwd -P)
parent=$(cd "$parent" && pwd -P)
case "$parent/" in
  "${src%/}/"*)
    echo "refusing: scratch would be written inside the source tree '$src'" >&2
    exit 1
    ;;
esac

scratch=$(mktemp -d "$parent/pages-workspace.XXXXXX")
trap 'rm -rf "$scratch"' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
workspace="$scratch/workspace"
mkdir "$workspace"

# `node_modules` and `.git` are host state, never part of a gate: the archive
# skips them so a populated host tree does not pay for the copy, and the sweep
# below removes whatever the local tar could not exclude — a stale nested
# install must not be able to shadow the topology this gate proves.
archive="$scratch/.workspace-copy.tar"
tar cf "$archive" --exclude=node_modules --exclude='*/node_modules' --exclude=.git --exclude='*/.git' -C "$src" .
tar xf "$archive" -C "$workspace"
rm -f "$archive"
find "$workspace" \( -name node_modules -o -name .git \) -prune -exec rm -rf {} +

cd "$workspace"
"$@"
