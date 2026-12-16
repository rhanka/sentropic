# ROLLBACK-R4 — stp-apps-side rollback, detachment and qualification wiring (MONDAY r4 §3.6, §4.4)

Draft for conductor review. Nothing here is applied to any cluster; this lot
only stages the runbook next to the manifests it operates on.

Trigger: any Pages regression after a shared Remote apply, or failure of the
candidate's rollback-safety checks. A missed planning date never authorizes
bypassing a gate; the absolute v1 expiry stays `2026-12-21T00:00:00Z`.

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

| # | Unit | stp-apps-side actions and evidence |
|---|---|---|
| 1 | Remote access and sessions | Fence Remote control, disconnect the workstation, revoke application sessions, clear pending ceremonies/proofs; remove the `packages/remote` workload and DNS record from `deploy/k8s/**` renders. This lot stages no route objects (the edge rules are platform-authored from the request), so there is no repo-owned IngressRoute or Middleware to remove; verify none renders before detachment. Prove old Remote cookies cannot authorize a redeployed workload. |
| 2 | Remote OAuth client | Governed disablement + URI neutralization, or governed deletion of the exact client; revoke applicable grants. Verify old client credentials/codes cannot obtain tokens and authorization requests for old Remote redirects fail. |
| 3 | Registration artifacts | Remove the `make oauth-register-client-job` Job, its Secret and the local temporary secret file; verify absence. |
| 4 | Identity synchronization | Only after client neutralization is verified: restore the captured host-map row and identity-sync ConfigMap, restore the captured `suspend` state, run the sync once if previously enabled. Require success and unchanged unrelated OAuth client hashes. The Remote host-map row is not reverted until the retained OAuth row is proven policy-valid and safe under the restored map, or has been removed through the governed path. |
| 5 | IdP/API configuration | Restore captured image digests and Remote-specific configuration if they moved; verify discovery/JWKS and Pages authentication against the capture. |
| 6 | NetworkPolicies | Remove only the two Monday Remote-specific policies and their additive kustomization entry; verify the Pages policies are unchanged. |
| 7 | Final verification | Repeat the three Pages canaries (HTTP 200, OIDC discovery + authorize smoke, PG-AUTH-1 full login as the canary identity plus unauthenticated 401/redirect) and compare every pre-apply capture. Verify Remote endpoints remain disabled and old Remote sessions remain invalid. |

Session invalidation uses the actual application session mechanism. That
mechanism is an unverified source gap (MONDAY r4 §3.6): the session-key
reference (`REMOTE_SESSION_KEY_REF`) is only named, never consumed, because
session verification is delegated to the still-unpinned auth library (see the
TODO(pin) marker in `src/ports/remote.ts`). **Pre-rehearsal verification gate:**
before the Wave 3 rehearsal, resolve the session storage of the pinned library
from its actual code and record the answer in the platform receipt. Until then
this runbook states no mechanism as fact: if the pinned library keeps stateless
cookies, rotate or retire the Remote-only, tier-specific verification material
(`remote-session` Secret, `REMOTE_SESSION_KEY_REF`); if it keeps server-side or
otherwise differently keyed sessions, use the server-side revocation path
instead. Either way the gate evidence is the same and is mandatory: an
old-cookie-must-fail test proving a cookie issued before the rollback cannot
authorize the redeployed workload after restart and reapplication, attached to
the rehearsal transcript. Shared Pages session/signing material is never
rotated. Reapplication uses newly valid Remote session material and cannot
revive previously invalidated sessions.

Additive Remote database objects may remain after rollback; they must not
retain any authority to activate Remote.

The full sequence is rehearsed once in `sentropic-preprod` in Wave 3, followed
by controlled reapplication; the transcript is attached to the conductor
approval.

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
