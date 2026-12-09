#!/bin/sh
# Two-phase sync acceptance (a4-cm-gaps-r2 §9.2): the CM identity itself is
# converged by the replica-sync runner (covered by its own dry-run selftest);
# this suite fabricates the runner relay outputs and runs the SQL protocol leg
# for real. Runs only inside the one-off postgres image, with no network.
set -eu
stage=bootstrap
trap 'code=$?; su postgres -c '\''pg_ctl -D "$PGDATA" -m immediate stop'\'' >/dev/null 2>&1 || :; [ "$code" -eq 0 ] || echo "FAIL: $stage (details withheld; IDs/counts only)"; exit "$code"' EXIT
export PGDATA=/tmp/idp-sync-pg PGHOST=/tmp PGUSER=postgres
mkdir -p "$PGDATA" /tmp/relay
chown postgres:postgres "$PGDATA"
su postgres -c 'initdb -D "$PGDATA" --auth=trust' >/tmp/init.log 2>&1
printf "listen_addresses = ''\n" >> "$PGDATA/postgresql.conf"
su postgres -c 'pg_ctl -D "$PGDATA" -l /tmp/postgres.log -o "-k /tmp" -w start' >/tmp/start.log 2>&1
sql() { (
  for arg do
    if [ "$arg" = "$import" ]; then
      . /workspace/deploy/k8s/overlays/preprod/idp-identity-sync/workload-credential.sh
      prepare_workload_credential || { echo workload_credential_invalid >&2; exit 1; }
    fi
  done
  unset IMMO_MCP_WORKLOAD_CLIENT_SECRET
  psql -XAtq -v ON_ERROR_STOP=1 "$@"
) > /tmp/sql.log 2>&1; }
assert_sql() { sql -d preprod -c "$1"; }
reject() {
  stage=$1; expected=$2; shift 2
  if sql "$@"; then echo "FAIL: $stage unexpectedly succeeded"; exit 1; fi
  grep -Fq "$expected" /tmp/sql.log
  echo "PASS: $stage"
}
fixtures=/workspace/deploy/ci/idp-identity-sync/fixtures
prod=/workspace/deploy/k8s/overlays/prod/idp-identity-sync
import=/workspace/deploy/k8s/overlays/preprod/idp-identity-sync/import-preprod.sql
map=/workspace/deploy/ci/idp-identity-sync/fixtures/registration/client-map.csv
OWNER=1b9b9e15-2956-4df4-9ee1-a42273f0d096
FARID=efd67056-fb60-42e6-a386-6264c854da55
stage=migrations
createdb identity_schema
for migration in /workspace/api/drizzle/*.sql; do sql -d identity_schema -f "$migration"; done
sql -d identity_schema -f /workspace/api/drizzle/control/0013_oauth_refresh_tokens.sql
# 0022 (A1) needs the CM consent-authority tables its rekey reads, plus the user
# accounts its replaced invalidation functions read at runtime; the phase-1
# stand-ins below carry no rows, so the rekey is a proven no-op here.
sql -d identity_schema -c 'CREATE SCHEMA IF NOT EXISTS cm_identity'
sql -d identity_schema -c 'CREATE TABLE cm_identity.identity_user_accounts (user_id text PRIMARY KEY, email text, account_status text, global_role text, created_at text, updated_at text)'
sql -d identity_schema -c 'CREATE TABLE cm_identity.identity_account_profiles (user_id text PRIMARY KEY, email_verified text, display_name text, approval_due_at text, approved_at text, approved_by_user_id text, disabled_at text, disabled_reason text, legacy_account_status text)'
sql -d identity_schema -c 'CREATE TABLE cm_identity.identity_webauthn_credentials (proof_id text PRIMARY KEY, user_id text, credential_id text, public_key_cose text, counter text, revision text, rp_id text, device_name text, transports_json text, uv text, device_type text, backed_up text, created_at text, last_used_at text, revoked_at text)'
sql -d identity_schema -c 'CREATE TABLE cm_identity.cm_tenants (slug text PRIMARY KEY, status text, tenant_id text)'
sql -d identity_schema -c 'CREATE TABLE cm_identity.cm_tenant_memberships (user_id text, tenant_id text, status text)'
sql -d identity_schema -c 'CREATE TABLE cm_identity.cm_oauth_consents (consent_id text PRIMARY KEY, tenant_id text, user_id text, client_id text, granted_at text, revoked_at text)'
sql -d identity_schema -f /workspace/api/drizzle/control/0022_oauth_consent_optional_tenant.sql
createdb -T identity_schema app
createdb -T identity_schema preprod
# Phase-1 schema stand-in: the CM sync runner converges cm_identity before the
# protocol phase runs. The test double carries the replica owner ids only; the
# real table is owned by the custody schema asset, never by this suite.
sql -d preprod -c 'CREATE SCHEMA IF NOT EXISTS cm_identity'
sql -d preprod -c 'CREATE TABLE IF NOT EXISTS cm_identity.identity_user_accounts (user_id text PRIMARY KEY)'
sql -d preprod -c "INSERT INTO cm_identity.identity_user_accounts VALUES ('prod-user-8')"
stage=fixtures
sql -d app -f "$fixtures/prod.sql"
sql -d preprod -f "$fixtures/preprod.sql" -f "$fixtures/assertions.sql"
echo 'PASS: migrations and protocol fixtures loaded'
reject 'reader rejects unset password' 'RO_PASSWORD env empty/unset' -d app -f "$prod/reader-role.sql"
RO_PASSWORD='' reject 'reader rejects empty password' 'RO_PASSWORD env empty/unset' -d app -f "$prod/reader-role.sql"
sql -d app -c "DO \$\$ BEGIN IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'idp_identity_reader') THEN RAISE EXCEPTION 'empty password created role'; END IF; END \$\$;"
# Generate disposable test credentials in-container; never stored in the repository or printed.
RO_PASSWORD=$(od -An -N24 -tx1 /dev/urandom | tr -d ' \n'); export RO_PASSWORD
stage=reader-provisioning
sql -d app -f "$prod/reader-role.sql"
sql -d app -c 'GRANT SELECT (client_secret_hash) ON oauth_clients TO idp_identity_reader'
sql -d app -f "$prod/reader-role.sql"
sql -d app -c "DO \$\$ BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'idp_identity_reader' AND rolcanlogin AND NOT rolsuper AND NOT rolcreatedb AND NOT rolcreaterole AND NOT rolreplication AND NOT rolbypassrls AND rolinherit AND rolconnlimit = 2 AND rolconfig @> ARRAY['default_transaction_read_only=on','statement_timeout=60s']) THEN RAISE EXCEPTION 'reader attributes'; END IF;
  IF (SELECT count(*) FROM information_schema.column_privileges WHERE grantee = 'idp_identity_reader' AND table_name = 'users') <> 0 OR (SELECT count(*) FROM information_schema.column_privileges WHERE grantee = 'idp_identity_reader' AND table_name = 'webauthn_credentials') <> 0 THEN RAISE EXCEPTION 'legacy identity grants must be revoked'; END IF;
END \$\$;"
sql -d app -c "DO \$\$ BEGIN
  IF (SELECT count(*) FROM information_schema.column_privileges WHERE grantee = 'idp_identity_reader' AND table_name = 'oauth_clients') <> 15 OR (SELECT count(*) FROM information_schema.column_privileges WHERE grantee = 'idp_identity_reader' AND table_name = 'idp_oauth_client_secret_presence') <> 2 THEN RAISE EXCEPTION 'reader client grants'; END IF;
END \$\$;"
reject 'reader cannot read unexported client IDs' 'permission denied' -d app -U idp_identity_reader -c 'SELECT * FROM oauth_clients'
reject 'reader cannot read client secret hashes' 'permission denied' -d app -U idp_identity_reader -c 'SELECT client_secret_hash FROM oauth_clients'
sql -d app -U idp_identity_reader -c 'SELECT user_id, client_id, tenant_id, scopes, created_at, updated_at FROM oauth_consents'
sql -d app -c "DO \$\$ BEGIN IF (SELECT count(*) FROM information_schema.column_privileges WHERE grantee = 'idp_identity_reader' AND table_name = 'oauth_consents') <> 6 THEN RAISE EXCEPTION 'reader consent grants'; END IF; END \$\$;"
reject 'reader cannot write identities' 'read-only transaction' -d app -U idp_identity_reader -c "UPDATE users SET role = 'guest'"
stage=export
cd /tmp/relay
mkdir -p /sql /work
cp "$prod/export-prod.sql" /sql/export-prod.sql
export_bundle() { PGDATABASE=app PGUSER=idp_identity_reader JOB_NAME=sentropic-idp-identity-export-manual sh "$prod/export-prod.sh" > /tmp/export.log 2>&1; }
export_bundle
[ "$(head -n 1 consents.csv)" = 'user_id,client_id,tenant_id,scopes,created_at,updated_at' ]
[ "$(wc -l < consents.csv)" -eq 2 ]
[ "$(head -n 1 clients.csv)" = 'client_id,has_secret,name,redirect_uris,allowed_scopes,grant_types,response_types,token_endpoint_auth_method,dpop_bound_access_tokens,require_pkce,resource_indicators,tenant_id,require_tenant,owner_user_id,created_at,updated_at' ]
[ ! -e users.csv ] && [ ! -e webauthn.csv ] && [ ! -e snapshot.csv ]
[ "$(cat /work/LATEST)" = 'sentropic-idp-identity-export-manual' ]
! grep -Fq -e 'synthetic-prod-hash' -e 'synthetic-new-prod-hash' -e 'prod-immo' -e 'prod-confidential' -e 'synthetic-prod-workload-hash' /tmp/relay/*
echo 'PASS: protocol-only export consents=1 clients=4, no secrets, no runner files, run pointer recorded'
stage=pointer-resolve
pointer=/workspace/deploy/k8s/overlays/preprod/idp-identity-sync/resolve-pointer.sh
mkdir -p /work/in
[ "$(cat /work/LATEST)" = 'sentropic-idp-identity-export-manual' ]
cp /work/LATEST /work/in/LATEST
S3_BUCKET=bkt sh "$pointer"
[ "$(cat /work/fetch.s5cmd)" = 'cp s3://bkt/idp-identity/runs/sentropic-idp-identity-export-manual/* /work/in/' ]
echo 'PASS: valid pointer resolves to its run prefix fetch'
pointer_reject() {
  stage="pointer $1"
  if S3_BUCKET=bkt sh "$pointer" 2>/tmp/pointer.log; then echo "FAIL: $stage unexpectedly succeeded"; exit 1; fi
  echo "PASS: $stage"
}
printf '' > /work/in/LATEST
pointer_reject 'empty pointer fails'
printf '../escape\n' > /work/in/LATEST
pointer_reject 'path traversal fails'
printf 'has space\n' > /work/in/LATEST
pointer_reject 'whitespace fails'
printf '.\n' > /work/in/LATEST
pointer_reject 'dot run id fails'
printf '..\n' > /work/in/LATEST
pointer_reject 'dot-dot run id fails'
rm /work/in/LATEST
pointer_reject 'missing pointer fails with relay files present'
if env -u S3_BUCKET sh "$pointer" 2>/tmp/pointer.log; then echo 'FAIL: pointer unset bucket unexpectedly succeeded'; exit 1; fi
echo 'PASS: pointer unset bucket fails'
cp /work/LATEST /work/in/LATEST
rm -f /work/fetch.s5cmd
echo 'PASS: pointer fixtures fail closed without fetching'
stage=upload-list
for file in identity-replica-batch.json replica-users.csv consents.csv clients.csv snapshot.csv SHA256SUMS; do
  printf '%s fixture\n' "$file" > "/work/$file"
done
S3_BUCKET=bkt JOB_NAME=sentropic-idp-identity-export-manual sh "$prod/build-upload-run.sh"
[ "$(cat /work/upload.s5cmd)" = "$(for file in identity-replica-batch.json replica-users.csv consents.csv clients.csv snapshot.csv SHA256SUMS; do printf 'cp /work/%s s3://bkt/idp-identity/runs/sentropic-idp-identity-export-manual/%s\n' "$file" "$file"; done)" ]
echo 'PASS: complete run queues one cp per file'
rm /work/identity-replica-batch.json
if S3_BUCKET=bkt JOB_NAME=sentropic-idp-identity-export-manual sh "$prod/build-upload-run.sh" 2>/tmp/upload-list.log; then echo 'FAIL: upload list with a missing file unexpectedly succeeded'; exit 1; fi
grep -Fq 'run file missing: identity-replica-batch.json' /tmp/upload-list.log
echo 'PASS: upload list fails closed on a missing run file'
for file in identity-replica-batch.json replica-users.csv consents.csv clients.csv snapshot.csv SHA256SUMS; do
  printf '%s fixture\n' "$file" > "/work/$file"
done
upload_list_reject() {
  stage="upload list $1"
  if S3_BUCKET="$2" JOB_NAME="$3" sh "$prod/build-upload-run.sh" 2>/tmp/upload-list.log; then echo "FAIL: $stage unexpectedly succeeded"; exit 1; fi
  grep -Fq "$4" /tmp/upload-list.log
  echo "PASS: $stage"
}
upload_list_reject 'newline bucket fails' "$(printf 'bad\nbucket')" sentropic-idp-identity-export-manual 'relay bucket invalid'
upload_list_reject 'space bucket fails' 'bad bucket' sentropic-idp-identity-export-manual 'relay bucket invalid'
upload_list_reject 'slash run id fails' bkt 'bad/job' 'export run id invalid'
upload_list_reject 'dot-dot run id fails' bkt '..' 'export run id invalid'
rm -f /work/identity-replica-batch.json /work/replica-users.csv /work/consents.csv /work/clients.csv /work/snapshot.csv /work/SHA256SUMS /work/upload.s5cmd
mkdir -p /sql
for policy in workload-credential.sh registration-verify.sh host-map.csv client-policy.sql sync-clients.sql client-postcondition.sql service-policy.sql register-workload.sql sync-services.sql; do
  cp "/workspace/deploy/k8s/overlays/preprod/idp-identity-sync/$policy" "/sql/$policy"
done
# Registration snapshot fabrication: the importer consumes the collector output
# mounted at /registration (synthetic fixture rows only).
regen_registration() {
  rows=$(($(wc -l < /registration/client-map.csv) - 1))
  sum=$(sha256sum /registration/client-map.csv); sum=${sum%% *}
  printf '{"registration_sources":1,"client_map_rows":%s,"sources":[{"name":"idp-registration-fixture-owner-a","owner":"fixture-owner-a","resourceVersion":"11","rows":%s,"sha256":"%s"}]}\n' "$rows" "$rows" "$sum" > /registration/source-snapshot.json
  (cd /registration && sha256sum client-map.csv source-snapshot.json > SHA256SUMS)
}
refresh_registration() {
  mkdir -p /registration
  cp "$map" /registration/client-map.csv
  regen_registration
}
# Runner relay fabrication (runner-unit-tested; the shell contract is real):
# five files, SHA256SUMS, and the phase-1 stdout log the wrapper consumes.
refresh_relay() {
  refresh_registration
  export_bundle
  { echo id; echo "$OWNER"; echo "$FARID"; for n in 3 4 5 6 7 8; do echo "prod-user-$n"; done; } > replica-users.csv
  consents=$(($(wc -l < consents.csv) - 1)); clients=$(($(wc -l < clients.csv) - 1))
  snap_ts=$(date -u +%Y-%m-%dT%H:%M:%S.000Z)
  printf '%s,8,18,%s,%s\n' "$snap_ts" "$consents" "$clients" > snapshot.csv
  printf '{}\n' > identity-replica-batch.json
  sha256sum identity-replica-batch.json replica-users.csv consents.csv clients.csv snapshot.csv > SHA256SUMS
  { echo 'synced_accounts|8'; echo 'synced_credentials|18'; echo "synced_consents|$consents"; echo 'DRY RUN: rolled back'; printf '{"outcome":"rolled_back","counts":{"synced_accounts":8,"synced_credentials":18,"synced_consents":%s}}\n' "$consents"; } > /work/cm-sync.log
  IFS=, read -r snap_ts accounts credentials consents clients < snapshot.csv
}
sync() { sql -d preprod -v expected_accounts="$accounts" -v expected_consents="$consents" -v expected_clients="$clients" -v allowed_clients="${SQL_CLIENTS-immo-mcp}" "$@" -f "$import"; }
unchanged() { assert_sql 'SELECT test_assert(test_state() = (SELECT state FROM test_before), '\''all state rolled back'\'')'; }
stage=dry-run
refresh_relay
sync
grep -Fxq 'consents_upserted|1' /tmp/sql.log
grep -Fxq 'consents_removed|1' /tmp/sql.log
grep -Fxq 'clients_upserted|1' /tmp/sql.log
grep -Fxq 'clients_removed|0' /tmp/sql.log
grep -Fxq 'clients_skipped_confidential|0' /tmp/sql.log
grep -Fxq 'services_upserted|1' /tmp/sql.log
grep -Fxq 'services_skipped_missing|0' /tmp/sql.log
unchanged
sync -v dry_run=1
grep -Fxq 'DRY RUN: rolled back' /tmp/sql.log
grep -Fxq 'consents_upserted|1' /tmp/sql.log
unchanged
echo 'PASS: default and explicit dry-run converge protocol rows and roll back'
stage=pod-import-wrapper
mkdir -p /work /sql
ln -s "$import" /sql/import-preprod.sql
refresh_relay
export_bundle
IFS=, read -r snapshot accounts credentials consents clients < snapshot.csv
wrapper() {
  (
    export PGDATABASE=preprod DRY_RUN="${WRAPPER_DRY_RUN-1}" MAX_SNAPSHOT_AGE_S="${WRAPPER_AGE-7200}" ALLOWED_CLIENTS="${WRAPPER_CLIENTS-immo-mcp}"
    PATH="${WRAPPER_PATH-$PATH}" sh /workspace/deploy/k8s/overlays/preprod/idp-identity-sync/import-preprod.sh
  ) > /tmp/wrapper.log 2>&1
}
reject_wrapper() {
  stage="pod wrapper $1"
  if wrapper; then exit 1; fi
  # A psql-located failure appends one locator field to the termination JSON
  # and one sql_error_locator line to the wrapper log; strip both before the
  # exact-shape assertions so failures without a located error stay exact.
  sed 's/,"locator":".*}/}/' /dev/termination-log | grep -Fxq "{\"outcome\":\"failed\",\"code\":\"$1\"}"
  [ "$(grep -v '^sql_error_locator ' /tmp/wrapper.log)" = "$1" ]
  unchanged
  echo "PASS: $stage"
}
# Generic SQL failure: psql runs with VERBOSITY=verbose, so the termination
# JSON carries the first error's SQLSTATE (exactly five [0-9A-Z] characters)
# and, for a psql-located error, a locator field reduced to the single ERROR
# line's file basename, line, SQLSTATE and message — never DETAIL, HINT,
# CONTEXT or row values from other log lines. When the log carries no
# SQLSTATE the field is omitted.
reject_wrapper_sqlstate() {
  stage="pod wrapper $1"
  if wrapper; then exit 1; fi
  state=$(sed -n 's/.*"sqlstate":"\([0-9A-Z][0-9A-Z][0-9A-Z][0-9A-Z][0-9A-Z]\)".*/\1/p' /dev/termination-log | head -1)
  if [ -n "$state" ]; then
    [ "${#state}" -eq 5 ]
    sed 's/,"locator":".*}/}/' /dev/termination-log | grep -Fqx "{\"outcome\":\"failed\",\"code\":\"sql_error\",\"sqlstate\":\"$state\"}"
    grep -Fxq "sql_error sqlstate=$state" /tmp/wrapper.log
  else
    sed 's/,"locator":".*}/}/' /dev/termination-log | grep -Fqx '{"outcome":"failed","code":"sql_error"}'
    [ "$(grep -v '^sql_error_locator ' /tmp/wrapper.log)" = 'sql_error' ]
  fi
  if grep -Eq 'ERROR|DETAIL|HINT|CONTEXT|STATEMENT' /dev/termination-log; then echo "FAIL: $stage leaked psql output into the termination JSON"; exit 1; fi
  unchanged
  echo "PASS: $stage (sqlstate=${state:-omitted})"
}
wrapper
grep -Fq '"outcome":"rolled_back"' /dev/termination-log
grep -Fq '"consents_upserted":1' /dev/termination-log
grep -Fq '"consents_removed":1' /dev/termination-log
grep -Fq '"clients_upserted":1' /dev/termination-log
grep -Fq '"services_upserted":1' /dev/termination-log
unchanged
echo 'PASS: actual pod import wrapper emits safe rolled-back JSON audit'
# Phase-1 fail-closed: a failed replica-sync outcome must fail the import with
# the runner's code before any SQL runs, even when the relay files are valid.
# (conflict ids ride along in the termination JSON, so the assertion is a
# substring match, unlike the exact-match reject_wrapper above.)
{ echo 'accounts|8'; echo 'credentials|18'; echo 'consents|1'; echo 'clients|4'
  printf '{"outcome":"failed","code":"identity_sync_conflict","accounts":8,"credentials":18,"consents":1,"clients":4,"conflict_subject_ids":["subject-1"]}\n'; } > /work/cm-sync.log
stage='pod wrapper phase-1 identity_sync_conflict'
if wrapper; then echo "FAIL: $stage unexpectedly succeeded"; exit 1; fi
grep -Fq '"code":"identity_sync_conflict"' /dev/termination-log
grep -Fq 'subject-1' /dev/termination-log
[ "$(cat /tmp/wrapper.log)" = 'identity_sync_conflict' ]
unchanged
echo "PASS: $stage"
{ echo 'accounts|8'; echo 'credentials|18'; echo 'consents|1'; echo 'clients|4'
  printf '{"outcome":"failed","code":"identity_sync_invalid","accounts":8,"credentials":18,"consents":1,"clients":4}\n'; } > /work/cm-sync.log
reject_wrapper identity_sync_invalid
refresh_relay
cp /registration/client-map.csv map.original
mv /registration/client-map.csv map.absent
reject_wrapper registration_integrity_failed
mv map.absent /registration/client-map.csv
for mode in missing duplicate shared_target; do
  cp "$map" /registration/client-map.csv
  case "$mode" in
    missing) sed 's/fixture-alpha-preprod/missing-client/' "$map" > /registration/client-map.csv ;;
    duplicate) tail -n 1 "$map" >> /registration/client-map.csv ;;
    shared_target) printf 'other-prod-client,fixture-alpha-preprod\n' >> /registration/client-map.csv ;;
  esac
  regen_registration
  reject_wrapper consent_client_missing
done
# A header-only collected map is a valid empty state (design §5.1): the identity
# sync succeeds with zero consent mutations.
cp "$map" /registration/client-map.csv
head -n 1 "$map" > /registration/client-map.csv
regen_registration
wrapper
grep -Fq '"outcome":"rolled_back"' /dev/termination-log
grep -Fq '"consents_upserted":0' /dev/termination-log
grep -Fq '"consents_removed":0' /dev/termination-log
grep -Fq '"registration_sources":1' /dev/termination-log
grep -Fq '"client_map_rows":0' /dev/termination-log
unchanged
echo 'PASS: header-only collected map is a valid zero-consent state'
# A zero-byte map is invalid even with a matching checksum.
cp "$map" /registration/client-map.csv
: > /registration/client-map.csv
regen_registration
reject_wrapper registration_integrity_failed
mv map.original /registration/client-map.csv
regen_registration
sql -d preprod -c "CREATE FUNCTION test_consent_tamper() RETURNS trigger LANGUAGE plpgsql AS \$\$ BEGIN NEW.scopes := ARRAY['unexpected']; RETURN NEW; END \$\$; CREATE TRIGGER test_consent_tamper BEFORE INSERT OR UPDATE ON oauth_consents FOR EACH ROW EXECUTE FUNCTION test_consent_tamper();"
reject_wrapper consent_postcondition_failed
sql -d preprod -c 'DROP TRIGGER test_consent_tamper ON oauth_consents; DROP FUNCTION test_consent_tamper();'
cp SHA256SUMS checksums.original
for file in replica-users.csv consents.csv clients.csv snapshot.csv identity-replica-batch.json; do
  sed "/ $file\$/d" checksums.original > SHA256SUMS
  reject_wrapper invalid_manifest
done
cp checksums.original SHA256SUMS
sed -n '/ clients.csv$/p' checksums.original >> SHA256SUMS
reject_wrapper invalid_manifest
cp checksums.original SHA256SUMS
sha256sum /sql/host-map.csv | sed 's@/sql/@@' >> SHA256SUMS
reject_wrapper invalid_manifest
cp checksums.original SHA256SUMS
mv SHA256SUMS checksums.hidden
reject_wrapper invalid_manifest
mv checksums.hidden SHA256SUMS
cp consents.csv consents.original
printf 'tampered\n' >> consents.csv
reject_wrapper integrity_failed
mv consents.original consents.csv
cp snapshot.csv snapshot.original
printf '%s,8,18,2,4\n' "$snap_ts" > snapshot.csv
sha256sum identity-replica-batch.json replica-users.csv consents.csv clients.csv snapshot.csv > SHA256SUMS
reject_wrapper manifest_mismatch
mv snapshot.original snapshot.csv
sha256sum identity-replica-batch.json replica-users.csv consents.csv clients.csv snapshot.csv > SHA256SUMS
WRAPPER_DRY_RUN=invalid reject_wrapper invalid_dry_run
WRAPPER_AGE=invalid reject_wrapper invalid_age_limit
cp SHA256SUMS checksums.original
printf 'invalid manifest\n' > SHA256SUMS
reject_wrapper invalid_manifest
mv checksums.original SHA256SUMS
cp snapshot.csv snapshot.original
for ending in '' '\r\n'; do
  printf '%s,8,18,1,4%b' "$snap_ts" "$ending" > snapshot.csv
  sha256sum identity-replica-batch.json replica-users.csv consents.csv clients.csv snapshot.csv > SHA256SUMS
  wrapper; grep -Fq '"outcome":"rolled_back"' /dev/termination-log; unchanged
done
printf '%s\r,8\r,18\r,1\r,4\r\n' "$snap_ts" > snapshot.csv
sha256sum identity-replica-batch.json replica-users.csv consents.csv clients.csv snapshot.csv > SHA256SUMS
wrapper; grep -Fq '"outcome":"rolled_back"' /dev/termination-log; unchanged
echo 'PASS: snapshot EOF and trailing CR fields are accepted'
# Runner ISO-8601 UTC coverage: the happy path above uses date -u
# +%Y-%m-%dT%H:%M:%S.000Z (with fractional seconds, as Date.toISOString
# writes); the same instant without fractional seconds must also succeed.
snap_base=${snap_ts%Z}; snap_base=${snap_base%%.*}
printf '%sZ,8,18,1,4\n' "$snap_base" > snapshot.csv
sha256sum identity-replica-batch.json replica-users.csv consents.csv clients.csv snapshot.csv > SHA256SUMS
wrapper; grep -Fq '"outcome":"rolled_back"' /dev/termination-log; unchanged
echo 'PASS: runner ISO-8601 without fractional seconds accepted'
printf '%s.123Z,8,18,1,4\n' "$snap_base" > snapshot.csv
sha256sum identity-replica-batch.json replica-users.csv consents.csv clients.csv snapshot.csv > SHA256SUMS
wrapper; grep -Fq '"outcome":"rolled_back"' /dev/termination-log; unchanged
echo 'PASS: runner ISO-8601 with fractional seconds accepted'
for code in invalid_counts invalid_timestamp; do
  if [ "$code" = invalid_counts ]; then printf '%s,8,18,invalid,4\n' "$snap_ts"; else printf 'invalid,8,18,1,4\n'; fi > snapshot.csv
  sha256sum identity-replica-batch.json replica-users.csv consents.csv clients.csv snapshot.csv > SHA256SUMS
  reject_wrapper "$code"
done
# A non-UTC offset must never be accepted silently, even when fresh.
snap_offset=${snap_ts%Z}; snap_offset="${snap_offset}+00:00"
printf '%s,8,18,1,4\n' "$snap_offset" > snapshot.csv
sha256sum identity-replica-batch.json replica-users.csv consents.csv clients.csv snapshot.csv > SHA256SUMS
reject_wrapper invalid_timestamp
# The legacy space form has no producer left (export-prod.sql writes no
# snapshot; the runner writes ISO-8601 Z); it must fail, not be parsed.
snap_space_base=${snap_ts%Z}; snap_space_base=${snap_space_base%%.*}
snap_space_date=${snap_space_base%%T*}; snap_space_rest=${snap_space_base#*T}
printf '%s %s,8,18,1,4\n' "$snap_space_date" "$snap_space_rest" > snapshot.csv
sha256sum identity-replica-batch.json replica-users.csv consents.csv clients.csv snapshot.csv > SHA256SUMS
reject_wrapper invalid_timestamp
# Calendar/fraction strictness: BusyBox normalizes day and second overflow
# instead of rejecting it, and fractions are exactly .sss or absent.
snap_sec60=${snap_base%??}60Z
for bad_ts in '2023-02-29T00:00:00.000Z' '2026-02-30T00:00:00.000Z' '2026-04-31T00:00:00Z' "$snap_sec60" "$snap_base" "${snap_base}.1Z" "${snap_base}.123456Z" '$(id)'; do
  printf '%s,8,18,1,4\n' "$bad_ts" > snapshot.csv
  sha256sum identity-replica-batch.json replica-users.csv consents.csv clients.csv snapshot.csv > SHA256SUMS
  reject_wrapper invalid_timestamp
done
mv snapshot.original snapshot.csv
sha256sum identity-replica-batch.json replica-users.csv consents.csv clients.csv snapshot.csv > SHA256SUMS
for code in empty_export sql_error; do
  if [ "$code" = empty_export ]; then
    cp replica-users.csv replica-users.original
    head -n 1 replica-users.original > replica-users.csv
  else
    cp consents.csv consents.original
    printf 'private@example.invalid\n' >> consents.csv
  fi
  sha256sum identity-replica-batch.json replica-users.csv consents.csv clients.csv snapshot.csv > SHA256SUMS
  if [ "$code" = empty_export ]; then
    reject_wrapper "$code"
  else
    # (a) Generic SQL failure under VERBOSITY=verbose: code sql_error plus a
    # five-character sqlstate, with no message text or row values anywhere in
    # the termination JSON or the wrapper stderr.
    reject_wrapper_sqlstate "$code"
    if grep -Fq 'private@example.invalid' /dev/termination-log /tmp/wrapper.log; then echo "FAIL: $code leaked row values"; exit 1; fi
  fi
  if [ "$code" = empty_export ]; then mv replica-users.original replica-users.csv; else mv consents.original consents.csv; fi
done
sha256sum identity-replica-batch.json replica-users.csv consents.csv clients.csv snapshot.csv > SHA256SUMS
# Exercise safe classification and filtering without changing the import SQL.
mkdir -p /tmp/mock-bin
cat > /tmp/mock-bin/psql <<'MOCK'
#!/bin/sh
printf '%s\n' "${MOCK_STDERR:-}" >&2
[ "${MOCK_SUCCESS:-0}" = 1 ]
MOCK
chmod +x /tmp/mock-bin/psql
# (b) VERBOSITY=verbose inserts the SQLSTATE between "ERROR:  " and the
# message: every specific mapping must still match in that form (and in the
# plain form), the generic case must report only the SQLSTATE — never the
# message text the mock deliberately carries — and a log without a SQLSTATE
# must omit the field.
WRAPPER_PATH="/tmp/mock-bin:$PATH" MOCK_STDERR='ERROR:  55P03: canceling statement due to lock timeout' reject_wrapper lock_timeout
WRAPPER_PATH="/tmp/mock-bin:$PATH" MOCK_STDERR='ERROR:  canceling statement due to lock timeout' reject_wrapper lock_timeout
WRAPPER_PATH="/tmp/mock-bin:$PATH" MOCK_STDERR='ERROR:  P0001: consent client map target missing' reject_wrapper consent_client_missing
WRAPPER_PATH="/tmp/mock-bin:$PATH" MOCK_STDERR='ERROR:  23505: duplicate key value violates unique constraint "src_consents_pkey" on row (private@example.invalid)' reject_wrapper_sqlstate sql_error
if grep -Fq -e 'duplicate key' -e 'private@example.invalid' -e 'src_consents_pkey' /dev/termination-log /tmp/wrapper.log; then echo 'FAIL: sqlstate path leaked message text'; exit 1; fi
WRAPPER_PATH="/tmp/mock-bin:$PATH" MOCK_STDERR='ERROR:  forced failure without a sqlstate' reject_wrapper_sqlstate sql_error
# (c) Locator: psql -f prefixes script errors with psql:<file>:<line>, and
# the emptyDir holding import-error.log dies with the pod, so the FIRST
# located ERROR line is republished to stderr and the termination JSON as
# basename:line plus the line's own SQLSTATE and message. DETAIL, HINT,
# CONTEXT, LINE and QUERY lines can carry row values and must never be
# republished anywhere.
stage='pod wrapper sql_error locator'
WRAPPER_PATH="/tmp/mock-bin:$PATH" MOCK_STDERR='psql:/sql/import-preprod.sql:42: ERROR:  42P01: relation "oauth_clients" does not exist
DETAIL:  row (private@example.invalid) blocked by fixture guard
HINT:  fixture hint text only
CONTEXT:  COPY src_consents, line 2: "private@example.invalid"' reject_wrapper_sqlstate sql_error
grep -Fqx '{"outcome":"failed","code":"sql_error","sqlstate":"42P01","locator":"import-preprod.sql:42 42P01: relation \"oauth_clients\" does not exist"}' /dev/termination-log
grep -Fxq 'sql_error_locator psql:/sql/import-preprod.sql:42: ERROR:  42P01: relation "oauth_clients" does not exist' /tmp/wrapper.log
if grep -Fq -e 'DETAIL' -e 'HINT' -e 'CONTEXT' -e 'fixture guard' -e 'fixture hint' -e 'COPY src_consents' -e 'private@example.invalid' /dev/termination-log /tmp/wrapper.log; then echo "FAIL: $stage leaked DETAIL/HINT/CONTEXT or row values"; exit 1; fi
echo "PASS: $stage"
# Truncation bounds: stderr keeps at most 300 bytes of the psql line, the
# JSON locator at most 200 bytes of its escaped form; a cap that splits a \"
# escape must drop the dangling backslash so the termination JSON stays
# parseable.
repeat() { awk -v n="$1" -v c="$2" 'BEGIN { s = ""; for (i = 0; i < n; i++) s = s c; print s }'; }
stage='pod wrapper sql_error locator truncation'
WRAPPER_PATH="/tmp/mock-bin:$PATH" MOCK_STDERR="psql:/sql/import-preprod.sql:7: ERROR:  42601: $(repeat 400 A)" reject_wrapper_sqlstate sql_error
grep -Fxq "sql_error_locator psql:/sql/import-preprod.sql:7: ERROR:  42601: $(repeat 253 A)" /tmp/wrapper.log
grep -Fqx "{\"outcome\":\"failed\",\"code\":\"sql_error\",\"sqlstate\":\"42601\",\"locator\":\"import-preprod.sql:7 42601: $(repeat 172 A)\"}" /dev/termination-log
WRAPPER_PATH="/tmp/mock-bin:$PATH" MOCK_STDERR="psql:/sql/import-preprod.sql:42: ERROR:  42704: $(repeat 170 A)\"$(repeat 100 Z)" reject_wrapper_sqlstate sql_error
grep -Fqx "{\"outcome\":\"failed\",\"code\":\"sql_error\",\"sqlstate\":\"42704\",\"locator\":\"import-preprod.sql:42 42704: $(repeat 170 A)\"}" /dev/termination-log
echo "PASS: $stage"
WRAPPER_PATH="/tmp/mock-bin:$PATH" MOCK_SUCCESS=1 reject_wrapper invalid_audit
cp replica-users.csv replica-users.original
printf 'tampered\n' >> replica-users.csv
reject_wrapper integrity_failed
mv replica-users.original replica-users.csv
echo 'PASS: pod wrapper rejects checksum tampering'
cp snapshot.csv snapshot.original
printf '2000-01-01T00:00:00.000Z,8,18,1,4\n' > snapshot.csv
sha256sum identity-replica-batch.json replica-users.csv consents.csv clients.csv snapshot.csv > SHA256SUMS
reject_wrapper stale_snapshot
mv snapshot.original snapshot.csv
sha256sum identity-replica-batch.json replica-users.csv consents.csv clients.csv snapshot.csv > SHA256SUMS
unchanged
echo 'PASS: pod wrapper rejects stale snapshot'
cp snapshot.csv snapshot.original
printf '%s,9,18,1,4\n' "$snap_ts" > snapshot.csv
sha256sum identity-replica-batch.json replica-users.csv consents.csv clients.csv snapshot.csv > SHA256SUMS
reject_wrapper manifest_mismatch
mv snapshot.original snapshot.csv
sha256sum identity-replica-batch.json replica-users.csv consents.csv clients.csv snapshot.csv > SHA256SUMS
reject 'manifest mismatch fails closed' 'export row count does not match manifest' -d preprod -v dry_run=0 -v expected_accounts=9 -v expected_consents=1 -v expected_clients=4 -v allowed_clients=immo-mcp -f "$import"
unchanged
stage=install-dv5-tamper
sql -d preprod -c "CREATE FUNCTION test_tamper() RETURNS trigger LANGUAGE plpgsql AS \$\$ BEGIN UPDATE oauth_clients SET client_secret_hash = 'synthetic-tamper' WHERE client_id = 'synthetic-client'; RETURN NEW; END \$\$; CREATE TRIGGER test_tamper BEFORE INSERT OR UPDATE ON oauth_consents FOR EACH ROW EXECUTE FUNCTION test_tamper();"
reject_wrapper dv5_invariant_changed
reject 'DV5 tampering fails closed' 'post: DV5 invariant changed' -d preprod -v dry_run=0 -v expected_accounts=8 -v expected_consents=1 -v expected_clients=4 -v allowed_clients=immo-mcp -f "$import"
unchanged
sql -d preprod -c 'DROP TRIGGER test_tamper ON oauth_consents; DROP FUNCTION test_tamper();'
sql -d preprod -c "CREATE FUNCTION test_tamper() RETURNS trigger LANGUAGE plpgsql AS \$\$ BEGIN UPDATE oauth_clients SET name = 'synthetic-tamper' WHERE client_id = 'synthetic-client'; RETURN NEW; END \$\$; CREATE TRIGGER test_tamper BEFORE INSERT OR UPDATE ON oauth_consents FOR EACH ROW EXECUTE FUNCTION test_tamper();"
reject 'non-desired-row tampering fails DV5' 'post: DV5 invariant changed' -d preprod -v dry_run=0 -v expected_accounts=8 -v expected_consents=1 -v expected_clients=4 -v allowed_clients=immo-mcp -f "$import"
unchanged
sql -d preprod -c 'DROP TRIGGER test_tamper ON oauth_consents; DROP FUNCTION test_tamper();'
sql -d preprod -c "CREATE FUNCTION test_tamper() RETURNS trigger LANGUAGE plpgsql AS \$\$ BEGIN UPDATE oauth_clients SET redirect_uris = ARRAY['https://tampered.example.invalid/callback'] WHERE client_id = 'immo-mcp'; RETURN NEW; END \$\$; CREATE TRIGGER test_tamper BEFORE INSERT OR UPDATE ON oauth_consents FOR EACH ROW EXECUTE FUNCTION test_tamper();"
reject 'converged-config tampering fails the client postcondition' 'client post-condition failed' -d preprod -v dry_run=0 -v expected_accounts=8 -v expected_consents=1 -v expected_clients=4 -v allowed_clients=immo-mcp -f "$import"
unchanged
sql -d preprod -c 'DROP TRIGGER test_tamper ON oauth_consents; DROP FUNCTION test_tamper();'
sql -d preprod -c "CREATE FUNCTION test_tamper() RETURNS trigger LANGUAGE plpgsql AS \$\$ BEGIN UPDATE id_token_signing_keys SET public_jwk = '{}'::jsonb; RETURN NEW; END \$\$; CREATE TRIGGER test_tamper BEFORE INSERT OR UPDATE ON oauth_consents FOR EACH ROW EXECUTE FUNCTION test_tamper();"
reject 'signing-key tampering fails closed' 'post: DV5 invariant changed' -d preprod -v dry_run=0 -v expected_accounts=8 -v expected_consents=1 -v expected_clients=4 -v allowed_clients=immo-mcp -f "$import"
unchanged
sql -d preprod -c 'DROP TRIGGER test_tamper ON oauth_consents; DROP FUNCTION test_tamper();'
stage=export-manifest-import-commit
refresh_relay
WRAPPER_DRY_RUN=0 wrapper
grep -Fq '"outcome":"committed"' /dev/termination-log
grep -Fq '"clients_upserted":1' /dev/termination-log
grep -Fq '"clients_removed":0' /dev/termination-log
sql -d preprod -f "$fixtures/assert-committed.sql"
psql -XAtq -v ON_ERROR_STOP=1 -d preprod -c "SELECT to_jsonb(c) FROM oauth_clients c WHERE client_id = 'immo-mcp'" > /acceptance/immo-client.json
assert_sql 'UPDATE test_before SET state = test_state()'
echo 'PASS: real export script and five-file manifest import immo-mcp; owner consent converged; product FKs and DV5 preserved'
stage=idempotent-rerun
WRAPPER_DRY_RUN=0 wrapper
for key in consents_upserted consents_removed clients_upserted clients_removed; do
  grep -Fq "\"$key\":0" /dev/termination-log
done
unchanged
echo 'PASS: rerun with committed state is a no-op'
WRAPPER_DRY_RUN=0 WRAPPER_CLIENTS='' wrapper
grep -Fq '"clients_upserted":0' /dev/termination-log
unchanged
stage=consent-scope-change
sql -d app -c "UPDATE oauth_consents SET scopes = ARRAY['openid'], updated_at = '2026-10-03'"
refresh_relay
wrapper
grep -Fq '"consents_upserted":1' /dev/termination-log
grep -Fq '"consents_removed":0' /dev/termination-log
unchanged
sync -v dry_run=0
assert_sql "SELECT test_assert((SELECT scopes = ARRAY['openid'] AND updated_at = '2026-10-03' FROM oauth_consents WHERE user_id = '1b9b9e15-2956-4df4-9ee1-a42273f0d096' AND client_id = 'fixture-alpha-preprod' AND tenant_id IS NULL), 'prod scope change applied')"
assert_sql 'UPDATE test_before SET state = test_state()'
sync -v dry_run=0
grep -Fxq 'consents_upserted|0' /tmp/sql.log
grep -Fxq 'consents_removed|0' /tmp/sql.log
unchanged
echo 'PASS: consent scope change rolls back in dry-run, commits and reruns as 0/0'
stage=consent-tenant-and-revocation
sql -d app -c "INSERT INTO oauth_consents (user_id, client_id, tenant_id, scopes) VALUES ('1b9b9e15-2956-4df4-9ee1-a42273f0d096', 'fixture-alpha', 'other-tenant', ARRAY['openid', 'email'])"
refresh_relay
sync -v dry_run=0
assert_sql "SELECT test_assert((SELECT scopes = ARRAY['openid', 'email'] FROM oauth_consents WHERE user_id = '1b9b9e15-2956-4df4-9ee1-a42273f0d096' AND client_id = 'fixture-alpha-preprod' AND tenant_id = 'other-tenant'), 'consent tenant preserved')"
sql -d app -c "DELETE FROM oauth_consents WHERE client_id = 'fixture-alpha' AND tenant_id IS NULL"
refresh_relay
sync -v dry_run=0
grep -Fxq 'consents_upserted|0' /tmp/sql.log
grep -Fxq 'consents_removed|1' /tmp/sql.log
assert_sql "SELECT test_assert(NOT EXISTS (SELECT FROM oauth_consents WHERE user_id = '1b9b9e15-2956-4df4-9ee1-a42273f0d096' AND client_id = 'fixture-alpha-preprod' AND tenant_id IS NULL), 'prod revocation applied'); SELECT test_assert((SELECT count(*) FROM oauth_consents WHERE tenant_id = 'other-tenant') = 1, 'other tenant grant retained')"
assert_sql "SELECT test_assert(test_dv5() = (SELECT dv5 FROM test_before), 'protected clients, keys and grants unchanged')"
echo 'PASS: tenant grants remain separate; prod revocation removes only its mapped grant'
. /workspace/deploy/ci/idp-identity-sync/clients-test.sh
. /workspace/deploy/ci/idp-identity-sync/services-test.sh
