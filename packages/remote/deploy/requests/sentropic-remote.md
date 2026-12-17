# Remote platform request (RM-K8s)

Destination for conductor review `poc-k8s:requests/`. Staged in `rhanka/sentropic`
under `packages/remote/deploy`; the deploy contract it belongs to is
[`../README.md`](../README.md). Provisioning and live changes need the owner's GO.

| Tier | Namespace | Mesh | Exact host |
| --- | --- | --- | --- |
| Preprod | `sentropic-apps-remote-preprod` | `remote-preprod` | `preprod.remote.sent-tech.ca` |
| Prod | `sentropic-apps-remote-prod` | `remote-prod` | `remote.sent-tech.ca` |

- Verify the OVHcloud MKS BHS context. Prepare separate namespace quotas, CI
  identities and network policies. Keep CI tier-scoped. Allow the platform
  ingress to reach only the `remote` ClusterIP Service on 8080. Reserve 9090 for
  pod health probes.
- Provide one isolated, private, backed-up PostgreSQL database per tier, in the
  tier namespace. The database name is `remote`. Its pods carry the label
  `app.kubernetes.io/component: postgres` and listen on 5432: both staged egress
  policies (application and migration Job) select exactly that label in the same
  namespace, and both selectors stay as staged. The database ingress policy must
  accept TCP 5432 from the pods labelled `app.kubernetes.io/name: remote` and
  `app.kubernetes.io/name: remote-migration` in the same namespace, and from no
  other peer. No database, role or credential is shared between tiers or with
  another product. A placement or a peer that does not fit this, including a
  network backup client, requires a reviewed contract amendment before any apply.
- The receipt must confirm, per tier, the database name, the pod label, the two
  admitted ingress peers and one verified backup restore. Supply separate
  application and migration roles and an append-only audit writer identity. No
  persistent volume claim is requested for the Remote workload.
- Provision ServiceAccounts `remote` and `remote-migration` in each tier
  namespace, with `automountServiceAccountToken: false` and no Role, ClusterRole
  or binding. The Deployment runs as `remote` and the migration Job as
  `remote-migration`; neither calls the Kubernetes API and both pods mount no API
  token. This lot stages no ServiceAccount object, so a pod whose account is
  absent is never created. Admit the migration Job pod as rendered, without a
  policy exemption.
- Migration precondition (the Job applies the reviewed SQL as this identity,
  never as a superuser). Before the first Job run the platform pre-creates,
  per tier: the `NOLOGIN` owner roles `remote_owner` and `audit_owner`; the
  `LOGIN` roles `remote_migration` (migration identity named by
  `remote-db-migration`), `remote_app` and `remote_audit_writer` (credentials
  through the Secrets below); membership of `remote_migration` in both owner
  roles with inheritance (no admin option: the reviewed SQL grants no role
  membership); and `CREATE` on the tier database for `remote_migration` (it
  creates the `remote` and `audit` schemas itself). `remote_migration` holds
  no superuser, no `CREATEROLE`, and no other privilege: every remaining grant
  the SQL needs is an object grant the migration issues as inheriting member
  of the owning role. Provisioning exactly this (and nothing less) is what the
  pre-install Job was reviewed against; with less, the first Job run fails on
  its first file with a permission error after tier secrets and namespaces are
  already in place. The receipt must confirm each of these grants.
- Provision the named Secret bindings below. Return each reference name and
  immutable version through the platform receipt. The staged Deployment projects
  only the application bindings as read-only files; the migration binding is
  projected only by the pre-install migration Job, never by the app pod.
- First application of the reviewed migrations has one executable owner: the
  pre-install migration Job (`remote-migration`). It applies both reviewed SQL
  files in `deploy/sql` in dependency order — the step-up / control-state
  migration, carried verbatim from the server branch, then the extended audit
  schema — as the migration identity named by `remote-db-migration`, and fails
  closed if any grant or barrier probe does not hold. No manual SQL application
  with the owner credential is required or permitted.

| Secret reference | Required keys |
| --- | --- |
| `remote-oidc` | `REMOTE_OIDC_CLIENT_SECRET` |
| `remote-session` | `REMOTE_SESSION_KEY` |
| `remote-refresh` | `REMOTE_REFRESH_NONCE_KEY` |
| `remote-clock-mtls` | `ca.crt`, `tls.crt`, `tls.key` (PROD broker only) |
| `remote-db-app` | `REMOTE_DB_URL` |
| `remote-db-migration` | `REMOTE_DB_MIGRATION_URL` — projected only by the pre-install migration Job, never by the app pod |
| `remote-audit` | `REMOTE_AUDIT_APPEND_URL`, `REMOTE_AUDIT_APPEND_CREDENTIAL`, `REMOTE_AUDIT_DB_URL` |
| `remote-pinned-node` | `REMOTE_PINNED_NODE_PUBLIC_KEY` |
| `remote-image-pull` | Optional, if registry authentication is required |

For PROD only, supply the immutable `remote-clock-policy` ConfigMap with
`inventory` and `revision` SHA-256 digests (lowercase hex) approved for
the activation. Reissue the receipt and restart the broker on any change.

cert-manager issues the broker client certificate with CN `remote-broker`.
Project `ca.crt`, `tls.crt` and `tls.key` from `remote-clock-mtls` as
`REMOTE_CLOCK_CA`, `REMOTE_CLOCK_CERT` and `REMOTE_CLOCK_KEY`, respectively,
under `/run/remote/credentials`. Keep the projected volume mounted as a
directory so renewed files reach the broker without a restart.
The broker uses this identity to reach
`https://clock-watch.sentropic-apps-remote-prod.svc.cluster.local:8443/v1/qualification`.
The Service and its `app.kubernetes.io/name=clock-watch` pods in
`sentropic-apps-remote-prod` must both use TCP 8443.

Edge TLS uses one certificate Secret per tier, referenced by name only:
`remote-preprod-tls` for the preprod host and `remote-prod-tls` for the prod
host, both issued by cert-manager with `letsencrypt-prod` DNS-01.

- Server-lot configuration (site-login and the verified clock bound). Each
  overlay stages `REMOTE_AUTH_ALLOWED_USER_IDS` (the tier owner) and
  `REMOTE_AUTH_ALLOWED_STEP_UP_RETURN_PATHS` (`/auth/step-up/done`); the
  startup contract requires the allowlist to contain the tier owner and the
  return paths to contain the done page. `REMOTE_OIDC_REDIRECT_URI` stays
  `${REMOTE_PUBLIC_ORIGIN}/auth/callback` per tier, as the site-login wiring
  requires. The secret files for `REMOTE_OIDC_CLIENT_SECRET_REF` and
  `REMOTE_SESSION_KEY_REF` are the inventoried `remote-oidc` and
  `remote-session` Secrets (names only, never values). No rotation is
  staged: `REMOTE_PREVIOUS_SESSION_KEY_REF` is unset and no previous-key
  Secret exists; a rotation adds both together and the receipt names them.
- Preprod has an approved `REMOTE_UTC_ERROR_BOUND_MS` of 100 ms. Production
  remains unset. Startup requires a whole-millisecond bound in 1..250.
  Activation fails closed without clock evidence. The platform receipt must confirm
  the synchronization source on every eligible node, root distance at or below
  the approved bound and continuous monitoring.
- `REMOTE_V1_EXPIRES_AT` is intentionally unset. The receipt issues it for each
  deployment, at most 14 days ahead, together with the owner, the workstation id and
  the clock bound. Each issue renders a new immutable ConfigMap and a new Deployment
  reference (`../README.md`, "Configuration issued at activation"); apply the migration before the rollout in that
  render and never edit an applied ConfigMap.

- The pre-install migration Job runs with no service-account token
  (`automountServiceAccountToken: false`) and authenticates to PostgreSQL as
  the migration identity named by `remote-db-migration`. The receipt must
  confirm database admission for that identity and for the Job pod.
- A SQL change rewrites the generated ConfigMap name, and Job pod templates
  are immutable: rerunning the migration after a SQL change requires deleting
  the finished `remote-migration` Job first, then re-applying. Never apply a
  second `remote-migration` Job alongside the first.
- The migration Job image is pinned in-repo to the reviewed postgres digest
  (same digest as the remote database suites). Digest bumps are owned by the
  conductor with the reviewed-database change, not by the platform team.

- Edge route authorship (single source). The k8s platform team authors the
  tier IngressRoute and its middleware from the rule list below; this lot
  stages no route object (no `IngressRoute`, no `Middleware` renders from
  `deploy/k8s/**`), so there is exactly one artifact to apply and no
  same-name draft that could overwrite the platform-authored object (or be
  overwritten by it). The receipt must name the applied route object per tier
  and confirm no repo-owned route object exists in the tier namespace.
  Prepare exact-host Traefik `websecure` routing and cert-manager DNS-01 with a
  separate solver identity. Verify `letsencrypt-staging` first and require a
  browser-trusted `letsencrypt-prod` certificate per tier (`remote-preprod-tls`,
  `remote-prod-tls`) before functional acceptance. The preprod route can target the named Service ahead of
  workload rollout. Keep the production route staged for RM-Q prod.
- Required edge rules: for each tier host, exact-host
  `websecure` rules to the `remote` Service on port 8080 for
  ``Path(`/trunk/v1`)``, ``Path(`/ws/v1`)`` (both with the
  `remote-trunk-no-compression` middleware), ``PathPrefix(`/auth/`)``,
  ``Path(`/api/v1/kill`)``, ``Path(`/api/v1/reactivate`)``,
  ``Path(`/api/v1/quarantine/recover`)``, ``PathPrefix(`/enrolment/v1/`)``, and
  the browser shell entry ``Path(`/`)`` plus its assets
  ``PathPrefix(`/assets/`)``. The middleware strips the compression
  negotiation headers the two stream mounts must not see:
  `customRequestHeaders: { Sec-WebSocket-Extensions: '' }`, applied to the
  stream mounts only. The specific mounts keep precedence over the
  shell rules. Port 9090 and the private control-health path
  (`/healthz/control`) stay unrouted: the admin listener is kubelet-local
  only. Without the two recovery endpoints and the shell rules, the owner UI
  gets an edge 404 and post-kill recovery through the public host is
  impossible. The shell entry and asset prefix front the candidate image: the
  receipt must confirm the candidate serves them before the rule list is
  treated as complete.
- Record the verified Traefik load-balancer IPv4 and the authorized zone
  operator in the receipt. The cutover uses DNS-only Cloudflare A records with
  TTL 300. Record the prior target or absence, then verify authoritative and
  recursive answers, exact SNI/SAN and HTTPS. Production promotion, DNS
  cutover, IdP registration and live changes require direct owner confirmation.
- Confirm quota fit for one pod with requests of 100m CPU and 128Mi memory,
  limits of 500m CPU and 256Mi memory, and a 30-second termination grace period.
  Preprod measurements must establish capacity, connection and channel caps,
  and the drain deadline before qualification.
- RM-A supplies the exact issuer and client registration for each tier. The
  deploy workflow substitutes the approved candidate digest for the staged
  placeholder; prod receives the identical digest preprod qualified. The workload
  stays staged until the platform receipt is complete and the owner gives the GO.
  The k8s conductor owns applying the qualified RM-Q workload after the required
  approvals; the sentropic repository produces the render and the review receipt.
- The rollback runbook (r4 §3.6 governed client neutralization, session
  invalidation, seven-unit sequence, Wave 3 rehearsal), the mandatory workstation
  detachment (§4.4) and the clock-qualification wiring live in
  `packages/remote/deploy/ROLLBACK-r4.md` and must be reviewed with the manifests
  before any shared apply.
