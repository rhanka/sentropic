#!/bin/sh
set -eu
fail() {
  printf '{"outcome":"failed","code":"%s"%s}\n' "$1" "${2:-}" > /dev/termination-log
  printf '%s\n' "$1" >&2
  exit 1
}
sql_failure() {
  # Phase 2 runs psql with VERBOSITY=verbose, so every error line reads
  #   psql:<file>:<line>: ERROR:  <SQLSTATE>: <message>
  # (the psql:<file>:<line>: prefix comes from -f, not from verbosity). The
  # optional five-character group keeps each classification matching whether
  # or not a SQLSTATE sits between the severity and the message.
  classify() { printf 'ERROR:  ([0-9A-Z][0-9A-Z][0-9A-Z][0-9A-Z][0-9A-Z]: )?%s' "$1"; }
  code=sql_error
  if grep -Eq "$(classify 'export row count does not match manifest')" /work/import-error.log; then code=manifest_mismatch
  elif grep -Eq "$(classify 'empty identity replica export')" /work/import-error.log; then code=empty_export
  elif grep -Eq "$(classify 'consent client map target missing')" /work/import-error.log; then code=consent_client_missing
  elif grep -Eq "$(classify 'consent post-condition failed')" /work/import-error.log; then code=consent_postcondition_failed
  elif grep -Eq "$(classify 'client source missing')" /work/import-error.log; then code=client_source_missing
  elif grep -Eq "$(classify 'client policy invalid')" /work/import-error.log; then code=client_policy_invalid
  elif grep -Eq "$(classify 'client post-condition failed')" /work/import-error.log; then code=client_postcondition_failed
  elif grep -Eq "$(classify 'post: DV5 invariant changed \(oauth_clients / signing keys\)')" /work/import-error.log; then code=dv5_invariant_changed
  elif grep -Eq "$(classify 'canceling statement due to lock timeout')" /work/import-error.log; then code=lock_timeout
  fi
  # SQLSTATE of the first error, exactly five [0-9A-Z] characters; empty when
  # the log carries none.
  sqlstate=$(sed -n 's/^.*ERROR:  \([0-9A-Z][0-9A-Z][0-9A-Z][0-9A-Z][0-9A-Z]\): .*/\1/p' /work/import-error.log | head -1)
  # Locator: the FIRST psql-located ERROR line only (psql -f prefixes script
  # errors with psql:<file>:<line>). The emptyDir holding import-error.log
  # dies with the pod, so that single line is republished to stderr and the
  # termination JSON as file basename, line number and the line's own
  # SQLSTATE and message. DETAIL, HINT, CONTEXT, LINE and QUERY lines are
  # NEVER republished, to either surface: they can carry row values.
  locator_line=$(grep -E '^psql:[^:]+:[0-9]+: ERROR:' /work/import-error.log | head -1)
  extra=
  if [ "$code" = sql_error ] && [ -n "$sqlstate" ]; then
    printf 'sql_error sqlstate=%s\n' "$sqlstate" >&2
    extra=",\"sqlstate\":\"$sqlstate\""
  fi
  if [ -n "$locator_line" ]; then
    printf 'sql_error_locator %s\n' "$(printf '%s' "$locator_line" | head -c 300)" >&2
    loc_path=${locator_line#psql:}
    loc_file=${loc_path%%:*}
    loc_file=${loc_file##*/}
    loc_rest=${loc_path#*:}
    loc_num=${loc_rest%%:*}
    loc_msg=${loc_rest#*: ERROR:  }
    # JSON-escape the locator and cap it at 200 bytes: when the cap splits a
    # \" or \\ escape the trailing backslash dangles, so drop it and keep
    # the termination JSON parseable.
    locator=$(printf '%s:%s %s' "$loc_file" "$loc_num" "$loc_msg" \
      | sed -e 's/\\/\\\\/g' -e 's/"/\\"/g')
    if [ "$(printf '%s' "$locator" | head -c 201)" != "$locator" ]; then
      locator=$(printf '%s' "$locator" | head -c 200)
      case $locator in
        *\\) locator=${locator%\\} ;;
      esac
    fi
    extra="$extra,\"locator\":\"$locator\""
  fi
  fail "$code" "$extra"
}
sync_outcome() {
  # Phase 1 ran in the api runner initContainer (non-zero exit on a failed
  # outcome, so the Job fails there first; this gate is defense in depth).
  [ -f /work/cm-result.json ] || fail invalid_audit
  outcome=$(sed -n 's/.*"outcome":"\([a-z_]*\)".*/\1/p' /work/cm-result.json | head -1)
  case "$outcome" in
    committed|rolled_back) ;;
    failed)
      code=$(sed -n 's/.*"code":"\([a-z_]*\)".*/\1/p' /work/cm-result.json | head -1)
      case "$code" in
        identity_sync_conflict) fail identity_sync_conflict ",\"conflict_subject_ids\":[$(sed -n 's/.*"conflict_subject_ids":\[//;T;s/\].*//p' /work/cm-result.json)]" ;;
        identity_sync_invalid) fail identity_sync_invalid ;;
        *) fail sql_error ;;
      esac ;;
    *) fail invalid_audit ;;
  esac
}
case "${DRY_RUN:-}" in 0|1) ;; *) fail invalid_dry_run ;; esac
case "${MAX_SNAPSHOT_AGE_S:-}" in ''|*[!0-9]*) fail invalid_age_limit ;; esac
# The relay has five files: the CM batch, the replica user list, the protocol
# CSVs and the snapshot; client/host policies come from the ConfigMap.
awk 'NF != 2 || $1 !~ /^[a-f0-9]+$/ || length($1) != 64 || ($2 != "identity-replica-batch.json" && $2 != "replica-users.csv" && $2 != "consents.csv" && $2 != "clients.csv" && $2 != "snapshot.csv") {exit 1} {seen[$2]++} END {if (NR != 5 || seen["identity-replica-batch.json"] != 1 || seen["replica-users.csv"] != 1 || seen["consents.csv"] != 1 || seen["clients.csv"] != 1 || seen["snapshot.csv"] != 1) exit 1}' SHA256SUMS 2>/work/manifest-error.log || fail invalid_manifest
sha256sum -c SHA256SUMS > /work/check.log 2>&1 || fail integrity_failed
# The registration snapshot is a second, independent integrity domain: exact
# file set, regular files, checksums and a non-zero header-bearing client map,
# verified before any SQL runs. A missing source never reads as an empty map.
sh /sql/registration-verify.sh || fail registration_integrity_failed
IFS=, read -r snap_ts na nw nc nclients < snapshot.csv || [ -n "$nclients" ] || fail invalid_counts
cr=$(printf '\r')
snap_ts=${snap_ts%"$cr"}; na=${na%"$cr"}; nw=${nw%"$cr"}; nc=${nc%"$cr"}; nclients=${nclients%"$cr"}
case "$na" in ''|*[!0-9]*) fail invalid_counts ;; esac
case "$nw" in ''|*[!0-9]*) fail invalid_counts ;; esac
case "$nc" in ''|*[!0-9]*) fail invalid_counts ;; esac
case "$nclients" in ''|*[!0-9]*) fail invalid_counts ;; esac
# The runner writes exportedAt with Date.toISOString (ISO-8601 UTC, always Z).
# BusyBox date -d rejects the T form, so validate strictly then normalize to
# the space form BusyBox accepts. No legacy fallback: anything else (space
# form, numeric offset) fails invalid_timestamp.
case "$snap_ts" in
  [0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9]Z)
    snap_date=${snap_ts%%T*}; snap_rest=${snap_ts#*T}; snap_time=${snap_rest%Z}
    snap_norm="$snap_date $snap_time" ;;
  [0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9].[0-9][0-9][0-9]Z)
    snap_notrail=${snap_ts%Z}; snap_notrail=${snap_notrail%%.*}
    snap_date=${snap_notrail%%T*}; snap_notrail_rest=${snap_notrail#*T}
    snap_norm="$snap_date $snap_notrail_rest" ;;
  *) fail invalid_timestamp ;;
esac
snapshot_epoch=$(date -u -d "$snap_norm" +%s 2>/work/date.log) || fail invalid_timestamp
# BusyBox date -d normalizes overflowing calendar values (2023-02-29,
# 2026-02-30, second 60) with exit 0 instead of rejecting them: require the
# epoch to round-trip to the normalized input, else fail invalid_timestamp.
[ "$(date -u -d "@$snapshot_epoch" +'%Y-%m-%d %H:%M:%S' 2>/dev/null)" = "$snap_norm" ] || fail invalid_timestamp
age=$(( $(date -u +%s) - snapshot_epoch ))
[ "$age" -ge 0 ] && [ "$age" -le "$MAX_SNAPSHOT_AGE_S" ] || fail stale_snapshot
# SQL errors can contain row values: never forward raw stderr or unfiltered rows.
. /sql/workload-credential.sh
prepare_workload_credential || fail workload_credential_invalid
# Phase 1 ran in the api runner initContainer (same guards, --dry-run from
# DRY_RUN). Its audit lines feed the merged termination JSON below; a failed
# batch stops here with the runner's code (conflict ids included).
grep '^{' /work/cm-sync.log | tail -1 > /work/cm-result.json || fail invalid_audit
sync_outcome
# Phase 2: app protocol convergence (psql, same transaction discipline as before).
# VERBOSITY=verbose makes psql prefix each error with its SQLSTATE
# (ERROR:  <SQLSTATE>: <message>) so sql_failure can report the code without
# ever forwarding the message text.
psql -XAtq -v ON_ERROR_STOP=1 -v VERBOSITY=verbose -v dry_run="$DRY_RUN" \
  -v expected_accounts="$na" -v expected_consents="$nc" -v expected_clients="$nclients" \
  -v allowed_clients="${ALLOWED_CLIENTS:-}" \
  > /work/audit.log 2>/work/import-error.log \
  -f /sql/import-preprod.sql || sql_failure
# Registration audit counts come from the verified snapshot (counts only).
{ printf 'registration_sources|'; sed -n 's/.*"registration_sources":\([0-9][0-9]*\).*/\1/p' /registration/source-snapshot.json
  printf 'client_map_rows|'; sed -n 's/.*"client_map_rows":\([0-9][0-9]*\).*/\1/p' /registration/source-snapshot.json; } >> /work/audit.log
awk -F '|' '
  /^(synced_accounts|synced_credentials|synced_consents|synced_replica_users|consents_upserted|consents_removed|clients_upserted|clients_removed|clients_skipped_confidential|services_upserted|services_skipped_missing|registration_sources|client_map_rows)\|[0-9]+$/ {counts[$1]=$2; next}
  $0 == "COMMITTED" {outcome="committed"}
  $0 == "DRY RUN: rolled back" {outcome="rolled_back"}
  END {
    split("synced_accounts synced_credentials synced_consents synced_replica_users consents_upserted consents_removed clients_upserted clients_removed clients_skipped_confidential services_upserted services_skipped_missing registration_sources client_map_rows", keys, " ")
    if (outcome == "") exit 1
    printf "{\"outcome\":\"%s\"", outcome
    for (i=1; i<=13; i++) {if (!(keys[i] in counts)) exit 1; printf ",\"%s\":%d", keys[i], counts[keys[i]]}
    print "}"
  }
' /work/cm-sync.log /work/audit.log > /work/audit.json || fail invalid_audit
cat /work/audit.json > /dev/termination-log
cat /work/audit.json
