#!/bin/sh
# Resolve the atomic relay pointer: /work/in/LATEST (fetched by fetch-pointer)
# names the one completed export run to import. A missing or malformed pointer
# fails closed before any relay file is fetched; the importer never reads a
# partially uploaded prefix and never reads the old latest/ path again.
set -eu
: "${S3_BUCKET:?relay bucket missing}"
[ -f /work/in/LATEST ] || { echo 'run pointer missing' >&2; exit 1; }
run_id=$(cat /work/in/LATEST)
case "$run_id" in
  ''|.|..|*[!A-Za-z0-9._-]*) echo 'run pointer invalid' >&2; exit 1 ;;
esac
printf 'cp s3://%s/idp-identity/runs/%s/* /work/in/\n' "$S3_BUCKET" "$run_id" > /work/fetch.s5cmd
