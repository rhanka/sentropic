# ROLLBACK-R4 — Remote rollback, detachment and qualification wiring (MONDAY r4 §3.6, §4.4)

Operational runbook of the Remote workload staged in `packages/remote/deploy`.
Nothing here is applied to a cluster without the owner's GO. The deploy contract
it reverses is [`README.md`](README.md).

Trigger: a Pages or identity-provider regression after a Remote activation, or
failure of the candidate's rollback-safety checks. A missed planning date never
authorizes bypassing a gate, and the expiry issued for the tier
(`REMOTE_V1_EXPIRES_AT`) is never extended in place.

## Rollback target

Each tier is its own deployment, in its own namespace. A rollback works on one tier
and starts by checking the Kubernetes context and this namespace:

| Tier | Namespace | Host |
|---|---|---|
| Preprod | `sentropic-apps-remote-preprod` | `preprod.remote.sent-tech.ca` |
| Prod | `sentropic-apps-remote-prod` | `remote.sent-tech.ca` |

What a rollback withdraws, and who acts:

| Object | Name | Owner | Unit |
|---|---|---|---|
| `IngressRoute` | `<name in the platform receipt>` | Platform | 1 |
| `Middleware` | `remote-trunk-no-compression` | Platform | 1 |
| DNS `A` record | `<tier host>` | Platform | 1 |
| `Deployment` | `remote` | Remote | 1 |
| `Service` | `remote` | Remote | 1 |
| `Job` | `remote-migration` | Remote | 1 |
| `ConfigMap` | `remote-config-<content hash>` | Remote | 1 |
| `ConfigMap` | `remote-sql-<content hash>` | Remote | 1 |
| `NetworkPolicy` | `remote` | Remote | 6 |
| `NetworkPolicy` | `remote-migration` | Remote | 6 |

- "Remote" objects are the render of `deploy/k8s`, removed by the operator who
  applied it. Earlier activations may have left other `remote-config-*` objects:
  remove them too. The finished Job may already be gone (24-hour retention).
- "Platform" objects are never in that render. The k8s platform team withdraws the
  route objects, and the zone operator named in the receipt withdraws the DNS record.
  The Remote operator requests both, changes neither, and attaches the evidence.
- The namespace, its ServiceAccounts, Secrets, TLS certificate and database are
  platform-provisioned and stay in place, except the retired session key below.
- Two things are shared with other products and live outside the tier namespace: the
  identity provider (units 2 to 5) and the ingress controller. Pages depends on both,
  so units 5 to 7 compare it with the captures.

## Preconditions (M9 — before Wave 3, hard gate)

- A governed, narrowly scoped mechanism must exist and be tested that can:
  disable new authorization and token issuance for the exact tier Remote
  client; remove or replace every Remote-host URI reference that host-map
  rollback invalidates; revoke outstanding authorization codes, refresh
  tokens and other applicable IdP grants; invalidate all existing Remote
  application sessions and pending step-up/OIDC state; leave every unrelated
  OAuth client and all Pages session/signing material untouched.
- Secret rotation alone is not client neutralization. A discarded client
  secret is not an acceptable fallback. If the IdP supports a disabled
  client with an inert, valid policy, retain that row and verify both the
  disabled behavior and synchronization safety; otherwise use governed
  removal of the exact client. No unmanaged ad hoc SQL.
- If neither mechanism is available and tested, shared-infrastructure
  activation is blocked.

## Pre-apply capture set (before the first apply in each tier)

Steps 4, 5 and 7 restore or compare "captured" state. That baseline must
exist before rehearsal starts, or step 7 has nothing to compare against.
Capture once per tier, store with the rehearsal transcript, and hash policy
columns only — never secret values. Hash algorithm is SHA-256 everywhere a
hash rule applies. Canonical form: table rows sorted by the key columns named
in "What to capture", policy dumps sorted by (namespace, name) with rules in
declared order — two operators capturing the same state must produce the
same digest.

| # | Artifact | What to capture | Storage | Hash rule |
|---|----------|-----------------|---------|-----------|
| 1 | Image digests | Resolved workload, identity-provider and API image digests per tier | Rehearsal transcript appendix | Digest string compare |
| 2 | Client policy dump | Remote OAuth client policy rows for the exact tier client | Rehearsal transcript appendix | SHA-256 of policy columns only, no secret values |
| 3 | Sync configuration | Identity-sync configuration hash, suspension state and last successful Job | Rehearsal transcript appendix | SHA-256 of configuration columns plus the Job name and completion time, no secret values |
| 4 | Policy list | Full OAuth client list with hashes to prove unrelated clients are unchanged | Rehearsal transcript appendix | SHA-256 of policy columns only, no secret values |
| 5 | DNS records | Authoritative and recursive answers for the tier host before cutover | Rehearsal transcript appendix | Exact record compare |
| 6 | NetworkPolicy baseline | Canonical dumps of both Remote NetworkPolicies (application and migration Job) plus the neighboring Pages policy list | Rehearsal transcript appendix | SHA-256 over the canonical dump (namespace, name, podSelector, rules in declared order) |

## Rollback sequence (r4 §3.6, seven units, in order)

| # | Unit | Remote-side actions and evidence |
|---|---|---|
| 1 | Remote access and sessions | Fence Remote control, disconnect the workstation, clear pending ceremonies/proofs and invalidate every application session as described under "Session invalidation". The platform withdraws the `IngressRoute` and its `Middleware`; the zone operator restores the DNS record captured before cutover (prior target or absence) and verifies authoritative and recursive answers after the 300-second TTL. Wait for both receipts: the host must no longer answer for Remote. Then remove the workload objects of the render from the tier namespace and verify that none is left. Prove old Remote cookies cannot authorize a redeployed workload. |
| 2 | Remote OAuth client | Governed disablement + URI neutralization, or governed deletion of the exact client; revoke applicable grants. Verify old client credentials/codes cannot obtain tokens and authorization requests for old Remote redirects fail. |
| 3 | Registration artifacts | Remove the `make oauth-register-client-job` Job, its Secret and the local temporary secret file; verify absence. |
| 4 | Identity synchronization | Only after client neutralization is verified: restore the captured host-map row and identity-sync ConfigMap, restore the captured `suspend` state, run the sync once if previously enabled. Require success and unchanged unrelated OAuth client hashes. The Remote host-map row is not reverted until the retained OAuth row is proven policy-valid and safe under the restored map, or has been removed through the governed path. |
| 5 | IdP/API configuration | Restore captured image digests and Remote-specific configuration if they moved; verify discovery/JWKS and Pages authentication against the capture. |
| 6 | NetworkPolicies | Once no Remote pod is left, remove the two Remote policies from the tier namespace. Compare capture 6: the Pages policies are unchanged. |
| 7 | Final verification | Repeat the three Pages canaries (HTTP 200, OIDC discovery + authorize smoke, PG-AUTH-1 full login as the canary identity plus unauthenticated 401/redirect) and compare every pre-apply capture. Verify Remote endpoints remain disabled and old Remote sessions remain invalid. |

Use the [unit 2 IdP rehearsal commands](OAUTH-ROLLBACK.md) for capture,
deletion, verification after sync and controlled reapplication.

## Session invalidation

Remote uses the `@sentropic/auth-hono` ~0.19.8 site-login router. The Remote
`package.json` declares the range and `package-lock.json` pins npm release
0.19.8 and its integrity.

- The session is a stateless cookie sealed with AES-256-GCM under the 32-byte
  `REMOTE_SESSION_KEY`. It carries an absolute expiry of 8 hours. The pre-login
  and step-up ceremony cookies use the same key and live for 10 minutes.
- Live Remote checks PostgreSQL for logout revocations. A successful sign-out
  revokes the session until its cookie expires, across restarts and across
  instances using the same database. If sign-out returns 503 because persistence
  could not be confirmed, retry it. A process-local revocation alone can be lost
  on restart.
- Pending ceremonies are carried in the sealed cookies. Live step-up proofs and
  authorizations are held in process memory and are lost on restart. Consumed
  step-up proof IDs are durable in `remote.step_up_jti`.
- `REMOTE_PREVIOUS_SESSION_KEY_REF` names an optional second key that also opens
  cookies. It serves a planned rotation and keeps old sessions valid.

Rolling back to an image without the revocation store makes a signed-out,
unexpired cookie valid again if that image still accepts the key that sealed it.
Before starting the older image, replace the tier's session key and leave the
previous-key slot unset. This invalidates all existing session cookies and
pending ceremony cookies. Use the same procedure to invalidate every session
in step 1 of the full rollback sequence.

1. Scale the `remote` Deployment to zero, so no process holds the retired key.
2. Have the platform write a new random 32-byte `REMOTE_SESSION_KEY` in the tier's
   `remote-session` Secret, as canonical base64, and return the new
   immutable version. Destroy the retired value.
3. Verify that the rendered Deployment does not set
   `REMOTE_PREVIOUS_SESSION_KEY_REF`. The retired key never goes there.
4. Start the rollback image with the new key for an image rollback. In the
   full withdrawal sequence, start the workload only for the rehearsal's
   controlled reapplication. Each pod reads the key at startup.
5. For `old-cookie-must-fail`, replay a cookie issued before the rollback
   after the workload starts with the new key and again after any controlled
   reapplication. Require 401 from `GET /auth/session` and refusal of the
   `/ws/v1` upgrade. Attach the result to the rehearsal transcript without
   the cookie value.

[`tests/session-rollback.test.ts`](../tests/session-rollback.test.ts) checks key
retirement, reapplication, and the previous-key hazard with store-free live auth.
[`tests/session-revocation-pg.test.ts`](../tests/session-revocation-pg.test.ts)
checks durable sign-out across a restart and across two instances. Review this
section for every auth-hono upgrade. The manifest test checks the stated range.

The key is Remote-only and tier-specific. Shared Pages session and signing material
is never rotated. Reapplication uses the new key and cannot revive old sessions.

Keep `remote.site_session_revocations` and its rows in place during rollback.
The [migration](sql/session-revocations.sql) rebuilds the grants so `remote_app`
has only `SELECT` and `INSERT` on the table and `EXECUTE` on the function that
purges expired rows as `remote_owner`. The audit writer and `PUBLIC` have no
revocation privileges. Older images without the store never use the table, so
leave these reduced grants in place for those images. An image whose store uses
`ON CONFLICT DO UPDATE` requires a compatible ACL before it starts.

The full sequence is rehearsed once in `sentropic-apps-remote-preprod` in Wave 3,
with the platform withdrawing and restoring the edge, followed by controlled
reapplication; the transcript is attached to the conductor approval.

## Mandatory workstation detachment (r4 §4.4 — before production activation)

```text
h2a remote down
→ revoke every preprod opt-in
→ verify native remote authority is absent
→ verify runner stopped and preprod reconnect disabled
→ verify the preprod broker has no active real-workstation trunk
→ verify old preprod subscriptions and leases are closed
→ configure the production endpoint
→ interactive h2a remote up
→ fresh per-session opt-in
```

If broker acknowledgement is unavailable: establish local shutdown and native
denial, then wait for and verify preprod authority expiry before production
activation. The workstation must not reconnect automatically to preprod after
production activation. No preprod share entry, controller lease, grant or
pending ceremony is transferable to production.

## Qualification wiring (r4 §3.5 D6 / M5 clock)

- Broker and workstation qualification must verify an actual suspend-aware
  qualified clock sample (`CLOCK_BOOTTIME`-based `bootTimeMs`, `utcMs`,
  `utcErrorBoundMs`) within the v1 bounds (`MAX_UTC_ERROR_MS = 250`,
  `CLOCK_RATE_GUARD = 0.002`, `CLOCK_READ_GUARD_MS = 20`). `Date.now()` alone
  is not a substitute; failure to obtain a qualified sample is a control
  refusal, not a fallback.
- An unavailable clock qualification blocks control activation but does not
  remove the authenticated emergency plane from readiness. The manifests wire
  this separation: `/healthz/control` (which reports `clockQualified`,
  `brokerGeneration`, `fencedThroughGeneration`, latches and `runState`) stays
  on the private 9090 port, is never routed by the IngressRoute and never
  probed; `/readyz` on 9090 is the only readiness path. The contract tests in
  `tests/manifests.test.ts` pin all three properties.
