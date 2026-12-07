#!/bin/sh
set -eu
: "${JOB_NAME:?export run id missing}"
psql -XAtq -v ON_ERROR_STOP=1 -f /sql/export-prod.sql > /work/.export.log 2>&1 || { echo 'protocol export failed'; exit 1; }
echo 'protocol leg done: consents.csv clients.csv (CM leg runs next as the api runner)'
# Atomic publish: the run id is the export Job name. The run files go to
# idp-identity/runs/<run_id>/ and this pointer is uploaded last, so the
# importer only ever addresses one completed export run.
printf '%s' "$JOB_NAME" > /work/LATEST
