#!/bin/sh
# Build the s5cmd command file for the run upload: the six run files land
# under idp-identity/runs/<run_id>/ first, and the LATEST pointer is uploaded
# last by upload-pointer, so the importer only ever addresses one completed
# export run. A missing run file fails closed before anything is queued.
set -eu
: "${S3_BUCKET:?relay bucket missing}"
: "${JOB_NAME:?export run id missing}"
case "$S3_BUCKET" in
  ''|*[!A-Za-z0-9._-]*) echo 'relay bucket invalid' >&2; exit 1 ;;
esac
case "$JOB_NAME" in
  ''|.|..|*[!A-Za-z0-9._-]*) echo 'export run id invalid' >&2; exit 1 ;;
esac
for file in identity-replica-batch.json replica-users.csv consents.csv clients.csv snapshot.csv SHA256SUMS; do
  [ -f "/work/$file" ] || { echo "run file missing: $file" >&2; exit 1; }
done
{
  for file in identity-replica-batch.json replica-users.csv consents.csv clients.csv snapshot.csv SHA256SUMS; do
    printf 'cp /work/%s s3://%s/idp-identity/runs/%s/%s\n' "$file" "$S3_BUCKET" "$JOB_NAME" "$file"
  done
} > /work/upload.s5cmd
# s5cmd v2.2.2 `run` exits 0 on an unknown command line, so fail closed unless
# the command file holds exactly the six expected `cp` lines.
[ "$(wc -l < /work/upload.s5cmd)" -eq 6 ] || { echo 'upload list invalid' >&2; exit 1; }
for file in identity-replica-batch.json replica-users.csv consents.csv clients.csv snapshot.csv SHA256SUMS; do
  grep -Fxq "cp /work/$file s3://$S3_BUCKET/idp-identity/runs/$JOB_NAME/$file" /work/upload.s5cmd || { echo 'upload list invalid' >&2; exit 1; }
done
