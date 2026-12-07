# IdP identity sync prod → preprod

This CD flow preserves prod `users.id` as the IdP subject in preprod. It copies only
the reviewed users/WebAuthn columns, explicit OAuth consents and allowlisted
OAuth client configuration. Existing preprod client secrets, unselected clients,
signing keys and authentication state of users whose IDs do not change stay intact.

## Flow and ownership (platform-applied)

GitHub never touches prod: the sync workflow keeps only the cluster-free
`selftest` job. The platform applies both CronJobs, mints and deposits the
relay credentials, and is the only identity allowed to change any CronJob field
once the tightened admission policy is live. The prod export and the preprod
import then fire natively on their final schedules:

1. The prod export (`sentropic/sentropic-idp-identity-export`, `0 4 * * *`
   UTC, `suspend: true` as shipped) produces the relay files plus `SHA256SUMS`
   exactly as before, then publishes atomically: the run files land in
   `idp-identity/runs/<run_id>/` (the export Job name via `job-name` fieldRef,
   recorded in `/work/LATEST`) and the `idp-identity/LATEST` pointer is uploaded
   **last**. A failure before the pointer write leaves the previous complete run
   addressable. The six run files travel as six single-source `cp` lines in a
   generated `/work/upload.s5cmd` command file (fail-closed when any file is
   missing), executed with `s5cmd run` — the mirror of the preprod fetch
   pattern — because `s5cmd cp` takes exactly one source and one destination.
2. The preprod import (`sentropic-preprod/sentropic-idp-identity-sync`,
   `40 4 * * *` UTC, `suspend: true` as shipped) fetches the pointer first
   (`fetch-pointer`), validates the run id (`^[A-Za-z0-9._-]+$`, fail-closed),
   then fetches exactly `runs/<run_id>/` (`fetch-run`). It never reads a
   partially uploaded prefix and never reads the old `latest/` path again.
   Scheduled semantics are frozen in the manifest: `DRY_RUN="0"` on both the
   replica-sync init container and the import container, `MAX_SNAPSHOT_AGE_S`
   `"3600"` on both, empty client allowlist, no rekey allowlist.
   Checks run before the SQL transaction and the two phases stay in one
   transaction under the existing advisory lock.
3. The Job's first init container (`collect-registration`) discovers and
   validates the app registrations in `sentropic-idp-sync-registrations` and
   writes the per-run snapshot to `/registration`. Before downloading the relay,
   the next init containers dump the complete preprod database in custom format
   and upload `pre-idp-sync/<job-name>.dump` using the
   **preprod** `sentropic-pgbackup` Secret's bucket and identity.
4. The importer checks the relay file manifest and checksums, the registration
   snapshot manifest (`registration-verify.sh`), snapshot age (3600 s) and the
   `LATEST → runs/<run_id>/` binding before completing one SQL transaction.
   A late or failed export fails closed as a Failed Job (`stale_snapshot`,
   `integrity_failed`, `invalid_manifest`, …) with `backoffLimit: 0`; the
   platform job-failure watch picks it up. Exceptional runs (dry-run, reviewed
   allowlists) use only the one-off [import-job.tmpl.yaml](import-job.tmpl.yaml),
   applied by the platform or the operator — never by CI, never on a schedule.

Prod writes with the relay writer; preprod reads with a separate read-only relay
identity. Neither prod database credentials nor the writer enter preprod.

The relay contains personal data. It is dedicated to this tenant, uses TLS and
AES256 at rest, has no versioning or object lock. Completed runs expire after
seven days on prefix `idp-identity/runs/`; `idp-identity/LATEST` is overwritten
daily. The relay is a transfer location, not a rollback archive.

## Platform steps P1..P5 (one qualification, joint activation)

P1 — the platform applies [vap-ci-trigger-suspend-only.yaml](vap-ci-trigger-suspend-only.yaml)
and its Deny binding **before any unsuspend**, as-is: the cluster-admin group
`system:masters` is exempt. Every non-admin UPDATE that changes any
spec or metadata field of the prod export CronJob — schedule, jobTemplate,
`suspend` included — is denied; the `system:masters` group is exempt. Tenant CD
never applies admission resources.

P2 — credentials, mint and deposit. The platform mints and deposits only the
two S3 relay identities: writer `sentropic-idp-relay-writer` / `sentropic`
(Put/Get/List on `idp-identity/*`, no Delete) and reader
`sentropic-idp-relay-reader` / `sentropic-preprod` (Get/List only), and records
them in the [governance runbook](../../../docs/runbooks/preprod-cred-governance.md).
The sentropic tenant generates the PG reader password, deposits Secret
`sentropic-idp-identity-reader` / `sentropic`, applies the
`sentropic-idp-reader-role-sql` ConfigMap and runs the standalone
[reader-role-provision-job.tmpl.yaml](reader-role-provision-job.tmpl.yaml) Job
to Complete. These tenant steps on the prod IdP database are prod acts: they
belong to the owner GO for the prod line, not before it.
Ensure `sentropic-postgres/POSTGRES_PASSWORD` is the live app-role password and
confirm the backup identity accepts `pre-idp-sync/<job-name>.dump`.

P3 — the platform applies both final CronJobs **still suspended**, and flips
`suspend` to `false` only at the GO lines below.

P4 — qualification, once, no recurring forced exports: one forced export Job
from the suspended prod CronJob → Complete with a fresh `LATEST` pointer; one
one-off dry-run import Job from the template → `rolled_back`.

P5 — joint activation, same day, prod first. GO-PROD-SCHEDULE unsuspends the
prod export CronJob (nightly 23:00 Montreal / 04:00 UTC, tenant PG reader steps
included); GO-PREPROD-NATIVE unsuspends the preprod import CronJob 40 minutes
later (04:40 UTC). The preprod line cannot be granted alone: if the owner
refuses the prod line, the preprod import stays suspended (it would otherwise
fail daily on a stale relay). GO-REVOKE follows only after two consecutive good
native runs (native-schedule export Complete **and** import `committed` with
valid audit, freshness within the hour): the sentropic side deletes the GitHub
secrets and variables listed in [CRED_CYCLE.md](CRED_CYCLE.md), the platform
deletes the cluster trigger and bundle identities and revokes the old relay
writer key. The shared `sentropic-idp-prod` and `sentropic-idp-run`
environments and `KUBE_CONFIG_DATA_PREPROD` stay (sibling workflows use them).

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
validated failure code; never publish raw diagnostic files or CSVs. Suspending
a CronJob is now a platform-admin act (the tightened VAP denies it to everyone
else); the rollback runbook names the platform admin as the suspend actor.

To reverse a **committed** import, the platform suspends both CronJobs first,
then stops preprod writes through the existing tenant maintenance process.
Record the import Job name and recover
`s3://<preprod-pgbackup-bucket>/pre-idp-sync/<job-name>.dump` with an
authorized preprod recovery identity. Verify a scratch restore using
the existing database restore procedure before restoring the preprod database.
The dump is a full database rollback and discards writes since capture; it is
not a selective IdP undo. No repo job automates restoration. Keep
prod credentials out of recovery, then validate identities/product rows and
re-enable writes only after operator acceptance. Confirm actual backup retention
before every real run; the seven-day relay retention does not cover these dumps.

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

### Runner-image rule

The prod export runner (`export-replica`) uses the prod serving API digest,
the same image the prod `api` Deployment serves. Never pin it to a frozen
image: the frozen G7 pin lacks the replica runners
(`identity-replica-export.js`), so the export exits `MODULE_NOT_FOUND`.
The selftests tie the runner to the rendered parent's `api` Deployment pin,
so the runner cannot drift to an image the prod API does not serve.

After every prod API digest change (prod deploys are owner-approved manual
acts), the operator asks the platform to re-apply
`sentropic/sentropic-idp-identity-export`. Under the admission policy only
the platform admin may change that CronJob. The platform renders it at the
main SHA, checks that the diff is limited to the expected image, applies it
as admin with the `suspend` state unchanged, and sends a receipt. Continuous
deployment never touches the prod CronJob.

When the prod deploy carries an identity schema migration, the re-apply
belongs to the same deploy window, so no export runs between the two.

CI pairing: a PR that moves the `overlays/prod` API pin without moving the
export runner image fails the selftests. A prod pin move must update together
`overlays/prod` (kustomization), the export `cronjob.yaml`,
`bundle-checks.mjs` `prodApiImage`, and the artifact-content
`bundle.selftest.mjs` prod pins.

Detection limits: there is no automated live-vs-main drift check. The only
backstop is the platform job-failure watch. An export that breaks (for
example on a schema mismatch) ends as a Failed Job and is reported. A silent
lag that still exports successfully is not detected.

### Inert TEM placeholder on the replica runners

Both runner containers (`export-replica` in prod, `replica-sync` in preprod
and in the one-off [import-job.tmpl.yaml](import-job.tmpl.yaml)) bundle the
full API env module, whose schema parse runs at module load and requires
`SCW_TEM_SECRET_KEY`. Neither runner ever sends mail — the shipped bundles
carry no TEM/email client and never read the value at runtime — so each
runner container sets an inert literal,
`SCW_TEM_SECRET_KEY: "unused-by-identity-replica-runner"`. It is
deliberately a literal, never a `secretKeyRef` and never a real email
secret (least privilege). The selftests pin the literal on both runner
containers and keep the one-off template in step with the preprod CronJob.

Follow-up: make the runners parse a narrowed env (only `DATABASE_URL` and
their own options) instead of the shared API schema, then remove the
placeholder.
