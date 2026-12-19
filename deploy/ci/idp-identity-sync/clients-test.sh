# Sourced by sql-test.sh inside the disposable database container.
stage=client-controls
sql -d app -c "UPDATE oauth_clients SET token_endpoint_auth_method = 'none' WHERE client_id = 'fixture-alpha'"
assert_sql "UPDATE oauth_clients SET token_endpoint_auth_method = 'none' WHERE client_id = 'fixture-alpha-preprod'"
assert_sql 'UPDATE test_before SET state = test_state(), dv5 = test_dv5()'
refresh_relay
WRAPPER_CLIENTS=fixture-alpha wrapper
grep -Fq '"clients_upserted":1' /dev/termination-log
unchanged
SQL_CLIENTS=fixture-alpha sync -v dry_run=0
assert_sql "SELECT test_assert((SELECT id = 'client-1' AND allowed_scopes = ARRAY['openid','profile','email']::text[] FROM oauth_clients WHERE client_id = 'fixture-alpha-preprod'), 'prod allowlist uses the mapped preprod target'); SELECT test_assert(NOT EXISTS (SELECT FROM oauth_clients WHERE client_id = 'fixture-alpha'), 'mapped source ID is not inserted')"
echo 'PASS: client allowlist maps fixture-alpha to the existing preprod row'
assert_sql 'UPDATE test_before SET state = test_state(), dv5 = test_dv5()'
WRAPPER_CLIENTS='' wrapper
grep -Fq '"clients_upserted":0' /dev/termination-log
grep -Fq '"clients_removed":0' /dev/termination-log
unchanged
WRAPPER_CLIENTS='missing-client' reject_wrapper client_source_missing
for allowlist in 'immo-mcp,immo-mcp' 'immo-mcp,' 'bad/client'; do
  WRAPPER_CLIENTS="$allowlist" reject_wrapper client_policy_invalid
done
WRAPPER_CLIENTS=new-confidential wrapper
grep -Fq '"clients_skipped_confidential":1' /dev/termination-log
grep -Fq '"clients_upserted":0' /dev/termination-log
unchanged
WRAPPER_CLIENTS=synthetic-client wrapper
grep -Fq '"clients_upserted":1' /dev/termination-log
unchanged
SQL_CLIENTS=synthetic-client sync -v dry_run=0
assert_sql "SELECT test_assert((SELECT id = 'client-2' AND client_secret_hash = 'synthetic-preprod-hash' AND name = 'Prod confidential config' AND redirect_uris = ARRAY['https://preprod.sentropic.sent-tech.ca/callback']::text[] FROM oauth_clients WHERE client_id = 'synthetic-client'), 'local confidential ID and secret survive config convergence')"
assert_sql 'UPDATE test_before SET state = test_state(), dv5 = test_dv5()'
SQL_CLIENTS=synthetic-client sync -v dry_run=0
grep -Fxq 'clients_upserted|0' /tmp/sql.log
unchanged
echo 'PASS: empty client allowlist, missing sources, confidential skip, local secret and idempotence'

stage=client-host-policy
for field in redirect_uris resource_indicators; do
  for uri in 'https://immo.sent-tech.ca../mcp' 'https://immo.sent-tech.ca./mcp' 'https://immo..sent-tech.ca/mcp' 'https://999.999.999.999/callback' 'https://127.1/callback' 'https://claude.ai/callback%ZZ'; do
    sql -d app -v uri="$uri" -v field="$field" <<'SQL'
UPDATE oauth_clients SET :"field" = ARRAY[:'uri'] WHERE client_id = 'immo-mcp';
SQL
    refresh_relay
    reject_wrapper client_policy_invalid
  done
  sql -d app -c "UPDATE oauth_clients SET redirect_uris = ARRAY['https://claude.ai/api/mcp/auth_callback'], resource_indicators = ARRAY['https://immo.sent-tech.ca/mcp'] WHERE client_id = 'immo-mcp'"
done
sql -d app -c "UPDATE oauth_clients SET redirect_uris = ARRAY['https://sentropic.sent-tech.ca/callback?next=https://auth.sent-tech.ca/login','https://claude.ai/api/mcp/auth_callback'], resource_indicators = ARRAY['https://IMMO.sent-tech.ca:443/mcp?q=immo.sent-tech.ca'] WHERE client_id = 'immo-mcp'"
refresh_relay
wrapper
grep -Fq '"clients_upserted":1' /dev/termination-log
unchanged
sync -v dry_run=0
assert_sql "SELECT test_assert((SELECT redirect_uris = ARRAY['https://preprod.sentropic.sent-tech.ca/callback?next=https://auth.sent-tech.ca/login','https://claude.ai/api/mcp/auth_callback']::text[] AND resource_indicators = ARRAY['https://preprod.immo.sent-tech.ca:443/mcp?q=immo.sent-tech.ca']::text[] FROM oauth_clients WHERE client_id = 'immo-mcp'), 'only exact owned authority is rewritten; port, path, query and external callback survive')"
assert_sql 'UPDATE test_before SET state = test_state()'
for uri in 'https://unknown.sent-tech.ca/callback' 'https://auth.sent-tech.ca@evil.invalid/callback' 'https://auth.sent-tech.ca/callback#fragment' 'http://auth.sent-tech.ca/callback' 'https://auth.sent-tech.ca:65536/callback' 'https://auth.sent-tech.ca/callback\escape'; do
  sql -d app -v uri="$uri" <<'SQL'
UPDATE oauth_clients SET redirect_uris = ARRAY[:'uri'] WHERE client_id = 'immo-mcp';
SQL
  refresh_relay
  reject_wrapper client_policy_invalid
done
sql -d app -c "UPDATE oauth_clients SET redirect_uris = ARRAY['https://claude.ai/api/mcp/auth_callback'], resource_indicators = ARRAY['https://preprod.immo.sent-tech.ca/mcp'] WHERE client_id = 'immo-mcp'"
refresh_relay
sync -v dry_run=0
assert_sql "SELECT test_assert((SELECT resource_indicators = ARRAY['https://preprod.immo.sent-tech.ca/mcp']::text[] FROM oauth_clients WHERE client_id = 'immo-mcp'), 'preprod authority stays stable')"
assert_sql 'UPDATE test_before SET state = test_state()'
cp /sql/host-map.csv host-map.original
tail -n 1 /sql/host-map.csv >> /sql/host-map.csv
reject_wrapper client_policy_invalid
mv host-map.original /sql/host-map.csv
echo 'PASS: owned host rewrite, external callback preservation and ambiguous URI/map rejection'

stage=client-classification
cp clients.csv clients.header.original
sed '1s/redirect_uris/incorrect_header/' clients.header.original > clients.csv
sha256sum identity-replica-batch.json replica-users.csv consents.csv clients.csv snapshot.csv > SHA256SUMS
reject_wrapper_sqlstate sql_error
mv clients.header.original clients.csv
refresh_relay
cp snapshot.csv snapshot.clients.original
printf '%s,8,18,%s,%s\n' "$snap_ts" "$consents" "$((clients + 1))" > snapshot.csv
sha256sum identity-replica-batch.json replica-users.csv consents.csv clients.csv snapshot.csv > SHA256SUMS
reject_wrapper manifest_mismatch
mv snapshot.clients.original snapshot.csv
refresh_relay
sql -d app -c "UPDATE oauth_clients SET token_endpoint_auth_method = 'client_secret_basic', client_secret_hash = 'synthetic-immo-secret' WHERE client_id = 'immo-mcp'"
refresh_relay
reject_wrapper client_policy_invalid
sql -d app -c "UPDATE oauth_clients SET token_endpoint_auth_method = 'none' WHERE client_id = 'immo-mcp'"
refresh_relay
reject_wrapper client_policy_invalid
sql -d app -c "UPDATE oauth_clients SET token_endpoint_auth_method = 'client_secret_basic', client_secret_hash = NULL WHERE client_id = 'immo-mcp'"
refresh_relay
reject_wrapper client_policy_invalid
sql -d app -c "UPDATE oauth_clients SET token_endpoint_auth_method = 'none', client_secret_hash = NULL, require_pkce = false WHERE client_id = 'immo-mcp'"
refresh_relay
reject_wrapper client_policy_invalid
sql -d app -c "UPDATE oauth_clients SET require_pkce = true WHERE client_id = 'immo-mcp'"
refresh_relay
cp clients.csv clients.original
sed 's/prod-user-8/missing-preprod-owner/' clients.original > clients.csv
sha256sum identity-replica-batch.json replica-users.csv consents.csv clients.csv snapshot.csv > SHA256SUMS
sync -v dry_run=0
assert_sql "SELECT test_assert((SELECT owner_user_id IS NULL FROM oauth_clients WHERE client_id = 'immo-mcp'), 'absent owner safely becomes null')"
assert_sql 'UPDATE test_before SET state = test_state()'
mv clients.original clients.csv
printf 'tampered\n' >> clients.csv
reject_wrapper integrity_failed
refresh_relay
sync -v dry_run=0
assert_sql 'UPDATE test_before SET state = test_state()'
echo 'PASS: class downgrade fails closed; absent owner becomes null; client checksum rejects tampering'

stage=client-postconditions
assert_sql "SELECT test_assert((SELECT grant_types = ARRAY['authorization_code','refresh_token']::text[] AND 'offline_access' = ANY(allowed_scopes) AND token_endpoint_auth_method = 'none' AND require_pkce FROM oauth_clients WHERE client_id = 'immo-mcp'), 'governed preprod public PKCE refresh opt-in')"
sql -d app -c "DO \$\$ BEGIN IF NOT (SELECT grant_types = ARRAY['authorization_code']::text[] AND NOT ('offline_access' = ANY(allowed_scopes)) FROM oauth_clients WHERE client_id = 'immo-mcp') THEN RAISE EXCEPTION 'production refresh policy changed'; END IF; END \$\$;"
sql -d preprod -c "CREATE FUNCTION test_client_tamper() RETURNS trigger LANGUAGE plpgsql AS \$\$ BEGIN NEW.name := 'unexpected'; RETURN NEW; END \$\$; CREATE TRIGGER test_client_tamper BEFORE INSERT OR UPDATE ON oauth_clients FOR EACH ROW EXECUTE FUNCTION test_client_tamper();"
sql -d app -c "UPDATE oauth_clients SET name = 'Changed immo' WHERE client_id = 'immo-mcp'"
refresh_relay
reject_wrapper client_postcondition_failed
sql -d preprod -c 'DROP TRIGGER test_client_tamper ON oauth_clients; DROP FUNCTION test_client_tamper();'
sql -d preprod -c "CREATE FUNCTION test_client_tamper() RETURNS trigger LANGUAGE plpgsql AS \$\$ BEGIN UPDATE oauth_clients SET client_secret_hash = 'synthetic-tamper' WHERE client_id = 'synthetic-client'; RETURN NEW; END \$\$; CREATE TRIGGER test_client_tamper BEFORE INSERT OR UPDATE ON oauth_clients FOR EACH ROW WHEN (NEW.client_id = 'immo-mcp') EXECUTE FUNCTION test_client_tamper();"
reject_wrapper dv5_invariant_changed
sql -d preprod -c 'DROP TRIGGER test_client_tamper ON oauth_clients; DROP FUNCTION test_client_tamper();'
sql -d app -c "UPDATE oauth_clients SET name = 'Immo MCP', resource_indicators = ARRAY['https://immo.sent-tech.ca/mcp'] WHERE client_id = 'immo-mcp'"
refresh_relay
sync -v dry_run=0
grep -Fxq 'clients_upserted|0' /tmp/sql.log
grep -Fxq 'clients_removed|0' /tmp/sql.log
unchanged
assert_sql "SELECT test_assert(NOT EXISTS (SELECT FROM oauth_clients WHERE client_id = 'new-confidential'), 'confidential skip never creates a passwordless client')"
echo 'PASS: client configuration and unselected whole-row tampering roll back; final client rerun is 0/0'

stage=remote-rollback
sql -d app -c "INSERT INTO oauth_clients (id, client_id, name, redirect_uris, allowed_scopes, client_secret_hash)
  VALUES ('prod-remote', 'remote', 'Remote', ARRAY['https://remote.sent-tech.ca/auth/callback'], ARRAY['openid'], 'local-only');
  INSERT INTO oauth_consents (user_id, client_id, tenant_id, scopes) VALUES ('$OWNER','remote',NULL,ARRAY['openid'])"
cp /sql/host-map.csv /tmp/hosts
grep -v '^remote[.]' /tmp/hosts > /sql/host-map.csv
# A stale registration snapshot and even a public source must never recreate Remote.
for mode in confidential public; do
  if [ "$mode" = public ]; then
    sql -d app -c "UPDATE oauth_clients SET token_endpoint_auth_method='none', client_secret_hash=NULL WHERE client_id='remote'"
  fi
  refresh_relay
  echo 'remote,remote' >> /registration/client-map.csv
  regen_registration
  SQL_CLIENTS=remote sync -v dry_run=0
  unchanged
done
sql -d app -c "DELETE FROM oauth_clients WHERE client_id='remote'"
refresh_relay
SQL_CLIENTS=remote sync -v dry_run=0
unchanged
cp /tmp/hosts /sql/host-map.csv
echo 'PASS: absent Remote client and grants stay absent after host-map rollback'

stage=client-pages-convergence
sql -d app -c "INSERT INTO oauth_clients (id, client_id, name, redirect_uris, allowed_scopes, token_endpoint_auth_method, require_pkce, resource_indicators, tenant_id, require_tenant, owner_user_id, created_at, updated_at) VALUES ('prod-pages', 'pages', 'Pages', ARRAY['https://pages.sent-tech.ca/auth/oauth/callback'], ARRAY['openid','profile','email'], 'none', true, ARRAY['https://pages.sent-tech.ca/mcp'], NULL, false, 'prod-user-8', '2026-01-01', '2026-10-01')"
refresh_relay
WRAPPER_CLIENTS=pages wrapper
grep -Fq '"clients_upserted":1' /dev/termination-log
unchanged
SQL_CLIENTS=pages sync -v dry_run=0
assert_sql "SELECT test_assert((SELECT client_secret_hash IS NULL AND token_endpoint_auth_method = 'none' AND require_pkce AND redirect_uris = ARRAY['https://preprod.pages.sent-tech.ca/auth/oauth/callback']::text[] AND resource_indicators = ARRAY['https://preprod.pages.sent-tech.ca/mcp']::text[] AND tenant_id = 'sentropic' AND require_tenant = false AND owner_user_id = 'prod-user-8' FROM oauth_clients WHERE client_id = 'pages'), 'pages public PKCE converges with preprod host rewrite')"
assert_sql 'UPDATE test_before SET state = test_state(), dv5 = test_dv5()'
sql -d app -c "DELETE FROM oauth_clients WHERE client_id = 'pages'"
sql -d preprod -c "DELETE FROM oauth_clients WHERE client_id = 'pages'"
refresh_relay
assert_sql 'UPDATE test_before SET state = test_state(), dv5 = test_dv5()'
unchanged
echo 'PASS: pages public PKCE client converges with preprod host rewrite'
