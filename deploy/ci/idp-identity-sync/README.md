# IdP identity sync prod → preprod

This CD flow preserves prod `users.id` as the IdP subject in preprod. It copies only
the reviewed users/WebAuthn columns, explicit OAuth consents and allowlisted
OAuth client configuration. Existing preprod client secrets, unselected clients,
signing keys and authentication state of users whose IDs do not change stay intact.

## Flow and ownership

1. `bundle-prod` applies the prod sync subdirectory, provisions the read-only
   `idp_identity_reader` role, and proves the trigger's admission restriction.
2. `run` temporarily unsuspends `sentropic/sentropic-idp-identity-export`.
   A single repeatable-read snapshot produces CSVs, counts and SHA256SUMS; s5cmd
   uploads them to `sentropic-idp-identity-relay/idp-identity/latest/` in BHS.
3. CI waits for the new Job, reads counts from the export init container's
   termination message through pod status, then always re-suspends the CronJob.
   The prod trigger cannot create Jobs or read pod logs.
4. CI switches to the preprod kubeconfig, applies the preprod sync subdirectory
   from the same checkout, then creates a uniquely named import Job. Bundle
   application failure stops before Job creation.
   The Job's first init container (`collect-registration`) discovers and
   validates the app registrations in `sentropic-idp-sync-registrations` and
   writes the per-run snapshot to `/registration`. Before downloading the relay,
   the next init containers dump the complete preprod database in custom format
   and upload `pre-idp-sync/<job-name>.dump` using the
   **preprod** `sentropic-pgbackup` Secret's bucket and identity.
5. The importer checks the relay file manifest and checksums, the registration
   snapshot manifest (`registration-verify.sh`), snapshot age (default 7200 s),
   counts and the authorized rekey pairs before completing one SQL transaction.
   CI reads the import logs and termination JSON, prints only the whitelisted
   counts/IDs and adds that JSON to the GitHub step summary.

Prod writes with the relay writer; preprod reads with a separate read-only relay
identity. Neither prod database credentials nor the writer enter preprod.
Both CronJobs are dormant (`*/5`, `suspend: true`, Forbid); the preprod CronJob is
a future trigger target with frozen `DRY_RUN=1`, empty `ALLOWED_REKEY` and empty `ALLOWED_CLIENTS`.
This version uses the rendered import Job instead of a preprod trigger SA.

The relay contains personal data. It is dedicated to this tenant, uses TLS and
AES256 at rest, has no versioning or object lock, and expires `idp-identity/`
objects after two days. It is a transfer location, not a rollback archive.

## Bootstrap before arming (tenant admin + k8s lane)

These actions are prerequisites for authorized operators; local development tests
never contact a cluster and do not change GitHub settings.

- The tenant admin applies [rbac-ci-idp-bundle-prod.yaml](rbac-ci-idp-bundle-prod.yaml).
  This identity can update only the two existing prod Secrets by name, apply the
  bundle resources, provision the reader Job and impersonate the narrow trigger.
  Kubernetes `create` rights cannot be name-scoped; keep this kubeconfig confined
  to the protected bundle environment. It has no admission-policy permissions.
- Pre-create Opaque prod Secrets `sentropic-idp-relay-writer` and
  `sentropic-idp-identity-reader`. CD uses `get`/`replace`, never Secret creation.
  Ensure `sentropic-postgres/POSTGRES_PASSWORD` is the live app-role password.
- The tenant admin deposits `sentropic-idp-relay-reader` in `sentropic-preprod`,
  with `S3_ACCESS_KEY`, `S3_SECRET_KEY`, `S3_BUCKET`, `S3_ENDPOINT`, `S3_REGION`.
  Confirm the existing preprod CI identity can apply Jobs and read their status,
  pods and logs; its PostgreSQL and pgbackup Secrets must be preprod identities.
  Confirm the backup identity accepts `pre-idp-sync/<job-name>.dump` and that an
  authorized recovery identity can read those dumps.
- The k8s lane applies [vap-ci-trigger-suspend-only.yaml](vap-ci-trigger-suspend-only.yaml)
  and its Deny binding. Tenant CD does **not** apply admission resources.
  If the impersonated jobTemplate change is admitted, denied only by RBAC, or the
  suspend flip is denied, bundle CD empties the trigger Role and fails closed.
- Mint bounded TokenRequest kubeconfigs (maximum 90 days) for bundle and trigger
  SAs. The trigger SA is created by the dormant bundle; provision its kubeconfig
  after that SA exists. Record actual expiry, keep material outside git at 0600,
  and verify the prod apiserver hostname before depositing it in GitHub.
- Configure environments `sentropic-idp-prod` and `sentropic-idp-run`: required
  owner reviewers, main-only deployment restrictions and no bypass. Both workflow
  jobs also enforce `refs/heads/main`. See [CRED_CYCLE.md](CRED_CYCLE.md).

`sentropic-idp-prod` environment secrets:
`KUBE_CONFIG_DATA_IDP_BUNDLE_PROD`, `SENTROPIC_IDP_RELAY_WRITER_S3_ACCESS_KEY`,
`SENTROPIC_IDP_RELAY_WRITER_S3_SECRET_KEY`, `SENTROPIC_IDP_IDENTITY_READER_PG_PASSWORD`.
Its variables: `EXPECTED_KUBE_APISERVER_HOST_PROD`,
`SENTROPIC_IDP_RELAY_S3_BUCKET=sentropic-idp-identity-relay`,
`SENTROPIC_IDP_RELAY_S3_ENDPOINT=https://s3.bhs.io.cloud.ovh.net`,
`SENTROPIC_IDP_RELAY_S3_REGION=bhs`.

`sentropic-idp-run` environment secrets: `KUBE_CONFIG_DATA_IDP_TRIGGER_PROD` and
`KUBE_CONFIG_DATA_PREPROD`. Its variable: `EXPECTED_KUBE_APISERVER_HOST_PROD`.
Kubeconfigs may be raw YAML or base64. Each job removes its private files in an
`always()` cleanup step. Never put expressions inside shell `run:` commands.

## Dry-run, real run and acceptance

1. Leave repository variables `IDP_SYNC_CD_ENABLED` and
   `IDP_SYNC_SCHEDULE_ENABLED` unset until bootstrap is ready. Arm bundle CD with
   `IDP_SYNC_CD_ENABLED=true`; its main push paths cover the prod subdirectory,
   this CI directory and the sync workflow. Confirm reader provisioning and the
   anti-RCE gate pass. Dispatch also runs the armed bundle before the import.
2. Dispatch `IdP identity sync` on **main** with `DRY_RUN=true` (default),
   `ALLOWED_REKEY` empty unless a reviewed collision requires explicit approval.
   Set `ALLOWED_CLIENTS=immo-mcp` for the first client qualification; empty means
   no client writes. This is a comma-separated list of prod IDs, trimmed and
   unique, using the same client-ID map as consents (otherwise identity mapping).
   A dry-run still exports, uploads the rollback dump and runs the full SQL
   transaction, then rolls it back. It must finish with `outcome=rolled_back`.
3. Inspect the counts and every `rekey_pairs` entry. For the reviewed initial
   owner collision, the explicit pair is
   `9f11d240-fc75-4d55-80be-1bafcd79eadb>1b9b9e15-2956-4df4-9ee1-a42273f0d096`.
   Any pair outside `ALLOWED_REKEY` aborts; an empty allowlist forbids rekeying.
   Comma-separated elements may have surrounding whitespace.
4. After owner approval, dispatch `DRY_RUN=false`, the same reviewed allowlist,
   and `CONFIRM=idp-sync-YYYY-MM-DD` using today's **UTC** date. Successful audit
   must show `outcome=committed`, expected counts, and exactly the approved pairs.
   Rekeying drops sessions, challenges, magic links, authorization codes, OAuth
   tokens and consents of the old ID. Product FKs, WebAuthn and revoked tokens
   repoint to the prod ID; revocations survive. Re-login is expected.
5. Confirm preprod identity access and product continuity. The synthetic fixture
   gate expects users 9 / WebAuthn 22 / collisions 0; these are test baselines,
   not a substitute for checking live snapshot counts. A repeat import is a no-op.
6. Only then arm `IDP_SYNC_SCHEDULE_ENABLED=true`. Daily schedule `40 4 * * *`
   uses real import and **always empty rekey and client allowlists**, with no manual CONFIRM.
   Any new collision therefore stops the scheduled import for manual review.

The JSON includes `synced_users`, `synced_webauthn`, `rekeyed`,
`preprod_only_kept`, `post_users`, `post_webauthn`, `rekey_dropped_sessions`,
`rekey_moved_webauthn`, `consents_upserted`, `consents_removed`, `clients_upserted`,
`clients_removed`, `clients_skipped_confidential`, `rekey_pairs`,
and `outcome`. Job completion alone is not
acceptance: the expected termination audit must also be available and valid.

## Consent convergence and client mapping

For each prod user, preprod has exactly the prod grants on mapped clients: a
missing grant still shows the consent screen, including for a newly imported
user. No trusted-client flag or consent bypass is introduced.

The client map no longer ships in this repository. Each participating app owns a
registration ConfigMap `idp-registration-<owner-id>` in the platform-owned
namespace `sentropic-idp-sync-registrations` (see
[deploy/k8s/idp-sync-registrations](../../k8s/idp-sync-registrations/README.md)),
carrying the mandatory key `client-map.csv` with the exact header
`prod_client_id,preprod_client_id`. The sync's first init container
(`collect-registration`, pinned Node 24 image, projected short-lived API token)
lists ConfigMaps in that namespace only, validates the contract, aggregates the
rows deterministically and writes the per-run snapshot — covered by its own
`SHA256SUMS` — into a memory `emptyDir` mounted read-only at `/registration`. The
importer verifies that snapshot before any SQL and loads the single collected
map. Source and target client IDs are unique across **all** registrations, and
every target must exist after the allowlisted client pass; an invalid or
duplicated map aborts the run with typed errors (`client_map_invalid`,
`client_map_duplicate`, `registration_*`). A header-only collected map is a
valid empty state: the identity sync succeeds with zero consent mutations, while
an absent source or failed discovery never reads as empty
(`registration_integrity_failed` / `registration_source_unavailable`).

The collector also reads the platform-owned `registration-authority` ConfigMap
in the registrations namespace — key `client-map-authority.csv`, exact header
`owner_id,prod_client_id,preprod_client_id`, excluded from the registration
selector. A registration row is accepted only when its exact (owner, prod
client, preprod target) triple is listed in the authority. A missing or invalid
authority, an unknown owner, or any out-of-scope row fails the whole collection
with `registration_unauthorized` — no partial client map is ever produced. The
authority is platform-written (any addition to it needs an owner GO) and never
lives in this repository.

### App registration contract (client map, v1)

Each app repository maintains its own registration through its CI identity:

- validate and replace its provisioned `idp-registration-<owner-id>` ConfigMap
  (`make deploy-idp-registration ENV=preprod` in the owning repo), using the
  existing object's `resourceVersion` for optimistic concurrency — never
  force-recreate;
- empty the registration to withdraw (`make remove-idp-registration
  ENV=preprod`), then drain affected runs; permanent deregistration also removes
  the platform authorization and per-app RBAC.

Adding a previously authorized row needs only app CI; adding a new client
identity requires platform authorization in `registration-authority` first.
Limits: 64 registrations, 1,024 map rows, 32 KiB per source, 512 KiB combined.

### Cut-over checklist (before merge / before the first enabled run)

- The platform provisions the registrations namespace, the reader Role/RoleBinding,
  the `registration-authority` ConfigMap and the per-app registration ConfigMaps
  **from its own private manifests** — platform manifests are never applied from
  this repository (`deploy/k8s/idp-sync-registrations` is a reference copy only).
- The authority is seeded with every participating owner's exact
  (owner, prod client, preprod target) triples, and each registration is seeded
  with its current pair(s), so the first collected snapshot is semantically
  equivalent to the previous static map.
- A collector-only dry run against the real namespace succeeds and its snapshot
  verifies (`registration_sources` / `client_map_rows` match the seeded state).
  Do this **before merge**: otherwise the next run collects a valid but empty
  map, which is a green no-op that silently stops consent propagation.
- App writer Role/RoleBindings (get/update on the app's own registration only)
  are granted by the platform only after the authority is enforced and seeded —
  the collector now enforces it — and the grant itself remains a platform
  decision requiring an owner GO.

The same repeatable-read export includes `users.csv`, `webauthn.csv`,
`consents.csv`, `clients.csv` and `snapshot.csv`, all covered by SHA256SUMS.
Snapshot fields are UTC timestamp, user count, WebAuthn count, consent count and
client count. The reader has six consent-column and fourteen client-column grants,
plus client_id/has_secret on the prod-owned `idp_oauth_client_secret_presence`
security-barrier view, provisioned by the same protected reader Job. Raw client
hash and row-ID reads are denied, including removal of an older column hash grant.
Client export contains `has_secret`, never the secret hash or prod row ID; its
import requires the exact CSV header with PostgreSQL `HEADER MATCH`.

The importer maps consent client IDs and copies tenant IDs, scopes and timestamps
exactly. It updates changed grants and deletes grants absent from prod for
imported users on mapped clients, including revocations. Preprod-only users'
grants and grants on unmapped clients stay intact. Rekeying drops the duplicate's
grants; consent sync recreates explicit prod grants under the prod user ID.
Audit counts `consents_upserted` and `consents_removed` report actual changes;
an unchanged rerun reports 0/0. Failed maps and postconditions emit only
`consent_client_missing` or `consent_postcondition_failed`.

The sync run delivers its own importer before Job creation; it does not depend
on the general `deploy-preprod` app rollout succeeding. This keeps the five-file
export manifest and importer aligned even after a skipped app deployment.
The preprod CI identity must be allowed to apply the scoped sync resources,
including its SQL ConfigMap. Manifest validation remains strict.
After merge, s-conductor dispatches a dry-run and then an approved real run.

## OAuth client convergence

The client pass runs after identities and before consents in the same transaction.
Only `ALLOWED_CLIENTS` may change. An absent requested source aborts with
`client_source_missing`; preprod-only clients are preserved. There is no managed
deletion allowlist in this version, so `clients_removed` is always zero.

[host-map.csv](../../k8s/overlays/preprod/idp-identity-sync/host-map.csv) is the sole
rewrite policy for this pass: `immo.sent-tech.ca`, `sentropic.sent-tech.ca`,
`auth.sent-tech.ca` and `pages.sent-tech.ca` map to their `preprod.` hosts. The
existing ingress/config overlays already declare the sentropic/auth pairs; bundle
tests verify agreement for every mapped host the prod ingress declares. Immo and
Pages live in separate tenants/repositories, so the sentropic overlays declare no
ingress for them; their pairs are owner-declared and skipped by the
ingress-agreement check.
Exact HTTPS authorities in redirects and resource indicators are rewritten;
ports, paths and queries survive. External callbacks (including
`https://claude.ai/api/mcp/auth_callback`) remain byte-identical. Already mapped
preprod hosts remain unchanged. Unmapped sent-tech.ca hosts, userinfo, fragments,
backslashes, invalid percent escapes, empty/invalid DNS labels, DNS terminal dots,
noncanonical/invalid IPv4, insecure URIs and ambiguous maps fail with `client_policy_invalid`.

Public clients require `none`, no secret and PKCE. Inserts get a fresh preprod
row ID and a null hash. Existing confidential clients require a matching
basic/post method and an independent non-null preprod hash, preserved exactly.
New confidential clients are skipped and counted as `clients_skipped_confidential`;
this sync does not provision their independent secret. The registration contract
is `api/src/scripts/oauth-register-client.ts`; automated preprod confidential
secret provisioning is not implemented by this flow and requires a separate
governed CD integration. Changing a client's classification fails closed.
This pass accepts the registered authorization_code/code shape; unsupported
grant/response configurations fail for review rather than broadening access.

Configuration, scopes, tenant and timestamps converge on changed rows only.
Preprod-only divergences are explicit and asserted: the public PKCE `immo-mcp`
row adds `refresh_token` and `offline_access` for the refresh rollout; production
remains authorization-code-only. Offline consent evidence is never imported.
The same client additionally
carries `immo:artifacts:read` and `immo:artifacts:write` (owner decision, immo
artifacts; preprod only). The scopes are appended to the desired state after the
prod convergence in `client-policy.sql`, so the exact client postcondition asserts
them and an unchanged rerun stays a no-op; the prod row keeps its three immo scopes.
Null tenants become `sentropic`; unknown tenants fail closed. Owners bind to
existing synced preprod users, or null if absent. Existing IDs/hashes, whole
unselected client rows and signing keys are verified unchanged. Desired client
configuration is checked exactly; tampering emits `client_postcondition_failed`
or `dv5_invariant_changed`, rolling back identities, clients and consents together.

The synthetic `immo-mcp` acceptance uses public PKCE, the external Claude callback,
scopes `immo:read`, `immo:search`, `immo:documents:read` plus the preprod-only
`immo:artifacts:read` and `immo:artifacts:write`, and rewritten resource
`https://preprod.immo.sent-tech.ca/mcp`. The SQL gate passes its committed row
to the real authorize handler and proves 302 to preprod login, missing-client
400 and rejection of the prod resource. Live acceptance follows owner-approved CD;
local tests and PR CI never run the real sync.
The immo host pair is owner-declared in the build brief; immo lives in a separate
tenant/repository. Its DNS, ingress and configured MCP audience require validation
by that tenant during the owner-gated CD acceptance. The `pages` pair follows the
same rule (owner decision 30/11, Pages v0, hosted by stp-apps): its DNS, ingress
and configured callback require validation by that tenant during the owner-gated
CD acceptance.

## Workload exchange-policy convergence (2-IdP)

The service pass runs after the client pass in the same transaction
(`service-policy.sql`, then `sync-services.sql`). Its desired state is the static
reviewed policy in `service-policy.sql` — the export side is untouched and no
secret material transits from prod. In preprod, the **only creation/rotation path**
is the named-Secret identity sync, not `oauth-provision-exchange-client` or
`oauth-rotate-service-client`. Before the policy snapshot, `register-workload.sql`
creates only `immo-mcp-workload` or replaces its hash if the existing row is active.
The importer validates exactly 64 lowercase hex characters (no newline), hashes
them in its shell process, unsets the clear value, and sends only the hash to psql.
Malformed input returns `workload_credential_invalid` without executing SQL.
An unchanged Secret is a no-op. A changed Secret rekeys the active row on commit,
immediately invalidating the old credential; dry-run rolls the change back.
A revoked row stays revoked and is skipped without blocking identity sync.
No Secret means policy-only convergence; a missing row is `services_skipped_missing`.
The following policy pass preserves all ids/hashes and unrelated clients
(`service post-condition failed` otherwise). Prod audiences are rewritten through
the client host-map. See [CRED_CYCLE.md](CRED_CYCLE.md) and the
[owner runbook](../../k8s/README.md#radar-preprod-mcp-workload-rfc-8693).

## Failure and rollback

On import SQL/integrity/freshness failure, no transaction commits. Inspect the
validated failure code and UUID-only rekey pairs; never publish raw diagnostic files or CSVs.
Export failure re-suspends prod; the workflow skips the dependent import.

To reverse a **committed** import, first disable scheduled runs and stop preprod
writes through the existing tenant maintenance process. Record the import Job
name and recover `s3://<preprod-pgbackup-bucket>/pre-idp-sync/<job-name>.dump`
with an authorized preprod recovery identity. Verify a scratch restore using
the existing database restore procedure before restoring the preprod database.
The dump is a full database rollback and discards writes since capture; it is
not a selective IdP undo. This workflow does not automate restoration. Keep
prod credentials out of recovery, then validate identities/product rows and
re-enable writes only after operator acceptance. Confirm actual backup retention
before every real run; relay two-day retention does not cover these dumps.

## Local gates

```sh
make test-idp-sync-selftest ENV=test-idp-sync
make test-idp-sync-sql ENV=test-idp-sync
```

Pinned containers perform kustomize rendering, mocked CI controls and isolated
Postgres tests. The SQL gate runs the CronJob's actual `export-prod.sh`, including
five-file SHA256SUMS generation, then the import Job's actual shell validator and
SQL through a committed `immo-mcp` upsert and an unchanged rerun. The
registration suite covers the collected-map contract with synthetic fixtures:
deterministic merge, header-only and zero-source empty states, metadata and
payload rejections, cross-source duplicates, limits, bounded pagination and
snapshot tampering. Missing or duplicate map entries, unexpected files and
checksum tampering fail closed; a header-only collected map syncs with zero
consent mutations. Selftests also check Node and shell syntax. No Python or
cluster access is used.
