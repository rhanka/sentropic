# Preprod credential governance — IdP identity sync relay and reader

Governing record for the prod-to-preprod identity sync credentials. Names,
Secret names and key names, `.env` recovery variable names, mint dates and
+90-day due dates only — never a value, kubeconfig or CSV snapshot. The
protocol detail (grants, scopes, rotation procedure) stays in
`deploy/ci/idp-identity-sync/CRED_CYCLE.md`.

Minting is split: the platform mints and deposits ONLY the two S3 relay
identities (writer in prod, reader in preprod). The sentropic tenant generates
the PG reader password, deposits its Secret and runs the standalone reader
provisioning Job. GitHub holds no sync credential.

## 1. Identities

| Identity | Namespace | k8s Secret / keys | `.env` recovery variables | Minted by |
| --- | --- | --- | --- | --- |
| Relay writer S3 identity (Put/Get/List on `idp-identity/*`, no Delete) | `sentropic` | `sentropic-idp-relay-writer`: `S3_ACCESS_KEY`, `S3_SECRET_KEY`, `S3_BUCKET`, `S3_ENDPOINT`, `S3_REGION` | `SENTROPIC_IDP_RELAY_WRITER_S3_ACCESS_KEY`, `SENTROPIC_IDP_RELAY_WRITER_S3_SECRET_KEY` | Platform |
| Relay reader S3 identity (Get/List on `idp-identity/*` only) | `sentropic-preprod` | `sentropic-idp-relay-reader`: `S3_ACCESS_KEY`, `S3_SECRET_KEY`, `S3_BUCKET`, `S3_ENDPOINT`, `S3_REGION` | `SENTROPIC_IDP_RELAY_READER_S3_ACCESS_KEY`, `SENTROPIC_IDP_RELAY_READER_S3_SECRET_KEY` | Platform |
| PG reader `idp_identity_reader` (LOGIN, read-only, connection limit 2) | `sentropic` | `sentropic-idp-identity-reader`: `PGUSER`, `PGPASSWORD` | `SENTROPIC_IDP_IDENTITY_READER_PG_PASSWORD` | sentropic operator |

Governed relay target: bucket `sentropic-idp-identity-relay`, endpoint
`https://s3.bhs.io.cloud.ovh.net`, region `bhs` (recovery names
`SENTROPIC_IDP_RELAY_S3_BUCKET`, `SENTROPIC_IDP_RELAY_S3_ENDPOINT`,
`SENTROPIC_IDP_RELAY_S3_REGION`). Completed runs expire after seven days on
prefix `idp-identity/runs/`; `idp-identity/LATEST` is overwritten daily.

Pod identities `sentropic-idp-export` (`sentropic`) and `sentropic-idp-sync`
(`sentropic-preprod`) mount no API token and hold no issued material.

## 2. Cycle

| Identity | Mint date | Due date (+90 days) |
| --- | --- | --- |
| Relay writer | 2026-10-03 | 2027-01-01 |
| Relay reader | 2026-10-03 | 2027-01-01 |
| PG reader `idp_identity_reader` | Record actual mint date at provisioning | Mint date +90 days |

Rotate every 90 days, or immediately on suspected exposure, one identity at a
time. Relay rotation: the platform mints the successor, deposits the Secret,
proves one forced export plus one dry-run import, then revokes the old key.
PG rotation: the tenant generates the password, deposits the Secret, re-runs
the standalone provisioning Job to Complete (Secret update alone never changes
the live role password), then proves a fresh forced export plus dry-run import.

## 3. Verification commands (names only)

```sh
# Secrets exist with the governed key names (no values printed)
kubectl -n sentropic get secret sentropic-idp-relay-writer -o jsonpath='{.data}'
kubectl -n sentropic-preprod get secret sentropic-idp-relay-reader -o jsonpath='{.data}'
kubectl -n sentropic get secret sentropic-idp-identity-reader -o jsonpath='{.data}'

# Final schedules, shipped suspended, freshness frozen in the manifests
kubectl -n sentropic get cronjob sentropic-idp-identity-export -o jsonpath='{.spec.schedule} {.spec.timeZone} {.spec.suspend}{"\n"}'
kubectl -n sentropic-preprod get cronjob sentropic-idp-identity-sync -o jsonpath='{.spec.schedule} {.spec.timeZone} {.spec.suspend}{"\n"}'

# Last run outcomes (counts-only audit in the termination record)
kubectl -n sentropic get jobs -l app.kubernetes.io/component=idp-identity-export --sort-by=.status.startTime
kubectl -n sentropic-preprod get jobs -l app.kubernetes.io/component=idp-identity-sync --sort-by=.status.startTime

# Reader provisioning completed
kubectl -n sentropic get job sentropic-idp-reader-role-provision -o jsonpath='{.status.conditions}'

# Admission policy denies non-admin CronJob changes
kubectl auth can-i patch cronjobs --as=system:serviceaccount:sentropic:sentropic-ci-trigger-idp-export -n sentropic
```

Any operator can verify recovery at any time from the names above.

## 4. Prod export runner re-apply

After every prod API digest change (prod deploys are owner-approved manual
acts), the operator asks the platform to re-apply
`sentropic/sentropic-idp-identity-export`. Only the platform admin may change
that CronJob: it renders at the main SHA, checks the diff is limited to the
expected image, applies with `suspend` unchanged, and sends a receipt.
Continuous deployment never touches the prod CronJob. With an identity schema
migration, the re-apply belongs to the same deploy window, so no export runs
between the two. A PR moving the `overlays/prod` API pin without the export
runner image fails the selftests. A prod pin move must update together
`overlays/prod` (kustomization), the export `cronjob.yaml`,
`bundle-checks.mjs` `prodApiImage`, and the artifact-content
`bundle.selftest.mjs` prod pins. There is no automated live-vs-main drift
check; the only backstop is the platform job-failure watch. A broken export
ends as a Failed Job and is reported; a silent lag that still exports
successfully is not detected.
