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

Wait for the rendered migration Job to reach Complete and confirm
`session-revocation grants verified` in its log before rolling the app.
After the control and audit schemas, the Job applies `enrollment.sql` and
`identity-tenancy.sql` under the owner role, then applies `session-revocations.sql`.
Recreate a completed Job to pick up the new ConfigMap. Remote uses
`REMOTE_DB_URL_REF=remote-db-app` and `REMOTE_AUDIT_BACKEND=postgres` with
`REMOTE_AUDIT_DB_URL_REF=remote-audit`. Inspect `audit.events` for
`event='enrollment'` and the decision, owner, timestamp and fingerprint.

Only qualification seeds the provisioned node using `REMOTE_PINNED_NODE_ID`,
`REMOTE_PINNED_NODE_PUBLIC_KEY_REF=remote-pinned-node` and the existing
`REMOTE_ENROLMENT_REF` (default `remote-pinned-node`). A restart cannot
overwrite a revoked record. A replacement requires a fresh enrollment.
The activation deadline still applies to all links.

Use `cluster-mesh cluster enroll` for the selected cluster. For a fleet the swarm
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

The status response is unsigned and carries no permissions. It cannot authorize a workspace,
activate a pair or grant control. A hold requires fresh human verification.
Open a new trunk after renewal to use the updated link deadline. Previously
issued authority remains bounded by the original connection deadline.

## Workstation sign-in and profile

`cluster-mesh cluster enroll` signs the workstation in with an OAuth client of its own. Two
settings describe it, one on each side. They must name the same client.

| | Preproduction | Production |
| --- | --- | --- |
| Site | `https://preprod.remote.sent-tech.ca` | `https://remote.sent-tech.ca` |
| Sign-in service | `https://preprod.auth.sent-tech.ca` | `https://auth.sent-tech.ca` |
| Site option `REMOTE_WORKSTATION_CLIENT_ID` | `remote-workstation` | `remote-workstation` |

Set the variable in the ConfigMap `auth-idp` of the tier. Preproduction `OAUTH_WORKSTATION_CLIENTS_JSON`:

```json
[{"clientId":"remote-workstation","resource":"https://preprod.remote.sent-tech.ca/enrolment/v1"}]
```

Production `OAUTH_WORKSTATION_CLIENTS_JSON`:

```json
[{"clientId":"remote-workstation","resource":"https://remote.sent-tech.ca/enrolment/v1"}]
```

For the standalone service, set the site option in the `config.env` of the tier overlay. For the
single server, set it in the file given to `render.mjs --values`. It is `remote-workstation`, with
an optional `-suffix` of 1 to 32 lowercase letters and digits. With an issuer outside `sent-tech.ca`
it may be any identifier of 1 to 256 printable ASCII characters. It differs from
`REMOTE_OIDC_CLIENT_ID`. Otherwise the server refuses to start and names the option. Without it, the
site publishes no profile.

With the option, `GET /enrolment/v1/profile` serves a version 1 profile built from the site
settings: the mesh identifier as `clusterId`, subject `sub`, scope `openid` and the audience
`<public origin>/enrolment/v1`. It expires at the end of the calendar quarter (UTC) after the
current one, and its revision names that quarter (`20272` is the second quarter of 2027). All
replicas serve the same bytes within a quarter. The same values verify the workstation sign-in.

Before the installation, on each tier:

- On the sign-in service, remove any client named `remote-workstation` that was registered by other
  means. The service writes only the rows of its own configuration; if the name is taken, it refuses
  to start and names the client.
- On the site, remove `REMOTE_CLIENT_PROFILE_PATH` from the `config.env` of the overlay. The site
  builds its profile itself; if the line is present, it refuses to start and names it.

Install in this order, in preproduction first:

1. Release the sign-in service with its variable. It writes the client before it listens.
2. If the running image has no sign-out store, replace `REMOTE_SESSION_KEY` and leave the previous-key
   slot unset, as [Session invalidation](ROLLBACK-r4.md#session-invalidation) requires. Everybody signs
   in again. The key is 32 random bytes in canonical base64: in another form the site does not start. Then
   release the site with its option.
   Check that `GET /enrolment/v1/profile` answers 200 with the
   expected `oauthClientId`, `audience` and `issuer`.
3. Once cluster-mesh 0.62.0 or later is on npm (CI publishes it when its version reaches `main`), run `cluster-mesh cluster enroll --site <https-origin>`
   (no option for production). Before it shows an address, the command asks the sign-in service
   whether it accepts this client and resource, and names both if it does not.

In production, add to that order:

- Before step 2, when the release brings a migration, wait for its Job as described above and confirm
  `session-revocation grants verified` in its log. Production also needs the owner's direct GO, as in
  [Activation gates](#activation-gates).
- Before step 3, detach the workstation from preproduction as
  [the mandatory detachment](ROLLBACK-r4.md#mandatory-workstation-detachment-r4-44--before-production-activation)
  requires: stop the link, revoke every shared session, then check that the preproduction site shows
  no active connection of this workstation.
- In step 3, a workstation enrolled elsewhere needs `--replace`: the command stops without it, and
  asks for a typed confirmation with it. Once enrolled, restart the link and share each session again.
  Nothing shared in preproduction moves to production.

From step 2, the site refuses an enrollment that carries no workstation sign-in. Existing links
keep working. For a pinned profile, supply `--profile <https-url> --sha256 <64-hex>` with the digest
obtained out of band; the digest changes each quarter.

To go back, use the reverse order:

1. Remove `REMOTE_WORKSTATION_CLIENT_ID` and release the site. The profile answers 404 again.
2. Set `OAUTH_WORKSTATION_CLIENTS_JSON` to `[]` and release the sign-in service. It disables the
   client and revokes its grants. An access already given lasts until its own end.
3. Only then return to earlier images if needed. If the earlier image has no sign-out store, replace
   `REMOTE_SESSION_KEY` again in the same step and leave the previous-key slot unset. An earlier
   sign-in image does not read the variable, so the row stays as step 2 left it.

Another issuer must register the client as follows:

- a public client with no secret (`tokenEndpointAuthMethod` `none`);
- authorization code flow with PKCE (S256) required;
- the redirect `http://127.0.0.1/callback` without a port (any ephemeral port is accepted);
- a resource indicator equal to the profile `audience`, copied verbatim;
- the same subject mapping (`sub`) as the browser client, and the scope `openid`;
- no DPoP binding (`dpopBoundAccessTokens` false);
- Bearer access tokens signed with an active Ed25519 (EdDSA) key published in its JWKS.

The owner approves the enrollment with a passkey on the Remote site. A changed cluster, origin, mesh, tenant,
issuer, subject mapping, client ID, audience, profile kind or trunk requires a new binding. Never repoint an existing
binding or trust a pin obtained from the profile download itself.

## Image

The Remote site, Pages and the sign-in service run one server image, `ghcr.io/rhanka/sentropic-api`.
CI builds, tests and publishes it on `main`; deployments name its digest. CI no longer builds a
separate Remote or Joint image. The lines below describe the former separate image, which a site
may still run until its next release.

For a site on `sentropic-api`, render the release with `apps/instance/deploy/render.mjs`
(`--tier`, `--digest`, `--values`, `--out`) and follow its [operator guide](../../../apps/instance/deploy/OPERATOR.md#release-and-rollback).
Its pod runs Remote and Pages together: both move to the new image, and both go back together with the
whole former `rollout.yaml`. `render-remote-preprod` below accepts only the former separate image.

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

1. For an existing release, retrieve its original publication receipt from the
   activation record. Verify the manifest, config and archive digests against
   `digest`, `configDigest` and `archiveDigest`. A green `validate-remote` run
   now ends with the PostgreSQL checks and produces no release image.
2. Check out its exact `source`. Export `REMOTE_DIGEST` from the receipt's
   `digest` field, `REMOTE_OWNER_USER_ID` from the IdP and `REMOTE_PINNED_NODE_ID`
   from the enrolled workstation. Check its Ed25519 key against the Secret.
   Verify the 100 ms bound on all eligible nodes. The site has no
   end by default. Set `REMOTE_V1_EXPIRES_AT` to give it one within 14 days.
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
   `grants verified`, `control-state grants verified`,
   `r4 privilege matrix and reconciliation barrier verified` and
   `session-revocation grants verified`. Stop on failure.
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
  `sql/step-up-schema.sql`, `sql/audit-schema.sql`, `sql/enrollment.sql`,
  `sql/identity-tenancy.sql` and `sql/session-revocations.sql` in that order
  as `remote_migration`. The Job verifies the grants, the refusals and the
  writer DSN before the rollout.
- `sql/session-revocations.sql` creates `remote.site_session_revocations`
  (the `@sentropic/auth-hono` 0.19.8 packaged schema) for durable logout
  revocations. All instances accepting the same cookies use the same writer
  primary and schema. `remote_app` has SELECT and INSERT on the table
  and can execute `remote.remote_purge_expired_session_revocations(bigint)`.
  The SECURITY DEFINER function runs as the existing NOLOGIN `remote_owner`
  and preserves a five-second clock-skew window. Apply the grants only with
  an auth-hono artifact that uses `ON CONFLICT DO NOTHING` for revocations.
  Run one Remote instance until already-open connections are rechecked
  across instances.
- The shared instance renders this same Job and the same five files
  (`apps/instance/deploy/migration.mjs`). Its Remote module opens the store
  from `REMOTE_DB_URL`, like Remote alone.
- Without the table the server starts. An owner cookie opens only the page,
  sign-out and the emergency stop. Data routes answer 503 until the migration
  is applied, then serve without a restart. An image without the store ignores
  the table.
- `REMOTE_AUDIT_DB_URL` is the DSN of `remote_audit_writer`, the INSERT-only role on
  `audit.events`. The application DSN is not a substitute: `remote_app` cannot
  append, so startup stays refused and the Job fails.
- A rerun after a SQL change first deletes the finished Job.

## Workspace authority

Remote shows a session only when its workspace is verified. For a session that names
a workspace, it reads the Cluster Mesh identity tables of schema `cm_identity`, in
its own database, on every catalogue update. It calls no other service and has no fallback: a database error
hides the sessions. `remote_app` can only read these tables.

The migration creates the four tables empty, and `/startupz` checks that Remote can
read them, not that they hold rows. Until an operator loads them, a session that names
a workspace stays hidden. It is shown when all of these hold:

| Table | Condition |
| --- | --- |
| `cm_tenants` | `tenant_id` is `REMOTE_TENANT_ID` and `status` is `active` |
| `cm_tenant_memberships` | The owner (`REMOTE_OWNER_USER_ID`) is `approved` in that tenant |
| `cm_workspaces` | `workspace_id` is the id the workstation sends, in the same tenant |
| `cm_workspace_members` | The owner has role `viewer`, `commenter`, `editor` or `admin` in it |

The label is the first non-empty entry of `cm_workspaces.aliases` (a JSON array of
strings), else `repo_identity`, else the workspace id. `tests/browser-gate/workspace.sql`
is a complete example. Load the rows as `remote_migration` or the database
superuser. The source of the rows is an owner decision.

A session that names no workspace belongs to the personal workspace of the enrolled
user, group "Personal". No row of `cm_identity` is needed. Remote derives it from its
own records only: the live enrolment of that connection must have scope `personal`,
and Cluster Mesh (`findWorkspaceOwner`) must name the same user as the owner of the
workspace. An empty, malformed or unknown workspace id is refused, never treated as
personal. Expected result before a rollout is `1`:

```sql
select count(*) from remote.cme_enrolments e
  join remote.cme_workspaces w on w.mesh_id = e.mesh_id and w.tenant_id = e.tenant_id
   and w.workspace_id = 'personal:' || e.user_id and w.user_id = e.user_id
 where e.enrolment_ref = 'remote-pinned-node' and e.status = 'live'
   and e.workspace_scope = 'personal';
```

Every other session stays hidden, counted as `catalogue-omitted` in the audit, and
cannot be opened directly.

`REMOTE_API_BASE_URL` and `REMOTE_API_BEARER_TOKEN_REF` no longer exist. Startup
refuses them when set.

## Configuration issued at activation

The overlays stage placeholders that fail closed: without a clock bound
the server refuses to start. The platform receipt supplies the real values, per tier
and per deployment:

| Setting | Requirement |
| --- | --- |
| `REMOTE_UTC_ERROR_BOUND_MS` | Verified bound, whole milliseconds in 1..250, with its synchronization source. Preprod requires 100 ms. Production has no approved value yet. |
| `REMOTE_V1_EXPIRES_AT` | Optional end of the site, never staged in the overlays. Left out: no end. Startup refuses an empty, malformed or past value, or one more than 14 days ahead. |
| `REMOTE_OWNER_USER_ID`, `REMOTE_AUTH_ALLOWED_USER_IDS` | Real owner subject of the tier identity provider; both name the same owner. |
| `REMOTE_PINNED_NODE_ID`, Secret `remote-pinned-node` | Real workstation id and its Ed25519 public key in PEM. |
| Secret `remote-session` | Canonical base64 of 32 random bytes. |

For a configuration-only dry run, provide these settings in one values file.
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

## Workstation link question

The trunk hello offers `linkQuery: 1`. A workstation that knows it (cluster-mesh
0.51.0 and later) asks, with a signed `link.query`, whether its previous link is
closed before it authenticates, instead of waiting 47 s after a cut. The site
answers `clear` only when it holds the confirmed generation and the database row
proves that no other server process can still hold a link of that key; any doubt
is `occupied`, and the workstation asks again. Older workstations ignore the
offer and authenticate as before.

`REMOTE_TRUNK_LINK_QUERY` turns the offer off without a new image. It is read at
boot: `on` (the default when unset) or `off`; any other value stops the start.
With `off` the hello is the legacy one, a question is refused, and every
workstation takes the legacy path (it waits out the 47 s after a cut).

Turn it off on one tier (the joint pod uses the same `remote` Deployment):

```sh
kubectl -n sentropic-apps-remote-prod set env deployment/remote REMOTE_TRUNK_LINK_QUERY=off
kubectl -n sentropic-apps-remote-prod rollout status deployment/remote
```

The new pod template starts one `Recreate` rollout on the same image and
ConfigMap. Check the result: a workstation `h2a remote status` shows `ready`
again, and `/healthz/control` shows no latch. Turn it back on with
`REMOTE_TRUNK_LINK_QUERY-` (unset, so the default `on`). The next apply of the
rendered rollout file drops a value set this way; to keep it, add it to the
Deployment env of the tier before that apply.

Rollback of the feature: switch it off as above. Going back to an image without
the answer needs nothing else: a workstation that sees no offer authenticates
directly. No data, no schema and no owner gesture is involved.

## Probes

| Path on 9090 | Meaning |
| --- | --- |
| `/startupz` | The binding and the schemas are compatible, `cm_identity` included, the auth backends are live, the audit writer can append. |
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
