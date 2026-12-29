# OVH Kubernetes deployment (tenant)

This directory ships the tenant-owned manifests for the `sentropic` workload
on the shared **poc-k8s** OVH Kubernetes cluster
(<https://github.com/rhanka/poc-k8s>).

The **namespace, ResourceQuota, LimitRange, NetworkPolicy baseline** are owned
by the cluster operator and live in
[`poc-k8s/tenants/sentropic/`](https://github.com/rhanka/poc-k8s/tree/main/tenants/sentropic).
Apply them first; the Makefile in this repo will not create them.

## Layout (kustomize base + overlays, since BR-55a)

The manifests are a **kustomize base + overlays**: `base/` holds the
namespace-agnostic resources (listed below); `overlays/prod/` sets
`namespace: sentropic`, adds the ingress, and is what `make k8s-deploy` applies
(`kubectl apply -k deploy/k8s/overlays/prod`). Per-release image pins go in the
overlay (BR-55c/d); the preprod overlay is `overlays/preprod/` (BR-55b — see
"Preprod overlay" below), the validation overlay comes in BR-55e. The old
`K8S_INGRESS=1` gate is gone — the ingress is part of each tier overlay.

## Files (under `base/`, except the ingress which is in `overlays/prod/`)

The prod and preprod overlays also include dormant `idp-identity-sync/` bundles
for CD-driven identity export/import. Bootstrap ownership, dry-run acceptance,
rollback and credential rotation are documented in
[the IdP sync runbook](../ci/idp-identity-sync/README.md) and
[its credential cycle](../ci/idp-identity-sync/CRED_CYCLE.md).

- `10-rbac.yaml` — namespace-scoped ServiceAccount. Public GHCR images require
  no image pull credentials.
- `15-networkpolicy.yaml` — workload-scoped ingress allowances for the
  tenant default-deny baseline: api -> postgres, ui -> api, pgbackup -> postgres,
  and the cluster Traefik namespace -> ui (public ingress).
- Egress posture (A-LIVE W2). The tenant baseline is ingress-only, so only
  `artifact-content` is egress-isolated: workers on TCP 5173 (labelled
  `sentropic.dev/artifact-binding` in `sentropic-artifact-builders`), DNS, and its
  own Postgres. The API is not egress-isolated, so it already reaches the npm relay
  (:4873, gated by the relay ingress that k8s owns) and the Kubernetes API.
  Any Egress policy on the API isolates it. Such a policy must keep the relay,
  the Kubernetes API, DNS, Postgres, the IdP and HTTPS providers. The test
  `make test-artifact-content-manifests` enforces this.
- SG4b handoff egress (A-LIVE W7). The builder in the API calls the same-environment
  immo host (`immo.sent-tech.ca` or `preprod.immo.sent-tech.ca`, `/api/v1/artifacts`)
  on TCP 443 through the platform Traefik LoadBalancer. The API is not
  egress-isolated, so no policy is added. In-cluster, kube-proxy sends the LB
  address to the Traefik pods (namespace `traefik`) on websecure TCP 8443, so an
  API Egress policy must allow both the LB on 443 and that 8443 hop.
- Live edge ingress (A-LIVE W9). Each overlay adds
  `allow-immo-content-host-to-artifact-content`: `artifact-content` TCP 8791 (its
  only listener, HTTP and websocket upgrade) admits the immo content host, which is
  the `radar-api` reader pods (`app.kubernetes.io/name: radar-immobilier`,
  `component: api`), from the same environment only: `radar-immobilier` to
  `sentropic`, and `radar-immobilier-preprod` to `sentropic-preprod`. The
  matching egress in the immo namespaces is owned by k8s and immo.
- Supervisor relay ingress (A-LIVE §8.1). The base adds `allow-api-to-artifact-content`:
  `artifact-content` TCP 8791 admits the `api` pods of the same namespace only. It carries
  the supervisor frames and the controller fence push. Any API Egress policy must keep
  this hop. The builders namespace admits `artifact-content` of the same environment on
  TCP 5173 only (owned by k8s).
- `07-sealed-sentropic-pgbackup.yaml` — SealedSecret `sentropic-pgbackup`
  (`S3_ACCESS_KEY`/`S3_SECRET_KEY` reused from DOC_STORAGE, `S3_BUCKET`,
  `S3_REGION`, `S3_ENDPOINT`) for the Postgres backup CronJob.
- `70-pgbackup-cronjob.yaml` — nightly `pg_dump` CronJob uploading one gzip per
  database to `s3://$S3_BUCKET/<db>/<ts>.sql.gz` (see "Postgres backup" below).
- `20-postgres.yaml` — Postgres 17 StatefulSet + headless Service + one volume
  claim template (`data`, 1Gi in the base, `block-standard` pinned by each
  overlay) + ConfigMap (`POSTGRES_DB`, `POSTGRES_USER`). The template stays at
  1Gi because it is immutable: the operator expands the LIVE claim in place
  (`pvc/data-postgres-0`), so the live claim may be larger than the template.
  The resize procedure is
  [the volume expansion runbook](../../../docs/runbooks/postgres-volume-expansion.md).
- `45-postgres-app-dbs-job.yaml` — one-shot, idempotent Job creating the `pages`,
  `pages_rehearsal` and `remote` databases and their owner roles (see
  "Application databases" below). It IS part of the base kustomization, so every
  `kubectl apply -k deploy/k8s/overlays/<tier>-a4` carries it. It has no
  `ttlSecondsAfterFinished`: a completed Job stays, so the next apply is a no-op
  instead of re-running the SQL. It can also be applied on its own and waited on
  explicitly (same file, same effect).
- `30-api.yaml` — `sentropic-api` public GHCR image + ClusterIP
  Service (port 8787) + non-secret ConfigMap. The ConfigMap sets
  `NODE_OPTIONS=--dns-result-order=ipv4first` so Node prefers IPv4 where its
  DNS path honors the option on this IPv4-only POC egress path.
- `40-ui.yaml` — `sentropic-ui` public GHCR image + ClusterIP
  Service (port 5173) + placeholder ConfigMap for future overlays.
- `overlays/prod/ingress.yaml` — public Traefik Ingress for `sentropic.sent-tech.ca`
  (single host → `ui`; nginx proxies `/api`→api:8787) with cert-manager TLS via
  the platform `letsencrypt-prod` ClusterIssuer. Lives in the prod overlay and is
  applied by `make k8s-deploy` (kustomize) — no separate `K8S_INGRESS` flag.

## Preprod overlay (`overlays/preprod/`, BR-55b)

`overlays/preprod/` is the PREPROD tier of the deployment-plane
(`spec/SPEC_DECISION_DEPLOYMENT_PLANE.md`, RATIFIED). It re-stamps the shared
`base/` into the **isolated `sentropic-preprod` namespace** and is what the
preprod CD pipeline applies (`kubectl apply -k deploy/k8s/overlays/preprod`,
wired in BR-55c). It mirrors `overlays/prod/` and diverges only where the tier
requires isolation:

- **Namespace** — `namespace: sentropic-preprod`. The Namespace, ResourceQuota,
  LimitRange and default-deny NetworkPolicy are
  owned by the poc-k8s operator (k8s-ops `#37`/`#39`), like prod. The base ships
  no Namespace resource, so the `namespace:` transformer is sufficient (no
  `$patch:delete`). Postgres is the base StatefulSet re-stamped here → its OWN
  1Gi PVC in this namespace (D3: a separate preprod DB, so preprod migrations can
  never touch prod data).
- **Hosts (D4 nested)** — `ingress.yaml` exposes `preprod.sentropic.sent-tech.ca`
  (→ ui) and `preprod.auth.sent-tech.ca` (→ auth-idp) through the SAME shared
  Traefik LoadBalancer + cert-manager `letsencrypt-prod` ClusterIssuer as prod.
  The base `allow-traefik-to-{ui,auth-idp}` NetworkPolicies are namespace-agnostic
  (`namespaceSelector: traefik`), so they cover the default-deny baseline here
  unchanged.
- **Isolated WebAuthn RP IDs (D11R)** — `patch-api-config.yaml` /
  `patch-auth-idp-config.yaml` (strategic-merge ConfigMap overrides) point the
  host-shaped config at the preprod hosts and set DISTINCT WebAuthn RP IDs
  (`preprod.sentropic.sent-tech.ca` for the api, `preprod.auth.sent-tech.ca` for
  the IdP), each a registrable suffix of its own origin and fully isolated from
  prod's `sent-tech.ca` RP ID. Preprod users are synthetic.
- **Secrets** — the per-tier distinct KEK / DB password / signing keys (D6) are
  operator-authored SealedSecrets in the `sentropic-preprod` namespace (mirrors
  the prod `05-`/`06-`/`07-` pattern, intentionally not in this repo's tooling).

The overlay touches neither `base/` nor `overlays/prod/`: `kubectl kustomize
deploy/k8s/overlays/prod` is byte-identical before and after, so prod never moves
(the deployment-plane decoupling invariant).

## Prerequisites (cluster operator side, in `~/src/poc-k8s/`)

```bash
make kubeconfig                 # ~/.kube/poc.yaml
make apply-platform             # cert-manager + traefik labels
make apply-sentropic            # namespace + RQ + LimitRange + NetPol
```

Images are public GHCR packages under `ghcr.io/rhanka`. No pull secret is
required. Existing registry Secret objects are removed later by the cluster
operator after a separate owner GO; this train does not delete them.

## Secret bundle (operator side, once)

Two namespace-scoped Secrets must exist before applying the manifests:

- `sentropic-postgres` — `POSTGRES_PASSWORD`, plus the three application-database
  owner passwords `PAGES_APP_PASSWORD`, `PAGES_REHEARSAL_PASSWORD` and
  `REMOTE_APP_PASSWORD` (see "Application databases" below). The three are
  referenced by name only; no value belongs in git.
- `sentropic-api` — `DATABASE_URL`, every `*_API_KEY`, `MAIL_HOST`,
  `MAIL_PORT`, `MAIL_SECURE`, `MAIL_USERNAME`, `MAIL_PASSWORD`, `MAIL_FROM`,
  `GOOGLE_DRIVE_CLIENT_SECRET`, `GOOGLE_DRIVE_PICKER_API_KEY`, optional
  Cowork desktop download metadata (`COWORK_DESKTOP_DOWNLOAD_URL`,
  `COWORK_DESKTOP_VERSION`, `COWORK_DESKTOP_SOURCE`,
  `COWORK_DESKTOP_PRERELEASE_URL`, `COWORK_DESKTOP_PRERELEASE_VERSION`), and
  the BR-39e social-login federation credentials consumed by `auth-idp`
  (same `sentropic-api` Secret, via `secretRef` — see
  `deploy/k8s/base/35-auth-idp.yaml`): `GOOGLE_OAUTH_CLIENT_ID`,
  `GOOGLE_OAUTH_CLIENT_SECRET`, `GOOGLE_OAUTH_REDIRECT_URI`,
  `GITHUB_OAUTH_CLIENT_ID`, `GITHUB_OAUTH_CLIENT_SECRET`,
  `GITHUB_OAUTH_REDIRECT_URI`, `MICROSOFT_OAUTH_CLIENT_ID`,
  `MICROSOFT_OAUTH_CLIENT_SECRET`, `MICROSOFT_OAUTH_REDIRECT_URI`,
  `MICROSOFT_OAUTH_TENANT`, `APPLE_OAUTH_CLIENT_ID`, `APPLE_TEAM_ID`,
  `APPLE_KEY_ID`, `APPLE_PRIVATE_KEY`, `APPLE_OAUTH_REDIRECT_URI`,
  `FACEBOOK_OAUTH_CLIENT_ID`, `FACEBOOK_OAUTH_CLIENT_SECRET`, and
  `FACEBOOK_OAUTH_REDIRECT_URI`. All of these are individually optional
  (each provider is feature-OFF — 503 `provider_not_configured` — until its
  full credential set is present); a var missing from `K8S_ENV_FILE` is
  bundled as an empty string, never fabricated, which keeps that provider
  off rather than half-enabling it.

  `APPLE_PRIVATE_KEY` is a multi-line PKCS#8 PEM (the Apple `.p8` key), which
  the plain `KEY=value` `.env` parser used by `k8s-bundle-secret` cannot read
  safely. Store it in `.env` as a **single-line base64** value under
  `APPLE_PRIVATE_KEY_B64` (`base64 -w0 AuthKey_XXXXXXXXXX.p8`, or `base64 <
  file.p8 | tr -d '\n'`); the target base64-decodes it and writes the
  resulting PEM verbatim into the Secret's `APPLE_PRIVATE_KEY` key, so the
  pod always receives a byte-for-byte copy of the original `.p8` file (the
  federation code calls `importPKCS8` on it — see
  `api/src/services/auth/federation/apple-provider.ts`). Only the base64
  form is ever read from `.env`; there is no plain multi-line
  `APPLE_PRIVATE_KEY` fallback.

Maildev is intentionally not deployed in Kubernetes. The POC uses the checked
`sent-tech.ca` domain in Scaleway Transactional Email, with SMTP settings read
from `K8S_ENV_FILE` by `make k8s-bundle-secret`. Active `MAIL_*` entries win.
For the historical POC `.env` format, the target can also recover commented
`#export MAIL_USERNAME=...` and `#export MAIL_PASSWORD=...` entries and derive
`MAIL_HOST=smtp.tem.scaleway.com`, `MAIL_PORT=465`, and `MAIL_SECURE=true`. If
no host or POC credentials are present, the target injects an empty `MAIL_HOST`
so the API does not fall back to its local `maildev` default. When `MAIL_HOST`
is set, `MAIL_USERNAME` and `MAIL_PASSWORD` must also be set or recoverable;
`MAIL_FROM` defaults to `no-reply@sent-tech.ca`.

The API, IdP, content and UI images use public `ghcr.io/rhanka/sentropic-api`
and `ghcr.io/rhanka/sentropic-ui`; CI also publishes `sentropic-e2e`. Publishers
use only `GITHUB_TOKEN` with job-scoped `packages:write`, load the qualified
image archive, reject config-digest collisions, and retain the registry manifest
digest in `*-image.published.json`. Aliases are promoted from the tested image ID.

Main merges publish images and apply the **preprod** overlay only. The recovery
pin remains in force until the separately approved A4 execution. Prod has no
automatic deployment workflow: the referenced BR-55d release workflow is absent.
After this train merges, the owner must approve a prod deployment and the cluster
operator runs `make k8s-deploy KUBECONFIG=<prod-file> ENV=prod-release` from the
merged checkout. This applies the prod overlay and restarts API, IdP and UI.
Review the rendered overlay and its exact image digests before that GO; applying
this overlay also includes any other pending main manifest changes. Merely
merging the train or pushing a GHCR tag does not change running prod Pods.

`make k8s-bundle-secret KUBECONFIG=<target-cluster-kubeconfig>`
reads `~/src/sentropic/.env` and creates both Secrets in-cluster,
replacing the previous version. Re-run after rotating a key or updating a
download URL. Secret changes (including federation credentials) are picked
up only after the consuming pods restart — both `api` and `auth-idp` mount
`sentropic-api` via `envFrom.secretRef`; run `make k8s-deploy ... ENV=<env>`
(which rolls all three deployments) after updating the bundle.

Not in this bundle: `email-code-hmac` is **workflow-owned** — k8s pre-creates
it as an empty shell (no data keys) in each tier namespace and
`.github/workflows/email-code-hmac-secret.yml` is its single value writer
(server-side apply, field manager `email-code-hmac-secret`, writer service
account `sentropic-ci-email-code-hmac`). Never seal it, never add it to
`k8s-bundle-secret`, never commit a manifest carrying its data. See
`docs/runbooks/email-code-hmac-cred-cycle.md` and `docs/secrets.md`.

## GitHub deploy secret (operator side, once)

The CI `deploy-k8s` job needs the GitHub Actions secret `KUBECONFIG_B64`.
Create or update it from the local cluster kubeconfig with:

```bash
make gh-k8s-secret KUBECONFIG=$HOME/.kube/poc.yaml ENV=test-feat-deploy-poc-k8s
make gh-k8s-secret-check ENV=test-feat-deploy-poc-k8s
```

The target base64-encodes `KUBECONFIG` in memory and pipes it to
`gh secret set`; it does not print the secret value or write it to disk.

## Deploy

`KUBECONFIG` is **mandatory** for every target that runs `kubectl`: there is no
default. A bare `make k8s-deploy` now fails with `KUBECONFIG must be set`
instead of silently falling back to the retired Scaleway Kapsule cluster
(`~/.kube/poc.yaml`), which still holds a stale `sentropic` namespace. Real prod
is OVH (`hlhedx.c1.bhs5.k8s.ovh.net`) — pass the kubeconfig of the cluster you
actually intend to change. `k8s-pgbackup-restore` is the one exception: it
reads its own `RESTORE_KUBECONFIG` (a deliberately limited credential).

```bash
make k8s-bundle-secret KUBECONFIG=$HOME/.kube/poc.yaml K8S_ENV_FILE=$HOME/src/sentropic/.env ENV=test-feat-deploy-poc-k8s
make k8s-registry-secret KUBECONFIG=$HOME/.kube/poc.yaml K8S_ENV_FILE=$HOME/src/sentropic/.env ENV=test-feat-deploy-poc-k8s
make k8s-deploy KUBECONFIG=$HOME/.kube/poc.yaml ENV=test-feat-deploy-poc-k8s
make k8s-deploy KUBECONFIG=$HOME/.kube/poc.yaml K8S_INGRESS=1 ENV=test-feat-deploy-poc-k8s
```

## Continuous deploy: main → preprod (BR-55c, ARCH-17)

Every `main` merge auto-deploys to the **isolated `sentropic-preprod` namespace**
only — the `deploy-preprod` job in `.github/workflows/ci.yml` decodes the
preprod-scoped `KUBE_CONFIG_DATA_PREPROD` secret (poc-k8s; a namespace-scoped
kubeconfig that can ONLY write `sentropic-preprod`, the prod ns is RBAC-denied)
and runs `make k8s-deploy-preprod`, which pins the **immutable per-content image
tags** (`API_VERSION`/`UI_VERSION` from `make version`) into `overlays/preprod`
before applying (killing the floating `:main` staleness).

**No `main` merge can touch the `sentropic` (prod) namespace.** The legacy
prod-targeting `deploy-k8s` CI job is removed; `make k8s-deploy` (the prod
overlay) is now a **manual** target only, and PRODUCTION deploys exclusively via
the gated `release-prod` pipeline (BR-55d: GitHub `production` Environment +
`rhanka` reviewer + recette attestation). Manual preprod deploy from a host:

```bash
make k8s-deploy-preprod KUBECONFIG=$HOME/.kube/poc-sentropic-preprod.yaml ENV=preprod
```

## Smoke test

```bash
make k8s-smoke KUBECONFIG=$HOME/.kube/poc.yaml ENV=test-feat-deploy-poc-k8s
make k8s-api-netcheck KUBECONFIG=$HOME/.kube/poc.yaml ENV=test-feat-deploy-poc-k8s
make k8s-email-smoke KUBECONFIG=$HOME/.kube/poc.yaml K8S_EMAIL_SMOKE_TO=<recipient> ENV=test-feat-deploy-poc-k8s

make -C ~/src/poc-k8s tenant-port-forward TENANT=sentropic SVC=api PORT=8787 &
curl http://localhost:8787/api/v1/health
make -C ~/src/poc-k8s tenant-port-forward TENANT=sentropic SVC=ui PORT=5173 &
xdg-open http://localhost:5173
```

`k8s-api-netcheck` defaults to `smtp.tem.scaleway.com:465`; override
`SCW_NETCHECK_HOST`, `SCW_NETCHECK_PORT`, and `SCW_NETCHECK_TIMEOUT` to test
another endpoint. Current live POC evidence: `api.scaleway.com:443` is
reachable from `deploy/api`, while `smtp.tem.scaleway.com:465`,
`smtp.tem.scaleway.com:587`, and direct IPv4 `51.159.84.239:465` time out.
As a result, `k8s-email-smoke` reaches the api but cannot deliver mail until
SMTP egress is opened/routed for the cluster or the app moves to a non-SMTP
TEM relay/API.

## Pause / resume

```bash
make -C ~/src/poc-k8s tenant-pause  TENANT=sentropic DEPLOY=api
make -C ~/src/poc-k8s tenant-pause  TENANT=sentropic DEPLOY=ui
make -C ~/src/poc-k8s tenant-resume TENANT=sentropic DEPLOY=api
make -C ~/src/poc-k8s tenant-resume TENANT=sentropic DEPLOY=ui
```

Postgres is a StatefulSet; pause it with
`kubectl -n sentropic scale statefulset/postgres --replicas=0`.

## Cleanup

```bash
make k8s-undeploy KUBECONFIG=$HOME/.kube/poc.yaml ENV=test-feat-deploy-poc-k8s
```

This removes the workload (Deployments, Services, Secrets created here,
StatefulSet, ConfigMaps, and any legacy Maildev resources). The namespace,
ResourceQuota, LimitRange and
NetworkPolicy stay (owned by poc-k8s).

## Application databases (operator side)

The tenant instance started with one database, `app` (`POSTGRES_DB`). The Pages
v1 and remote workloads get their own databases on the same instance, created by
the one-shot `45-postgres-app-dbs-job.yaml` Job:

| Database          | Owner             | Backup   |
| ----------------- | ----------------- | -------- |
| `app`             | `app` (bootstrap) | yes      |
| `pages`           | `pages_app`       | yes      |
| `remote`          | `remote_app`      | yes      |
| `pages_rehearsal` | `pages_rehearsal` | excluded |

Every owner role is `LOGIN NOCREATEROLE NOCREATEDB NOSUPERUSER NOREPLICATION
NOBYPASSRLS`. Each database revokes `ALL` from `PUBLIC` and grants `CONNECT` to
its owner only, so `PUBLIC` also loses the `TEMP` privilege Postgres grants by
default. The Job creates empty databases: the application schemas stay with the
applications.

`pages_rehearsal` is disposable by design (a rehearsal target, rebuildable from
`pages`) and is therefore out of the backup set.

### Secret keys the Job reads

All four live in the `sentropic-postgres` Secret of the tier's namespace, and
the manifests reference them by name only:

| Key                        | Used for                     |
| -------------------------- | ---------------------------- |
| `POSTGRES_PASSWORD`        | bootstrap superuser `app`    |
| `PAGES_APP_PASSWORD`       | role `pages_app`             |
| `PAGES_REHEARSAL_PASSWORD` | role `pages_rehearsal`       |
| `REMOTE_APP_PASSWORD`      | role `remote_app`            |

Add the three application keys to the live `sentropic-postgres` Secret before
running the Job, with generated passwords (`openssl rand -base64 32`). Do not
regenerate the Secret with `make k8s-bundle-secret`: that target is frozen after
T3 and exits 1, and regenerating would also replace `POSTGRES_PASSWORD`. Merge
the three keys into the existing object instead — the exact commands are step 2
of `docs/runbooks/postgres-volume-expansion.md`. The three roles are created
without a password and then set with `ALTER ROLE … PASSWORD`, so a missing key
fails the Job at start-up instead of leaving a passwordless `LOGIN` role behind,
and an empty value is refused the same way (the script reads each password with
`\getenv` and aborts if it is empty).

### Consumer DSN Secrets (`DATABASE_URL`)

A consuming application never mounts `sentropic-postgres`: that Secret is
server-side bootstrap only. Each consumer gets its OWN Secret, holding a full DSN
under the single key `DATABASE_URL`:

| Secret                | Database          | Role              |
| --------------------- | ----------------- | ----------------- |
| `pages-pg-rehearsal`  | `pages_rehearsal` | `pages_rehearsal` |
| `pages-pg-app`        | `pages`           | `pages_app`       |

```text
postgres://<role>:<password>@postgres.<ns>.svc:5432/<database>
```

No `sslmode`: traffic stays inside the cluster on the pod network and never
leaves it (the public edge terminates TLS at Traefik).

`remote-pg-app` is deliberately NOT minted yet. Remote needs the role split from
its host design first — a non-owner runtime role, a migration role, a separate
audit owner and a writer — and its DSN must never be the owner role's for good,
so `remote` has an owner role and no consumer DSN until that split lands.

Minting and rotation are two halves of one operation, done in the same window by
the operator: update the password in `sentropic-postgres`, re-run the role
password step (the Job, or `ALTER ROLE` by hand), then update the consumer
Secret's `DATABASE_URL`. Between the halves the consumer still presents the old
password and fails once the role has the new one. The exact idempotent commands
(no password ever printed) are step 3 of
`docs/runbooks/postgres-volume-expansion.md`; the documented copy of each
password lives in the sentropic `.env`, by name only.

### Running it

```bash
kubectl -n <ns> apply -f deploy/k8s/base/45-postgres-app-dbs-job.yaml
kubectl -n <ns> wait --for=condition=complete job/postgres-app-dbs-v2 --timeout=180s
kubectl -n <ns> logs job/postgres-app-dbs-v2
```

`<ns>` is `sentropic-preprod` or `sentropic`. The Job is namespace-agnostic, so
the same file serves both tiers. It is idempotent (catalog-guarded `CREATE`, and
`ALTER ROLE` for the passwords) and never drops or revokes an existing database.
The name ends in a content version (`-v2`) because a Job's pod template is
immutable: bump the suffix in the same commit as any change to the file's pod
spec or SQL, and an updated manifest creates a new Job instead of failing the
apply. A release that leaves the file untouched keeps the name, so its apply
stays a no-op. Old versions are listed and deleted explicitly:

```bash
kubectl -n <ns> get jobs -l app.kubernetes.io/component=postgres-app-dbs
kubectl -n <ns> delete job postgres-app-dbs-v2 --ignore-not-found
```

This is the transitional arrangement. The target is a database namespace per
environment administered through the platform package; when that lands, this Job
and its network policy are deleted, not migrated.

## Postgres backup (operator side)

Nightly `pg_dump` to SCW Object Storage via the `70-pgbackup-cronjob.yaml`
CronJob (03:45 America/Toronto). S3 creds + bucket come from the `sentropic-pgbackup`
SealedSecret (`07-*`); each dump is written to a file, `test -s`-checked (no
empty-dump masking), gzipped, then uploaded to
`s3://$S3_BUCKET/<db>/<ts>.sql.gz` for `db` in `app`, `pages`, `remote`. The
uploads share one `s5cmd run` batch.

Each database is a failure domain of its own, because `app` is production data:
a `pages` or `remote` problem must never cost the `app` backup. A `pages` or
`remote` database that the bootstrap Job has not created yet is skipped with a
`database does not exist yet, skipping its backup` log line; every dump that
succeeded is still uploaded. The backup is then red, not quietly partial: the
upload container exits non-zero when a planned database has no object at that
timestamp, so the CronJob shows `Failed` and the missing backup stays visible
while `app` is already safe in the bucket. `pages_rehearsal` is not backed up.
The `allow-pgbackup-to-postgres` NetworkPolicy lets the job reach postgres.

The per-object layout is `<db>/<ts>.sql.gz`, so a restore names both the database
and the timestamp. `make k8s-pgbackup-restore` accepts `PG_BACKUP_KEY=<db>/<ts>.sql.gz`
for `app`, `pages` and `remote`, and defaults to `app` (pass `PG_BACKUP_TS=<ts>`
when you do not want to spell out the key). Objects written before this layout
changed live under the legacy `pg/<ts>.sql.gz` prefix and are no longer accepted
by that target: restoring one is a manual download into the isolated
`sentropic-restore-*` namespace. A live in-place restore after a volume recreate
is a different procedure: see "Restoring after Path B" in
`docs/runbooks/postgres-volume-expansion.md`, which also documents the ownership
caveat (`--no-owner` dumps restored as `app` make `app` own the `pages` and
`remote` tables).

```bash
# Trigger an immediate backup Job and wait for completion:
make k8s-pgbackup-now KUBECONFIG=$HOME/.kube/poc.yaml ENV=test-feat-deploy-poc-k8s-37c
# Restore a chosen dump into the ISOLATED restore namespace (never the live DB).
# `app` is the default database; name another with PG_BACKUP_KEY=<db>/<ts>.sql.gz.
make k8s-pgbackup-restore PG_BACKUP_KEY=app/<ts>.sql.gz \
  PG_BACKUP_SHA256=<64-hex-digest-of-the-object> \
  RESTORE_KUBECONFIG=<path-to-restore-namespace-kubeconfig> ENV=test-feat-deploy-poc-k8s-37c
make k8s-pgbackup-restore PG_BACKUP_KEY=pages/<ts>.sql.gz \
  PG_BACKUP_SHA256=<64-hex-digest-of-the-object> \
  RESTORE_KUBECONFIG=<path-to-restore-namespace-kubeconfig> ENV=test-feat-deploy-poc-k8s-37c
```

Never point `RESTORE_KUBECONFIG` at an admin, prod, or preprod kubeconfig
(e.g. `$HOME/.kube/poc.yaml`): the target refuses default kubeconfigs and any
identity holding live-cluster rights. `k8s-pgbackup-restore` downloads the dump
with an init container, restores it into the isolated `app_cm_restore` DB with
pipefail/`ON_ERROR_STOP`, requires and verifies `PG_BACKUP_SHA256`, then prints
the B03 manifest block (`MANIFEST-BEGIN` … `MANIFEST-END`).

## Public ingress / TLS

The cluster-wide ingress (Traefik + a shared SCW LoadBalancer + cert-manager +
the `letsencrypt-staging`/`letsencrypt-prod` Cloudflare DNS-01 ClusterIssuers)
is delivered by the **poc-k8s** repo (`platform/`, `make apply-platform`), not
here. This tenant only ships `60-ingress.yaml`. To (re)apply it:

```bash
make k8s-deploy K8S_INGRESS=1 KUBECONFIG=$HOME/.kube/poc.yaml ENV=test-feat-deploy-poc-k8s-37c
make k8s-dns-smoke KUBECONFIG=$HOME/.kube/poc.yaml ENV=test-feat-deploy-poc-k8s-37c
```

cert-manager issues `sentropic-tls` via a DNS-01 challenge (no public HTTP-01
needed). A Cloudflare `A` record `sentropic.sent-tech.ca` → the Traefik LB IP
must exist. `k8s-dns-smoke` asserts HTTPS 200 + a browser-trusted cert on `/`
and `/api/v1/health`.

## Legacy `top-ai-ideas` stack (decommissioned, BR-37d 2026-05-29)

The pre-k8s stack was fully torn down once Sentropic went live on poc-k8s
(see `docs/uat/2026-05-28-decommission-top-ai-ideas-37d.md`):

- SCW Serverless Container `top-ai-ideas-api` (ns `poc-containers`) and its
  custom domain `top-ai-ideas-api.sent-tech.ca` — **deleted**.
- Managed PostgreSQL `top-ai-ideas-db` — **deleted** after a final backup-gated
  dump to `s3://sentropic-pgbackup/legacy/` (data already migrated to the
  in-cluster Postgres in BR-37c).
- Cloudflare DNS: `top-ai-ideas-api.sent-tech.ca` record removed;
  `top-ai-ideas.sent-tech.ca` kept and fronted by a **Single Redirect rule**
  → `https://sentropic.sent-tech.ca` (301, path + query preserved).
- The legacy deploy machinery was removed (no dual paths): `ci.yml` jobs
  `deploy-api` / `deploy-ui` / `deploy-ui-only` and the `Makefile`
  `deploy-api*` / `wait-for-container` / `check-scw` targets. The only deploy
  path is now `deploy-k8s` (`make k8s-deploy`).

## Sealed Secrets

[Bitnami Sealed Secrets](https://github.com/bitnami-labs/sealed-secrets) makes
cluster Secrets git-as-source-of-truth: the operator encrypts a plaintext
`Secret` into a `SealedSecret` resource that is safe to commit, and the
in-cluster controller decrypts it back into a real `Secret` only inside the
target cluster. The controller manifest is
`deploy/k8s/01-sealed-secrets-controller.yaml`, pinned to upstream **v0.37.0**
and retargeted to the dedicated `sealed-secrets` namespace (controller name
`sealed-secrets-controller`).

### Install the controller (once per cluster)

```bash
make k8s-sealed-secrets-install KUBECONFIG=$HOME/.kube/poc.yaml ENV=test-feat-deploy-poc-k8s-37b
```

This applies the pinned manifest and waits for the controller rollout.

### Seal a secret (operator workflow)

`kubeseal` runs inside the pinned `docker.io/bitnami/sealed-secrets-kubeseal:0.37.0`
image (no host install needed) and fetches the controller's public certificate
from the live kube API via the mounted `KUBECONFIG`. The `make k8s-seal-secret`
target only transforms a plaintext Secret yaml into a SealedSecret yaml — it
never reads or hardcodes a secret value.

1. Build a plaintext `Secret` manifest from the values in root `.env` (do **not**
   commit this plaintext file; keep it out of the repo, e.g. under `/tmp`):

   ```bash
   kubectl -n sentropic create secret generic sentropic-api \
     --from-literal=SCW_TEM_SECRET_KEY="<value from .env>" \
     ... \
     --dry-run=client -o yaml > /tmp/plain-sentropic-api.yaml
   ```

2. Seal it into a committable SealedSecret:

   ```bash
   make k8s-seal-secret \
     SEAL_SRC=/tmp/plain-sentropic-api.yaml \
     SEAL_OUT=deploy/k8s/05-sealed-sentropic-api.yaml \
     KUBECONFIG=$HOME/.kube/poc.yaml ENV=test-feat-deploy-poc-k8s-37b
   ```

3. Delete the plaintext file (`shred -u /tmp/plain-sentropic-api.yaml`) and commit
   only the resulting `deploy/k8s/05-*` / `deploy/k8s/06-*` SealedSecret yaml.

The `05-*` (`sentropic-api`) and `06-*` (`sentropic-postgres` / pgbackup)
SealedSecret resource files are produced by the operator from the real secret
values after the controller is installed; they are intentionally **not**
authored as part of this manifest/tooling change.

### Radar preprod MCP workload: RFC 8693

Owner actions only; this preparation does not deploy or generate a credential.
The IdP already implements and advertises token exchange. The existing identity
sync rewrites the reviewed workload policy to these exact bindings:

| Setting | Required value |
|---|---|
| Confidential service client / `act.sub` | `immo-mcp-workload` |
| Authentication / grant | `client_secret_basic` / `urn:ietf:params:oauth:grant-type:token-exchange` only |
| Subject client / audience | `immo-mcp` / `https://preprod.immo.sent-tech.ca/mcp` |
| Target audience / scope | `https://preprod.immo.sent-tech.ca` / `immo:search` |
| Lifetime | At most 300 seconds, bounded by the human token expiry |
| Token endpoint | `https://preprod.auth.sent-tech.ca/api/v1/auth/oauth/token` |

1. In the approved secret manager, generate **32 random bytes**, encoded as
   64 hexadecimal characters without a trailing newline. Store it as the
   preprod `immo-mcp-workload` credential. Never reuse a production/development
   credential or place the value in Git, CLI arguments, logs or a PR.
   First inspect row presence and metadata through an approved read-only DB
   console (never select the hash):

   ```sql
   SELECT client_id, revoked_at, allowed_scopes, resource_indicators, exchange_policy
   FROM service_clients WHERE client_id = 'immo-mcp-workload';
   ```

   No row means bootstrap is needed. An active row will be rekeyed if the Secret
   changes; a revoked row remains revoked and never blocks identity sync.
2. Materialize an Opaque Secret **by name** in `sentropic-preprod`:
   `immo-mcp-workload`, key `IMMO_MCP_WORKLOAD_CLIENT_SECRET`, through the
   approved Kubernetes secret-management interface. Transfer the same credential
   to radar out of band. Radar creates Secret `immo-mcp-workload` with the same
   key in `radar-immobilier-preprod`, as radar's
   `RUNBOOK-PREPROD-MCP-RACCORDEMENTS.md` steps 3–4 require.
   No cross-namespace Secret reference is possible; these are two local copies.
   This sync is the only preprod creation/rotation path; do not run the generic
   provisioning/rotation Make targets against this preprod registry.
3. Merge the qualified PR to `main`; normal CI pins and rolls out the preprod
   API/IdP images and the sync ConfigMap/CronJob. Verify `deploy-preprod` succeeds.
   For an explicitly approved manual rollout from that exact main checkout:

   ```sh
   rtk make k8s-deploy-preprod KUBECONFIG=/secure/preprod-kubeconfig ENV=test-idp-token-exchange
   ```

   This command changes preprod. Do not execute it during code preparation.
4. In GitHub Actions, dispatch **IdP identity sync** on `main`, first with
   `DRY_RUN=true`, empty `ALLOWED_REKEY`, and `ALLOWED_CLIENTS=immo-mcp` if the
   public connector must also be synchronized. Review the counts and confirm
   `outcome=rolled_back`. Then dispatch with `DRY_RUN=false`, the same reviewed
   allowlists, and `CONFIRM=idp-sync-YYYY-MM-DD` for the current UTC date;
   confirm `outcome=committed`. This established workflow also triggers the
   restricted prod identity export and creates a preprod backup before import;
   its protected environment approvals still apply.
   The import Job validates exactly 64 lowercase hex characters without a newline,
   hashes in its shell process, unsets the plaintext, and sends only the hash to
   Postgres. It creates/rekeys only the reviewed workload inside the transaction.
   Invalid input reports `workload_credential_invalid` before SQL execution.
   The Secret reference is optional so unrelated identity sync continues before
   bootstrap; an absent Secret plus absent row leaves exchange unavailable.
5. Confirm the preprod service registry contains `immo-mcp-workload`, is not
   revoked, and has the exact policy above (inspect metadata only, never the
   stored hash). Confirm both discovery documents advertise RFC 8693 and Basic
   auth. With an approved active human MCP token, qualify the token endpoint:
   success preserves human `sub`, sets singleton API `aud`, `client_id` and
   `act.sub` to the workload, has no nested actor/`cnf`, and satisfies the TTL.
   Wrong subject/target audiences, unknown clients, form-only credentials and
   `client_credentials` for this workload must fail. Radar then completes its
   digest-bound A2 qualification before arming its receiver.

For rotation (at least every 90 days), pause scheduled identity-sync dispatches
so they cannot race the dry-run. Replace the source Secret through the
approved manager, repeat step 4's dry-run and commit, then update radar's copy
and reload/restart its consumer. Commit replaces the active row's hash: the new
credential authenticates and the old credential is revoked immediately (no grace
period). Verify both results before recording success. Keep the source Secret
aligned with every rotation; do not rotate the DB independently. For revocation,
the owner sets `revoked_at` through the approved credential process and removes
both Secret copies. A leftover Secret cannot reactivate the row or block sync.
Resume scheduled dispatches after verification.

Exchange becomes available as soon as registration commits and radar has the
matching Secret. Allow **10–20 minutes for the owner-operated sync/rollout**
after the main revision and images are approved, excluding CI builds, runner/
approval queues and radar's separate A2 qualification. The already served IdP
implements the grant; no additional OAuth implementation is required.

### Disaster recovery — back up the controller sealing key

The controller stores its master sealing key as a labelled Secret in the
`sealed-secrets` namespace. If the cluster (or that key) is lost, every committed
SealedSecret becomes undecryptable. Back the key up out-of-band:

```bash
make k8s-sealed-secrets-backup-key \
  SEAL_KEY_OUT=/secure/offline/sealed-secrets-key-backup.yaml \
  KUBECONFIG=$HOME/.kube/poc.yaml ENV=test-feat-deploy-poc-k8s-37b
```

**The backup file contains the master private key.** Store it offline or in a
secret manager, restrict its permissions, and **never commit it**. To restore on
a rebuilt cluster, `kubectl apply -f` the backup before installing the
controller, then re-run `make k8s-sealed-secrets-install`; the controller adopts
the restored key and can decrypt the existing committed SealedSecrets.
