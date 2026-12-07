#!/bin/sh
# Strict local verification of the collector's registration snapshot before
# any SQL runs (design §4.3): exact file set, regular files only, unique
# checksum entries for exactly the snapshot files, then sha256sum -c, plus a
# non-zero client map carrying the exact header. An absent source or a failed
# discovery must never be read as an empty map. Exit 0 means verified.
set -eu
dir=${REGISTRATION_DIR:-/registration}
cd "$dir"
expected='SHA256SUMS client-map.csv source-snapshot.json'
actual=$(ls -A | LC_ALL=C sort | paste -sd' ' -)
[ "$actual" = "$expected" ] || exit 1
[ "$(find . -mindepth 1 -maxdepth 1 ! -type f | wc -l)" -eq 0 ] || exit 1
awk 'NF != 2 || $1 !~ /^[a-f0-9]+$/ || length($1) != 64 || ($2 != "client-map.csv" && $2 != "source-snapshot.json") {exit 1} {seen[$2]++} END {if (NR != 2 || seen["client-map.csv"] != 1 || seen["source-snapshot.json"] != 1) exit 1}' SHA256SUMS || exit 1
sha256sum -c SHA256SUMS >/dev/null 2>&1 || exit 1
# The checksummed snapshot must be self-consistent: its row count agrees with
# the client map it carries (header excluded).
rows=$(awk 'END {print NR - 1}' client-map.csv)
snap_rows=$(sed -n 's/.*"client_map_rows":\([0-9][0-9]*\).*/\1/p' source-snapshot.json)
[ "$rows" = "$snap_rows" ] || exit 1
[ -s client-map.csv ] || exit 1
IFS= read -r header < client-map.csv || exit 1
[ "$header" = 'prod_client_id,preprod_client_id' ] || exit 1
