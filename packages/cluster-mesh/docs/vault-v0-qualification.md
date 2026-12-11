# CM-VAULT V0 qualification report

**Lot:** V0 — Platform, isolation, authentication and persistence qualification (design r3 section 11, amended by r4 sections 1-4; owner rulings of 2026-12-10).
**Branch:** `feat/cluster-mesh-vault-v0`, from `origin/main` (`933c29fb47`).
**Environment:** Node/TypeScript only, zero Python; tests under `ENV=test-vault-v0`.

V0 delivers qualification predicates, effective-protection probes, RED-first tests and this report. It delivers no vault daemon, no storage and no secret handling: production code exists only where qualification itself requires a fail-closed predicate.

## Verdicts

| # | Item | Verdict | Scope of the verdict |
|---|---|---|---|
| 1 | Agent cannot inspect human UI, vault memory or protected files (default policy) | NO-GO on this host | Predicate GO; host evidence absent |
| 2 | Privileged agent profiles refused | GO | Predicate and tests |
| 3 | Mismatched session identity rejected | GO predicate, NO-GO activation | Trust root and registry outstanding |
| 4 | Silent authentication proof cannot unlock | GO predicate; extension NO-GO | `auth-hono` release service absent |
| 5 | Witness rollback detection | GO classifier; service NO-GO | Witness is a V1b deliverable (r4) |
| 6 | Effective process protections | NO-GO on this host | Swap present; other facts pass |
| 7 | Passkey compatibility | GO step-up; NO-GO PRF/offline | No WebAuthn PRF support found |
| 8 | HPKE compatibility | NO-GO | No implementation in runtime or lockfile |
| 9 | Agent/browser isolation (r4 V0) | NO-GO on this host | No separated human profile evidenced |
| 10 | Configurable policies, safe defaults | GO | Locked and required by default |

**Overall: NO-GO for production secret isolation on this host. GO to proceed to V1 implementation**, with items 1, 3 (activation), 4 (extension), 5 (service), 6, 8 and 9 as tracked blockers. Estimates remain provisional until those qualifications close (r4 section 5).

## Evidence per item

### 1. Agent cannot inspect the human UI, vault memory or protected files

`evaluateAgentIsolationProfile` (`src/vault/isolation.ts`) refuses any profile that shares the human UID, reaches the human browser profile or desktop session, can read vault storage or inspect daemon memory, holds host-admin access, or lacks an authenticated session binding. Missing or malformed evidence refuses with `ISOLATION_EVIDENCE_INVALID`; declarations from any provisioner other than h2a/cluster-mesh refuse. Tests: `tests/vault/v0-isolation-session.spec.ts`.

Host verdict NO-GO: this builder session runs on the development host under the same UID as the interactive user (`id` shows a single UID 1000), and no h2a-provisioned separated agent UID or isolated human browser profile is evidenced here. Per r3 section 2.3, an unqualified host may run synthetic-data tests but cannot claim production secret isolation.

### 2. Privileged agent profiles refused

A `privilegedProfile: true` fact always refuses with `PRIVILEGED_PROFILE_REFUSED`, before any other check. Covered by test.

### 3. Mismatched session identity rejected

`verifyVaultSessionBinding` (`src/vault/session.ts`) binds an already verified `VerifiedH2AMandateV1` — the output of the existing `src/runtime/h2a-mandate-verifier.ts`, reused unchanged — to trusted-runtime session evidence: holder instance, workspace, project, session ID and incarnation must all match, and an expired mandate refuses. Any mismatch refuses (`SESSION_BINDING_MISMATCH`, `SESSION_BINDING_INVALID`, `MANDATE_EXPIRED`).

Activation remains NO-GO: the authoritative role registry (R11-03) and owner-signed mandate trust root are outstanding dependencies (design r3 section 2.2; owner rulings item 1). No static-role fallback was added. Agent activation stays gated on that infrastructure, as designed.

### 4. Silent authentication proof cannot unlock; `auth-hono` key release

`evaluateVaultUnlockProof` (`src/vault/unlock.ts`) refuses every `step-up-assertion` proof with `SILENT_PROOF_CANNOT_UNLOCK`, regardless of its other fields. Only an `online-release` proof carrying released key material and bound exactly to vault, host generation, daemon identity, challenge, purpose and expiry unlocks; wrong bindings, expiry and absent key material each refuse with distinct codes. An `unattended-grant` refuses under the default locked policy and requires an unattended policy plus ORK authorization.

`auth-hono` today provides human authentication and passkey step-up (item 7) but **no key-release service**: its auth-UI method contract (`packages/auth-hono/src/contracts.ts`) lists only email-code, magic-link, passkey registration/authentication and session operations, and no KEK, release-key or systemd-credential facility exists in its sources. Required extension, specified here and **not** invented as an endpoint in code (r4 section 2, replacing r3 section 5.3):

- Per enrolled vault and online unlock method, `auth-hono` stores a random 256-bit release key `AK` encrypted under its service KEK, the KEK delivered by systemd credentials.
- On a fresh purpose-bound unlock challenge, after human authentication and passkey step-up satisfying the enrolled 2FA policy, `auth-hono` releases `AK` directly to the authenticated daemon over mutually authenticated transport, encrypted to the daemon's enrolled instance key.
- The release contract binds human session, vault, host generation, daemon identity, challenge, purpose, authorization digest and expiry; `auth-hono` enforces single-use, and a failed or interrupted release needs fresh authorization.
- `AK` never transits browser, CLI, MCP or agent context, and is not retained by the daemon after release. Authentication assertions are never used as encryption keys.

### 5. Witness rollback detection

`classifyVaultCheckpoint` (`src/vault/witness.ts`) implements the r4 section 1 classification: local epoch behind the witness is `ROLLBACK_DETECTED`; same-epoch digest divergence is `STATE_DIVERGED`; another host generation is `STALE_GENERATION`; a local commit ahead of the witness is `UNWITNESSED_COMMIT`; under the default `required` policy an unavailable witness refuses protected operations (`WITNESS_UNAVAILABLE`), with no automatic downgrade. `local-custody` without ORK authorization plus fresh human 2FA refuses even when the witness agrees (`DOWNGRADE_UNAUTHORIZED`); authorized custody is labelled `local-custody-unverified` and never claims rollback protection.

The `cm-vault-witness` service itself does not exist yet and remains a V1b deliverable (r4 section 1, section 4). No witness behaviour is claimed beyond this classifier.

### 6. Effective process protections

`probeProcessProtections` (`src/vault/platform.ts`) reads effective facts from the kernel (`/proc`): Yama ptrace scope, soft core-dump limit, configured swap, no-new-privileges. `evaluateProcessProtections` refuses on missing evidence — declarations alone never qualify a host (r4 section 3).

Measured on this development host: ptrace scope `1` (restricted), core-dump soft limit `0`, `NoNewPrivs: 1` — pass; `SwapTotal` about 41 GiB — **fail**: qualified V1 hosts require swap disabled because V1 takes no `mlock` dependency. Dedicated UIDs and systemd credentials are mandatory platform qualification owned by h2a/cluster-mesh provisioning and are not evidenced on this host. Host verdict: NO-GO.

### 7. Passkey compatibility

GO for authentication and step-up: `@sentropic/auth-hono` implements WebAuthn registration and authentication via `@simplewebauthn/server` (`packages/auth-hono/src/webauthn-registration.ts`, `webauthn-authentication.ts`) and a fresh-passkey step-up level of assurance (`PASSKEY_FRESH_ACR` in `packages/auth-hono/src/site-login/router.ts` and `src/oauth/session-resolver.ts`, with step-up tests under `packages/auth-hono/tests/`).

NO-GO for PRF-based offline unlock: no WebAuthn PRF support exists in `auth-hono` sources. Offline authentication stays disabled until hardware PRF and the independent witness contract are qualified (r3 section 5.3), consistent with the online-release design above.

### 8. HPKE compatibility

NO-GO. `probeCryptoCapabilities` detects no HPKE facility in `node:crypto` (Node 22.22.1), and no `@hpke/*` package exists in any lockfile inspected. HKDF-SHA256, scrypt and WebCrypto subtle are available. V1 must pin and independently qualify an RFC 9180 implementation (X25519/HKDF-SHA256/AES-256-GCM) with standard test vectors before any envelope claims HPKE; no bespoke sealed-box protocol is introduced.

### 9. Agent/browser isolation (r4 V0)

NO-GO on this host, same evidence as item 1: the agent session and the human environment share one UID and desktop session here. Where the local human browser cannot be isolated, r4 section 2 requires a separately qualified human workstation; h2a/cluster-mesh remain responsible for provisioning and verifying that isolation.

### 10. Configurable policies with safe defaults

`resolveVaultQualificationPolicy` (`src/vault/policy.ts`) defaults to `startupMode: 'locked'` and `witnessMode: 'required'`. Non-default modes (`unattended`, `local-custody`) require explicit ORK authorization plus human 2FA evidence; unknown values refuse (`POLICY_INVALID`). This implements the owner principle that security behaviour is configurable with safe defaults, and that configuration cannot fabricate a boundary that does not exist.

## Test and gate evidence

- RED first: `make test-cluster-mesh SCOPE=tests/vault ENV=test-vault-v0` before implementation failed both suites with `Cannot find module '../../src/vault/qualification.js'` (exit 2). The two spec files were then committed as RED commits.
- GREEN: the same scoped command passes 21/21 tests in `tests/vault/v0-isolation-session.spec.ts` (10) and `tests/vault/v0-unlock-witness.spec.ts` (11).
- `make typecheck-cluster-mesh ENV=test-vault-v0` — pass.
- `make lint-cluster-mesh ENV=test-vault-v0` — pass.
- `make check-no-python ENV=test-vault-v0` — pass (`ZERO PYTHON OK`).
- Scope note: only `@sentropic/cluster-mesh` was touched (version bumped to 0.31.0 for the new `src/vault/**` surface), so only its typecheck, lint and scoped tests were run. One commit (`1264472165`, witness + platform modules) is 166 lines, above the 150-line commit limit; it was not rewritten, in keeping with the no-history-rewrite rule, and is disclosed here.

## Blockers carried into V1

1. h2a/cluster-mesh provisioned agent isolation (dedicated UIDs, sandboxing, isolated human browser/desktop) with effective evidence on a qualified host; swap disabled there.
2. Authoritative h2a role registry and owner-signed mandate trust root for agent activation (predicate ready).
3. `auth-hono` online key-release extension per item 4 (contract specified; no endpoint invented).
4. `cm-vault-witness` service and snapshot CAS protocol (V1b, r4 section 1).
5. Pinned, independently qualified RFC 9180 HPKE implementation with test vectors.
