# Remote deploy contract

Operational requirements of the Remote workload, for both tiers. The manifests in
`k8s/` and the reviewed SQL in `sql/` implement it. Companion documents:

- [`requests/sentropic-remote.md`](requests/sentropic-remote.md): what the platform
  team provisions and confirms in its receipt, including the complete Secret
  inventory and the edge rule list.
- [`ROLLBACK-r4.md`](ROLLBACK-r4.md): rollback, session invalidation, workstation
  detachment and clock qualification.
- [`TRACEABILITY-r4.md`](TRACEABILITY-r4.md): provenance of the manifests.

Secret names only appear here, never values.

## Tiers and edge

| Tier | Public origin | Namespace | Mesh |
| --- | --- | --- | --- |
| Preprod | `https://preprod.remote.sent-tech.ca` | `sentropic-apps-remote-preprod` | `remote-preprod` |
| Prod | `https://remote.sent-tech.ca` | `sentropic-apps-remote-prod` | `remote-prod` |

- Each tier has a dedicated host and Remote is mounted at `/`. `/apps` is the
  internal plugin namespace of Cluster Mesh; it is not an external path.
- The platform authors the route objects from the edge rules of the request.
  This repository renders no `IngressRoute` and no `Middleware`.
- Port 9090 and `/healthz/control` are never routed.

## Workstation enrollment

Set `REMOTE_CLUSTER_PROFILE` explicitly to `production`, `enterprise` or
`qualification`. Use the last only for qualification. Supply the connected
cluster's mesh and tenant identifiers in `REMOTE_MESH_ID` and
`REMOTE_TENANT_ID`. Set `REMOTE_PUBLIC_ORIGIN` to its dedicated HTTPS Remote
origin and register the same-origin callback with the configured issuer.
The site derives the secure WebSocket trunk from that origin. An origin,
issuer or mesh marked preprod requires the qualification profile.

Keep the existing owner, projected credentials and step-up return path
`/auth/step-up/done`. Expose signed open and poll, the approval page and the
decision API through the [edge rules](requests/sentropic-remote.md).
Preserve the query string on login.

Run the rendered migration Job before rolling the app. The Job applies
`enrollment.sql` after the control and audit schemas, under the owner role.
Recreate a completed Job to pick up the new ConfigMap. Remote uses
`REMOTE_DB_URL_REF=remote-db-app` and `REMOTE_AUDIT_BACKEND=postgres` with
`REMOTE_AUDIT_DB_URL_REF=remote-audit`. Inspect `audit.events` for
`event='enrollment'` and the decision, owner, timestamp and fingerprint.

Only qualification seeds the provisioned node using `REMOTE_PINNED_NODE_ID`,
`REMOTE_PINNED_NODE_PUBLIC_KEY_REF=remote-pinned-node` and the existing
`REMOTE_ENROLMENT_REF` (default `remote-pinned-node`). A restart cannot
overwrite a revoked record. A replacement requires a fresh enrollment.
The activation deadline still applies to all links.

Use `h2a cluster enroll` for the selected cluster. For a fleet the swarm
starts one signed ceremony per workstation. Each has its own code, key and
ten-minute deadline. Check the site, code and fingerprint, then use a passkey
for that workstation. A denial affects only its request.

The #1159/#1160 client asks for personal observation. Approval records only
Remote in the site's service list. The CLI keeps its local service list empty.
Each session stays private until shared. Enrollment grants neither writing nor
workspace links. Confirm each new workspace individually before sharing with
`/h2a:rc`. The client owns that command and QR flow.

## Workstation renewal

Project a separate, stable 32-byte key (canonical base64) in
`REMOTE_REFRESH_NONCE_KEY` across replicas. The migration Job grants the app
access to the shared nonce ledger. The edge must forward the following JSON
POST routes under `/enrolment/v1/` without browser credentials or caching.

- `status` uses the signed Cluster Mesh status request and its single-use nonce.
- `refresh/challenge` takes the pinned mesh, endpoint, tenant, node and enrollment
  tuple. The response alone grants no access.
- `refresh` consumes the bound challenge with the node signature. It cannot
  extend the hard enrollment limit or the deployment timebox.

A signed status describes the enrollment only. It cannot authorize a workspace,
activate a pair or grant control. A hold requires fresh human verification.
Open a new trunk after renewal to use the updated link deadline. Previously
issued authority remains bounded by the original connection deadline.

## Owner verification and revocation

Open **Workstations** in the Remote account menu. Compare the workstation and
key fingerprint before choosing an action. For unusual activity, also verify
the client version, platform and architecture. A changed challenge requires
a new review. If you do not recognize the activity, revoke that workstation.
Each action opens a separate passkey confirmation.

Preserve the browser Origin and session on the existing same-site enrollment
paths. The owner uses POST under `/api/v1/enrollment/` for `workstations`,
`start-verify` and `start-revoke`. The corresponding POSTs under
`/enrolment/v1/` are `step-up/view`, `step-up/confirm` and `revoke`.
Keep these routes out of shared caches and redact bodies. An anomaly hold
blocks access until verification. Revocation requires a new enrollment.

## Workspace review

Open **Workstations** and choose **Review workspace** on the requesting device.
Compare the local workspace ID before creating a personal workspace, linking one
you own, or cancelling. Reopen the list for the next decision. The same-origin
owner POST to `/api/v1/enrollment/workspace` accepts one existing proposal.
A decision never activates a run or grants input. The workstation proposal and
reservation methods are internal until h2a defines the authenticated exchange.

## Private pair decisions

The migration job adds `remote.pair_decisions`. A pending request has no
authority. The internal confirmation step compares the site reservation
and the workstation's confirmation, including the binding, private thread,
execution, terminal identity, requested scope and fresh share revision.
A refused request cannot be retried with broader rights.

The internal send check needs the broker's current connection grant, qualified
clock and exclusive writer lease. It does not acquire control or deliver text.
The workstation transport and first-send adapter must supply authenticated
evidence. No HTTP endpoint accepts confirmation or lease claims from a browser.

## Workstation profile distribution

For h2a #1182, export a version 1 profile from the approved configuration.
Pass a JSON object on standard input with two members.

- `site` contains the non-secret environment map for `readRemoteConfig`, including
  Secret reference names. Omit server process options and all credential values.
- `client` contains `clusterId`, integer `revision`, UTC `expiresAt` with milliseconds,
  `oauthClientId`, HTTPS `audience` and an array of OAuth `scopes`. Use the cluster's
  registered workstation PKCE client. It must share the browser client's issuer
  and subject mapping (`sub`) and have its own client ID. Keep Pages separate.

```sh
make -f packages/remote/Makefile export-remote-profile DOCKER_CONTEXT=kiri API_PORT=9611 UI_PORT=5911 MAILDEV_UI_PORT=1611 ENV=test-remote-enroll < registration.json > remote-profile.json
```

On success, distribute the file unchanged. Send the SHA-256 value from standard
error through a separate trusted channel. It covers the trailing newline.
Increase the revision for each update. A changed cluster, origin, mesh, tenant,
issuer, subject mapping, client ID, audience, profile kind or trunk requires a new binding. Never repoint an existing
binding or trust a pin obtained from the profile download itself.

## Image

- Repository: `ghcr.io/rhanka/sentropic-apps-remote`, deployed by digest only.
- Build base: `ghcr.io/rhanka/base/node-dev:26@sha256:11975b72663ddc26496810c2619c41b4cdd398ec5bade50847f222264242f2dd`.
- Runtime base: `ghcr.io/rhanka/base/node:26@sha256:5b1f222ce36091f57c82023e7c0b45ecdd24f28c72d40879e4f61c2f169ef5f5`.
- The image contains the server sources, the reviewed SQL, the production
  dependencies and the browser shell built into `/app/dist/ui`.
- One immutable candidate is qualified in preprod, then prod receives
  the identical digest. A rebuild is a new candidate and is qualified again.
- The unissued base uses a zero digest. Only the release render replaces it.
  `remote-image-pull` is needed only if the registry requires authentication.
- The pod runs as UID/GID 1000 with a read-only root filesystem, while the image
  user is 65532. Credential files are group-readable (0440) through `fsGroup` 1000.
  `test-remote-image` runs the candidate under that exact security context.

## Preprod release

1. On the green merged commit, dispatch **Remote release candidate** on `main`.
   It runs the PostgreSQL witness and qualifies one build through startup,
   browser and strict h2a interop. A failure stops publication. The workflow
   pushes to GHCR and checks the registry manifest against the local image ID.
   Download `remote-candidate.json` and keep it with the activation record.
2. Check out its exact `source`. Export `REMOTE_DIGEST` from the receipt's
   `digest` field, `REMOTE_OWNER_USER_ID` from the IdP and `REMOTE_PINNED_NODE_ID`
   from the enrolled workstation. Check its Ed25519 key against the Secret.
   Verify the 100 ms bound on all eligible nodes. The default expiry is seven
   days from issue. Set `REMOTE_V1_EXPIRES_AT` to override it within 14 days.
3. Render a new bundle with the following command.

```sh
make -f packages/remote/Makefile render-remote-preprod API_PORT=9221 UI_PORT=5421 MAILDEV_UI_PORT=1221 ENV=test-remote-cond5
```

4. Inspect `activation.env` in the printed directory. Check the owner and sole
   allowlisted subject match. Confirm the image in `rollout.yaml` equals the
   receipt's `image`. Keep the receipt and the three output files together.
5. With the private PostgreSQL 17 tenant, roles, backup CronJob and three DSNs
   prepared ([tenant guide](k8s/db/README.md), steps a–d),
   the platform applies only `migration.yaml` first. Wait for a new
   `remote-migration` Job to reach Complete and retain its log. Require
   `grants verified`, `control-state grants verified` and
   `r4 privilege matrix and reconciliation barrier verified`. Stop on failure.
6. After platform approval apply `rollout.yaml` and verify the running digest,
   startup and readiness. Rehearse rollback and check the Pages canaries.
   Never apply the directory as a unit.
7. After the first application audit event, prove backup and restore with
   steps e–f of the tenant guide and retain the evidence for the tier receipt.

## Workloads

| Object | Name | Identity |
| --- | --- | --- |
| Deployment, 1 replica, `Recreate` | `remote` | ServiceAccount `remote` |
| Service, ClusterIP 8080 | `remote` | none |
| Migration Job | `remote-migration` | ServiceAccount `remote-migration` |
| NetworkPolicies | `remote`, `remote-migration` | none |

- The platform provisions both ServiceAccounts in each tier namespace, without
  RBAC. No pod mounts an API token.
- Service links are disabled: the links of a Service named `remote` would inject
  `REMOTE_*` variables that the strict startup parser refuses.
- The application receives TCP 8080 from the `traefik` namespace only. It reaches
  DNS, PostgreSQL on 5432 and TCP 443 for the identity provider. The Job accepts no
  connection and reaches DNS and PostgreSQL only.

## Database and migrations

- Each tier has a private database `remote`. The platform's `postgres-ingress`
  policy selects `app.kubernetes.io/component: postgres` and admits TCP 5432
  only from same-namespace pods labelled `app.kubernetes.io/name: remote`,
  `app.kubernetes.io/name: remote-migration` or `app.kubernetes.io/component: pgbackup`.
- The operator creates `remote-postgres-auth` (`POSTGRES_USER`, `POSTGRES_PASSWORD`)
  for PostgreSQL and the dump init container. The platform supplies `remote-pgbackup`
  (`S3_ACCESS_KEY`, `S3_SECRET_KEY`, `S3_BUCKET`, `S3_REGION`, `S3_ENDPOINT`,
  `S3_PREFIX`) for upload and restore. Neither Secret reaches the app or migration Job.
- Migrations run in the `remote-migration` Job, never at startup. It applies
  `sql/step-up-schema.sql` then `sql/audit-schema.sql` as `remote_migration`, then
  proves the grants, the refusals and the writer DSN, and fails closed.
- `REMOTE_AUDIT_DB_URL` is the DSN of `remote_audit_writer`, the INSERT-only role on
  `audit.events`. The application DSN is not a substitute: `remote_app` cannot
  append, so startup stays refused and the Job fails.
- A rerun after a SQL change first deletes the finished Job.

## Configuration issued at activation

The overlays stage placeholders that fail closed: without an expiry and a clock bound
the server refuses to start. The platform receipt supplies the real values, per tier
and per deployment:

| Setting | Requirement |
| --- | --- |
| `REMOTE_UTC_ERROR_BOUND_MS` | Verified bound, whole milliseconds in 1..250, with its synchronization source. Preprod requires 100 ms. Production has no approved value yet. |
| `REMOTE_V1_EXPIRES_AT` | Issued for each deployment, never staged in the overlays. Startup refuses a past value or one more than 14 days ahead. |
| `REMOTE_OWNER_USER_ID`, `REMOTE_AUTH_ALLOWED_USER_IDS` | Real owner subject of the tier identity provider; both name the same owner. |
| `REMOTE_PINNED_NODE_ID`, Secret `remote-pinned-node` | Real workstation id and its Ed25519 public key in PEM. |
| Secret `remote-session` | Canonical base64 of 32 random bytes. |

For a configuration-only dry run, provide all five settings in one values file.
The following combined render still carries the zero digest.

```sh
make -f packages/remote/Makefile render-remote-activation TIER=preprod ACTIVATION=activation.env API_PORT=9221 UI_PORT=5421 MAILDEV_UI_PORT=1221 ENV=test-remote-cond5
```

- The configuration is an immutable ConfigMap named `remote-config-<content hash>`, and
  the Deployment reference carries the same name. New values are a new object and a new
  pod template, so applying the rollout file starts one `Recreate` rollout. Never patch
  the expiry of an applied object: the API refuses it, and a running pod keeps the
  values it started with.
- Keep the previous ConfigMap until the new pod is ready, then delete it. Do not use
  `kubectl rollout undo` to go back to it: its expiry may have passed. Issue a new
  activation instead, with the earlier image digest if needed.
- The renderer refuses a values file with a missing or an additional setting.

Each credential is projected as a read-only file named after its key under
`/run/remote/credentials`. The matching `*_REF` variable names the Secret, not the
file.

## Probes

| Path on 9090 | Meaning |
| --- | --- |
| `/startupz` | The binding and the schema are compatible, the auth backends are live, the audit writer can append. |
| `/readyz` | The HTTP surface serves and the broker accepts. A database or audit failure after startup does not turn it red: kill and recovery must stay reachable. |
| `/livez` | The process answers. |
| `/healthz/control` | Diagnostic state of the control plane, always 200. Read it through the kubelet or a port-forward; it is neither probed nor routed. |

When `/startupz` stays at 503, read `/healthz/control`. `"audit": false` means that
the writer DSN cannot append: check the `remote-audit` Secret against the roles above.

## Activation gates

- All gates of `packages/remote/Makefile` pass on the combined head, including the
  browser and image gates on the candidate digest.
- The platform receipt is complete for the tier: database, identities, credentials,
  edge objects, clock bound and expiry.
- The rollback sequence is rehearsed in preprod, with the old-cookie-must-fail proof.
- Prod needs the owner's direct GO.
