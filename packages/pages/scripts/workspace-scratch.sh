#!/bin/sh
# Materialize a scratch copy of a read-only source tree and run a command in it
# (REVIEW-m1c-r3 N4). The workspace gate has to install dependencies, and an
# install is a write, so the gate never addresses the mounted repository: the
# sources are copied into a scratch directory, the copy is the working tree, and
# only the copy is removed afterwards. A host `node_modules` — present or absent
# — is neither created nor deleted by a gate run.
#
# The cleanup trap is installed before the copy exists, so an interrupted gate
# cannot leave a half-populated tree behind (the same ordering defect N6
# reported for the sibling-link gates). Any doubt fails closed.
set -eu

src=${1:-}
scratch=${2:-}
if [ -z "$src" ] || [ -z "$scratch" ] || [ "$#" -lt 3 ]; then
  echo "usage: workspace-scratch.sh <source-dir> <scratch-dir> <command> [args...]" >&2
  exit 2
fi
shift 2

for path in "$src" "$scratch"; do
  case "$path" in
    /?*) ;;
    *)
      echo "refusing: '$path' is not an absolute path" >&2
      exit 1
      ;;
  esac
done
[ -d "$src" ] || {
  echo "refusing: source '$src' is not a directory" >&2
  exit 1
}
case "$scratch" in
  "$src"|"$src"/*)
    echo "refusing: scratch '$scratch' would be written inside the source tree '$src'" >&2
    exit 1
    ;;
esac

rm -rf "$scratch"
mkdir -p "$scratch"
trap 'rm -rf "$scratch"' EXIT

# `node_modules` and `.git` are host state, never part of a gate: the archive
# skips them so a populated host tree does not pay for the copy, and the sweep
# below removes whatever the local tar could not exclude — a stale nested
# install must not be able to shadow the topology this gate proves.
archive="$scratch/.workspace-copy.tar"
tar cf "$archive" --exclude=node_modules --exclude=*/node_modules --exclude=.git --exclude=*/.git \
  -C "$src" . && tar xf "$archive" -C "$scratch"
rm -f "$archive"
find "$scratch" \( -name node_modules -o -name .git \) -prune -exec rm -rf {} +

cd "$scratch"
"$@"
