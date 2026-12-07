# IdP identity sync — credential cycle

Secret values belong in ignored 0600 `.env` recovery files and
namespace-scoped Kubernetes Secrets. GitHub holds no sync credential: the
workflow keeps only the cluster-free `selftest` job. This record contains
identity IDs, names, scopes and dates only. Do not commit values, kubeconfigs,
plaintext Secret manifests or CSV snapshots. The governing record is the
[preprod credential governance runbook](../../../docs/runbooks/preprod-cred-governance.md);
this file keeps the protocol detail (grants, scopes, rotation procedure).

## Delegations and expiry

| Identity / SA | Namespace | Delegated operations | GitHub secret / material | Expiry and owner |
| --- | --- | --- | --- | --- |
| `sentropic-ci-idp-bundle-prod` | `sentropic` | None after the native cut-over (bundle CD gone); deleted from GitHub and in-cluster at GO-REVOKE | None — was `KUBE_CONFIG_DATA_IDP_BUNDLE_PROD` in `sentropic-idp-prod` | Delete at GO-REVOKE; no successor (no GitHub prod identity remains) |
| `sentropic-ci-trigger-idp-export` | `sentropic` | None after the native cut-over; deleted from GitHub and in-cluster at GO-REVOKE (SA deletion invalidates its TokenRequest tokens) | None — was `KUBE_CONFIG_DATA_IDP_TRIGGER_PROD` in `sentropic-idp-run` | Delete at GO-REVOKE, after two good native runs |
| Existing preprod CI SA (record actual identity at bootstrap) | `sentropic-preprod` | Existing tenant deployment rights (sibling workflows); no sync role | `KUBE_CONFIG_DATA_PREPROD` in `sentropic-idp-run` stays (shared) | Existing credential register; verify expiry and renew before arming |
| `sentropic-idp-export` pod SA | `sentropic` | No API token mounted; PostgreSQL connection using reader Secret; relay writer via env | `sentropic-idp-identity-reader`, `sentropic-idp-relay-writer` | Pod SA has no issued workflow token; material rotates every 90 days |
| `sentropic-idp-sync` pod SA | `sentropic-preprod` | No API token mounted; preprod app DB, preprod rollback bucket, relay read only | `sentropic-postgres`, `sentropic-pgbackup`, `sentropic-idp-relay-reader` | Tenant governs existing DB/backup material; relay rotation 90 days |
| `idp_identity_reader` PG role | Prod app DB | LOGIN, read-only, connection limit 2, statement timeout 60 s, exact column SELECT (users 13, WebAuthn 10, consents 6, clients 14, presence view 2); no raw client hash/ID | `sentropic-idp-identity-reader` keys PGUSER/PGPASSWORD | Tenant-generated password; record issuance and rotate ≤90 days |

The bundle identity is privileged within the tenant: Kubernetes create permissions
cannot be restricted by resource name. After GO-REVOKE both identities and
their bindings are deleted in-cluster. Until then their kubeconfigs are retained
unused only as emergency-revert material. The tightened platform-applied VAP
denies any CronJob field change — `suspend` included — to everyone except the
platform admin; tenant identities retain no `cronjobs` create/delete in prod
after revocation, so the VAP's UPDATE-only scope leaves no delete/recreate bypass.

Client grants and the prod-owned boolean presence view are provisioned
idempotently by the same protected reader Job. An older raw-hash column grant
is explicitly revoked; direct raw-hash and row-ID reads remain denied.
The relay exports client configuration and only boolean secret presence; it
never carries a prod client secret hash or signing key. Existing confidential
preprod clients keep their independent hash. New confidential clients are
skipped; this flow has no confidential preprod secret-provisioning step. The
registration contract is `api/src/scripts/oauth-register-client.ts`; a dedicated
governed CD integration is outside this PR. Public
PKCE clients use none/null. Client selection requires an explicit `ALLOWED_CLIENTS`
dispatch input (empty on schedule); no deletion is enabled. Verify changed/skipped
client counts in the protected dry-run before any owner-approved real dispatch.
The tenant administrator's kubeconfig stays operator-local; only the bounded
delegated workflow SA kubeconfigs listed above enter protected CI environments.

TokenRequest kubeconfigs use bounded tokens, not legacy ServiceAccount token
Secrets. Keep a 0600 recovery kubeconfig outside git and record its SA UID and
actual token expiry in the tenant credential register. Issue replacements before
expiry and update the matching GitHub environment secret. To revoke all tokens,
the tenant admin deletes/recreates the SA (new UID); removing the RoleBinding
cuts authorization immediately. Re-run the protected preflight and admission gate
after restoring delegation. Never prolong a token past the 90-day ceiling.

## Four locations and reconciliation

Locations are (1) central `/home/antoinefa/src/sentropic/.env`, (2) tenant `.env`
and (3) Kubernetes Secret — GitHub holds no sync material. Central and tenant
refer to the **same** sentropic file in this repository; there is no second
independent copy. Use the same variable names for recovery material.

| Identity | OVH user id | Central / tenant `.env` variables | GH Environment secrets | k8s Secret / namespace | Rewritten by | Rotation due |
| --- | --- | --- | --- | --- | --- | --- |
| Relay writer `user-sSSdQkbNnDxM` | 827478 | `SENTROPIC_IDP_RELAY_WRITER_S3_ACCESS_KEY`, `SENTROPIC_IDP_RELAY_WRITER_S3_SECRET_KEY` | None — platform-minted, deleted from `sentropic-idp-prod` at GO-REVOKE | `sentropic-idp-relay-writer` / `sentropic` | Platform governed deposit | 2027-01-01 (minted 2026-10-03, 90 days) |
| Relay reader `user-4W6sWxBEsS3W` | 827480 | `SENTROPIC_IDP_RELAY_READER_S3_ACCESS_KEY`, `SENTROPIC_IDP_RELAY_READER_S3_SECRET_KEY` | None — never in GitHub; platform-deposited from recovery storage | `sentropic-idp-relay-reader` / `sentropic-preprod` | Platform governed deposit | 2027-01-01 (minted 2026-10-03, 90 days) |
| Prod PG reader `idp_identity_reader` | N/A | `SENTROPIC_IDP_IDENTITY_READER_PG_PASSWORD` | None — tenant-generated, deleted from `sentropic-idp-prod` at GO-REVOKE | `sentropic-idp-identity-reader` / `sentropic` | Tenant standalone provision Job (`ALTER ROLE ... PASSWORD`) | Record actual mint date; +90 days maximum |
| Bundle/trigger TokenRequest kubeconfigs | N/A | Tenant registry records kubeconfig path and token expiry; ignored 0600 files, retained unused as revert material | None — `KUBE_CONFIG_DATA_IDP_BUNDLE_PROD` / `sentropic-idp-prod` and `KUBE_CONFIG_DATA_IDP_TRIGGER_PROD` / `sentropic-idp-run` deleted at GO-REVOKE | N/A: no token Secret | None (identities deleted in-cluster at GO-REVOKE) | Actual server expiry, ≤90 days |
| Existing preprod CI, DB and backup credentials | Existing tenant register | Existing tenant recovery variables | `KUBE_CONFIG_DATA_PREPROD` / `sentropic-idp-run` stays; DB/backup values are not consumed by this sync | Preprod `sentropic-postgres`, `sentropic-pgbackup` | Existing tenant credential pipeline | Follow existing register; verify before real sync |

All relay Secrets use `S3_ACCESS_KEY`, `S3_SECRET_KEY`, `S3_BUCKET`, `S3_ENDPOINT`,
`S3_REGION`. Governed target is `sentropic-idp-identity-relay`, endpoint
`https://s3.bhs.io.cloud.ovh.net`, region `bhs` (recovery names
`SENTROPIC_IDP_RELAY_S3_BUCKET`, `SENTROPIC_IDP_RELAY_S3_ENDPOINT`,
`SENTROPIC_IDP_RELAY_S3_REGION`). The PG Secret uses `PGUSER=idp_identity_reader`
and `PGPASSWORD`; the provision Job reads it as `RO_PASSWORD` via psql `\getenv`.

Writer scope: Put/Get/AbortMPU/ListParts on `idp-identity/*`, plus ListBucket,
GetBucketLocation and ListMPU; no delete. Reader scope: GetObject on that prefix,
ListBucket/GetBucketLocation; no write/delete. Bucket owner 827476 has no S3 keys.
Source: poc-k8s `docs/runbooks/preprod-cred-governance.md`, IdP relay entry dated
2026-10-03. Neither bucket ownership nor lifecycle can be changed by these keys.

## Rotation and verification

Rotate every 90 days, or immediately on suspected exposure, one identity at a time.

1. The platform mints a new S3 credential for the same OVH user/policy with
   `POST /cloud/project/{P}/user/{id}/s3Credentials`; keep the old key valid.
2. Update central/tenant recovery without printing values. The platform deposits
   both relay Secrets; the tenant deposits only the PG reader Secret.
   Confirm each key's least-privilege policy and unchanged bucket/prefix.
3. Run one platform forced export Job and one one-off dry-run import Job;
   confirm export upload, pointer fetch, rollback dump upload and
   `outcome=rolled_back` audit all pass.
4. Only then revoke the previous S3 credential with DELETE and record verification,
   rotation date and the next +90-day due date. User and policy survive rotation.

For the PG reader, the tenant generates fresh material into protected storage,
updates the recovery file and the `sentropic-idp-identity-reader` Secret, then
runs the standalone provision Job. Updating a Secret alone does not change
PostgreSQL's live password: the provision Job performs the idempotent ALTER.
Do not run exports during this transition; confirm provision completion and a
fresh forced export plus dry-run import before recording success.

Existing preprod DB/backup credentials remain under their own rotation process;
confirm that process also updates the live DB role. Retirement requires the
platform to suspend both CronJobs, removing tenant Secrets, then revoking relay
credentials under platform governance. Do not delete the shared
preprod backup identity as part of retiring this sync feature.

## Workload client rotation (2-IdP)

The `immo-mcp-workload` secret is environment-specific, server-side, and never
committed or returned to the public MCP client. **Preprod uses only the named-Secret
identity sync for creation and rotation.** Pause scheduled sync dispatches during
rotation so a scheduled committing run cannot race the reviewed dry-run.
Replace the 64-lowercase-hex value (no newline) in the ignored 0600 central `.env`
line `IMMO_MCP_WORKLOAD_CLIENT_SECRET` (the source of truth), update the same-named
GitHub environment secret in `sentropic-idp-run`, then run the protected
`idp-workload-secret.yml` workflow on `main`. It idempotently applies Secret
`immo-mcp-workload`, key `IMMO_MCP_WORKLOAD_CLIENT_SECRET`, in `sentropic-preprod`.
Verify only its name, namespace, configured status and eight-hex SHA-256
fingerprint in the output; never print the value. Then run the protected sync
dry-run and committing import. The sync hashes locally and rekeys the active
row transactionally: the new credential works and the old credential stops
authenticating immediately on commit. Coordinate radar's namespace-local copy
and restart/reload its consumer after commit. Retain the source Secret only as
the authoritative current value; every rotation must update it first. Do not
use the generic rotation target against preprod (it would leave a stale Secret).
Revocation sets `service_clients.revoked_at`; sync never reactivates a revoked
row and continues even if its old Secret remains. Remove the preprod source
Secret and radar copy through the owner process when revoking access; restoring
access requires separate explicit owner authorization. No user/public-client
credentials rotate. Resume scheduled dispatches after verification. For other environments, rotate with
`make oauth-rotate-service-client CLIENT_ID=immo-mcp-workload ENV=<env>`
(single-secret cutover) and prove the effect: the rotated credential exchanges
successfully while the previous hash no longer authenticates, with no rotation
of user credentials or of the public `immo-mcp` client identity. Revocation sets
`service_clients.revoked_at`; the exchange handler rejects revoked clients
before any policy check. Fixture hashes (`synthetic-*-workload-hash`) are
test-only markers and never valid operational secrets.

## Workload client creation (2-IdP, M3)

Preprod first-time creation uses the same named-Secret sync described above;
the generic provisioner refuses preprod audiences/issuer. There is no second
preprod bootstrap path. Creation follows `.env` → GitHub environment secret
`IMMO_MCP_WORKLOAD_CLIENT_SECRET` in `sentropic-idp-run` → protected manual
`idp-workload-secret.yml` on `main` → named-Secret sync (dry-run, then committing
import). The workflow reads `KUBE_CONFIG_DATA_PREPROD` through the same protected
environment as identity sync; no local cluster kubeconfig is needed. Materializing
the Secret alone does not register or rotate the database client.
In other environments (including prod), use the protected
idempotent path — never a manual SQL edit:

```sh
make oauth-provision-exchange-client ENV=<env>
```

with the secret supplied through the protected channel only
(`OAUTH_WORKLOAD_CLIENT_SECRET`, ≥32 chars, stored in the ignored 0600
`.env` / protected GitHub environment / namespace Secret — never committed,
never printed). Optional overrides: `OAUTH_WORKLOAD_CLIENT_ID` (only
`immo-mcp-workload` is creatable), `OAUTH_WORKLOAD_SUBJECT_AUD`,
`OAUTH_WORKLOAD_TARGET_AUD`. The script creates solely the named workload row
with the search-only exchange policy and refuses a conflicting
identity/policy instead of overwriting (converge policy through the reviewed
sync pass); the public `immo-mcp` row is never touched. Replay is a verified
no-op. Cycle: create → verify exchange → record secret location and creation
date in the tenant credential register → rotate ≤90 days → verify reprise
(authenticate with the current secret after every rotation before recording
success).

## Other service clients (client_credentials)

This record governs only the exchange workload. A `client_credentials` service client
without an exchange policy is provisioned, in preprod and prod, only by the Job of
`make oauth-register-service-client-job` (procedure and 90-day cycle in `docs/secrets.md`).
That provisioner refuses `immo-mcp-workload` and every row with an exchange policy, so it
never competes with the named-Secret sync, and the sync leaves those rows untouched.
