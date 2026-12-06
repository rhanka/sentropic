# SPEC_EVOL — Cluster-Mesh Encrypted Vault, CustodySigningPort, Persistent Trust Directory, Mandate Anti-Replay, Replicated Revocation & Shared Canonical JSON

Status: **Proposed EVOL `r2` (`design: Carbon`, 2026-12-05) — specification only; pre-build.**
Revision lineage: **`r1` (`c581d7c8d4`, SHA-256 `9444b4fd…7e58`) → `r2` (reconciles `REVIEW-1146-chatgpt.md`, `REVIEW-1146-neon.md`, `FINDINGS-engram.md`, and `CONSUMER-VIEW-h2a.md` §5; full mapping in §11).**
Pre-build gate: **Mandatory Gate 0 re-verification (independent ChatGPT Pro review AND second max-tier review) BEFORE any implementation lot starts.**

---

## 0. Mandate, Owner Rulings & Verified Baselines

### 0.1 Verbatim Owner Decisions (Binding — Never Contradicted)

1. **Vault, Custody, Directory, Transfer, Enrolled Seats & Normative NFC + JCS** (`2026-12-05`, Track `01M9424DJRHCNQ4S521V67N96S`):
   - Owner vision (`2026-12-05`, verbatim): *« en cluster mesh les cles doivent etre la partie. Je voyais sentropic comme gardien crypto et annuaire et h2a garant du framework des roles enregistré dans l annuaire »*.
   - `sentropic` confirmation question: *« Les clés privées des agents vivent dans la bibliothèque cluster-mesh embarquée sur chaque poste (signature hors ligne possible). h2a ne fait que demander la signature et définit les rôles, que l'annuaire cluster-mesh enregistre et sert à la vérification. D'accord ? »*
   - Owner vault & transfer decision (`2026-12-05`, verbatim): **« 1 - et transferts de coffre entre instance possible. Coffre inclu les sieges enrolés »**.
   - Owner canonicalization & NFC decision (`2026-12-05`, Track `01M9424DJRHCNQ4S521V67N96S`, verbatim): **« Ecarter des elements de norme me semble impossible »** (`OQ-VAULT-1` **CLOSED**: Unicode NFC is permanently kept alongside RFC 8785 JCS (`jcs-nfc`) for mandates and `h2a` live signing, with **no deadline and no `jcs-raw` mandate transition**; `jcs-raw` applies solely to `engram` validated memory preimages).
   - **Normative meaning:**
     1. Private keys live in an encrypted **vault** owned by `@sentropic/cluster-mesh`, embedded on each node (workstation and server).
     2. Offline signing runs exclusively through `CustodySigningPort` (`VaultSigningPort`); **`h2a` holds zero private keys** on disk, in memory, in CLI flags, or in MCP tool arguments.
     3. The persistent trust directory and role storage belong to `@sentropic/cluster-mesh`; the role framework (role taxonomy, authority matrix, sensitive/critical act policy schemas) is defined by `@sentropic/h2a` and registered in the directory.
     4. A vault can be **transferred** from one instance to another without creating an online live clone (§4).
     5. The vault also holds **enrolled seats** (both `WET-2.2` workstation/node enrolments and `@sentropic/llm-mesh/enrollment` CLI/provider seats, plus personal connector custody secrets).
     6. *Scope boundary (`01M93X9M7CR793ZKZ1VZ4410DT`):* `@sentropic/artifacts` git-live draft content keys `K1`–`K4` (`packages/artifacts/src/server/live-crypto.ts:5-9`, `live-host/keys.ts:4-14`) are **explicitly OUT of the cluster-mesh identity vault**.

2. **Agent Identity, Chained Encryption, Native OS Unlock, Single-Holder Lease & Escalation Policy** (`2026-12-05`, Identity Dossier `id-39hi/v3/OWNER-ANSWERS.md`, verbatim):
   - **Q1 (`duree-role`):** *« 1 de base mais configurable a duree fixe par policy d instance cluster-mesh »* — Role approval lasts **until revocation** by default; a `cluster-mesh` instance policy may configure a fixed maximum duration.
   - **Q2 (`actes-sensibles`):** *« Policy par roles, configurables avec un assistant type swarn.. Dans le cadre du framework h2a »* — Sensitive acts (`L2`) are per-role policies defined inside the `h2a` role framework (editable via a swarm-like assistant) and stored in the `cluster-mesh` directory.
   - **Q3 (`separation-identifiants`):** *« Chiffrement par chainage sous ma signature initiale (validation d un agent maitre, potentiellement d aitres en direct par exception) - signature par ma saisie de mdp via service system natif. Un agent ne peut pas avoir deux identités. S il recopie c est qu il devient l agent. Il n y a qu un agent en un temps pour une identité. Si tentative non trustée est simplement deboutee. Je ne vois pas la faille la dedanse »* — Agent identity uses **chained encryption under the owner's initial signature** (owner validates a master agent, which validates worker agents; other agents may be validated directly by owner exception). The owner signs/unlocks by entering a password through a **native OS system service** (never exposing the password to agents). **One agent = one identity; one identity = one live holder at a time**; an authorized copy takes the identity over; an untrusted attempt is refused. **Do NOT reintroduce one OS account per agent** — all agents continue running under the owner's single OS account; same-UID file/memory exposure of the vault itself is closed by running `cm-vaultd` as **one dedicated system vault service principal** (`cm-vault` on Linux, `NT SERVICE\cm-vaultd` on Windows, signed Hardened Runtime daemon on macOS, §1.3).
   - **Q4 (`telephone-vole`):** *`phrase-secrete` (recommended)* — Critical acts (`L3`, including vault transfer, instance-policy relaxation, and root recovery) additionally require the **owner passphrase** on top of 2FA / native OS verification.

3. **Cluster-Mesh Host Revocation Bound & External WORM Audit Anchor** (`2026-12-05 ~20:15`, `cm-host/OWNER-ANSWERS.md`, verbatim):
   - **D1 (`q-revoke`):** **« D1 A — Une seconde, avec un périmètre écrit »** — Federated revocation completes within **`<= 1 s`**, with an explicit written scope of which servers, which rights, and which in-flight writes/streams are covered (§7.2).
   - **D2 (`q-audit`):** **« D2 A — Ancrage immuable externe en production »** — Production audit journals (`cm.vault`, `cm.directory`, `remote.*`) have an immutable external WORM anchor (`cm-audit-anchor` S3 Object Lock `COMPLIANCE` + `FencingAuthorityLedgerV1`) outside database administrator delete authority (§4.5, §7.5).

4. **Enrolment Security & Shared Tenant Baseline** (`2026-11-22` & `2026-12-05`, `SPEC_EVOL_REMOTE_FASTLANE.md` r17 §6 `WET-2.2`):
   - Per-workstation request-bound 2FA (`POST /auth/step-up` `prompt=login`, single-use `jti`), silent HTTPS PoP refresh (`POST /enrolment/v1/refresh`), configurable `maxEnrolmentAge` (`90 d` default), Clause 27 evidence-class anomaly detection (`link.active_supersede` active `2 s` `probeId` pong proof → `proven-custody` revoke; soft signals → snapshot-bound `step-up-2fa`), and `tenantId = sentropic`.

### 0.2 Verified Source Baselines (Read-Only Inspection on `2026-12-05`)

| Repository / Input | Verified Ref / Path | Shipped Fact vs Gap (`FAIT` / `source-gap`) |
|---|---|---|
| `sentropic` | `origin/main` @ `0f872278d1` (`@sentropic/cluster-mesh@0.29.3`, `@sentropic/contracts@0.3.0`) | `runtime/custody-crypto.ts:21-49` only mints ephemeral in-memory `Ed25519` keys for OQ5 connector tokens (`base64url`); **no mandate or persistent vault keystore exists** (`source-gap`). |
| `cluster-mesh` mandate verifier | `packages/cluster-mesh/src/runtime/h2a-mandate-verifier.ts:1-232`, `src/nhi.ts:1-128`, `tests/fixtures/h2a-mandate.vector.json` (`e220d7e0…e498`) | `verifyH2AMandateCarrier` implements S6A §2.3 Checks 1–4 over RFC 8785 JCS + NFC (`engram-memory/codec.ts:103`). `H2AMandateTrustRootPort` (`:45-50`) has only `createInMemoryH2AMandateTrustRoot` (`:207`). Bug on `origin/main`: `:179-184` catches `trustRoot.keys()` errors as `SIGNATURE_INVALID` and `:167` leaves `trustRoot.authority()` uncaught (`M-5`). `nhi.ts:41` shells out `h2a nhi attest --private-key`. Mandates have **no `jti`**, **no `aud`**, and **no replay store** (`source-gap`). |
| `cluster-mesh` membership, leases & custody | `src/membership.ts:32-52`, `src/storage/instance-ownership.ts:23-131`, `src/forge/custody.ts:6-60`, `src/identity/connector-custody.ts:89-158`, `src/storage/identity/replica-sync.ts:313-357` | `InterServerDirectoryPort` throws `CapabilityGatedError` (`source-gap`). `CanonicalInstanceOwnershipV1` (`u64` monotonic epochs, single live holder, fail-fast refusal) and AES-256-GCM + HKDF + zeroize patterns exist and are reused. `AgentPlaneRevocationPort` in `identity/cascade.ts` is `queued` (`source-gap`). |
| `llm-mesh` seats & OS keyrings | `packages/llm-mesh/src/enrollment/{contracts.ts,seat-bundle.ts:85-130,347-385}`, `src/node/keyring/{encrypted-file-keyring:74-93,345,linux-secretstore-keyring,macos-keychain-keyring}.ts` | `SeatBundleV1` freezes 5-CLI seat lineage `(epoch, generation, operationId)`, `credentialClass` (`renewable-material` vs `static-key-material`, `:96`), and `epoch-replacement-required`. **However**, `LinuxSecretstoreKeyring` (`:3-29`) and `MacOSKeychainKeyring` (`:3-29`) are **in-memory `Map` stubs**, no Windows keyring exists, and `EncryptedFileKeyring` (`:345-378`) stores a plaintext 32-byte `.key` file in `~/.sentropic/llm-mesh-keyring/.key` (`source-gap`). |
| `h2a` identity, envelopes, authority, MCP & node keyring | `h2a` `origin/main` @ `6c681f3d74` (`@sentropic/h2a@0.98.12-rc.14`): `src/runtime/identity/{live.ts:149-260,operator-grant.ts:13-17,58-71}`, `src/envelope.ts:58-103`, `src/signature.ts:11-47`, `src/canonical.ts:11-55`, `src/authority.ts:27-103`, `src/registry/descriptors.ts:141-170`, `src/runtime/mcp/{tools.ts:208-228,246-271,478-510,handlers.ts:506-563,602-690,1068-1135,stdio.ts:1044,1122}`, `src/runtime/{mcp-central.ts:94,mcp-central-attachment.ts:60-145,handover/shim-bridge.js:528-531}`, `src/runtime/remote-agent/{keyring.ts:8-13,382,node-key.ts:33-58}` | `live.ts:217-235` writes unencrypted PKCS#8 `<root>/keys/<safeKeyName>.key.pem` (`0600`; `26,964` files observed under `uid 1000`, `drive/consent.ts:14`); `nhi.ts:88-90` slices short 20-bit `kid` (`sha256:<5 hex>`). Three MCP tools (`h2a_sign`, `h2a_attest_comprehension`, `h2a_nhi_attest`) require raw `privateKeyPem` (`tools.ts:219,258,485`). `mcp-central` hosts `N` agent attachments inside one daemon PID (`mcp-central.ts:94`). `remote-agent/keyring.ts` stores `<keyId>.json` (`privateKeyPem`), `node.json`, and `node-key.json` on disk. Open `h2a#689` (`3aa919db21`) guards `org provision --ratified` via detached `PRINCIPAL`-signed `H2AEnvelope`. |
| `engram` JCS preimage serializer | `engram` (`@sentropic/engram` @ `02d0d805bc`): `src/mcp/memory/policy.ts:1262-1300` | `stringifyRfc8785JcsPreservingValidatedStrings` serializes validated `MemoryMutationPreimageV1` to RFC 8785 JCS UTF-8 without mutating strings (`jcs-raw`), duplicating JCS logic alongside `h2a/src/canonical.ts` and `cluster-mesh/src/engram-memory/codec.ts`. |
| Remote `r17` (`WET-2.2`) & Host `r6b` | `spec/SPEC_EVOL_REMOTE_FASTLANE.md` r17 §6 (`wet2TextHash = 54d975b19305d2837e31d40f783731248e3fd8e4ac397c9b9330815022a28bc3`); `.tmp/cm-host/DESIGN.md` r6b §6.2, §6.4, §7.2 | `WET-2.2` defines `(meshId, tenantId)` pair addressing, node + `instances[]` sub-identities, 80-bit base-32 key fingerprints (`XXXX-XXXX-XXXX-XXXX`, Clause 24), request-bound 2FA (`RM-L`), PoP refresh, `90 d` hard expiry, and Clause 27 `2 s` `probeId` active displacement probe. Host r6b defines `EXECUTE`-only `audit.append_event` + `60s` / immediate WORM S3 Object-Lock `cm-audit-anchor` + `FencingAuthorityLedgerV1`, `cm_lease.fence_transaction` `FOR SHARE` commit clamping, and `<= 800 ms < 1 s` `AuthorityLeaseV1` (`650 ms` lease + `150 ms` inline check). `RM-C`/`RM-E`, `M3.4`, and `M4-F` are external prerequisites (`source-gap`). |

### 0.3 Cross-Library Responsibility Matrix

| Responsibility | `@sentropic/canonical-json` (`L1`) | `@sentropic/cluster-mesh` (`L2`–`L5`) | `@sentropic/h2a` (Consumer) | `@sentropic/engram` (Consumer) |
|---|---|---|---|---|
| Canonical JSON (RFC 8785 JCS + NFC / raw + pre-parse dup check) | **Owns** serializer, strict pre-parse `parseCanonicalJcs`, & `vectors/` | Consumes **`jcs-nfc`** for mandates (`C6` `engram-memory/codec.ts` frozen & byte-verified) | Consumes **`jcs-nfc`** in `canonical.ts`, `descriptors.ts` & carrier headers | Consumes **`jcs-raw`** in `src/mcp/memory/policy.ts` |
| Private key generation, storage & signing | — | **Owns** (`@sentropic/cluster-mesh/vault` + `cm-vaultd` system service + `VaultSigningPort`) | Calls `VaultSigningPort` via bound session lease + optional `keyRef`; **stores zero private keys** | Never touches signing keys |
| Enrolled seats (`WET-2.2` nodes & `SeatBundleV1` LLMs) | — | **Owns** encrypted storage, `VaultNodeSeatPort`, `VaultKeyringAdapter` & transfer epoch replacement | Calls `VaultNodeSeatPort` (`remote-agent`) & `VaultKeyringAdapter` (`llm-mesh-accounts`) | — |
| Role framework & sensitive/critical act schemas | — | Stores & enforces versioned schemas + immutable `L3` floor in directory | **Owns** `H2ARole`, `H2AAuthorityMatrix`, `H2ARolePolicyDefinitionV1` & swarm policy assistant | Consumes verified `VerifiedH2AMandateV1` + stable `spiffe_id` / `instance` author id |
| Trust directory, role grants, `jti` replay & revocation | — | **Owns** PG + SQLite directory, signed write API, `aud`-authoritative `jti` store & `<= 1 s` replication | Submits signed role/mandate envelopes; keeps local journal check | Enforces mutating-tool rights via verified context |

---

## 1. The Cluster-Mesh Encrypted Vault (`@sentropic/cluster-mesh/vault` & `cm-vaultd`)

### 1.1 Vault Format & Service-Owned Storage Layout

Each node (developer workstation or `cm-host` server) embeds one encrypted vault per OS owner UID/SID, stored in a **service-exclusive directory unreadable by same-UID agent processes** (`M-1`, `M-2`, **never** under `/tmp`):
- **Linux:** `/var/lib/sentropic/cm-vault/<ownerUid>/vault.sqlite` (directory `0700 cm-vault:cm-vault`, file `0600 cm-vault:cm-vault`).
- **Windows:** `%ProgramData%\Sentropic\ClusterMesh\vault\<UserSID>\vault.sqlite` (DACL restricted exclusively to `NT AUTHORITY\SYSTEM` and `NT SERVICE\cm-vaultd`; **zero** read/write/`WRITE_DAC` ACEs for the interactive user SID).
- **macOS:** `/Library/Application Support/Sentropic/ClusterMesh/vault/<ownerUid>/vault.sqlite` (directory `0700 _cmvault:_cmvault`, file `0600 _cmvault:_cmvault`, managed by signed `LaunchDaemon`).
- **Container engine:** **SQLite in WAL mode (`vault.sqlite`)** via `@sentropic/cluster-mesh/storage/sqlite`.

- **Why SQLite single-container instead of one file per key:** Verified workstation estates hold **`26,964+` `h2a` instance keys** (`WET-2.2` Clause 3, `h2a:drive/consent.ts:14`). A single transactional SQLite database provides ACID crash safety across chained delegations and seat updates, avoids inode exhaustion or partial-directory copy states, and keeps ciphertext completely isolated behind `cm-vaultd`'s OS service boundary.
- **Outer header & integrity table (`vault_meta`, single row `id = 1`):**
  ```ts
  export interface VaultHeaderV1 {
    readonly magic: 'sentropic.cm-vault';
    readonly formatVersion: 1;
    readonly vaultId: `vault:${string}`;          // UUIDv4 minted once per vault incarnation
    readonly nodeId: string;                      // 128-bit workstation/server nodeId (WET-2.2 Clause 3)
    readonly ownerOsPrincipal: string;            // "uid:<n>" on POSIX or "sid:S-1-5-21-..." on Windows
    readonly trustDomain: string;
    readonly vaultEpoch: string;                  // Canonical u64 decimal string (storage/u64.ts), starts at "1"
    readonly state: 'INITIALIZING' | 'ACTIVE' | 'FROZEN_EXPORTING' | 'TRANSFERRED_TOMBSTONED';
    readonly kdf: {
      readonly algorithm: 'argon2id';
      readonly memoryKiB: 65536;                  // 64 MiB minimum floor
      readonly iterations: 3;
      readonly parallelism: 4;
      readonly passphraseSaltBase64Url: string;   // 16 random bytes (128 bits)
    };
    readonly osWrap: VaultOsWrappedShareV1;       // Service-private / TPM / CNG / Keychain sealed VRK share (§1.2)
    readonly passphraseCommitmentBase64Url: string; // HMAC-SHA256(Passphrase_KEK, "cm-vault/passphrase-verify/v1" || vaultId)
    readonly ownerRootAnchor: OwnerRootAnchorV1;  // Signed by OVSK (§1.2)
    readonly createdAt: string;
    readonly updatedAt: string;
  }
  ```
- **Per-record AEAD envelope (`AES-256-GCM`, 96-bit CSPRNG `nonce`, 128-bit `authTag`):**
  Every secret row in `vault_keys`, `vault_delegation_links`, `vault_node_seats`, `vault_llm_seats`, and `vault_connector_secrets` is individually sealed with **record-unique derived keys** and **canonical JCS Additional Authenticated Data (`AAD`)**:
  ```ts
  const aad = Buffer.from(
    canonicalizeRfc8785Jcs(['cm-vault-record/v1', vaultId, vaultEpoch, table, recordId, recordKind, keyVersion, parentLinkDigest]),
    'utf8',
  );
  ```
  Swapping ciphertext between two rows, rolling `vaultEpoch` back, tampering with `parentLinkDigest`, or transplanting a row into another `vaultId` fails GCM tag verification before any byte is parsed. All plaintext `Uint8Array` buffers are overwritten via `zeroizeV1` (`packages/cluster-mesh/src/identity/custody-crypto.ts:34`) in `finally` blocks immediately after `sign` or `seal`.

### 1.2 Encryption at Rest, Who Holds the Unlock Key & Chained Delegation Hierarchy

```mermaid
flowchart TB
  subgraph Human["Owner Authentication Anchors (Never Seen by Agents)"]
    OS_SVC["Native OS Verification + Service-Private Hardware/OS Seal — Linux Polkit + TPM2/systemd-creds / Windows Hello + Service CNG / macOS LocalAuthentication + Secure Enclave"]
    PASS["Owner Passphrase (phrase-secrete) — Argon2id (64 MiB, t=3, p=4) for L3 Critical Acts & Transfer"]
    IDP["Sentropic IdP WebAuthn Passkey (passkey-fresh, single-use jti) for Online Attestation & Transfer"]
  end

  subgraph VaultProc["Dedicated System Vault Service: cm-vaultd (cm-vault / NT SERVICE\\cm-vaultd / _cmvault)"]
    VRK["Vault Root Key (VRK, 256-bit) in memfd_secret / VirtualLock / mlock RAM"]
    OVSK["Owner Vault Root Signing Key (OVSK, Ed25519) — Signs OwnerRootAnchorV1, Operator Grants & Direct Exceptions"]
    MCK["Master Agent Chain Key (MCK, 256-bit) + Master Ed25519 Key (kid_master) under HKDF(VRK) + OVSK Sig"]
    WK["Worker Agent DEKs & Ed25519 Keys (kid_1..N) under HKDF(MCK, parentLinkDigest) + Master Sig (Depth = 2)"]
    EXK["Direct Exception Agent DEKs & Keys under HKDF(VRK) + OVSK Sig (Depth = 1, Independent of MCK)"]
    SEATS["Enrolled Seats Subtree — WET-2.2 Node Keys + SeatBundleV1 Credentials under HKDF(VRK, 'seats/v1')"]
  end

  OS_SVC -->|"Authorizes cm-vaultd to unwrap OS_KEK"| VRK
  PASS -->|"Unlocks Passphrase_KEK (L3 / Transfer)"| VRK
  IDP -.->|"Attests OVSK in Directory & Node Enrolment"| OVSK
  VRK --> OVSK
  VRK --> MCK
  OVSK -->|"Validates Master Agent"| MCK
  MCK -->|"Validates Chained Agents"| WK
  VRK --> EXK
  OVSK -->|"Validates Direct Exception"| EXK
  VRK --> SEATS
```

1. **Who holds the unlock key (per environment & act class — `M-1`, `M-2`, `N-3`):**
   - **Ordinary Workstation Unlock (`L0`/`L1` signing & Master Agent bootstrap):** Gated by the **Native OS System Authentication Service** and unwrapped **solely inside the dedicated `cm-vaultd` service principal** (never stored in a user-readable D-Bus keyring, kernel `@u` keyring, or user-SID DPAPI blob):
     - **Linux (`M-1` closure):**
       - *Interactive password verification:* **Polkit** (`org.freedesktop.PolicyKit1.Authority.CheckAuthorization` on the system D-Bus for action `ca.sent-tech.cluster-mesh.vault.unlock`, policy `auth_self`, invoked by `cm-vaultd` against the caller's verified `unix-process` `(pid, startTime, uid)` subject via `polkit-gnome`/`polkit-kde` or `pkttyagent` over SSH). Polkit verifies the owner's Linux login password via PAM; neither `cm-vaultd` nor any agent ever receives the password.
       - *Service-exclusive `OS_KEK` custody (NO `org.freedesktop.secrets`, NO `KEY_SPEC_USER_KEYRING` `@u`):* Because `org.freedesktop.secrets` and `@u` are readable by any co-resident `uid 1000` process once unlocked, `OS_KEK` is **never** placed in the user's desktop keyring or `@u`. Instead, `OS_KEK` lives in `/var/lib/sentropic/cm-vault/<ownerUid>/os-kek.cred` (`0600 cm-vault:cm-vault`), sealed via **`systemd-creds encrypt --with-key=auto` (TPM 2.0 PCR7/host key when TPM2 is present, or `0400 root:root` `/var/lib/systemd/credential.secret` host key)** and exposed to `cm-vaultd.service` via `LoadCredentialEncrypted=`. `cm-vaultd` (`User=cm-vault`) unwraps `VRK` into `memfd_secret(FD_CLOEXEC)` RAM **only after** Polkit returns `is_authorized = true` for `ownerUid`. On headless containers/servers without Polkit, `cm-vaultd` unwraps via projected `0400` systemd/K8s credential or interactive `systemd-ask-password`.
     - **Windows (`M-2` closure):**
       - *Explicit cryptographic boundary:* **Neither TPM 2.0 nor Windows CNG supports `Ed25519` (`EdDSA`)**. CNG (`MS_PLATFORM_CRYPTO_PROVIDER` TPM 2.0 when available, fallback `MS_KEY_STORAGE_PROVIDER` `KeyIso` in `lsass.exe`, machine/service key container ACL'd **exclusively** to `NT SERVICE\cm-vaultd` and `SYSTEM` with `NCRYPT_ALLOW_EXPORT_FLAG = 0`) holds **only a non-exportable RSA-2048-OAEP / P-256 ECDH wrapping key** that seals the 256-bit `OS_KEK` (paired with `CryptProtectData(..., CRYPTPROTECT_LOCAL_MACHINE)` + service-SID entropy inside `NT SERVICE\cm-vaultd`, **never** user-scoped DPAPI). All `Ed25519` signing keys are unwrapped strictly inside `NT SERVICE\cm-vaultd` RAM (`VirtualLock` + `CryptProtectMemory(..., CRYPTPROTECTMEMORY_SAME_PROCESS)`).
       - *Interactive password/PIN/biometric verification:* When an interactive user-SID client requests unlock over Named Pipe, `cm-vaultd` verifies client `UserSID === ownerOsPrincipal` via `GetNamedPipeClientProcessId` + token SID inspection, then triggers **Windows Hello / Windows Security Credential UI (`UserConsentVerifier` / `CredUIPromptForWindowsCredentialsW` + `LogonUserExExW`)** on the Windows Secure Desktop before unwrapping `VRK`.
     - **macOS (`N-3` closure):**
       - `cm-vaultd` ships as an **Apple-signed, notarized native binary / Node Single Executable Application (SEA)** running as LaunchDaemon `/Library/Application Support/Sentropic/cm-vaultd` (`_cmvault`), compiled with **Hardened Runtime**, **without** `com.apple.security.get-task-allow`, and with arbitrary JS CLI flags (`--eval`, `--require`, `NODE_OPTIONS`, `ELECTRON_RUN_AS_NODE`) disabled at compile/launcher level. `OS_KEK` is wrapped by a non-exportable P-256 Secure Enclave / System Data Protection Keychain key (`kSecAttrTokenIDSecureEnclave`, `kSecAttrAccessGroup` bound to the signed binary's code requirement) unlocked after **`LocalAuthentication.framework` (`LAContext.evaluatePolicy(.deviceOwnerAuthentication)`)** verifies Touch ID or macOS login password for `ownerUid`.
   - **Critical Acts (`L3`) & Vault Recovery / Transfer (`OWNER-ANSWERS.md` Q4):** Dual-wrapped! In addition to the Native OS Service (and WebAuthn Passkey `passkey-fresh` for online escalations/transfers), `cm-vaultd` holds a second wrapping slot encrypted under `Passphrase_KEK = Argon2id(ownerPassphrase, passphraseSalt, m=64MiB, t=3, p=4)`. Critical acts (`L3`) require a fresh passphrase proof verified against `passphraseCommitmentBase64Url` (collected via native OS prompt / TTY direct to `cm-vaultd`, rate-limited inside `cm-vaultd` to `5` attempts per `15 min`, persisted counter `fsync`ed in `vault_meta` *before* Argon2id evaluation).
   - **Server `cm-host` Nodes:** Server-side `cm-vaultd` unwraps node/issuer keys via a `0400` projected K8s Secret / KMS slot (`vap-cm-workload-isolation`, `cm-host` §5.3), while user/owner mandate approvals still require the owner's remote WebAuthn Passkey (`passkey-fresh`) + Passphrase for `L3`.

2. **Chained Encryption under the Owner's Initial Signature (`OWNER-ANSWERS.md` Q3):**
   - **Step A — Owner Initial Signature (`OwnerRootAnchorV1`):** At `cm-vault init`, after native OS authentication + passphrase setup, `cm-vaultd` generates `VRK` (`32 B`) and `OVSK` (`Ed25519`, `ovskKid = spkiSha256(ovskPublicKeyPem)`), signs `OwnerRootAnchorV1 { kind: 'cm-vault-owner-root/v1', vaultId, nodeId, trustDomain, ovskKid, ovskPublicKeyPem, createdAt }`, and seals `OVSK` under `HKDF-SHA256(VRK, vaultId, 'cm-vault/ovsk/v1', 32)`. Upon online mesh attachment, `attestVaultRoot` (§5.3) anchors `ovskPublicKeyPem` in the Trust Directory.
   - **Step B — Master Agent Validation (`depth = 1`, `mode = 'master'`):** The owner validates a Master Agent (`masterInstance`, e.g., the workstation's root `h2a` conductor) through the native OS prompt. `cm-vaultd` generates `MasterSigningKey` (`Ed25519`, `kid_master = spkiSha256`) and a 256-bit `MasterChainKey` (`MCK`), constructs `DelegationLinkV1 { version: 1, vaultId, vaultEpoch, linkId, mode: 'master', depth: 1, parentInstance: 'owner', parentKid: ovskKid, childInstance: masterInstance, childKid: kid_master, childPublicKeyPem, issuedAt }`, signs `JCS(DelegationLinkV1)` with **`OVSK`**, and wraps `(MCK, MasterSigningKey)` under `HKDF-SHA256(VRK, linkDigest, 'cm-vault/master-wrap/v1', 32)` with `AAD = JCS(DelegationLinkV1)`.
   - **Step C — Worker Agent Chained Validation (`depth = 2`, `mode = 'chained'`):** An active Master Agent holding its valid single-holder lease (§1.4) requests key creation/unlock for a worker agent `workerInstance`. `cm-vaultd` verifies `OVSK` → `Master` link validity, constructs `DelegationLinkV1 { ..., mode: 'chained', depth: 2, parentLinkDigest: masterLinkDigest, parentInstance: masterInstance, parentKid: kid_master, childInstance: workerInstance, childKid: kid_worker, childPublicKeyPem, issuedAt }`, signs it with **`MasterSigningKey`**, and wraps `WorkerSigningKey` under **`HKDF-SHA256(MCK, masterLinkDigest, 'cm-vault/worker-wrap/v1:' + workerInstance, 32)`**.
     - *Cryptographic enforcement:* Without an unrevoked `Master` link and intact `MCK`, no `WorkerSigningKey` in its chain can be unwrapped; revoking `kid_master` / `MCK` instantaneously severs every chained worker key in `O(1)` without touching sibling direct-exception keys. Delegation depth is hard-capped at `depth <= 2` (`CHILD_CHAIN_DEPTH_EXCEEDED` for `depth > 2`).
   - **Step D — Direct Owner Exception (`depth = 1`, `mode = 'owner-exception'`):** When an agent must operate independently of the Master Agent, the owner approves via an interactive native OS password prompt; `cm-vaultd` signs `DelegationLinkV1 { mode: 'owner-exception', depth: 1, parentInstance: 'owner', parentKid: ovskKid, ... }` with `OVSK` and wraps that agent's `Ed25519` key directly under `HKDF-SHA256(VRK, linkDigest, 'cm-vault/exception-wrap/v1', 32)`.

### 1.3 Same-UID Threat Model & Dedicated System Vault Service Closure (`GPT-1`, `M-1`, `M-2`)

> [!IMPORTANT]
> **Plain statement of the single-OS-account threat model & exact security boundary (Addendum 1, `GPT-1`, `M-1`, `M-2`):**
> All agents (`claude`, `codex`, `agy`, `h2a` conductors and workers) execute under the **owner's single OS user account** (`uid 1000` on Linux; interactive user SID on Windows; console UID on macOS). Per `OWNER-ANSWERS.md` Q3, **this specification introduces ZERO per-agent OS accounts**.
> If `cm-vaultd` also ran under `uid 1000` / user SID (or stored `vault.sqlite` mode `0600 uid:1000` and `OS_KEK` in user Secret Service / `@u` / user DPAPI / `systemd --user`), a hostile process under the same user account could steal `OS_KEK` and `vault.sqlite` for offline decryption, rewrite `~/.config/systemd/user/` overrides, win a Node startup `ptrace` race before `PR_SET_DUMPABLE=0`, or call `OpenProcess(WRITE_DAC)` on Windows (`M-1`, `M-2`).

**Mandatory four-layer closure (one dedicated system service for `cm-vaultd`; zero per-agent OS accounts):**

1. **Single Dedicated OS Service Principal for `cm-vaultd` (`cm-vault` / `NT SERVICE\cm-vaultd` / `_cmvault`):**
   - `cm-vaultd` runs as **one unprivileged system service account** distinct from the human/agent account (`User=cm-vault` via root-owned `/lib/systemd/system/cm-vaultd.service` on Linux; `NT SERVICE\cm-vaultd` Windows Service under `%ProgramFiles%\Sentropic\ClusterMesh\cm-vaultd.exe` on Windows; `_cmvault` LaunchDaemon on macOS — installed once during setup, see `OQ-VAULT-6`).
   - Because `cm-vaultd`'s kernel UID/SID differs from the agent account from instruction `0` (`execve` / service start):
     1. **Zero startup `ptrace` / `WRITE_DAC` race:** The OS kernel unconditionally blocks every `uid 1000` / user-SID process from calling `ptrace`, reading `/proc/<vaultPid>/{mem,maps,environ,fd}`, calling `process_vm_readv`, or calling `OpenProcess(PROCESS_VM_READ | WRITE_DAC)` against `cm-vaultd`.
     2. **Zero offline ciphertext/KEK theft:** Neither `vault.sqlite` nor `os-kek.cred` / the CNG service key container is readable by `uid 1000` / user SID.
     3. **Zero `systemd --user` or environment hijack:** `/lib/systemd/system/cm-vaultd.service` (`0644 root:root`, `NoNewPrivileges=yes`, `ProtectSystem=strict`, `ProtectHome=yes`, `PrivateTmp=yes`, `RestrictSUIDSGID=yes`) and `%ProgramFiles%\Sentropic\...` are immutable to `uid 1000` / medium-integrity agents, and strip `LD_*`, `DYLD_*`, `NODE_OPTIONS`, and `ELECTRON_RUN_AS_NODE`.
2. **Defense-in-Depth Non-Dumpable Memory Inside `cm-vaultd`:**
   - Even inside its dedicated service account, `cm-vaultd`'s compiled native entry wrapper sets `prctl(PR_SET_DUMPABLE, 0)` and `RLIMIT_CORE = 0` on Linux (`PT_DENY_ATTACH` on macOS), allocates `VRK`, `MCK`, and unwrapped `Ed25519` 32-byte seeds inside `memfd_secret(FD_CLOEXEC)` pages (Linux ≥ 5.14; `mlock` + `MADV_DONTDUMP` fallback; `VirtualLock` + `CryptProtectMemory` on Windows), and exposes only `/run/sentropic/cm-vaultd.sock` (`\\.\pipe\sentropic-cm-vaultd` on Windows; **never** `/tmp`). No IPC response frame ever carries a private key, `VRK`, `MCK`, or OAuth `refreshToken`.
3. **Mandatory Same-UID Inter-Agent Hardening & Explicit Signing-Oracle Boundary (`M-1.4`):**
   - **Kernel `ptrace_scope` requirement on Linux:** Because all agents share `uid 1000`, `sysctl kernel.yama.ptrace_scope >= 1` is elevated from informational to a **required workstation security control** (`h2a doctor` emits `ERROR` when `ptrace_scope == 0`, preventing a non-ancestor worker agent from `ptrace`-attaching to `mcp-central` or the Master conductor).
   - **Candid statement of the residual single-OS-account boundary:** Under Q3 (shared OS account for all agents), a rogue process that compromises the *parent shell* of the Master Agent, modifies user-writable dotfiles (`~/.bashrc`, agent configs), or runs while `ptrace_scope == 0` **cannot** extract any private key seed, `VRK`, `MCK`, or `refreshToken` (which never leave `cm-vaultd`), and **cannot** bypass `L2` (Owner 2FA) or `L3` (Owner 2FA + Owner Passphrase) gates (enforced inside `cm-vaultd` and the Trust Directory), **but** can request `L0`/`L1` signatures or worker tickets through a compromised same-UID Master session while unlocked. Eliminating same-UID `L0`/`L1` IPC oracle abuse entirely would require per-agent OS sandboxes/UIDs, which the owner explicitly ruled out in Q3.
4. **Host Root-Escalation Precondition (`SG-6`):**
   - `root` (`CAP_SYS_PTRACE` / `SYSTEM`) can read any user-space service. Workstation setup requires password-gated `sudo` (**never** `NOPASSWD` for agent shells) and no unmediated rootful `docker.sock` exposure (`h2a doctor` check).

### 1.4 Attachment-Scoped Single-Holder Identity Lease, `O_CLOEXEC`-Safe Bootstrap & Copy Takeover (`G1`, `M-4`)

```mermaid
stateDiagram-v2
  [*] --> Unbound: Identity attested in vault
  Unbound --> HeldByA: acquireIdentityLease(id, spawnTicket | interactiveOsSession) on dedicated connA (holderKeyA) -> epoch = E+1
  HeldByA --> HeldByA: sign() on connA when holderPid alive & epoch == E+1
  HeldByA --> HeldByA: Untrusted connX attempts acquire(id) -> UNTRUSTED_HOLDER_REFUSED / HOLDER_BUSY
  HeldByA --> HeldByA: connA (or same shimPid+startTime) requests id2 -> IDENTITY_ALREADY_BOUND_TO_HOLDER
  HeldByA --> HeldByB: Authorized copy connB presents Master/Owner IdentityTakeoverProofV1 -> epoch = E+2, fence connA
  HeldByB --> HeldByB: Stale sign() on connA (epoch E+1) -> HOLDER_SUPERSEDED
  HeldByB --> Unbound: connB EOF, holderPid exit, or releaseIdentityLease()
```

`cm-vaultd` enforces caller-to-identity exclusivity on top of `CanonicalInstanceOwnershipV1` (`packages/cluster-mesh/src/storage/instance-ownership.ts:63-131`), resolving both `mcp-central` multiplexing (`G1`) and third-party CLI `O_CLOEXEC` FD-stripping (`M-4.4`):

1. **Kernel Peer Credentials + Attachment-Scoped Holder Unit (`G1`):**
   - On every IPC connection `connId`, `cm-vaultd` verifies kernel peer credentials (`getsockopt(SO_PEERCRED)` `uid`/`pid` + `/proc/<pid>/stat` field 22 `starttime` on Linux; `GetNamedPipeClientProcessId` + Token `UserSID` + `GetProcessTimes` `CreationTime` on Windows; `LOCAL_PEERPID` + `LOCAL_PEERCRED` + `proc_pidinfo` `pbi_start_tvsec` on macOS). Any caller whose `uid`/`UserSID !== ownerOsPrincipal` is disconnected immediately.
   - **Supporting `mcp-central` (`N` agent attachments in 1 daemon PID, `h2a:mcp-central.ts:94`):** A standalone CLI/worker (`stdio.ts`, `shim-bridge.js`) binds `(holderPid, holderStartTime) = (peerPid, peerStartTime)` on its own IPC socket `connId`. When an agent connects through `shim-bridge.js:528` into the shared `mcp-central` daemon, `shim-bridge.js` proves its own `(shimPid, shimStartTime)` to `cm-vaultd` (minting a short-lived `AttachmentBindToken` for `attachmentId`), and `mcp-central` opens **one dedicated IPC socket `conn_i` per attachment** bound to `holderUnit = (shimPid, shimStartTime, attachmentId)`. `cm-vaultd` monitors both `conn_i` EOF and `(shimPid, shimStartTime)` liveness!
2. **Two `O_CLOEXEC`-Safe Bootstrap Modes (Replacing Broken `H2A_VAULT_BOOTSTRAP_FD=3` — `G1`, `M-4.4`):**
   - Because commercial CLIs (`claude`, `codex`, `agy`) spawn `h2a mcp-serve` with `O_CLOEXEC` (closing FD 3), `FD=3` inheritance is **not used**. Instead `acquireIdentityLease` supports two verified bootstrap modes:
     1. **`bootstrapMode: 'spawn-ticket'` (Conductor / Agent Subprocesses):** The parent Master Agent calls `vaultAdmin.mintSpawnTicket({ instance, ttlMs: 30_000 })`. `cm-vaultd` stores the ticket hash in RAM and writes the single-use `32 B` CSPRNG secret into a per-user runtime-tmpfs file `$XDG_RUNTIME_DIR/sentropic/tickets/<ticketId>.tkt` (`0600` owned by `ownerUid`, directory `0700`; `%LOCALAPPDATA%\Sentropic\ClusterMesh\tickets\` on Windows — **never** `/tmp`). The parent passes **only the non-secret UUID `H2A_VAULT_TICKET_ID=<ticketId>`** in env/config. At startup, the child opens `<ticketId>.tkt` with `O_RDONLY | O_NOFOLLOW | O_CLOEXEC`, reads the 32 bytes, immediately `unlink`s `<ticketId>.tkt`, zeroes its buffer after `acquireIdentityLease`, and `cm-vaultd` atomically burns `<ticketId>` in RAM on first presentation. Inspecting `/proc/<pid>/environ` reveals only an already-burned ticket UUID.
     2. **`bootstrapMode: 'interactive-os-session'` (Human-Started CLIs — `h2a coach ratify`, `h2a keys`, `h2a-rt:enroll.ts`):** When a human runs `h2a` directly in an unlocked interactive terminal with no parent Master Agent, `cm-vaultd` verifies that `peerPid` belongs to the owner's active OS login session (`sd_pid_get_session` on Linux / Token `LogonSessionId` on Windows / `audit_session_self` on macOS) and requires an interactive Native OS Polkit/Hello/TouchID confirmation whenever acquiring `Master`, `PRINCIPAL`, `owner-exception`, or taking over an already-held identity.
3. **Three Invariants (`OWNER-ANSWERS.md` Q3):**
   - **Invariant 1 — One Agent Attachment = At Most One Identity:** Each `connId` and each leaf `(holderPid, holderStartTime)` may hold **at most one** active `instance` lease. Requesting a second `instance` on the same `connId` or `(holderPid, holderStartTime)` without first calling `releaseIdentityLease` fails closed with **`IDENTITY_ALREADY_BOUND_TO_HOLDER`**. (Meanwhile `mcp-central` holds `N` distinct `conn_i` sockets tied to `N` distinct `(shimPid_i, shimStartTime_i)` processes without collision.)
   - **Invariant 2 — One Identity = At Most One Live Holder:** `cm-vaultd` maps `instance -> { holderEpoch: u64, connId, holderPid, holderStartTime, attachmentId? }`. While `connId` is open and `(holderPid, holderStartTime)` is live, `instance` has at most one holder.
   - **Invariant 3 — Takeover on Authorized Copy vs Refusal of Untrusted Attempt:**
     - **Authorized copy (`mode: 'takeover'`):** When a copied/resumed session legitimately becomes the agent, it presents a signed **`IdentityTakeoverProofV1`** (`{ kind: 'cm-vault-takeover/v1', vaultId, instance, targetHolderPid, targetHolderStartTime, previousEpoch, nonce }`) signed by the **Master Agent** (for its chained workers), by the **Owner** (via interactive Native OS prompt), or by a single-use **handoff ticket** minted by the outgoing holder before `handover`/`shim-bridge` reload. `cm-vaultd` atomically advances `holderEpoch = nextU64(holderEpoch)`, binds `conn_new`, fences `conn_old` (subsequent calls on `conn_old` fail **`HOLDER_SUPERSEDED`**), and records `vault.lease.takeover`.
     - **Untrusted attempt:** Any connection lacking a valid unspent spawn ticket, interactive owner approval, or valid `IdentityTakeoverProofV1` fails immediately with **`UNTRUSTED_HOLDER_REFUSED`** (or **`HOLDER_BUSY`** on replayed ticket), mutating zero state.

### 1.5 Vault Contents: Full-Width `spkiSha256` Mandate Keys & Enrolled Seats (`G2`, `G3`)

| Vault Table | Key / Primary Index | Sealed Payload (`AES-256-GCM`) & Plain Metadata | Authority & Lifecycle Rules |
|---|---|---|---|
| `vault_keys` | `(trust_domain, spiffe_id, kid)` | Sealed: `32-byte Ed25519 seed`. Metadata: `instance`, `keyKind` (`'owner-root' \| 'mandate-instance' \| 'wet-node' \| 'wet-instance'`), `publicKeyPem`, `spkiSha256` (`sha256:<64 hex>` over 44B Ed25519 SPKI DER), `legacyShortKid?` (`sha256:<5 hex>`), `fingerprintHex16` (`live.ts:179`), `fingerprintBase32` (`WET-2.2` Clause 24 `XXXX-XXXX-XXXX-XXXX`), `chainMode` (`'owner-root' \| 'master' \| 'chained' \| 'owner-exception' \| 'node'`), `parentKid`, `parentLinkDigest`, `status` (`'active' \| 'revoked' \| 'superseded_by_transfer' \| 'quarantined_unregistered'`), `createdAt`, `revokedAt?`. | **Collision-free `kid` (`G2`):** For all `owner-root` and `mandate-instance` keys, canonical `kid === spkiSha256` (256 bits; eliminates the ~347 birthday collisions of 20-bit `sha256:<5 hex>` across 26,964 keys). For `WET-2.2` keys, `kid === fingerprintBase32` (80 bits). Private seed never leaves `cm-vaultd`. |
| `vault_delegation_links` | `link_id` (`sha256:<64 hex>`) | `DelegationLinkV1` + parent Ed25519 signature + wrapped `MCK` (for `mode = 'master'`). | Verified from `OVSK` down to leaf on every key unlock. |
| `vault_node_seats` (`WET-2.2` §6, `G3a`) | `(mesh_id, tenant_id, enrolment_ref)` | Metadata + Sealed link state: `endpoint`, `userId`, `nodeId`, `keyId` (-> `vault_keys`), `usages[]`, `workspaceScope`, `approvedAt`, `hardExpiresAt`, `refreshExpiresAt`, `status` (`'live' \| 'step-up-required' \| 'refresh-expired' \| 'hard-expired' \| 'revoked'`), `boundInstances[]` (`{ instanceId, kid, status }`). | Replaces `h2a:runtime/remote-agent/{keyring.ts,node-key.ts}` plaintext `0600` JSON files. Enforces exclusive trunk-holder lease per `enrolmentRef` inside `cm-vaultd` (`WET-2.2` Clause 17) via `VaultNodeSeatPort` (§2.1). |
| `vault_llm_seats` (`@sentropic/llm-mesh`) | `seat_ref` | Validated `SeatBundleV1` (`identity`, `provenance`, `authority`, `credentialClass`, `lifecycle: { epoch, generation, operationId, ... }`, `meshUse`) + AEAD-sealed `PreparedCredential` (`accessToken`, `refreshToken?`, `staticApiKey?`, `museDeviceAccessToken?`). | Replaces `~/.sentropic/llm-mesh-keyring/{*.json,.key}` (`encrypted-file-keyring.ts:345`). Implements `VaultKeyringAdapter`; non-custodian projections strip all refresh/secret fields (`seat-bundle.ts:301-335`). |
| `vault_connector_secrets` | `custody_ref` | Sealed `ConnectorCapabilityV1` (`connector-custody.ts:50-53`). | Local workstation personal connector custody under `VRK`. |

### 1.6 Build Lots for Part 1 (Split by OS Platform — `M-8`, `GPT-5`)

Because `rules/MASTER.md` runs standard CI inside Linux Docker containers (`<= 150`-line atomic commits) and Windows/macOS native OS security stacks require dedicated OS CI runners, `L3a` is split into four orthogonal lots (`L3b`/`L3c` unblock as soon as `L3a-core + L3a-linux` pass):

- **Lot `L3a-core` — Vault SQLite AEAD Container, Chained `OVSK → MCK → WK` Crypto, Structured Signing Guard & Lease State Machine (`16–22 h`, `sentropic`):**
  - **Files:** `packages/cluster-mesh/src/vault/{contracts.ts,format.ts,crypto-chain.ts,signing-guard.ts,lease-registry.ts,ipc-protocol.ts,ipc-client.ts,index.ts}`, `packages/cluster-mesh/package.json` (`./vault` export + minor bump), `packages/cluster-mesh/tests/vault/{crypto-chain.spec.ts,signing-guard.spec.ts,single-holder-lease.spec.ts}`.
  - **Public API:** `VaultAdminPort`, `VaultSigningPort` contracts, pure lease & chain state machines, `openVaultClient`.
  - **Behavioural RED Tests:**
    1. *Chained revocation:* revoking `kid_master` / `MCK` causes `sign()` on all `depth = 2` worker keys under that master to fail `KEY_REVOKED`, while `depth = 1` `owner-exception` keys continue signing.
    2. *AAD tamper:* swapping encrypted key blobs between two rows in `vault.sqlite` fails GCM authentication (`VAULT_CORRUPT_OR_TAMPERED`).
    3. *Attachment-scoped leases (`G1`):* (a) single `connId` or `(shimPid, shimStartTime)` requesting `id2` while holding `id1` fails `IDENTITY_ALREADY_BOUND_TO_HOLDER`; (b) `mcp-central` opening `conn1` (`shimPid1`) for `id1` and `conn2` (`shimPid2`) for `id2` succeeds; (c) untrusted `connX` fails `UNTRUSTED_HOLDER_REFUSED`; (d) `IdentityTakeoverProofV1` bumps `epoch` and fences `conn1` (`HOLDER_SUPERSEDED`).
    4. *Anti-oracle guard (`M-4`):* passing `MANDATE` JCS bytes under `purpose: 'h2a-envelope'`, or mismatched `actor.instance !== input.instance`, fails `PURPOSE_ARTIFACT_MISMATCH` / `IDENTITY_MISMATCH`.
- **Lot `L3a-linux` — Linux `cm-vaultd` System Service (`cm-vault`), Non-Dumpable Native Wrapper, Polkit & `systemd-creds`/TPM2 (`20–28 h`, `sentropic`):**
  - **Files:** `packages/cluster-mesh/src/vault/{daemon.ts,os-unlock-linux.ts,spawn-ticket-store.ts}`, `packages/cluster-mesh/native/cm-vaultd-launcher-linux.c`, `packages/cluster-mesh/assets/systemd/{cm-vaultd.service,ca.sent-tech.cluster-mesh.vault.policy}`, `packages/cluster-mesh/tests/vault/daemon-isolation-linux.spec.ts`.
  - **Behavioural RED Tests:**
    1. *Same-UID file & memory denial:* unprivileged `uid 1000` test process attempting `open('/var/lib/sentropic/cm-vault/1000/vault.sqlite')`, `open('/proc/<cm-vaultd-pid>/mem')`, or `ptrace(PTRACE_ATTACH)` receives `EACCES`/`EPERM`; zero keys appear in `keyctl show @u` or D-Bus Secret Service.
    2. *`O_CLOEXEC`-safe spawn ticket:* child spawned with all FDs `> 2` closed (`close_range` / `O_CLOEXEC`) acquires lease via `H2A_VAULT_TICKET_ID`, unlinks `.tkt`, and second presentation fails `UNTRUSTED_HOLDER_REFUSED`.
- **Lot `L3a-windows` — Windows `NT SERVICE\cm-vaultd`, Named Pipe SID Verification, CNG Service Key & Windows Hello (`28–40 h`, `sentropic`, Windows CI runner + `BRxx-EXn` workflow scope exception):**
  - **Files:** `packages/cluster-mesh/src/vault/os-unlock-windows.ts`, `packages/cluster-mesh/native/cm-vaultd-service-win.cc`, `packages/cluster-mesh/tests/vault/daemon-isolation-windows.spec.ts`.
  - **Behavioural RED Tests:** medium-integrity user-SID process attempting `OpenProcess(PROCESS_VM_READ | WRITE_DAC)` on `cm-vaultd.exe` or reading `%ProgramData%\Sentropic\ClusterMesh\vault\<SID>\vault.sqlite` receives `ERROR_ACCESS_DENIED`; `OS_KEK` unwraps via service CNG RSA/ECDH key (never claiming CNG Ed25519).
- **Lot `L3a-macos` — macOS Signed Hardened Runtime SEA / LaunchDaemon (`_cmvault`), `LocalAuthentication` & Secure Enclave (`22–32 h`, `sentropic`, macOS CI runner + `BRxx-EXn` workflow scope exception):**
  - **Files:** `packages/cluster-mesh/src/vault/os-unlock-macos.ts`, `packages/cluster-mesh/native/cm-vaultd-macos.mm`, `packages/cluster-mesh/tests/vault/daemon-isolation-macos.spec.ts`.
  - **Behavioural RED Tests:** `codesign -dv --entitlements -` confirms Hardened Runtime with zero `get-task-allow` and disabled `NODE_OPTIONS`; same-UID process `task_for_pid` is denied.
- **Lot `L3b` — `VaultSigningPort`, `VaultNodeSeatPort` (`WET-2.2`) & `VaultKeyringAdapter` (`SeatBundleV1`) (`14–20 h`, `sentropic`, depends on `L3a-core + L3a-linux`):**
  - **Files:** `packages/cluster-mesh/src/vault/{signing-port.ts,node-seats.ts,llm-seats.ts,keyring-adapter.ts}`, `packages/cluster-mesh/src/nhi.ts` (replace `--private-key` with `--key-ref`), `packages/cluster-mesh/tests/vault/{signing-port.spec.ts,enrolled-seats.spec.ts}`.
  - **Public API:** `VaultSigningPort`, `VaultNodeSeatPort`, `VaultLlmSeatPort`, `createVaultKeyringAdapter`, `bindCustodySigningPort`.
  - **Behavioural RED Tests:**
    1. *Non-exportability:* scanning every IPC frame across keygen, `h2a` signing, `WET-2.2` trunk auth, `owner-terminal` operator grant, and `SeatBundleV1` projection asserts zero occurrence of any 32-byte Ed25519 private seed or OAuth `refreshToken`.
    2. *`revokeInstanceKey` caller authz (`G6`):* worker holding lease for `worker-1` attempting `revokeInstanceKey({ instance: 'master' })` or `revokeInstanceKey({ instance: 'worker-2' })` fails `REVOKE_UNAUTHORIZED`, while revoking its own `worker-1` succeeds and Master revoking `worker-1` (`parentKid === kid_master`) succeeds.
    3. *`WET-2.2` & `SeatBundleV1` custody:* `proven-custody` revocation on a `keyId` marks every `vault_node_seats` row sharing that `keyId` `revoked` and refuses `signTrunkAuth` while leaving sibling `keyId`s operational; `SeatBundleV1` consumer projection rejects any nested refresh field (`refresh-material-present`).

---

## 2. CustodySigningPort Contract (`h2a` Consumer Specification — Addendum 2, `G1`–`G6`)

This section is the authoritative cross-repository contract synchronized with `CONSUMER-VIEW-h2a.md`.

### 2.1 Key Reference Grammar, Anti-Oracle Rules & TypeScript Interfaces

1. **Preservation of OQ5 `CustodySigningPort` (`packages/cluster-mesh/src/runtime/custody-types.ts:128-130`) & Key-Referenced Extension:**
   `CustodySigningPort { signCanonical(payload: Uint8Array): Promise<string> }` (`base64url` over a pre-bound single key) remains **unchanged** for OQ5 `BoundedLocalCustodySource`. `@sentropic/cluster-mesh/vault` exports `VaultSigningPort` (aliased as `MandateCustodySigningPort`), `VaultAdminPort`, `VaultNodeSeatPort` (`G3a`), and `bindCustodySigningPort(vault, { instance, keyRef, purpose, encoding }): CustodySigningPort`.

2. **Canonical `CustodyKeyRef` Grammar & Full-Width `kid` (`G2`):**
   - Explicit URI form: `cm-key://<vaultId>/<namespace>/<subjectSegment>/<kid>`
     - Mandate / `h2a` instance key (**full 256-bit `spkiSha256`**):
       `cm-key://vault:7f3a.../h2a/claude.my-repo.a1b2c3d4e5f6/sha256:9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08`
     - Owner operator-grant key (`OVSK`, `G3c`):
       `cm-key://vault:7f3a.../owner/owner-terminal/sha256:<64-hex-spki>`
     - `WET-2.2` node key (80-bit Clause 24 base-32 fingerprint):
       `cm-key://vault:7f3a.../wet-node/node:9b1c.../ABCD-EFGH-IJKL-MNOP`
   - Default-active shorthand: when `keyRef` is **omitted** (`undefined`), `VaultSigningPort.sign({ instance, ... })` resolves the active `mandate-instance` signing key bound to `instance` under the caller's live `holderLease`.

3. **Structured Purpose & Escalation Enforcement Inside `cm-vaultd` (Closing Cross-Purpose Oracle — `M-4.1`, `G3c`):**
   `cm-vaultd` **never** acts as a blind Ed25519 oracle over arbitrary bytes:
   - **`keyKind` domain separation:** `mandate-instance` keys only sign `h2a-*` and `cm-invocation-pop` purposes (`wet-*` calls live exclusively on `VaultNodeSeatPort` and require `wet2/` prefix framing; `h2a-operator-grant` uses `OVSK`, sets `signature.by = 'owner-terminal'`, and **always** triggers an interactive Native OS owner prompt).
   - **Canonical JCS + envelope header inspection:** For every `h2a-*` purpose, `cm-vaultd` parses `canonicalBytes` via `parseCanonicalJcs(canonicalBytes, { unicodeMode: 'nfc', requireCanonicalWireBytes: true })` (§8.2), verifying:
     1. `actor.instance === input.instance` (and `input.instance === callerLease.instance`, except `h2a-operator-grant` -> `'owner-terminal'`);
     2. `artifactKind` matches `purpose` (`artifactKind === 'MANDATE'` is **forbidden** unless `purpose === 'h2a-mandate'` AND `directory.sqlite` confirms an active `PRINCIPAL | EXECUTIF` grant for `input.instance`);
     3. When `purpose === 'h2a-mandate'` carries `L2` (`sensitiveActs`) or `L3` (`criticalActs`) rights/acts, `cm-vaultd` verifies `escalationProof.stepUpProofJti` is signed by the IdP over `sha256(canonicalBytes)` (`STEP_UP_REQUIRED` if absent/mismatched) and, for `L3`, verifies a live single-use `passphraseTicket` bound to `sha256(canonicalBytes)` (`CRITICAL_PASSPHRASE_REQUIRED` if absent).

4. **Wire-Signature Compatibility Rule (`H2ASignature` closed 3-key invariant + `fingerprint` metadata — `m-2`):**
   `h2a-mandate-verifier.ts:95` and `mcp-platform/src/memory/context-validation.ts:55` enforce `closed(sig, ['by', 'alg', 'value'])` with **standard RFC 4648 §4 `base64`** (`h2a:signature.ts:18`). `VaultSigningPort.sign` returns `{ signature: { by, alg: 'ed25519', value }, kid, spkiSha256, keyRef, publicKeyPem, fingerprintHex16, fingerprintBase32 }` so `result.signature` inserts directly into `H2AEnvelope.signatures[]` with zero extra keys.

```ts
// Subpath export: @sentropic/cluster-mesh/vault
export type CustodyKeyRefString =
  `cm-key://vault:${string}/${'h2a' | 'owner' | 'wet-node' | 'wet-instance'}/${string}/${string}`;

export type VaultErrorCode =
  | 'VAULT_UNAVAILABLE'                  // cm-vaultd socket unreachable / service down (fail-closed)
  | 'VAULT_LOCKED'                       // Native OS unlock required before signing
  | 'VAULT_FROZEN_FOR_TRANSFER'          // Source vault frozen or tombstoned by transfer (§4.3)
  | 'VAULT_CORRUPT_OR_TAMPERED'          // GCM tag / header / chain signature failure
  | 'KEY_NOT_FOUND'                      // Unknown instance or keyRef
  | 'KEY_REVOKED'                        // Target key, ancestor Master link, or vaultId is revoked/quarantined
  | 'HOLDER_LEASE_REQUIRED'              // Caller holds no active identity lease for instance
  | 'HOLDER_BUSY'                        // Another live holder owns instance without takeover proof
  | 'HOLDER_SUPERSEDED'                  // Caller's lease epoch was superseded by authorized takeover
  | 'UNTRUSTED_HOLDER_REFUSED'           // Invalid/spent spawn ticket or invalid takeover signature
  | 'IDENTITY_ALREADY_BOUND_TO_HOLDER'   // Caller connId or (shimPid, startTime) already holds an identity
  | 'IDENTITY_MISMATCH'                  // Requested instance !== caller's bound session instance (G5)
  | 'PURPOSE_ARTIFACT_MISMATCH'          // Envelope artifactKind/prefix violates purpose or keyKind (M-4)
  | 'REVOKE_UNAUTHORIZED'                // Caller lacks self/parent-master/role/owner right to revoke target (G6)
  | 'CHILD_CHAIN_DEPTH_EXCEEDED'         // Delegation chain depth > 2
  | 'STEP_UP_REQUIRED'                   // Act classified L2 sensitive; valid stepUpProofJti missing
  | 'CRITICAL_PASSPHRASE_REQUIRED'       // Act classified L3 critical; owner passphrase proof missing/wrong
  | 'LEGACY_PRIVATE_KEY_PEM_FORBIDDEN'   // Caller supplied raw privateKeyPem after cutover (G5)
  | 'INVALID_PAYLOAD';                   // Non-canonical JCS, dup keys, > 1 MiB, or malformed payload

export class VaultCustodyError extends Error {
  readonly code: VaultErrorCode;
  readonly retryable: boolean;
}

export interface VaultPublicKeyDescriptor {
  readonly keyRef: CustodyKeyRefString;
  readonly instance: string;
  readonly spiffeId: string;
  readonly kid: `sha256:${string}` | string; // Full 64-hex spkiSha256 for h2a/owner; 19-char base32 for WET-2.2 (G2)
  readonly spkiSha256: `sha256:${string}`;   // Always "sha256:" + 64 lowercase hex over 44B Ed25519 SPKI DER
  readonly legacyShortKid?: `sha256:${string}`; // Legacy 5-hex prefix ("sha256:34d56") when imported from pre-vault h2a
  readonly publicKeyPem: string;             // SPKI PEM (-----BEGIN PUBLIC KEY-----)
  readonly fingerprintHex16: string;         // Matches h2a live.ts publicKeyFingerprint()
  readonly fingerprintBase32: string;        // Matches WET-2.2 Clause 24 XXXX-XXXX-XXXX-XXXX
  readonly chainMode: 'owner-root' | 'master' | 'chained' | 'owner-exception' | 'node';
  readonly status: 'active' | 'revoked' | 'superseded_by_transfer' | 'quarantined_unregistered';
  readonly createdAt: string;
}

export interface VaultH2ASignInput {
  readonly instance: string;                 // Must match caller lease instance (or 'owner-terminal' for operator grant)
  readonly keyRef?: CustodyKeyRefString;     // Optional: defaults to active key of `instance`
  readonly canonicalBytes: Uint8Array;       // UTF-8 canonical jcs-nfc bytes built via @sentropic/canonical-json
  readonly purpose:
    | 'h2a-envelope'
    | 'h2a-mandate'
    | 'h2a-artifact-signature'
    | 'h2a-comprehension-attestation'
    | 'h2a-nhi-attestation'
    | 'h2a-identity-reclaim'
    | 'h2a-enrollment-proof'
    | 'h2a-operator-grant'                   // Uses OVSK (`by: 'owner-terminal'`) with interactive OS prompt (G3c)
    | 'cm-invocation-pop';                   // Signs H2AInvocationProofV1 (`cm-invocation/v1`) for standing mandates (§6.2)
  readonly encoding?: 'base64' | 'base64url'; // Default 'base64' for h2a-*, 'base64url' when explicitly requested
  readonly escalationProof?: {
    readonly stepUpProofJti?: string;        // Bound to sha256(canonicalBytes) for L2/L3
    readonly passphraseTicket?: string;      // Single-use ticket from VaultAdminPort.verifyCriticalPassphrase for L3
  };
}

export interface VaultH2ASignResult {
  readonly signature: {
    readonly by: string;                     // === input.instance (or 'owner-terminal' for h2a-operator-grant)
    readonly alg: 'ed25519';
    readonly value: string;                  // Standard RFC 4648 base64 (or base64url when requested)
  };
  readonly kid: string;                      // Full spkiSha256 for h2a-*
  readonly spkiSha256: `sha256:${string}`;
  readonly keyRef: CustodyKeyRefString;
  readonly publicKeyPem: string;
  readonly fingerprintHex16: string;
  readonly fingerprintBase32: string;
}

export type VaultBootstrapInput =
  | { readonly mode: 'spawn-ticket'; readonly ticketId: string; readonly ticketSecret: Uint8Array; readonly attachmentBindToken?: string }
  | { readonly mode: 'interactive-os-session' }
  | { readonly mode: 'takeover'; readonly takeoverProof: IdentityTakeoverProofV1 };

export type VaultRevokeAuthzProof =
  | { readonly kind: 'self-lease' }          // Caller's active lease === target `instance` (never revokes another agent!)
  | { readonly kind: 'parent-master-lease' } // Caller holds Master lease AND target is its depth=2 `chained` child
  | { readonly kind: 'signed-directory-command'; readonly signedEnvelopeJcs: string } // Verified PRINCIPAL/EXECUTIF/CONTROL per §5.3
  | { readonly kind: 'interactive-owner' };  // Triggers Native OS Polkit / Hello / TouchID owner verification

export interface VaultSigningPort {
  /** Creates or returns active key for `instance`. NOTE: `adoptFromInstance` key-copying is FORBIDDEN per Q3 (M-4). */
  ensureInstanceKey(input: {
    readonly instance: string;
    readonly mode?: 'chained' | 'master' | 'owner-exception';
  }): Promise<VaultPublicKeyDescriptor>;

  acquireIdentityLease(input: {
    readonly instance: string;
    readonly bootstrap: VaultBootstrapInput;
    readonly attachment?: { readonly attachmentId: string; readonly shimPid: number; readonly shimStartTime: string };
  }): Promise<{ readonly instance: string; readonly holderEpoch: string; readonly key: VaultPublicKeyDescriptor }>;

  releaseIdentityLease(input: { readonly instance: string }): Promise<void>;

  sign(input: VaultH2ASignInput): Promise<VaultH2ASignResult>;

  listInstanceKeys(instance: string): Promise<readonly VaultPublicKeyDescriptor[]>;

  revokeInstanceKey(input: {
    readonly instance: string;
    readonly kid?: string;                   // Omitted => revoke all active keys of `instance` (offboard)
    readonly reason: string;
    readonly authorization: VaultRevokeAuthzProof; // Mandatory authz proof (G6, M-4)
  }): Promise<readonly VaultPublicKeyDescriptor[]>;
}

/** Administrative & interactive owner surface (`m-2.1`). */
export interface VaultAdminPort {
  status(): Promise<{ readonly initialized: boolean; readonly unlocked: boolean; readonly state: VaultHeaderV1['state']; readonly vaultId?: `vault:${string}`; readonly ovskPublicKeyPem?: string }>;
  initVault(input: { readonly trustDomain: string; readonly nodeId: string }): Promise<VaultHeaderV1>;
  unlockVault(): Promise<{ readonly unlockedUntilSessionLock: boolean }>; // Triggers Native OS prompt inside cm-vaultd
  lockVault(): Promise<void>;
  verifyCriticalPassphrase(input: { readonly actDigest: `sha256:${string}` }): Promise<{ readonly passphraseTicket: string; readonly expiresAt: string }>;
  validateMasterAgent(input: { readonly masterInstance: string }): Promise<VaultPublicKeyDescriptor>;
  validateExceptionAgent(input: { readonly instance: string }): Promise<VaultPublicKeyDescriptor>;
  mintSpawnTicket(input: { readonly instance: string; readonly ttlMs?: number }): Promise<{ readonly ticketId: string; readonly ticketPath: string; readonly expiresAt: string }>;
}

/** WET-2.2 remote-agent node seat signing & custody port (`G3a`). */
export interface VaultNodeSeatPort {
  listNodeSeats(filter?: { readonly meshId?: string; readonly tenantId?: string }): Promise<readonly VaultNodeSeatSummary[]>;
  getNodeKey(input: { readonly meshId: string; readonly tenantId: string; readonly enrolmentRef?: string }): Promise<VaultPublicKeyDescriptor>;
  signTrunkAuth(input: { readonly enrolmentRef: string; readonly challengeBytes: Uint8Array }): Promise<{ readonly keyId: string; readonly signatureBase64Url: string }>;
  signEnrolmentRefresh(input: { readonly enrolmentRef: string; readonly refreshPayloadJcsBytes: Uint8Array }): Promise<{ readonly keyId: string; readonly signatureBase64Url: string }>;
  revokeNodeSeat(input: { readonly enrolmentRef: string; readonly reason: string; readonly authorization: VaultRevokeAuthzProof }): Promise<void>;
}

export type MandateCustodySigningPort = VaultSigningPort;
```

### 2.2 Replacement of `privateKeyPem` Across `h2a`'s 3 MCP Tools & Runtime (`G5`, `G6`, `N-4`)

1. **Exact MCP Tool Schema & Handler Changes (`h2a` `origin/main` @ `6c681f3d74`, `@sentropic/h2a@0.98.12-rc.14`):**

   | MCP Tool (`tools.ts` / `handlers.ts`) | Verified `origin/main` (`0.98.12-rc.14`) | Target Contract (with `H2ASessionSigner` + `@sentropic/cluster-mesh/vault`) |
   |---|---|---|
   | `h2a_sign` (`tools.ts:208-228` [`:219`], `handlers.ts:506-563`) | `required: ["negotiationId", "instance", "artifact", "privateKeyPem"]`; hardcodes `"CONDUCTOR"` role at `handlers.ts:553` | `required: ["negotiationId", "artifact"]`; optional `instance?: string` (defaults to `sessionSigner.instance`; refuses `IDENTITY_MISMATCH` if `!== sessionSigner.instance`); optional `keyRef?: CustodyKeyRefString`; resolves actor `role` from effective registry. |
   | `h2a_attest_comprehension` (`tools.ts:246-271` [`:258`], `handlers.ts:602-690`) | `required: ["instance", "privateKeyPem"]` | `required: []`; optional `instance?: string` (bound to `sessionSigner.instance`, else `IDENTITY_MISMATCH`); optional `keyRef?: CustodyKeyRefString` (`dossier` or `dossierHash` validated as today). |
   | `h2a_nhi_attest` (`tools.ts:478-495` [`:485`], `handlers.ts:1068-1119`) | `required: ["instance", "privateKeyPem"]` | `required: []`; optional `instance?: string` (bound to `sessionSigner.instance`, else `IDENTITY_MISMATCH`); optional `keyRef?: CustodyKeyRefString`. |

2. **Cross-Agent Signing Prohibition & Reachable `LEGACY_PRIVATE_KEY_PEM_FORBIDDEN` (`G5`, `N-4`):**
   - **Zero cross-agent signing:** An MCP session is bound at attachment open (`stdio.ts:1044,1122`, `mcp-central-attachment.ts:138`) to `sessionSigner.instance`. Passing `args.instance !== sessionSigner.instance` is rejected immediately with `IDENTITY_MISMATCH` — no agent may ever sign on behalf of another agent.
   - **Pre-schema interception of `privateKeyPem` (`0 s` secret-acceptance window):** `privateKeyPem` is removed completely from advertised `inputSchema.properties` and `required` across `tools.ts`, `mcp-central-descriptor.js:326,380,706`, `registry/manifest.h2a.json`, `registry/entries.v1.json`, and `docs/contracts/golden/mcp-tools.json`. Because strict JSON Schema validation (`additionalProperties: false`) would otherwise reject legacy callers with a generic schema error before reaching the handler, `McpServer.callTool` (`server.ts:213`) / handler entry inspects raw `args` **before** `additionalProperties` rejection: if `isRecord(rawArgs) && 'privateKeyPem' in rawArgs`, it immediately scrubs `rawArgs.privateKeyPem` from crash/audit logs (`h2a-rt:crash-log.ts:198`, `track:capture/secrets.ts:29`) and returns `LEGACY_PRIVATE_KEY_PEM_FORBIDDEN` (kept for 1 minor release, then removed).
   - **Canonical MCP error shape (`N-4`):** Every `VaultCustodyError` maps deterministically in `handlers.ts` to `{ isError: true, content: [{ type: 'text', text: `${err.code}: ${err.message}` }], structuredContent: { ok: false, error: { code: err.code, retryable: err.retryable, message: err.message } } }`.

3. **Remaining `h2a` & `cluster-mesh` Call Sites Replaced in Lockstep (`G3c`, `G6`):**
   - `h2a:src/signature.ts:18,36` & `envelope.ts`: add `signCanonicalAsync` / `signEnvelopeAsync` (bridging `CustodySigningPort` `base64url` → `H2ASignature` `base64` when using single-key `CustodySigningPort`, or calling `VaultSigningPort.sign` directly with `encoding: 'base64'`) and wrap `canonicalize(value)` at `signature.ts:36` in `try/catch -> false`.
   - `h2a:src/runtime/identity/live.ts:149-260`: `resolveLiveIdentity` cuts over to `vault.ensureInstanceKey` + `vault.acquireIdentityLease` (zero `.key.pem` writes; zero `copyFileSync` key cloning).
   - `h2a:src/runtime/identity/operator-grant.ts:58-71` & `subcontractors/grants.ts:63` (`G3c`): sign operator grants via `VaultSigningPort.sign({ instance: 'owner-terminal', purpose: 'h2a-operator-grant' })` under `OVSK`, rotating `<root>/identity/quarantine-grants/owner.pub.pem` to `ovskPublicKeyPem`.
   - `h2a:src/bin-heavy.ts` & `cli.ts:4183-4235,7052-7150` (`G6`): convert `coach ratify` (S2 `#689` producer), `keys *`, `nhi *`, `negotiate sign`, `attest-comprehension`, and `h2a_nhi_offboard` (`handlers.ts:1122`) to `async` routes passing `VaultRevokeAuthzProof` and `--key-ref` (keeping `#689`'s `org provision --ratified` consumer flags/signature unchanged).
   - `h2a:src/runtime/remote-agent/{keyring.ts,node-key.ts,trunk-client.ts}` (`G3a`) & `h2a-rt:llm-mesh-accounts.ts`: cut over to `VaultNodeSeatPort` and `createVaultKeyringAdapter`.
   - `sentropic:packages/cluster-mesh/src/nhi.ts:14,41`: replace `privateKey: string` (`--private-key`) with `keyRef?: CustodyKeyRefString` (`--key-ref`).

### 2.3 Error Handling, Offline Workstation Mode & Local-vs-Remote Boundary (`m-4`)

- **Offline Workstation Signing (100% Local, Zero Network Dependency):**
  `cm-vaultd`, `vault.sqlite`, Native OS verification, and workstation `directory.sqlite` all run locally. With **zero internet connectivity**:
  1. `vaultAdmin.unlockVault()` succeeds locally via Polkit / Windows Hello / Touch ID.
  2. `ensureInstanceKey`, `acquireIdentityLease`, and `sign` for `h2a` envelopes, negotiation journals, comprehension attestations, NHI attestations, and **strictly local** `L0`/`L1` mandates succeed in `< 2 ms` over local IPC.
  3. **Strict Non-Overridable Local-vs-Remote Classification (`m-4`):** The offline directory cache (`offlineDirectoryFreshnessCeilingMs`, `OQ-VAULT-2`) is permitted **solely** for in-workstation tools executing against local filesystem/SQLite resources (`aud = cm-aud:local:<nodeId>`) with zero outbound network or proxy hop. Any local MCP proxy/bridge (`sentropic-daemon`, `remote`, `cluster-mesh` HTTP/WSS client) forwarding to a networked endpoint is classified `remote` and **always** undergoes live server verification (`<= 800 ms` `AuthorityLeaseV1`). If local `directory.sqlite` is missing, unreadable, or corrupt, `createSqliteTrustDirectory` fails closed with **`DIRECTORY_UNAVAILABLE`** (`VAULT_CORRUPT_OR_TAMPERED`), never falling back to permissive mode.
  4. Operations requiring live remote assurance — `WET-2.2` enrolment, online `L2` passkey step-ups, or vault transfer (`§4`) — fail closed with `STEP_UP_REQUIRED` or `DIRECTORY_UNAVAILABLE` (`retryable: true`).
- **Zero Legacy Fallback:** `VAULT_UNAVAILABLE` fails closed immediately; `h2a` never falls back to reading or generating `.key.pem` files (`MASTER.md`).

---

## 3. Two-Phase Import of Legacy `h2a` `.pem` Files, Keyrings & Qualified Secure Wipe (`L3c`, `GPT-7`, `G3`, `M-4.5`, `m-2`)

### 3.1 Complete Legacy Estate Scope (`IN` vs `OUT`)

- **IN Scope (Migrated & Wiped):**
  1. **`h2a` instance keys (`h2a:live.ts:149-235`):** `<h2aRoot>/keys/<safeKeyName>.key.pem` (`26,964+` PKCS#8 files) & `.pub.pem`, correlated with `<h2aRoot>/registry/{instances,keys,offboard}.jsonl` (`paths.ts:58-62`).
  2. **`h2a` `WET-2.2` remote-agent node keyring (`G3a`, `h2a:remote-agent/keyring.ts:8-13,382`, `node-key.ts:33-58`):** `<h2aConfigDir>/remote/keyring/<keyId>.json` (`privateKeyPem`), `node.json`, and legacy `node-key.json`.
  3. **`@sentropic/llm-mesh` file keyring (`llm:encrypted-file-keyring.ts:74-93,345`):** `~/.sentropic/llm-mesh-keyring/*.json` + plaintext 32-byte `.key` (plus `resolveKeyringMasterKey` env-var key unwrap when configured, `m-2.4`).
  4. **Operator grant pin (`G3c`, `h2a:operator-grant.ts:58-71`):** `<h2aRoot>/identity/quarantine-grants/owner.pub.pem` (co-signed and rotated to `ovskPublicKeyPem`).
- **OUT of Scope (`01M93X9M7CR793ZKZ1VZ4410DT`):** `@sentropic/artifacts` git-live draft content keys `K1`–`K4` (`art:server/live-crypto.ts:5-9`, `live-host/keys.ts:4-14`).

### 3.2 Two-Phase Crash-Safe Import → Qualification → `O_NOFOLLOW` Secure Purge (`GPT-7`, `M-4.5`)

To guarantee both **immediate zero-plaintext-key exposure to agents** (`MASTER.md`: no dual paths) AND **safe end-to-end qualification before irreversible deletion** (`GPT-7`), legacy migration splits into two explicit, idempotent commands under `<h2aRoot>/registry/.lock`, `<h2aConfigDir>/remote/.keyring-write.lock`, and `cm-vaultd`'s exclusive lock:

1. **Phase 1 — `h2a vault migrate --import` (`Lot L3c-1`):**
   - **Step 1 (Owner Unlock):** Interactive Native OS authentication unlocks `OVSK` + `MCK` inside `cm-vaultd`.
   - **Step 2 (Lossless SPKI Classification — `G2`, `G3b`, `m-2.4`):** Because `safeKeyName(instance)` (`live.ts:149-151`, mapping `[:/]` → `"-"`) is non-invertible, `cm-vaultd` derives `publicKeyPem` and full 256-bit `spkiSha256` directly from each `.key.pem`'s PKCS#8 seed and matches `instances.jsonl` / `keys.jsonl` / `offboard.jsonl` **strictly by `spkiSha256`**:
     - *Active registered key:* imported into `vault_keys` (`kid = spkiSha256`, `legacyShortKid = sha256:<5 hex>`, `status = 'active'`, `DelegationLinkV1` under `MCK` or `OVSK`).
     - *Revoked or offboarded key:* private seed **not** imported into active `vault_keys`; public SPKI + `spkiSha256` recorded as irreversible `status = 'revoked'` in `directory.sqlite`.
     - *Orphan `.key.pem` (unmatched SPKI):* imported into `vault_keys` as `status = 'quarantined_unregistered'` (`sign()` refuses `KEY_REVOKED`).
   - **Step 3 (Enrolled Seats Absorption — `G3a`):** Imports `<h2aConfigDir>/remote/keyring/<keyId>.json` + `node.json` + `node-key.json` into `vault_keys` (`wet-node`, preserving `(nodeId, keyId)` with zero 2FA re-enrolment) + `vault_node_seats`; decrypts `~/.sentropic/llm-mesh-keyring/*.json` (via `.key` or `resolveKeyringMasterKey`) into `vault_llm_seats` (preserving `SeatBundleV1` `(epoch, generation, operationId)` across all 5 CLIs) + `vault_connector_secrets`; rotates `owner.pub.pem` to `ovskPublicKeyPem`.
   - **Step 4 (Chunked Cryptographic Proof & Realistic Timing — `m-2.3`):** Processes keys in `500`-key resumable batches (signing deterministic challenge `"cm-vault-import-check/v1:" + spkiSha256`, verifying with `node:crypto`, AEAD-sealing, zeroizing buffers, emitting progress), followed by one `PRAGMA synchronous = FULL` commit (`~8–25 s` realistic wall time for `27,000` keys on NVMe/ext4).
   - **Step 5 (Receipt & Service-Owned Quarantine — Zero Agent Access Before Wipe):** `fsync`s `OVSK`-signed `<h2aRoot>/registry/vault-migration-receipt.json` (`MigrationReceiptV1` recording `activeImportedCount`, `skippedRevokedCount`, `quarantinedCount`, `nodeSeatsImportedCount`, `llmSeatsImportedCount`, `manifestSha256`), then atomically moves all legacy `.key.pem`, `remote/keyring/<keyId>.json`, `node-key.json`, and `llm-mesh-keyring/{*.json,.key}` into a **VRK-encrypted, `cm-vault`-owned `0700` quarantine archive** (`/var/lib/sentropic/cm-vault/<ownerUid>/legacy-quarantine.tar.enc`), unlinking the originals from user-owned directories via `O_NOFOLLOW` (§3.2.3). Immediately after Phase 1, `<h2aRoot>/keys/*.key.pem` count is **`0`** and `h2a` runs 100% through `cm-vaultd` with zero fallback, while `cm-vaultd` retains the encrypted recovery archive until qualification passes!

2. **Qualification Gate — `h2a vault qualify` (Mandatory Gate Between `L3c-1` and `L3c-2`, `GPT-7`):**
   - Verifies live `cm-vaultd` `sign()` across migrated `h2a` identities, `directory.sqlite` `verifyH2AMandateCarrier` (`spkiSha256`), `VaultNodeSeatPort.signTrunkAuth`, `VaultKeyringAdapter` read projection, and `0` fallback file reads (`strace`/`doctor` check), writing `OVSK`-signed `VaultQualificationReceiptV1`.

3. **Phase 2 — `h2a vault migrate --purge-legacy` (`Lot L3c-2`, Symlink-Safe Irreversible Deletion — `M-4.5`, `m-2.3`):**
   - Refuses to execute unless `VaultQualificationReceiptV1` is present and valid (`QUALIFICATION_REQUIRED`).
   - **Symlink & hardlink safety (`M-4.5`):** For every legacy secret file (both during Step 5 quarantine unlink and Phase 2 archive purge):
     - On POSIX: opens parent directory FD (`O_RDONLY | O_DIRECTORY | O_NOFOLLOW`), calls `openat(dirFd, basename, O_RDWR | O_NOFOLLOW | O_CLOEXEC)` (failing closed with `UNSAFE_WIPE_TARGET` on `ELOOP` symlinks, FIFOs, sockets, or device nodes!), verifies `fstat` `S_ISREG(st_mode)` and expected `(st_dev, st_ino)`. If `st_nlink > 1`, records `HARDLINK_RESIDUAL_WARNING` with `(st_dev, st_ino, nlink)` in the audit receipt (still zero-filling the data blocks before `unlinkat`).
     - On Windows: opens via `CreateFileW` with `FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_WRITE_THROUGH`, rejects `FILE_ATTRIBUTE_REPARSE_POINT` (`UNSAFE_WIPE_TARGET`), overwrites exact length with `0x00`, calls `FlushFileBuffers`, and deletes.
     - Batches `0x00` overwrites with `syncfs(dirFd)` on Linux (`fsync(fd)` per `256`-file batch on macOS/BSD) + `unlinkat(dirFd, name, 0)` + `fsync(dirFd)` (`~15–45 s` on NVMe for `27k` files; CoW/NVMe flash wear-leveling caveat documented as relying on host LUKS/BitLocker/FileVault FDE), then destroys `legacy-quarantine.tar.enc` and its one-time archive DEK.
   - **Post-migration guard (`doctor_no_plaintext_keys`):** Scans `<h2aRoot>/keys/*.key.pem`, `<h2aConfigDir>/remote/keyring/*.json`, `<h2aConfigDir>/remote/node-key.json`, and `~/.sentropic/llm-mesh-keyring/{*.json,.key}`, failing CI/health checks if any plaintext private material exists.

### 3.3 Build Lots for Part 3 (`L3c-1` & `L3c-2`)

- **Lot `L3c-1` — Legacy Estate Import (`keys/*.pem` + `remote/keyring` + `llm-mesh-keyring`), Service Quarantine & `h2a` Consumer Cutover (`12–18 h` `sentropic` + `h2a` increments `H6`–`H9` `11 h`):**
  - **Files (`sentropic`):** `packages/cluster-mesh/src/vault/{migration-import.ts,qualification.ts}`, `packages/cluster-mesh/tests/vault/legacy-pem-import.spec.ts`.
  - **Behavioural RED Tests:**
    1. *SPKI collision-free import + remote & LLM seats:* fixture with `100` active `.key.pem` (including two keys colliding on 5-hex `legacyShortKid` `G2` and lossy `safeKeyName` `G3b`), `5` revoked, `3` offboarded, `2` orphan `.key.pem`, `2` `remote/keyring/<keyId>.json` node seats (`G3a`), and `3` `EncryptedFileKeyring` LLM seats → imports all `100` distinct `spkiSha256` active keys, `2` node seats, and `3` LLM seats; refuses `sign()` on the `8` revoked/offboarded and `2` quarantined keys; leaves `0` plaintext files in `<h2aRoot>/keys/`, `remote/keyring/`, and `llm-mesh-keyring/`; excludes `K1`–`K4` fixtures untouched.
    2. *Crash-idempotency:* aborting mid-batch leaves user files intact pre-receipt and resumes cleanly without duplicate `spkiSha256` rows.
- **Lot `L3c-2` — Post-Qualification `O_NOFOLLOW` Secure Purge & `doctor_no_plaintext_keys` (`6–9 h`, `sentropic`, gated on `L3c-1` + E2E qualification):**
  - **Files:** `packages/cluster-mesh/src/vault/{migration-purge.ts,doctor-guard.ts}`, `packages/cluster-mesh/tests/vault/legacy-secure-purge.spec.ts`.
  - **Behavioural RED Tests:**
    1. *Qualification gate:* calling `purgeLegacyQuarantine` before `VaultQualificationReceiptV1` fails `QUALIFICATION_REQUIRED`.
    2. *Symlink attack refusal (`M-4.5`):* replacing a target `.key.pem` with a symlink to `canary.txt` before Step 5 / purge fails closed with `UNSAFE_WIPE_TARGET` (`ELOOP`) while leaving `canary.txt` byte-identical.

---

## 4. Vault Transfer Between Instances (`L3d` — Activated Strictly After `L4` & `L5`)

> [!WARNING]
> **Hard Activation Gate (`GPT-6`):** Cross-instance Vault Transfer (`L3d`) **MUST NOT** be enabled in production before **both** `L4` (`MandateReplayStorePort` + `aud` + `invocationId` PoP) **and** `L5` (`<= 1 s` replicated `vaultId` revocation across federated servers and `/trunk/v1`) are active. Without `L4 + L5`, fencing `sourceVaultId` cannot guarantee cluster-wide rejection of pre-transfer mandates or snapshots.

### 4.1 Threat Model (`GPT-2`, `M-3`)

| # | Threat | Attack Scenario | Control Closing the Threat |
|---|---|---|---|
| **T1** | **Bundle theft in transit or at rest** | Attacker intercepts the transfer file/stream or steals it from disk/relay. | Outer HPKE seal to Target `T`'s ephemeral `X25519` key (`T_eph_sk` lives only in `T`'s `cm-vaultd` non-dumpable RAM, `10 min` TTL) **inner-wrapped** with `Argon2id(ownerPassphrase, freshSalt)` and AAD-bound to `{ transferId, sourceVaultId, targetVaultId, targetNodeId, T_eph_pk_fp }`, signed by `S`'s Directory-anchored `OVSK`. |
| **T2** | **Transfer bundle replay or target swap** | Attacker replays a bundle to `T` or redirects `S` to encrypt for rogue host `U`. | **Source 2FA explicitly binds `(targetVaultId, targetNodeId, T_eph_pk_fp)` (`M-3.3`)**, and `Dir` verifies **identical authenticated Owner `userId`** across Step 2 (`TargetReceivePermitV1`) and Step 4 (`SourceSendPermitV1`). `transferId` is single-use in `directory_vault_transfers`. |
| **T3** | **Duplicated vault / VM snapshot restore** | Source `S` keeps signing after export, or an attacker restores a pre-Step-5 VM/disk snapshot of `S`. | **Online-Mandatory Dual-2FA Commit + Freeze-Before-Export + `O(1)` `vaultId` Epoch Fence (§4.3):** `S` transitions to `FROZEN_EXPORTING` *before* sealing ciphertext; `Dir` atomically tombstones `sourceVaultId` (`RevocationTargetV1 { kind: 'vault', vaultId: sourceVaultId }`, pushed in `<= 1 s`), immediately invalidating **all `26,964+` keys of `S` in `O(1)`** across every mesh server even if `S` is restored from an older VM snapshot. |
| **T4** | **Stolen unlocked phone OR compromised workstation** | Thief with phone pulls vault to rogue host, or malware on `S` exfiltrates vault silently. | Requires **three independent proofs**: (1) Target Owner 2FA + Target Native OS unlock, (2) Source Owner 2FA (displaying `targetNodeId` & `T_eph_pk_fp`) + Source Native OS unlock, **and** (3) **Owner Passphrase (`phrase-secrete`)** (`OWNER-ANSWERS.md` Q4). **No `--offline-cutover` bypass exists for mesh-enrolled vaults (`M-3.1`).** |
| **T5** | **Enrolled seat split-brain (`WET-2.2` & `SeatBundleV1`)** | Both `S` (or a snapshot of `S`) and `T` use the same `WET-2.2` `enrolmentRef` or external LLM `SeatBundleV1`. | `WET-2.2` rotates to `keyId_T` and revokes `enrolmentRef_S` (`<= 1 s` trunk close); `SeatBundleV1` advances `(epoch + 1, generation: 0, operationId: transferId)` **and executes eager immediate OAuth token refresh at Step 6** (`M-3.2`), flagging non-rotatable `static-key-material` seats for manual provider rotation. |

### 4.2 Scaled Dual-End Ceremony & `O(1)` Fencing Sequence (`M-3.3`, `M-3.4`)

```mermaid
sequenceDiagram
  autonumber
  actor Owner as "Owner (2FA Passkey + Passphrase + Native OS)"
  participant S as "Source cm-vaultd (S, OVSK_S anchored)"
  participant Dir as "Cluster-Mesh Trust Directory"
  participant T as "Target cm-vaultd (T)"

  Owner->>T: 1. Initiate receive (Native OS unlock on T)
  T->>T: Mint transferId, 10m X25519 (T_eph_pk, T_eph_sk in memfd_secret RAM)
  Owner->>Dir: 2. Target 2FA step-up (purpose='vault-transfer-receive', transferId, targetVaultId, targetNodeId, T_eph_pk_fp)
  Dir-->>T: Signed TargetReceivePermitV1 (ownerUserId, single-use target2faJti)
  T-->>S: TransferIntentPacketV1 (transferId, targetVaultId, targetNodeId, T_eph_pk, TargetReceivePermitV1)

  Owner->>S: 3. Verify targetNodeId & T_eph_pk_fp -> Native OS unlock + Owner Passphrase on S
  Owner->>Dir: 4. Source 2FA step-up (purpose='vault-transfer-send', transferId, sourceVaultId, targetVaultId, targetNodeId, T_eph_pk_fp, manifestSha256)
  Note over Dir: Assert Step 4 ownerUserId === Step 2 ownerUserId & OVSK_S active in directory_vault_roots
  Dir-->>S: Signed SourceSendPermitV1 (single-use source2faJti)

  Note over S: 5. NO-LIVE-CLONE BARRIER — S fsyncs state=FROZEN_EXPORTING, closes all holderLeases, refuses sign() BEFORE sealing
  S->>S: Seal active non-quarantined keys & seats (inner Argon2id(passphrase), outer HPKE X25519(T_eph_pk)); sign with OVSK_S
  S-->>T: EncryptedVaultTransferBundleV1

  Owner->>T: 6. Enter Owner Passphrase on T -> verify OVSK_S against Dir, unwrap bundle, zeroize T_eph_sk
  T->>T: Mint OVSK_T + MCK_T; re-sign owner-exceptions under OVSK_T & workers under MCK_T; eager-refresh renewable SeatBundleV1s
  T->>Dir: 7. Streamed paged key re-attestation (<=500/page) + Final Atomic VaultTransferCommitV1 (O(1) revoke vaultId=S)
  Dir-->>T: Signed TransferCommitReceiptV1 (directoryEpoch = D+1; <=1s push of RevocationTargetV1{kind:'vault',vaultId:S})
  T-->>S: TransferCommitReceiptV1
  S->>S: 8. Zeroize & vacuum all secret tables; persist TRANSFERRED_TOMBSTONED stub only
```

### 4.3 Source Invalidation, CAP Partition Reality & Snapshot Boundary (`GPT-2`, `M-3.1`, `M-3.2`)

1. **Online Trust Directory Mandatory for Mesh Vaults (`--offline-cutover` Removed — `M-3.1`):**
   - Any vault enrolled in a `cluster-mesh` Trust Directory (`directory_vault_roots`) **MUST** perform transfer online with both `TargetReceivePermitV1` and `SourceSendPermitV1` issued by `Dir`. `S` **never** wipes its vault prior to `TransferCommitReceiptV1` (preventing catastrophic data loss if `T` crashes mid-transfer).
   - *Purely un-enrolled air-gapped vaults:* If a standalone vault has never registered in any mesh directory, local-only handover still keeps `S` in `FROZEN_EXPORTING` until `T` returns an `OVSK_T`-signed `LocalImportReceiptV1`, and `T` cannot later attach to a mesh directory without an interactive fresh Owner 2FA + Passphrase `attestVaultRoot` ceremony (zero automatic outbox replay).
2. **Crash / Abort Safety (`10 min` TTL):**
   - At Step 5, `S` `fsync`s `state = 'FROZEN_EXPORTING'` before encrypting any byte. `S` may revert to `ACTIVE` **only** if `Dir` atomically commits `VaultTransferAbortV1(transferId)` (permanently burning `transferId` and discarding any staged key pages so `T` can **never** commit that bundle later).
3. **Explicit CAP Partition & VM-Snapshot Boundary Statement (`GPT-2`, `M-3.2`):**
   Physics forbids instant communication across an air-gap or to external third-party clouds; the exact guarantees per surface are:
   - **Surface A — All Online Mesh-Gated Resources (`cm-host`, `remote`, `pages`, `kvm`/`browser`/`cowork` brokers, hosted `mcp-platform`/`engram`):** **Strict global single-holder linearizability (`<= 800 ms < 1 s`).** Step 7 emits a single **`O(1)` `RevocationTargetV1 { kind: 'vault', vaultId: sourceVaultId }`** delta (§7.1). Even if `S` is partitioned or an attacker restores a pre-Step-5 VM/disk snapshot of `S`, every mesh server rejects every signature from `sourceVaultId` with `KEY_REVOKED` within `<= 800 ms` (and partitioned servers fail closed `503 DIRECTORY_STALE` at `<= 800 ms`).
   - **Surface B — Disconnected Local-Only Workstation Operations on a Restored Snapshot of `S`:** If an attacker restores a pre-freeze disk snapshot of `S` while keeping `S` physically offline, `S` can sign *strictly local* offline artifacts on that isolated machine up to `offlineDirectoryFreshnessCeilingMs` (`24 h`, `OQ-VAULT-2`), because no network packet can reach an air-gapped clone. The instant `S` connects to `/trunk/v1`, channel `0` delivers `RevocationTargetV1 { kind: 'vault', vaultId: sourceVaultId }` before `ready`, permanently tombstoning `S`'s `cm-vaultd`, and mesh journals reject any `S` event with `createdAt >= transferredAt`.
   - **Surface C — External Third-Party SaaS / LLM Credentials (`SeatBundleV1`):** External LLM providers (`claude`, `codex`, `agy`, `vibe`, `muse`) do not query Sentropic's `TrustDirectory`:
     1. *Sentropic-mediated `llm-mesh` brokers:* Immediately fence `S` via `(epoch: oldEpoch + 1, generation: 0, operationId: transferId)` (`stale-generation`).
     2. *Direct CLI OAuth (`renewable-material` with provider refresh-token rotation):* `T` executes **eager immediate token refresh during Step 6** (not lazily on first use!), invalidating `S`'s refresh token at the external provider before Step 7 completes; a pre-freeze snapshot of `S` could at most use a cached short-lived `accessToken` until its provider TTL expires (typically `<= 1 h`).
     3. *Non-rotating OAuth providers or `static-key-material` API keys (`seat-bundle.ts:96`):* Cannot be revoked cryptographically without provider-side key rollover. `TransferCommitReceiptV1` explicitly returns `providerRotationRequired: SeatRef[]`, surfacing an operator prompt to rotate those static API keys at the external provider whenever `S` is untrusted/compromised.

### 4.4 Scaled Key & Seat Handling During Transfer (`M-3.4`, `m-5`)

| Asset Class on `S` | Handling on `S` → `T` & Trust Directory | Scaling & Lineage Invariant |
|---|---|---|
| **`quarantined_unregistered` & `revoked` keys** (`m-5`) | **Excluded from export.** Never sent to `T` and never re-attested as active. | Eliminates dead historical/orphan clutter during transfer. |
| **Active `owner-exception` keys (`depth = 1`)** (`m-5`) | `T` mints fresh `kid_new = spkiSha256` per exception `instance` and signs `DelegationLinkV1 { mode: 'owner-exception', depth: 1 }` directly under **`OVSK_T`** (never demoted under `MCK_T`). | Preserves `depth = 1` independence from Master Agent revocation on `T`. |
| **Active `master` & standing `chained` keys (`26,964+` estate)** (`M-3.4`) | `S` is fenced in **`O(1)`** via `directory_revoked_vaults(vault_id = sourceVaultId)`. `T` mints `kid_new` for `Master` + currently active standing/role-bound `instance`s, streaming them to `Dir` in bounded pages (`<= 500` keys per `stageTransferKeyBatch(transferId, pageNo)`) finalized atomically by `VaultTransferCommitV1`; dormant historical worker `instance`s with zero standing grants mint `kid_new` lazily on demand under `MCK_T`. | Keeps agent **`spiffe_id` / `instance` unchanged** (`E2`), avoids 10 MB single-payload spikes, and fences all `26,964+` old keys on `S` in `<= 1 s` with a single 300-byte revocation delta. *(Historical journals: see `OQ-VAULT-5`.)* |
| **`WET-2.2` Node Seats** (`vault_node_seats`) | `enrolmentRef_S` revoked (`revokedBy: 'vault-transfer'`, trunk closed `<= 1 s`, `keyId_S` blacklisted); `T` mints `keyId_T` and issues `enrolmentRef_T` seeded with `T`'s `clientMeta`. | Zero `WET-2.2` Clause 27 `client.meta_change` false alarms on OS/hardware change. |
| **`SeatBundleV1` LLM Seats** (`vault_llm_seats`) | `T` advances `(epoch: oldEpoch + 1, generation: 0, operationId: transferId)`, executes eager OAuth refresh on `renewable-material`, and reports `providerRotationRequired[]` for `static-key-material`. | Zero 5-CLI manual re-login for OAuth seats; explicit visibility for static keys. |

### 4.5 Compact WORM-Anchored Transfer Audit (`O1` `D2 A`, `M-3.4`)

Every ceremony transition (`intent_opened`, `target_2fa_verified`, `source_2fa_verified`, `source_frozen`, `committed`, `source_wiped`, `aborted`) appends JCS-serialized, hash-chained audit rows to `S`'s `vault_audit`, `T`'s `vault_audit`, and PostgreSQL `audit.append_event('cm.vault', ...)` with **immediate (`t = 0`) WORM checkpoint push** via `cm-audit-anchor` to S3 Object Lock `COMPLIANCE` (`365 d` retention, outside DBA delete authority per Owner Decision `D2 A`):
- Bounded payload (`< 2 KiB`, **never** inlining 27k-element arrays): `{ transferId, sourceVaultId, targetVaultId, sourceNodeId, targetNodeId, targetEphKeyFingerprint, source2faJti, target2faJti, passphraseVerified: true, manifestSha256, fencedSourceVaultId: sourceVaultId, reattestedKeyCount, skippedQuarantinedCount, movedEnrolmentRefsCount, movedSeatRefsCount, providerRotationRequiredCount, directoryEpoch }`. Zero secrets, zero raw IP/`asn`/`country` (`WET-2.2` Clause 27).

### 4.6 Build Lot for Part 2 / Transfer (`L3d`)

- **Lot `L3d` — Cross-Instance Vault Transfer Ceremony, `O(1)` Vault Fencing & Eager Seat Handover (`22–32 h`, `sentropic`, depends on `L2b + L3b + L4b + L5a + L5b` + external `EXT-WORM` & `EXT-WET`):**
  - **Files:** `packages/cluster-mesh/src/vault/{transfer-crypto.ts,transfer-ceremony.ts,transfer-types.ts}`, `packages/cluster-mesh/src/directory/transfer-commit.ts`, `packages/cluster-mesh/tests/vault/vault-transfer.spec.ts`.
  - **Public API:** `VaultTransferPort` (`openReceiveIntent`, `freezeAndExport`, `importAndCommit`, `confirmSourceWipe`, `abortFrozenExport`).
  - **Behavioural RED Tests:**
    1. *End-to-end transfer + `O(1)` snapshot fence:* `S` (holding `5,000` keys + `owner-exception` + `quarantined_unregistered`) exports to `T` → `S` refuses `sign()` (`VAULT_FROZEN_FOR_TRANSFER`) before ciphertext leaves `S`; `T` commits paged re-attestation + `O(1)` `sourceVaultId` fence (`owner-exception` stays `depth = 1` under `OVSK_T`, `quarantined_unregistered` excluded); restoring a pre-freeze byte snapshot of `S`'s `vault.sqlite` produces signatures rejected with `KEY_REVOKED` by `verifyH2AMandateCarrier` in `<= 800 ms`.
    2. *Target-swap & factor refusal (`M-3.3`):* mismatching `targetNodeId`/`T_eph_pk_fp` or `ownerUserId` between Target 2FA and Source 2FA, or wrong Passphrase, fails closed; `--offline-cutover` flag does not exist on mesh-enrolled vaults.
    3. *Crash before commit → safe abort:* if `T` crashes before Step 7, `S` stays frozen until `Dir` commits `VaultTransferAbortV1(transferId)`, after which `S` resumes and `T` can never commit the stale bundle (`TRANSFER_ABORTED_OR_CONSUMED`).
    4. *Eager seat refresh & static-key warning:* `renewable-material` seat refreshes immediately during Step 6; `static-key-material` seat advances `epoch + 1` and populates `providerRotationRequired` in `TransferCommitReceiptV1`.

---

## 5. Persistent Trust Directory, Stable Agent Identifier & Role Write API (`L2`)

### 5.1 Split of Responsibilities (`h2a` Framework vs `cluster-mesh` Directory)

- **`@sentropic/h2a` owns the Role Framework:** defines `H2ARole` (`PRINCIPAL`, `EXECUTIF`, `CONDUCTOR`, `AGENTS`, `CONTROL`, `MANDATAIRE`), `H2A_AUTHORITY_MATRIX` (`authority.ts:27-80`), and the versioned **`H2ARolePolicyDefinitionV1`** schema (`rolePolicyId`, `version`, `h2aRole`, `channel?: 'mcp' | 'kvm' | 'browser' | 'cowork' | 'remote'`, `standingScopes[]`, `escalationScopes[]`, `sensitiveActs[]` [`L2`], `criticalActs[]` [`L3`]) plus pure `diffRolePolicyEscalation(prev, next)`, authored and edited through `h2a` (including the `h2a coach policy propose|ratify` swarm-like policy assistant over `h2a_open_negotiation` + Focus `DecisionDossier` per `OWNER-ANSWERS.md` Q2).
- **`@sentropic/cluster-mesh` owns the Persistent Trust Directory (`@sentropic/cluster-mesh/directory`):** stores vault roots, public keys, revoked vault tombstones, `H2AAuthority` records, registered `H2ARolePolicyDefinitionV1` versions, instance policy config, and active `RoleGrantRecordV1` bindings in **PostgreSQL** (`cm_directory` schema governed by `@sentropic/sentbase-cloudnative` 5+4 roles, `cm_lease.fence_transaction` `FOR SHARE`, and `EXECUTE`-only `audit.append_event`, `cm-host` §6.1–§6.4) and in **SQLite** (`directory.sqlite` local workstation replica, readable synchronously via `node:sqlite` for `h2a#689` `resolvePrincipalPublicKeys`), implementing `H2AMandateTrustRootPort`.

### 5.2 Directory Schema, Stable `engram` Agent ID (`E2`) & Role Duration / Escalation Rules

1. **Stable Perennial Agent Identifier for `engram` Memory Authorship (`E2`):**
   - Under `OWNER-ANSWERS.md` Q3 (*1 identity = 1 live agent*) and Vault Transfer (§4.4), signing keys (`kid`), holder epochs (`holderEpoch`), vaults (`vault_id`), and hosts (`node_id`) rotate over an agent's lifecycle, **whereas the agent's logical identity never changes**.
   - **Authoritative Directory Fields (`E2`):**
     - **`spiffe_id`** (`TEXT NOT NULL`, format `spiffe://<trust_domain>/h2a/<encoded_instance>` computed via `h2aNhiSpiffeId(trustDomain, instance)`): the **globally unique, federation-qualified stable agent identifier**.
     - **`instance`** (`TEXT NOT NULL`, perennial `h2a` actor id `<host>:<label>:<uuid12>`, identical to `H2AEnvelope.actor.instance` and `VerifiedH2AMandateV1.instance`): the **domain-local stable agent identifier**.
   - **`engram` binding rule:** `engram` records **`spiffe_id`** (or `(trust_domain, instance)` in single-domain stores, carried on `VerifiedH2AMandateV1`) as the **durable memory author (`actorId`)** — **never** `kid`, `vault_id`, `node_id`, or `holderEpoch`. Key rotation and cross-instance vault transfer preserve `spiffe_id` and `instance` 1:1.

2. **Six Authoritative Directory Tables (Identical Logical Schema in PG & SQLite — `G2`, `M-3`, `M-5`):**
   - `directory_vault_roots(trust_domain, vault_id, node_id, owner_user_id, ovsk_kid, ovsk_public_key_pem, status, revocation_epoch, attested_at, revoked_at, PRIMARY KEY (trust_domain, vault_id))` — anchors each vault's `OVSK` (`M-3.3`, `M-5.3`).
   - `directory_revoked_vaults(trust_domain, vault_id, revocation_epoch, reason, revoked_at, PRIMARY KEY (trust_domain, vault_id))` — enables **`O(1)` vault fencing** (`M-3.4`): `H2AMandateTrustRootPort.keys(spiffeId)` returns `status: 'revoked'` whenever `k.status !== 'active' OR EXISTS (SELECT 1 FROM directory_revoked_vaults rv WHERE rv.trust_domain = k.trust_domain AND rv.vault_id = k.vault_id)`.
   - `directory_trust_keys(trust_domain, spiffe_id, kid, instance, public_key_pem, spki_sha256, legacy_short_kid, fingerprint_base32, chain_mode, parent_kid, status, revocation_epoch, node_id, vault_id, attested_by, attested_at, revoked_at, revocation_reason, PRIMARY KEY (trust_domain, spiffe_id, kid))` — `kid === spki_sha256` (`"sha256:" + 64 hex`, `G2`), indexed on `(trust_domain, spki_sha256)`, `(trust_domain, legacy_short_kid)`, and `(trust_domain, vault_id)`.
   - `directory_authorities(trust_domain, authority_id, authority_kind, members_json, threshold, scope, revision, status, revocation_epoch, signed_envelope_jcs, PRIMARY KEY (trust_domain, authority_id))` — enforces `authority_kind = 'instance' => members.length === 1 && threshold === 1`, and distinct `members` on `'quorum'` (`H2A-ANSWER.md` Q3).
   - `directory_role_policies(trust_domain, role_policy_id, version, h2a_role, channel, standing_scopes_json, escalation_scopes_json, sensitive_acts_json, critical_acts_json, schema_digest, signed_envelope_jcs, owner_2fa_jti, registered_at, status, PRIMARY KEY (trust_domain, role_policy_id, version))`.
   - `directory_role_grants(trust_domain, grant_id, spiffe_id, instance, role_policy_id, role_policy_version, h2a_role, scope, audiences_json, allowed_node_ids_json, granted_at, stored_expires_at, status, revocation_epoch, approval_jti, signed_proof_jcs, PRIMARY KEY (trust_domain, grant_id))` + `directory_instance_config(trust_domain PRIMARY KEY, role_grant_max_duration_seconds, offline_directory_freshness_ceiling_ms, max_mandate_ttl_seconds, updated_at, signed_proof_jcs)`.

3. **Configurable Role Grant Lifetime (`OWNER-ANSWERS.md` Q1):**
   - `directory_instance_config.role_grant_max_duration_seconds: number | null` (**default `null` = until revocation**; when fixed, integer `[3600 .. 31_536_000]`).
   - Evaluated dynamically at read time (`Math.min(storedExpiresAt ?? +Infinity, grantedAt + roleGrantMaxDurationSeconds * 1000)` when non-null) so tightening takes effect immediately without rewriting rows and lengthening never revives an expired or revoked grant.

4. **Immutable Trust-Domain `L3` Floor & Sensitive/Critical Enforcement (`OWNER-ANSWERS.md` Q2 & Q4, `M-5.2`):**
   - **Non-downgradable Trust-Domain Floor (`MANDATORY_TRUST_DOMAIN_ACT_FLOOR`):** Regardless of any custom `H2ARolePolicyDefinitionV1`, `vault.transfer`, `vault.recover`, `directory.policy.downgrade`, `directory.instance_config.update`, and `org.ratify.principal` are **permanently pinned to `L3` (`criticalActs`)**, and remote host-control mutations (`kvm.*`, `remote.exec`, `subcontractor.launch`) cannot be placed below `L2` without explicit Owner 2FA policy ratification.
   - Resource brokers classify `(toolName, args)` against `directory_role_policies` + the immutable floor:
     - **`L0`/`L1` (`standingScopes`):** active role grant + valid signed `H2AMandateV2` (`bounded-multi-use` + per-call `H2AInvocationProofV1`, §6.2).
     - **`L2` (`sensitiveActs`):** `single-use` `H2AMandateV2` (`TTL <= 300 s`) + request-bound Owner 2FA `jti` over `{ toolName, argsDigest, aud, nodeId }`.
     - **`L3` (`criticalActs`):** everything in `L2` **PLUS verified Owner Passphrase** (`passphraseVerified: true`).

### 5.3 Signed Directory Write API — Authorization & Anti-Escalation Rules (`M-5`, `m-1`)

Every write to `TrustDirectoryWritePort` carries a signed canonical JCS envelope with mandatory **`{ commandJti, issuedAt, expiresAt }`** (`expiresAt <= now + 300 s`, consumed atomically in `directory_write_command_jtis` so non-2FA commands cannot be replayed, `M-5.3`):

| Write Operation | Required Signer & Cryptographic Proof | Anti-Escalation & Policy Guards |
|---|---|---|
| `attestVaultRoot` (`directory_vault_roots`) (`M-3.3`, `M-5.3`) | **Owner 2FA (`passkey-fresh`, single-use `jti`)** + `OVSK` PoP signature over `OwnerRootAnchorV1`. | Rejects previously revoked `ovsk_spki_sha256` (`PUBLIC_KEY_BLACKLISTED`). Anchors `OVSK` for subsequent Master/Exception attestation and Vault Transfer verification. |
| `attestMasterOrExceptionKey` (`directory_trust_keys`) | **Owner** (`passkey-fresh` `jti` on mesh server + `OVSK`-signed `DelegationLinkV1` from `vaultId`). | `chain_mode IN ('master', 'owner-exception')`, `depth = 1`; rejects blacklisted `spki_sha256`. |
| `attestChainedAgentKey` (`directory_trust_keys`) (`M-5.1`) | **Active Master Agent** (`kid_master` active in directory + valid `DelegationLinkV1` chain from `OVSK`). | **`spiffe_id` Hijack Lock (`M-5.1`):** Refuses `SPIFFE_HIJACK_FORBIDDEN` if (a) any key (active or historical) exists for `spiffe_id` with `chain_mode !== 'chained'` or a different `(parent_kid, vault_id, node_id)`, OR (b) `spiffe_id` holds (or belongs to any `directory_authorities` member holding) `PRINCIPAL`, `EXECUTIF`, or `CONTROL` grants. Bound to `depth = 2`. |
| `registerRolePolicy` (`directory_role_policies`) (`M-5.2`, `m-1`) | Signed `H2AEnvelope<H2APolicy>` verified against active directory keys:<br/>- **Pure tightening** (narrowing `standingScopes` or adding `sensitiveActs`/`criticalActs` on an existing `rolePolicyId`): **`PRINCIPAL`, `EXECUTIF`, or `CONTROL`** (`H2A_AUTHORITY_MATRIX.POLICY`, `DEC-016`/`DEC-023`).<br/>- **Initial `v1` creation of a new `rolePolicyId` OR any widening/relaxation** (`diffRolePolicyEscalation` detects wider `standingScopes` or removed `sensitiveActs`/`criticalActs`): **`PRINCIPAL` or `EXECUTIF` PLUS mandatory Owner 2FA (`passkey-fresh` `jti`) co-signature**! | Rejects any policy violating `MANDATORY_TRUST_DOMAIN_ACT_FLOOR` (`ESCALATION_POLICY_DOWNGRADE_FORBIDDEN`). Closes the "mint fresh `rolePolicyId v1` with empty `sensitiveActs`" bypass (`M-5.2`). |
| `grantRole` (`directory_role_grants`) | - For `PRINCIPAL`, `EXECUTIF`, `CONTROL`, or any policy with non-empty `sensitiveActs`/`criticalActs` or remote channel (`kvm`, `browser`, `cowork`, `remote`): **Owner 2FA (`passkey-fresh` `jti`) MANDATORY**.<br/>- For workspace-bounded `AGENTS` / `CONDUCTOR` / `MANDATAIRE` standing policies (already Owner-2FA-ratified at `v1`) with empty `sensitiveActs`/`criticalActs`: **`PRINCIPAL` or `EXECUTIF`** (`DEC-021`) holding an active grant covering `scope` and `audiences`. | **Subset ceiling:** issuer cannot grant scopes or audiences outside its own active effective grants (`PRIVILEGE_ESCALATION_FORBIDDEN`); chained `depth = 2` keys cannot receive `PRINCIPAL`/`EXECUTIF`/`CONTROL`. |
| `registerAuthority` (`directory_authorities`) | Signed `H2AEnvelope<H2AAuthority>` by **`PRINCIPAL` or `EXECUTIF`** + **Owner 2FA** when constituting `PRINCIPAL`/`EXECUTIF`/`CONTROL` authorities. | `instance => members.length === 1 && threshold === 1`; `quorum => 1 <= threshold <= distinct(members).length`; all members must hold active keys. |
| `updateInstancePolicyConfig` (`directory_instance_config`) (`M-5.3`) | **`L3` Critical Act:** **Owner 2FA (`passkey-fresh` `jti`) + verified Owner Passphrase** (`passphraseVerified: true`). | Governs `roleGrantMaxDurationSeconds`, `offlineDirectoryFreshnessCeilingMs`, and `maxMandateTtlSeconds`. |
| `revoke` (`revokeKey`, `revokeVault`, `revokeRoleGrant`, `revokeAuthority`) (`m-1`) | - **Owner** (passkey or P-2 offline backup key): unrestricted.<br/>- **`CONTROL`**: within `ENFORCEMENT_PLAN` scope (never revoking Owner/`OVSK`).<br/>- **`PRINCIPAL`**: within scope (never revoking Owner/`OVSK`).<br/>- **`EXECUTIF`**: within scope, **never** revoking Owner, `PRINCIPAL`, or `CONTROL` (`m-1`).<br/>- **Master Agent (`kid_master`)**: **solely** keys with `chain_mode = 'chained' AND parent_kid = kid_master` (never `owner-exception` or sibling keys).<br/>- **Self**: own `spiffe_id`/`kid` offboard. | **Strictly monotonic** (`revocationEpoch = nextU64(directoryEpoch)`): idempotent on already-revoked targets; reactivation permanently refused (`REVOCATION_IRREVERSIBLE`). |

**Fail-Closed Error Propagation (`M-5.4` — Fixing `h2a-mandate-verifier.ts:167,179-184`):**
Shipped `verifyH2AMandateCarrier` currently swallows `trustRoot.keys()` exceptions into `SIGNATURE_INVALID` and leaves `trustRoot.authority()` uncaught. In `L2a`/`L4b`, `H2AMandateTrustRootPort` throws typed `DirectoryUnavailableError` / `DirectoryStaleError`, and `verifyH2AMandateCarrier` propagates/maps them to dedicated fail-closed refusal codes **`'DIRECTORY_UNAVAILABLE' | 'DIRECTORY_STALE'`** → HTTP **`503 Service Unavailable`** (and MCP `unavailable`, **never** `403 SIGNATURE_INVALID`).

### 5.4 Build Lots for Part 4 (`L2a`, `L2b`)

- **Lot `L2a` — Persistent Trust Directory Schema (`spki_sha256`, `spiffe_id`, `directory_revoked_vaults`) & Fail-Closed `H2AMandateTrustRootPort` (`14–20 h`, `sentropic`, depends on `L1`):**
  - **Files:** `packages/cluster-mesh/src/directory/{contracts.ts,errors.ts,schema-postgres.ts,schema-sqlite.ts,postgres-store.ts,sqlite-store.ts,trust-root-adapter.ts,index.ts}`, `packages/cluster-mesh/assets/storage/postgres/009-trust-directory.sql`, `packages/cluster-mesh/src/runtime/h2a-mandate-verifier.ts` (fix `:167,:179-184` `DIRECTORY_UNAVAILABLE` propagation + `Q3`/`Q4` `6a KEY_REVOKED > 6b SIGNATURE_INVALID` full-array check), `packages/cluster-mesh/package.json` (`./directory` export + minor bump), `packages/cluster-mesh/tests/directory/trust-directory-storage.spec.ts`.
  - **Behavioural RED Tests:**
    1. *Persistence, `spkiSha256` & `O(1)` vault tombstone:* keys (`kid = spkiSha256`), authorities, policies, and grants persist across PG/SQLite reopen; inserting `vaultId` into `directory_revoked_vaults` flips all keys of `vaultId` to `KEY_REVOKED` immediately; PEM re-armoring of a revoked key still fails `KEY_REVOKED`.
    2. *Stable `spiffe_id` across key rotation (`E2`):* rotating `kid_1 -> kid_2` for `instance` preserves identical `spiffe_id` and `instance` on verified mandates.
    3. *Fail-closed `503` vs `403` (`M-5.4`):* simulating PG connection failure or corrupt `directory.sqlite` returns `DIRECTORY_UNAVAILABLE` (never `SIGNATURE_INVALID`).
- **Lot `L2b` — Signed Directory Write API, Anti-Hijack / Anti-Downgrade Guards & Audit (`14–20 h`, `sentropic`, depends on `L2a`, injectable `AuditSinkPort` seam for `EXT-WORM`):**
  - **Files:** `packages/cluster-mesh/src/directory/{write-service.ts,authorization.ts,escalation-classifier.ts,hono-router.ts}`, `packages/cluster-mesh/tests/directory/directory-write-authz.spec.ts`.
  - **Behavioural RED Tests:**
    1. *`spiffe_id` hijack blocked (`M-5.1`):* Master Agent calling `attestChainedAgentKey` for an existing `PRINCIPAL`, `EXECUTIF`, `CONTROL`, or `owner-exception` `spiffe_id` fails `SPIFFE_HIJACK_FORBIDDEN`.
    2. *New-policy `v1` & downgrade blocked (`M-5.2`):* `EXECUTIF` registering a brand-new `rolePolicyId v1` with empty `sensitiveActs` (or `v2` dropping a `criticalAct`) without Owner 2FA `jti` fails `ESCALATION_POLICY_DOWNGRADE_FORBIDDEN`; `CONTROL` adding a `sensitiveAct` (pure tightening) succeeds.
    3. *Command anti-replay & `revoke` boundaries (`M-5.3`, `m-1`):* replaying a signed `grantRole` `commandJti` fails `COMMAND_REPLAYED`; `EXECUTIF` attempting to revoke `CONTROL` or Master attempting to revoke an `owner-exception` key fails `REVOKE_UNAUTHORIZED`.

---

## 6. Mandate `jti`, Audience Binding & Authenticated PoP Anti-Replay (`L4`, `GPT-3`, `M-6`)

### 6.1 `H2AMandateV2` Wire Contract (`aud`, Verifier-`now` TTL Bounds & Standing vs Single-Use)

```ts
export interface H2AMandateV2 {
  readonly kind: 'MANDATE';
  readonly id: string;
  readonly jti: string;                  // Mandatory: canonical base64url or UUIDv7, 22..64 chars (>=128 bits entropy)
  readonly aud: string;                  // Mandatory audience URI (e.g. "cm-aud:<meshId>:<service>" or "cm-aud:local:<nodeId>") (M-6.1)
  readonly instance: string;             // Perennial stable agent id (matches spiffe_id in directory, E2)
  readonly role: H2ARole;
  readonly scope: string;
  readonly rights: readonly string[];
  readonly expiresAt: string;            // Mandatory strict RFC 3339 UTC timestamp (see verifier-now bounds below, N-2)
  readonly usageMode: 'single-use' | 'bounded-multi-use'; // 'single-use' mandatory for all L2/L3 acts
  readonly boundAct?: {                  // Mandatory when usageMode === 'single-use'
    readonly operation: string;          // MCP tool name or "METHOD /canonical/path"
    readonly argsDigest: `sha256:${string}`;
  };
  readonly authorityId?: string;         // Absent => implicit single-instance; null/"" => INVALID_ENVELOPE
  readonly conditions?: Readonly<Record<string, unknown>>;
}
```

**Strict Verifier-`now` Timestamp & TTL Bounds (Closing Far-Future `createdAt` Saturation DoS — `M-6.3`, `N-2`):**
At Step 2 (`INVALID_ENVELOPE`) and Step 8 (`MANDATE_EXPIRED`), **strictly before touching `MandateReplayStorePort`**, the verifier validates both `wireEnvelope.createdAt` (outer `H2AEnvelope` timestamp — `H2AMandateV2` has no separate `issuedAt`, fixing `N-2`) and `body.expiresAt` against strict RFC 3339 calendar grammar and **verifier `nowMs = Date.parse(options.now)`**:
1. `createdAtMs <= nowMs + 60_000` (rejects future-dated envelopes beyond `+60 s` clock skew with `2 INVALID_ENVELOPE`).
2. `expiresAtMs > createdAtMs` (`2 INVALID_ENVELOPE` if `<= createdAtMs`) and **`nowMs < expiresAtMs`** (`8 MANDATE_EXPIRED` when `nowMs >= expiresAtMs`, half-open interval matching `H2A-ANSWER.md` Q4).
3. **Ceiling relative to `Math.min(createdAtMs, nowMs)`:**
   - When `usageMode === 'single-use'`: `expiresAtMs <= Math.min(createdAtMs, nowMs) + 300_000 + 60_000` (**`300 s` / `5 min` hard max TTL** for single-use `L2`/`L3` mandates!).
   - When `usageMode === 'bounded-multi-use'`: `expiresAtMs <= Math.min(createdAtMs, nowMs) + maxMandateTtlSeconds * 1_000 + 60_000` (default `3_600 s`, instance-policy hard ceiling `86_400 s`).
   - Any mandate exceeding this ceiling fails `2 INVALID_ENVELOPE` before reaching the replay store — a compromised issuer can **never** mint year-`2099` `jti`s to wedge `maxActiveJtis`!

### 6.2 Global `aud`-Authoritative `single-use` Consumption & Signed `cm-invocation/v1` PoP (`M-6.1`, `M-6.2`)

1. **Order of Operations & Refusal Priority (`H2A-ANSWER.md` Q4 + Step 9):**
   `1a INVALID_CARRIER` (`1..6,144 B` JCS byte cap, strict `base64url`, no BOM, pre-parse dup-key check via `parseCanonicalJcs`, 4-cell no-fallback matrix) → `1b INVALID_DIGEST` (`header !== _meta`) → `2 INVALID_ENVELOPE` (schema, `aud === verifierExpectedAud`, `createdAt`/`expiresAt` bounds) → `3 INVALID_DIGEST` (`timingSafeEqual`) → `4 ISSUER_ROLE_FORBIDDEN` → `5 AUTHORITY_UNRESOLVED` → `6a KEY_REVOKED` / `6b SIGNATURE_INVALID` (across **all** `1..64` `signatures[]` without early exit, or `DIRECTORY_UNAVAILABLE`/`DIRECTORY_STALE` → `503`) → `7 QUORUM_NOT_MET` → `8 MANDATE_EXPIRED` → **`9 MANDATE_REPLAYED` / `REPLAY_STORE_SATURATED`**. Unauthenticated traffic **never** mutates the replay store.

2. **Global Atomicity for `usageMode === 'single-use'` (`M-6.1`):**
   - Verifier checks `body.aud === expectedResourceAud` (and `body.boundAct` matches `(operation, sha256(JCS(args)))`).
   - **No independent per-replica `single-use` stores in multi-server clusters:** For every networked/mesh audience `cm-aud:<meshId>:<service>`, `replayStore.consumeSingleUse({ trustDomain, aud, issuerInstance, jti, envelopeDigest, expiresAtMs: expiresAtMs + 60_000, nowMs })` executes `INSERT ... ON CONFLICT DO NOTHING` against the **single authoritative PostgreSQL database** governing `aud` (under `cm_lease.fence_transaction`). Replaying a captured `single-use` mandate on Replica B after use on Replica A is rejected atomically with **`MANDATE_REPLAYED`**. (SQLite `MandateReplayStorePort` is permitted **solely** for workstation-local `aud = cm-aud:local:<nodeId>`.)

3. **Holder-Signed Proof-of-Possession (`H2AInvocationProofV1`) for `bounded-multi-use` Mandates (`M-6.2`):**
   Standing session mandates (`L0`/`L1`) are reused across calls, so an unsigned `invocationId` header could be stripped and replaced by a wire attacker. Therefore, every mutating or networked call under `usageMode === 'bounded-multi-use'` MUST carry **`H2AInvocationProofV1`** in `params._meta['sentropic.h2a.invocation']` (MCP JSON-RPC) or `X-Sentropic-Invocation` (HTTP `base64url` of `jcs-nfc` bytes):
   ```ts
   export interface H2AInvocationProofV1 {
     readonly kind: 'cm-invocation/v1';
     readonly invocationId: string;           // UUIDv7 or 22..64 char base64url (>=128 bits)
     readonly invokedAt: string;              // Strict RFC 3339 UTC timestamp; |Date.parse(invokedAt) - nowMs| <= 30_000 ms
     readonly mandateJti: string;             // Must equal body.jti
     readonly aud: string;                    // Must equal body.aud === expectedResourceAud
     readonly operation: string;              // Exact MCP tool name or "METHOD /canonical/path"
     readonly argsDigest: `sha256:${string}`; // sha256(canonicalizeRfc8785Jcs(requestArgsOrBody))
     readonly signature: {                    // Signed via VaultSigningPort (purpose: 'cm-invocation-pop') by holder!
       readonly by: string;                   // Must equal body.instance (the mandate grantee/holder)
       readonly alg: 'ed25519';
       readonly value: string;                // Standard base64 Ed25519 signature over jcs-nfc(proof without signature)
     };
   }
   ```
   - Verifier checks: `|invokedAtMs - nowMs| <= 30_000`, `mandateJti === body.jti`, `aud === body.aud`, `operation` & `argsDigest` match the live request, `signature` verifies under an **active** key of `body.instance` in `H2AMandateTrustRootPort` (`KEY_REVOKED` if holder key was revoked!), and `(aud, mandateJti, invocationId)` is inserted once into the `65_000 ms` invocation replay store (`MANDATE_REPLAYED` on duplicate). Legitimate network retries mint a fresh `invocationId` + holder signature while keeping the logical `idempotencyKey`.

4. **Per-Issuer & Per-Domain Quotas + Zero Live Eviction (`M-6.3`):**
   - Expired entries (`expiresAtMs <= nowMs`) are swept lazily on write and every `60 s`.
   - **Never evict live entries.** Quotas prevent cross-tenant/cross-agent starvation: `maxActiveJtisPerIssuer = 1_024`, `maxActiveJtisPerTrustDomain = 16_384`, `maxActiveJtisTotal = 65_536` (`~8 MiB` RAM). Exceeding any quota after sweeping expired rows returns fail-closed **`REPLAY_STORE_SATURATED`** (`429` / `Retry-After: 1`).
   - **Sibling `@sentropic/mcp-platform` closed-key sync:** Lot `L4b` updates `packages/mcp-platform/src/memory/{context-validation.ts:60,74,frozen-context.ts}` in the same PR (with coordinated semver bumps on `@sentropic/mcp-platform` and `@sentropic/cluster-mesh`) to admit `jti`, `aud`, and `usageMode` on `VerifiedH2AMandateV1`, while keeping `requireJti: false` opt-in solely for legacy frozen `V-mandate` v1 unit vector tests (`e220d7e0…e498`).

### 6.3 Build Lots for Part 5 (`L4a`, `L4b` — Decoupled from `L3c` per `M-8.3`)

- **Lot `L4a` — `MandateReplayStorePort` (Authoritative PG, Local SQLite & Memory), Quotas & `H2AInvocationProofV1` Store (`10–14 h`, `sentropic`, depends on `L1 + L2a`):**
  - **Files:** `packages/cluster-mesh/src/runtime/mandate-replay-store.ts`, `packages/cluster-mesh/src/directory/{replay-postgres.ts,replay-sqlite.ts}`, `packages/cluster-mesh/assets/storage/postgres/010-mandate-jti-replay.sql`, `packages/cluster-mesh/tests/runtime/mandate-replay-store.spec.ts`.
  - **Behavioural RED Tests:**
    1. *Cross-replica atomic `single-use` (`M-6.1`):* `20` concurrent `consumeSingleUse` calls across two store instances sharing PG for `aud = 'cm-aud:prod:kvm'` yield **exactly `1` success and `19` `MANDATE_REPLAYED`**.
    2. *Per-issuer quota isolation & zero live eviction (`M-6.3`):* issuer `A` filling `1,024` active `jti`s receives `REPLAY_STORE_SATURATED` on `1,025` without evicting `jti #1`, while issuer `B` continues succeeding cleanly.
- **Lot `L4b` — Verifier `H2AMandateV2` (`aud`, Verifier-`now` Caps, `H2AInvocationProofV1` PoP) & `mcp-platform` Wiring (`10–14 h` `sentropic` + `H10` `2–4 h` `h2a`, depends ONLY on `L4a` — unblocked from `L3c`!):**
  - **Files:** `packages/cluster-mesh/src/runtime/h2a-mandate-verifier.ts`, `packages/mcp-platform/src/memory/{context-validation.ts,frozen-context.ts}`, `packages/cluster-mesh/tests/fixtures/h2a-mandate-v2.vector.json`, `packages/cluster-mesh/tests/runtime/h2a-mandate-verifier.spec.ts`.
  - **Behavioural RED Tests:**
    1. *Far-future `createdAt`/`expiresAt` & wrong `aud` refused pre-store (`M-6`):* mandates with `createdAt = now + 120s`, `single-use` `expiresAt = now + 600s`, or mismatched `aud` fail `INVALID_ENVELOPE` leaving `replayStore.size === 0`; `1,000` invalid-signature floods leave `replayStore.size === 0`.
    2. *Authenticated `H2AInvocationProofV1` PoP (`M-6.2`):* substituting a fresh `invocationId` without a valid Ed25519 signature by `body.instance` (or with `|invokedAt - now| > 30s` or altered `argsDigest`) fails closed; repeating a valid `H2AInvocationProofV1` fails `MANDATE_REPLAYED`.

---

## 7. Replicated Revocation (`<= 1 s` Written Scope & External WORM Anchor — `L5`, `O1`, `m-3`)

### 7.1 Monotonic Epoch Model, `originKeyId` & Revocation Semi-Lattice

```mermaid
flowchart LR
  subgraph Origin["Revoking Authority (t = 0)"]
    OWN["Owner Passkey / P-2 Key or Authorized Role (PRINCIPAL/EXECUTIF/CONTROL) or Anomaly / Person Cascade"]
    PG_O[("Origin PG Directory (directoryEpoch = E+1)")]
    WORM[("External WORM S3 Object-Lock Anchor (cm-audit-anchor + FencingAuthorityLedgerV1, Owner D2 A)")]
  end

  subgraph MeshPeers["Federated Server Nodes (<= 800 ms < 1 s Ceiling, Owner D1 A)"]
    STREAM_S["Persistent :8443 HTTP/2 mTLS /_cm/fed/v1/authority-stream (Push + 200 ms Lease Frame)"]
    WATCH_S["650 ms CLOCK_MONOTONIC Lease + 150 ms Inline Check + 100 ms Active Stream Watchdog + PG Commit Clamp"]
  end

  subgraph Workstation["Online Connected Workstation"]
    TRUNK["WET-2.2 /trunk/v1 ch=0 — directory.revocation Push (<= 1 s) or Snapshot Fallback"]
    SQL_W[("Local directory.sqlite + cm-vaultd Signer Fence")]
  end

  OWN --> PG_O
  PG_O -->|"Immediate t=0 WORM Anchor"| WORM
  PG_O --> STREAM_S --> WATCH_S
  PG_O --> TRUNK --> SQL_W
```

1. **Signed Revocation Record (`SignedRevocationDeltaV1`, including `originKeyId` for authority key rotation — `m-3.1`):**
   ```ts
   export type RevocationTargetV1 =
     | { readonly kind: 'kid'; readonly spiffeId: string; readonly kid: `sha256:${string}` | string }
     | { readonly kind: 'spiffe'; readonly spiffeId: string }
     | { readonly kind: 'role-grant'; readonly grantId: string }
     | { readonly kind: 'mandate-jti'; readonly aud: string; readonly jti: string; readonly expiresAt: string }
     | { readonly kind: 'authority'; readonly authorityId: string }
     | { readonly kind: 'vault'; readonly vaultId: `vault:${string}` }       // O(1) fence for Vault Transfer (§4.3)
     | { readonly kind: 'node'; readonly nodeId: string };

   export interface SignedRevocationDeltaV1 {
     readonly version: 'cm.directory.revocation/v1';
     readonly trustDomain: string;
     readonly originNodeId: `node:${string}`;
     readonly originKeyId: `sha256:${string}`;  // spkiSha256 of origin directory signing key (supports overlapping rotation, m-3.1)
     readonly directoryEpoch: string;           // Canonical u64 decimal string
     readonly restoreGeneration: number;        // Monotonic incarnation from WORM FencingAuthorityLedgerV1 (cm-host §6.4)
     readonly target: RevocationTargetV1;
     readonly reason: 'owner-revoked' | 'role-revoked' | 'proven-custody' | 'vault-transfer' | 'person-cascade' | 'offboard';
     readonly revokedAt: string;
     readonly issuerProofDigest: `sha256:${string}`;
     readonly originSignatureBase64Url: string; // Ed25519 signature over jcs-nfc view without originSignatureBase64Url
   }
   ```
2. **Irreversible Semi-Lattice & Anti-Rollback Restore Protection:** Across every PG primary, federated server, and workstation SQLite replica, `status` transitions strictly `active -> revoked` (`revocationEpoch = max(existing, incoming)`). Before any PG restore re-opens (`cm-host` §6.4), `FencingAuthorityLedgerV1` in external WORM S3 advances `(restoreGeneration + 1, epoch_high_watermark)` so **restoring an older database backup can never un-revoke a key, vault, or grant**.

### 7.2 Written Scope of the `<= 1 s` Federated Revocation Guarantee (Owner Decision `D1 A` — `O1`)

Per verbatim Owner Decision **`D1 A — Une seconde, avec un périmètre écrit`** (`2026-12-05 ~20:15`), `t = 0` is defined as the durable PostgreSQL commit of the revocation in the origin Trust Directory, and **`t <= 1,000 ms` (`<= 800 ms` design ceiling + `200 ms` safety margin)** normatively covers:

| Scope Dimension | Covered Within `<= 1 s` (`<= 800 ms` Enforced Ceiling) | Explicitly Outside the `<= 1 s` Bound (Governed by Dedicated Controls) |
|---|---|---|
| **1. Servers & Nodes** | - **100% of live federated `cluster-mesh` server nodes & host groups** (`cm-host` `control` & `content` pods, `remote` trunk brokers, `pages`/`cm-artifacts` servers, `kvm`/`browser`/`cowork` brokers, hosted `mcp-platform`/`engram` servers).<br/>- **100% of online connected workstations** attached via `WET-2.2` `/trunk/v1` channel `0` (pushed within `<= 1 s`, or server forcefully closes the `/trunk/v1` WebSocket at `<= 1 s` if ACK does not arrive).<br/>- **Partitioned / unreachable peer servers:** fail closed with **`503 DIRECTORY_STALE`** (`authority_unreachable`) at **`<= 800 ms`**. | - **Physically offline / air-gapped workstations** executing *strictly local* (`cm-aud:local:<nodeId>`) tools on their own local filesystem: bounded by `offlineDirectoryFreshnessCeilingMs` (`24 h` default, `OQ-VAULT-2`), and fenced immediately before `ready` upon network reconnect (§7.4). |
| **2. Rights, Credentials & Targets** | - Every `RevocationTargetV1` class: signing key (`kid`/`spkiSha256`), agent identity (`spiffeId`/`instance`), `role-grant`, standing/single-use `mandate-jti`, quorum `authority`, transferred/compromised `vault` (`O(1)`), `node`, and `userId` `person-cascade`.<br/>- Blocks **all new reads, RPCs, mandate verifications, token exchanges, and browser/cookie session continuations** (`__Host-art_grant` cookies never bypass `AuthorityLeaseV1`, `cm-host` §7.2). | - **External third-party SaaS / LLM providers (`claude`, `codex`, `agy`, `vibe`, `muse`):** Sentropic-mediated `llm-mesh` brokers block in `<= 1 s`, whereas a raw provider OAuth `accessToken` already cached inside an external CLI process remains valid at the third-party cloud until its provider TTL expires (typically `<= 1 h`) or static API key is rotated (§4.3). |
| **3. In-Flight Writes & Open Streams** | - **In-flight PostgreSQL & S3 writes (`cm-host` §6.4 / §7.2):** Every mutating PG `COMMIT` (`cm_lease.fence_transaction` `FOR SHARE` + deferred commit trigger `cm_tx_fence_commit`) and S3 staging-to-blob promotion requires `leaseExpiresAtMono - monoNow() >= 50 ms` at commit entry and clamps `statement_timeout` / `AbortSignal` to `min(150 ms, leaseRemainingMs)` — **zero in-flight mutation can commit past `t + 800 ms`**.<br/>- **Open long-lived streams (`m-3.3`):** An **active `100 ms` `CLOCK_MONOTONIC` watchdog timer** on each node unconditionally `destroy()`s open HTTP/SSE/octet-stream sockets and closes active WebSocket / `/trunk/v1` / KVM / MCP streams (`1008 Policy Violation`) at **`<= 800 ms`** when a matching revocation arrives or `leaseExpiresAtMono` + `150 ms` inline check expires (never waiting lazily for a client frame). | - **Already-committed writes (`t_commit < t_revoke + 800 ms`):** Mutations whose PostgreSQL `COMMIT` durability boundary completed before the revocation fence took effect remain historically committed and immutably recorded in `audit.events` + WORM `cm-audit-anchor` (remediated via domain compensating actions, never silent history erasure). |

### 7.3 Server-to-Server Streaming Transport, HA Failover & Delta Compaction (`m-3.2`, `m-3.3`)

Reuses `cm-host` §7.2 (`M4-F2`/`M4-F3`) directly (replacing `createGatedInterServerDirectory` in `membership.ts:43-52` — zero second federation stack):
1. **Multiplexed Persistent HTTP/2 Stream (`/_cm/fed/v1/authority-stream` over `:8443` mTLS `PeerIdentityBindingV1`):** Eliminates `200 ms` connection-setup amplification (`m-3.3`) by holding one persistent bidirectional/SSE stream per peer node over which the authority pushes `SignedRevocationDeltaV1` at `t = 0` AND emits nonce-bound `AuthorityLeaseV1 { directoryEpoch, nonce, originKeyId }` frames every `200 ms` (`leaseExpiresAtMono = requestSentMono + 650 ms` on receiver `CLOCK_MONOTONIC`, followed by at most one `<= 150 ms` inline `/_cm/fed/v1/authority-check` on stream drop → `650 + 150 = 800 ms < 1,000 ms`).
2. **Origin PG High Availability:** Origin directory authority runs active/standby PG under `cm_lease` + WORM `FencingAuthorityLedgerV1`; if the origin authority fails over for `> 800 ms`, peers fail closed (`503 DIRECTORY_STALE` — explicit CP choice over stale-revocation acceptance) and recover automatically within `< 200 ms` once the standby acquires `cm_lease`.
3. **Delta Log Compaction & Full-Snapshot Fallback (`m-3.2`):** Ephemeral `mandate-jti` rows in `directory_revocation_deltas` are pruned `1 h` after `expiresAt` (advancing `minRetainedDeltaEpoch`), while permanent revocations (`kid`, `vault`, `spiffe`, `role-grant`, `authority`, `node`) stay in the authoritative tables forever.

### 7.4 Workstation Sync, Snapshot Fallback & Person Cascade (`m-3.2`)

1. **Connected Workstations (`/trunk/v1` channel `0`):** Live links receive `directory.revocation` within `<= 1 s`, updating `directory.sqlite` and immediately fencing local `cm-vaultd` (`KEY_REVOKED`).
2. **Reconnect Barrier & Snapshot Fallback (`m-3.2`):** On `/trunk/v1` open/resume, if `workstationLastEpoch >= minRetainedDeltaEpoch`, the server streams contiguous `SignedRevocationDeltaV1` rows before `ready`. If a workstation was offline long enough that `workstationLastEpoch < minRetainedDeltaEpoch`, the server delivers a signed **`SignedDirectorySnapshotV1`** at current `directoryEpoch` (`originKeyId` verified; semi-lattice merged so no local `revoked` row is ever un-revoked) before `ready`.
3. **Person-Cascade Binding (`AgentPlaneRevocationPort`):** Wires `packages/cluster-mesh/src/identity/cascade.ts`'s `agent_plane` step so disabling/deleting a `userId` atomically emits `SignedRevocationDeltaV1` deltas for all `vaultId`s, `nodeId`s, `spiffeId`s, and `directory_role_grants` of `userId`.

### 7.5 External Immutable WORM Audit Anchor in Production (Owner Decision `D2 A` — `O1`)

Per verbatim Owner Decision **`D2 A — Ancrage immuable externe en production`**, every directory revocation, role/key write, escalation step-up, vault transfer event, and `remote.*` session event writes exclusively through `SECURITY DEFINER` `audit.append_event` (`cm-host` §6.2 — zero `INSERT`/`UPDATE`/`DELETE`/`TRUNCATE` table privileges for runtime or admin app roles) **AND** is anchored in production by **`cm-audit-anchor`** (`ServiceAccount: cm-sa-audit-anchor`) into an **independent S3 bucket configured with S3 Object Lock `COMPLIANCE` mode (`365 d` minimum retention)** outside `remote`, `stp-apps`, and `cm_db_admin` DBA delete authority:
- **Cadence:** Periodic every `60 s` **plus immediate (`t = 0`) checkpoint push** on every `SignedRevocationDeltaV1`, `VaultTransferCommitV1`/`AbortV1`, `attestVaultRoot`, `registerRolePolicy` downgrade, and `updateInstancePolicyConfig`.
- **Reconciliation:** `cm-audit-reconcile` (every `15 min`) and `cm-db-restore` verify PostgreSQL `audit.stream_heads` against the latest WORM `SignedAuditCheckpointV1`, halting boot/restore on any DBA tail truncation or history replacement.

### 7.6 Build Lots for Part 6 (`L5a`, `L5b`)

- **Lot `L5a` — Server-to-Server Replicated Revocation, `<= 800 ms` Monotonic Lease, `100 ms` Active Stream Watchdog & Commit Clamping (`16–24 h`, `sentropic`, depends on `L2b + L4b` + external `EXT-FED` & `EXT-WORM`):**
  - **Files:** `packages/cluster-mesh/src/directory/{revocation-replicator.ts,authority-lease.ts,stream-watchdog.ts,federated-directory.ts}`, `packages/cluster-mesh/src/membership.ts` (`createFederatedInterServerDirectory`), `packages/cluster-mesh/tests/directory/replicated-revocation-s2s.spec.ts`.
  - **Behavioural RED Tests:**
    1. *`<= 1 s` push, `100%`-dropped-push partition & active stream abort (`O1`, `m-3.3`):* revoking `kid` or `vaultId` on Node A causes Node B to reject mandates in `< 200 ms` and actively closes open WebSocket/HTTP streams (`1008`) within `<= 800 ms` **with zero client frames sent**; under `100%` dropped pushes, Node B either fetches inline (`<= 150 ms`) or fails closed `503 DIRECTORY_STALE` at `<= 800 ms`; in-flight commit starting with `< 50 ms` lease remaining aborts before commit.
    2. *`originKeyId` rotation & WORM non-regression:* rotating `originKeyId` (`k1 -> k2`) verifies seamlessly across overlapping JWKS; replaying an older `(restoreGeneration, directoryEpoch)` snapshot is rejected.
- **Lot `L5b` — Workstation `/trunk/v1` Revocation Sync, Compaction Snapshot Fallback, `cm-vaultd` Fence & Person Cascade (`12–18 h`, `sentropic`, depends on `L5a + L3b` + external `EXT-WET`):**
  - **Files:** `packages/cluster-mesh/src/directory/{trunk-sync.ts,snapshot-sync.ts,person-cascade-adapter.ts}`, `packages/cluster-mesh/src/identity/cascade.ts`, `packages/cluster-mesh/tests/directory/workstation-revocation-sync.spec.ts`.
  - **Behavioural RED Tests:**
    1. *Trunk push -> local vault fence:* pushing `SignedRevocationDeltaV1` updates `directory.sqlite` and causes local `cm-vaultd.sign()` to fail `KEY_REVOKED` in `< 1 s`.
    2. *Compacted delta -> snapshot fallback (`m-3.2`):* workstation reconnecting with `lastEpoch = 2 < minRetainedDeltaEpoch = 50` receives and verifies `SignedDirectorySnapshotV1(epoch = 60)` before `ready` while preserving all local `revoked` tombstones.
    3. *Person cascade:* revoking `userId` completes `cascade.ts` `agent_plane` and revokes all vaults, keys, and grants of `userId`.

---

## 8. `L1`: Shared Canonical JSON Package (`@sentropic/canonical-json` — `E1`, `G4`, `M-7`)

### 8.1 Package Identity, Permanent `jcs-nfc` Mandate Rule (`E1`) & Implementation Guardrails

1. **Package (`BRIEF-spec` Addendum 4):** `packages/canonical-json` → published as **`@sentropic/canonical-json`** (`version: "0.1.0"`, `"type": "module"`, `"sideEffects": false`, **zero runtime `dependencies` and zero `peerDependencies`**), with shared vector files in **`packages/canonical-json/vectors/canonical-json-v1.vector.json`**.
   - *Publication & scope-exception gate (`rules/workflow.md:121-129`, `m-6`):* Because adding `canonical_json_publish` / `bootstrap_publish_target=canonical-json` in `.github/workflows/ci.yml` and `make test-canonical-json` / `pack-canonical-json` / `publish-canonical-json` in `Makefile` touches default forbidden paths (`rules/MASTER.md:32`), the `L1` implementation `BRANCH.md` **MUST declare an explicit `BRxx-EX1` scope exception** with rationale, impact, and rollback, followed by one-shot `workflow_dispatch` OIDC bootstrap and `make qualify-published-install PKG=@sentropic/canonical-json@0.1.0 ENV=test-vault-l1`.
2. **`OQ-VAULT-1` CLOSED — Permanent `jcs-nfc` for Mandates & `h2a`, `jcs-raw` for `engram` Only (`E1`, `G4`, `GPT-4`, `M-7`):**
   - Per the owner's binding ruling (*« Ecarter des elements de norme me semble impossible »*, Track `01M9424DJRHCNQ4S521V67N96S`):
     1. **`jcs-nfc` (`canonicalizeMandateJcs`) is the permanent normative mode** for **both** `@sentropic/cluster-mesh` mandate verification **and** `@sentropic/h2a` (`canonical.ts`, `descriptors.ts`, live envelopes, mandates, `SEAT_LAUNCH`, and carrier headers). **There is NO planned transition of mandates to `jcs-raw`, NO deadline, and NO `verifyWithDualCanonicalWindow` helper in `@sentropic/canonical-json`.** Any future change would require a new explicit owner decision.
     2. **`jcs-raw` (`canonicalizeRfc8785Jcs`) is valid exclusively for `@sentropic/engram` memory preimages** (`src/mcp/memory/policy.ts:1262` `stringifyRfc8785JcsPreservingValidatedStrings` with `undefinedObjectValues: 'reject'`) and raw-byte equality checks (`readH2AMandateCarrier` `_meta` raw-equals-NFC assertion).
3. **Mandatory Direct Serialization & Ordering Rules (`M-7.4`, `M-7.5`):**
   - **Ban on `JSON.stringify(rebuiltObject)`:** Implementations **MUST NOT** copy keys into a JS `{}` object and call `JSON.stringify(out)` (which triggers V8 ECMAScript array-index ordering `"1"`, `"2"`, `"10"` in shipped `h2a/src/canonical.ts:25-29`). `@sentropic/canonical-json` MUST emit `{` + comma-joined `${serializeString(k)}:${serializeValue(v)}` + `}` directly after sorting normalized keys with explicit UTF-16 code-unit comparator `(a, b) => (a < b ? -1 : a > b ? 1 : 0)`.
   - **Exact evaluation order (`undefined` vs NFC & arrays):**
     1. *Arrays:* sparse holes (`!(i in arr)`), non-index own properties, and **`undefined` elements (`[1, undefined, 2]`) ALWAYS throw `NON_JSON_VALUE`** (never coercing `undefined` to `null`).
     2. *Objects:* when `undefinedObjectValues === 'reject'`, any property with value `undefined` throws `NON_JSON_VALUE` immediately; when `undefinedObjectValues === 'omit'`, lone-surrogate validation runs on all own keys first, and own properties whose value is `=== undefined` are then omitted before NFC key-collision checking and UTF-16 sorting run on the remaining serialized keys (so `{ "\u00e9": 1, "e\u0301": undefined }` serializes cleanly to `'{"é":1}'` under `'omit'`, while throwing `NON_JSON_VALUE` under `'reject'`, and `{ "\uD800": undefined }` always throws `LONE_SURROGATE`).
     3. *Post-NFC sort:* in `unicodeMode: 'nfc'`, keys are normalized via `.normalize('NFC')`, checked for `DUPLICATE_NFC_KEY`, and sorted by UTF-16 code units **after** NFC normalization.

### 8.2 Exact API & Consumer Mapping (`h2a`, `cluster-mesh`, `engram` — `G4`, `M-7`, `N-1`)

```ts
// @sentropic/canonical-json
export type CanonicalJsonErrorCode =
  | 'INVALID_UTF8'            // Ill-formed UTF-8 byte sequence in parseCanonicalJcs
  | 'UTF8_BOM_FORBIDDEN'      // Leading 0xEF 0xBB 0xBF BOM in parseCanonicalJcs
  | 'INVALID_JSON_SYNTAX'     // Malformed RFC 8259 JSON in parseCanonicalJcs
  | 'DUPLICATE_RAW_KEY'       // Duplicate raw or \uXXXX-unescaped key in same object before JSON.parse (G4)
  | 'DUPLICATE_NFC_KEY'       // Two distinct raw keys collide after .normalize('NFC')
  | 'NON_CANONICAL_WIRE_BYTES'// Wire bytes !== canonicalizeJcs(parsed, options) when requireCanonicalWireBytes: true
  | 'LONE_SURROGATE'          // Unpaired 0xD800..0xDFFF in any string value OR object key
  | 'NON_FINITE_NUMBER'       // NaN, +Infinity, -Infinity
  | 'UNSAFE_INTEGER'          // Integer outside [-(2^53-1), 2^53-1] when integerPolicy === 'safe-integer'
  | 'NEGATIVE_ZERO_FORBIDDEN' // -0 when negativeZeroPolicy === 'reject'
  | 'NON_JSON_VALUE'          // undefined (always in arrays; in objects when 'reject'), bigint, symbol, function, Date/Map/Set, symbol keys, array hole/extra props, own toJSON/getter
  | 'CYCLIC_OBJECT'           // Reference cycle
  | 'NON_NFC_STRING';         // Non-NFC key or string value when unicodeMode === 'assert-nfc'

export class CanonicalJsonError extends Error {
  readonly code: CanonicalJsonErrorCode;
}

export interface CanonicalizeJcsOptions {
  readonly unicodeMode?: 'raw' | 'nfc' | 'assert-nfc'; // Default 'raw'
  readonly undefinedObjectValues?: 'omit' | 'reject';  // Default 'reject' (safe closed default; h2a envelope builder uses 'omit')
  readonly negativeZeroPolicy?: 'zero' | 'reject';     // Default 'zero' (-0 -> "0", RFC 8785 §3.2.2.3)
  readonly integerPolicy?: 'ieee754' | 'safe-integer'; // Default 'safe-integer' (RFC 7493 I-JSON; 'ieee754' opt-in)
}

export interface ParseCanonicalJcsOptions extends CanonicalizeJcsOptions {
  readonly maxByteLength?: number;                     // e.g. 6144 for H2A mandate/launch carriers
  readonly requireCanonicalWireBytes?: boolean;        // Default false; true on carriers & cm-vaultd signing guard
}

/** Core RFC 8785 JCS serializer (direct UTF-16 code-unit sorted emission; raw UTF-8 output). */
export function canonicalizeJcs(value: unknown, options?: CanonicalizeJcsOptions): string;

/** Strict RFC 8785 raw-string JCS for engram (`unicodeMode: 'raw', undefinedObjectValues: 'reject', integerPolicy: 'safe-integer'`). */
export function canonicalizeRfc8785Jcs(value: unknown, options?: Omit<CanonicalizeJcsOptions, 'unicodeMode'>): string;

/** Permanent Mandate & h2a profile (`unicodeMode: 'nfc'`, rejects duplicate NFC keys, raw UTF-8 emission). */
export function canonicalizeMandateJcs(value: unknown, options?: Pick<CanonicalizeJcsOptions, 'undefinedObjectValues'>): string;

/** Pre-JSON.parse RFC 8259 scanner + fatal UTF-8 decoder rejecting BOM, lone surrogates, and duplicate raw/escaped/NFC keys (G4). */
export function parseCanonicalJcs(input: Uint8Array | string, options?: ParseCanonicalJcsOptions): unknown;

/** sha256:<64 lowercase hex> over UTF-8 bytes of canonicalizeJcs(value, options). */
export function sha256Jcs(value: unknown, options?: CanonicalizeJcsOptions): `sha256:${string}`;
```

**Three Consumer Integrations (`G4`, `M-7`, `N-1`, `m-6`):**
1. **`@sentropic/cluster-mesh`:** `src/runtime/h2a-mandate-verifier.ts` uses `parseCanonicalJcs` (`maxByteLength: 6144, unicodeMode: 'nfc', requireCanonicalWireBytes: true`) on carriers and `canonicalizeMandateJcs` on envelope signing views. `packages/mcp-platform/src/memory/canonical-json.ts` delegates to `canonicalizeRfc8785Jcs`. **Frozen `C6` guardrail:** `packages/cluster-mesh/src/engram-memory/codec.ts` remains zero-external-import per `C6-FREEZE.md`, with byte-equivalence asserted against `canonicalizeJcs(v, { unicodeMode: 'nfc', undefinedObjectValues: 'reject', negativeZeroPolicy: 'reject', integerPolicy: 'safe-integer' })` across the full vector file.
2. **`@sentropic/h2a` (`origin/main` @ `6c681f3d74`):** `packages/h2a/src/canonical.ts` (`canonicalize`, `computeHash`) and `packages/h2a/src/registry/descriptors.ts:141-170` (`N-1` verified on `origin/main@6c681f3d74`) delegate to **`canonicalizeMandateJcs` (`jcs-nfc`)**, ensuring **100% byte identity between `h2a` mandate/envelope signing and `cluster-mesh` verification (`G4`, `M-7.2`)** while closing lone-surrogate key gaps, `"__proto__"` mutation, and `"2"`-before-`"10"` ordering. *(Historical local negotiation journals created before `migratedAt` that contain legacy non-NFC or numeric-key entries are verified solely inside `h2a`'s local `journal.ts` historical reader, never on live mandates, `m-6`.)*
3. **`@sentropic/engram`:** `src/mcp/memory/policy.ts:1262-1300` replaces `stringifyRfc8785JcsPreservingValidatedStrings` with `canonicalizeRfc8785Jcs` (`jcs-raw`, `undefinedObjectValues: 'reject'`), pinning the SHA-256 of `vectors/canonical-json-v1.vector.json`.

### 8.3 Complete Shared Golden Vectors (`vectors/canonical-json-v1.vector.json` — `M-7.3`, `M-7.4`, Addenda 3 & 4)

Committed at `packages/canonical-json/vectors/canonical-json-v1.vector.json` (each positive vector carries **both** expected UTF-8 string and exact lowercase **UTF-8 hex bytes** so `\uXXXX` vs raw UTF-8 errors are impossible; SHA-256 pinned across `sentropic`, `h2a`, and `engram`):

| Vector ID | Input Construct / Wire Bytes | RFC 8785 / Mode Rule Tested | Expected Canonical Output (Raw UTF-8 + Hex) / Refusal |
|---|---|---|---|
| `V-NUM-KEYS-10-BEFORE-2` | `{"2":2,"10":1}` and `{"2":"two","10":"ten","1":"one","a":true}` | **Numeric keys `"10"` before `"2"`** (RFC 8785 §3.2.3 UTF-16 code units `0x31 0x30 < 0x32`; catches `JSON.stringify(rebuiltObj)` bug) | `{"10":1,"2":2}` (`7b223130223a312c2232223a327d`) and `{"1":"one","10":"ten","2":"two","a":true}` |
| `V-UTF16-VS-UTF8-SORT` | `{ "\uE000": 1, "\uD83D\uDE00": 2 }` | **UTF-16 code-unit order vs UTF-8 byte order** (`0xD83D < 0xE000`, whereas UTF-8 `f09f9880 > ee8080`), **emitted as raw UTF-8 bytes** (RFC 8785 §3.2.2.2, `M-7.3`) | `{"😀":2,"":1}` — exact UTF-8 hex `7b22f09f9880223a322c22ee8080223a317d` (**never** `\ue000`) |
| `V-POST-NFC-KEY-SORT` | `{ "z": 1, "e\u0301": 2 }` (`"z"` `0x007A` vs NFD `"e\u0301"` `0x0065` → NFC `"é"` `0x00E9`) | **Key sorting runs AFTER NFC normalization** (`M-7.4`) | - `jcs-nfc`: `{"z":1,"é":2}` (`7b227a223a312c22c3a9223a327d`)<br/>- `jcs-raw`: `{"é":2,"z":1}` (`7b2265cc81223a322c227a223a317d`) |
| `V-NFC-STRING-AND-KEY` | `{ "e\u0301": "cafe\u0301" }` (`U+0065 U+0301` NFD) | **NFC vs Raw vs Assert-NFC with raw UTF-8 output (`M-7.3`)** | - `jcs-nfc`: `{"é":"café"}` (`7b22c3a9223a22636166c3a9227d`, raw `c3a9`)<br/>- `jcs-raw`: `{"é":"café"}` (`7b2265cc81223a2263616665cc81227d`, raw `65cc81`)<br/>- `assert-nfc`: throws `NON_NFC_STRING` |
| `V-NFC-KEY-COLLISION` | `{ "\u00E9": 1, "e\u0301": 2 }` and `{ "\u00E9": 1, "e\u0301": undefined }` | **Post-NFC key collision & `undefined` precedence (`M-7.4`)** | First throws `DUPLICATE_NFC_KEY` in `jcs-nfc` (`{"é":2,"é":1}` in `jcs-raw`); second yields `{"é":1}` under `'omit'` and throws `NON_JSON_VALUE` under `'reject'` |
| `V-DUPLICATE-RAW-AND-ESCAPED-KEYS` | Wire `'{"a":1,"a":2}'` and `'{"a":1,"\\u0061":2}'` in `parseCanonicalJcs` | **Pre-`JSON.parse` RFC 8259 duplicate-key rejection (`G4`)** | Throws `CanonicalJsonError` (`code: 'DUPLICATE_RAW_KEY'`) |
| `V-UTF8-BOM-AND-INVALID-BYTES` | `Uint8Array([0xef,0xbb,0xbf,0x7b,0x7d])` and `Uint8Array([0x7b,0x22,0xff,0x22,0x3a,0x31,0x7d])` | **BOM & ill-formed UTF-8 rejection (`H2A-ANSWER.md` cat. 4)** | Throws `UTF8_BOM_FORBIDDEN` and `INVALID_UTF8` |
| `V-SURROGATE-KEYS-AND-VALUES` | High `"abc\uD800def"` / `"end\uDBFF"`, low `"\uDC00"`, reversed `"\uDC00\uD800"`, object key `{ "\uD800key": 1 }`, valid pair `{ "lock": "\uD83D\uDD10" }` | **Lone surrogates in values & keys vs valid astral pair** | All 4 invalid cases throw `LONE_SURROGATE`; valid pair yields `{"lock":"🔐"}` (`f09f9490`) |
| `V-CONTROL-ESCAPES-AND-SOLIDUS` | `{ "ctl": "\u0000\b\t\n\u000b\f\r\u001f\"\\/" }` | **RFC 8785 §3.2.2.2 string escaping:** 2-char `\b\t\n\f\r\"\\`, lowercase `\u0000`/`\u000b`/`\u001f`, and **unescaped `/`** (`M-7.4`) | `{"ctl":"\u0000\b\t\n\u000b\f\r\u001f\"\\/"}` (byte `2f` for `/`, never `\/`) |
| `V-NUMBERS-IEEE754-AND-BOUNDS` | `-0`, `1e-6`, `1e-7`, `1e20`, `1e21`, `NaN`, `±Infinity`, `9007199254740992` (`2^53`), wire `"-0"` | **RFC 8785 §3.2.2.3 & RFC 7493 bounds (`M-7.4`, cat. 5)** | `-0` → `0` (`NEGATIVE_ZERO_FORBIDDEN` under `'reject'`); `0.000001`, `1e-7`, `100000000000000000000`, `1e+21`; `NaN`/`±Infinity` → `NON_FINITE_NUMBER`; `2^53` → `UNSAFE_INTEGER` under `'safe-integer'`; wire `"-0"` → `NON_CANONICAL_WIRE_BYTES` |
| `V-PROTO-ARRAYS-NONJSON-CYCLES` | Own `["__proto__"]`, `{ a: 1, b: undefined }`, `[1, undefined, 2]`, sparse `[1, , 2]`, `1n`, `Symbol()`, `new Date()`, cyclic `o.self = o` | **Own `"__proto__"`, array `undefined`/holes, non-JSON types & cycles (`M-7.4`, cats. 3 & 5)** | `{"__proto__":{"x":2},"a":1}`; array `undefined`, sparse hole, `bigint`, `symbol`, `Date` → `NON_JSON_VALUE`; cycle → `CYCLIC_OBJECT` |

*(Note on Addendum 4's remaining mandate-layer categories 6–9 — `base64url` / `6,144 B` 4-cell carrier matrix, `quorum` `[execA,execA]` → `QUORUM_NOT_MET`, `spkiSha256` DER revocation across PEM re-armoring, and permutation-invariant simultaneous errors `6a KEY_REVOKED > 6b SIGNATURE_INVALID`: these depend on Ed25519 + envelope schemas and are shipped in `packages/cluster-mesh/tests/fixtures/h2a-mandate-v2.vector.json` in `L2a`/`L4b` and executed identically by `sentropic` and `h2a` per `H2A-ANSWER.md` §Bilateral Validation.)*

### 8.4 Build Lot for Part 7 (`L1`)

- **Lot `L1` — `@sentropic/canonical-json` Package, `parseCanonicalJcs`, `vectors/canonical-json-v1.vector.json` & Consumer Wiring (`8–12 h` `sentropic` + `H4` `2–4 h` `h2a` + `3–4 h` `engram`; requires `BRxx-EX1` in `BRANCH.md` for `Makefile` & `.github/workflows/ci.yml`):**
  - **Files (`sentropic`):** `packages/canonical-json/{package.json,tsconfig.json,vitest.config.ts,README.md,LICENSE,src/index.ts,src/parse.ts,vectors/canonical-json-v1.vector.json,tests/canonical-json.spec.ts}`, `packages/cluster-mesh/src/runtime/h2a-mandate-verifier.ts`, `packages/mcp-platform/src/memory/canonical-json.ts`, `.github/workflows/ci.yml`, `Makefile`.
  - **Public API:** `canonicalizeJcs`, `canonicalizeRfc8785Jcs`, `canonicalizeMandateJcs`, `parseCanonicalJcs`, `sha256Jcs`, `CanonicalJsonError`.
  - **Behavioural RED Tests:**
    1. *Full vector & hex-byte suite:* asserts exact UTF-8 byte hex equality and exact `CanonicalJsonError.code` across all 11 vector groups in `vectors/canonical-json-v1.vector.json` (including raw `ee8080` / `c3a9` bytes, post-NFC key sort, pre-parse `"\u0061"` dup key, array `undefined` rejection, unescaped `/`, and `C6` `codec.ts` byte-equivalence).
    2. *Cross-repo `jcs-nfc` mandate parity:* NFD input `"cafe\u0301"` signed via `canonicalizeMandateJcs` verifies identically in `verifyH2AMandateCarrier`; `V-mandate` v1 (`e220d7e0…e498`) passes unchanged.
    3. *Publishable manifest & clean-container install gate:* `make check-publishable-manifests ENV=test-vault-l1` passes.

---

## 9. Master Build Order, Corrected Dependency DAG & Realistic Effort Ledger (`GPT-5..7`, `M-8`)

Reconciled against `REVIEW-1146-chatgpt.md` (`L3d` strictly after `L4 + L5`; `L3c-2` irreversible wipe strictly after E2E qualification) and `REVIEW-1146-neon.md` (`L3a` split by OS; `L4b` unblocked from `L3c`; external prerequisites explicit in DAG):

```mermaid
flowchart LR
  REV(("GATE 0: ChatGPT Pro + Neon Re-Verify")) --> L1["L1: @sentropic/canonical-json + vectors/ (8–12 h)"]
  L1 --> L1_EXT["h2a H4 (2–4 h) + engram (3–4 h) L1 Pin"]
  L1 --> L2A["L2a: PG + SQLite Directory, spkiSha256, spiffe_id & 503 Fix (14–20 h)"]
  L2A --> L2B["L2b: Signed Write API, Anti-Hijack/Downgrade & L3 Floor (14–20 h)"]
  L2A --> L4A["L4a: MandateReplayStorePort (aud PG + Quotas) (10–14 h)"]
  L4A --> L4B["L4b: H2AMandateV2 (aud, TTL Caps, cm-invocation/v1 PoP) (10–14 h)"]

  L1 --> L3AC["L3a-core: Vault SQLite AEAD, OVSK->MCK->WK & Lease Engine (16–22 h)"]
  L3AC --> L3AL["L3a-linux: cm-vault System Service, Polkit & TPM2/creds (20–28 h)"]
  L3AC -.-> L3AW["L3a-windows: NT SERVICE\\cm-vaultd, CNG & Hello (28–40 h)"]
  L3AC -.-> L3AM["L3a-macos: Hardened SEA, LocalAuth & SE (22–32 h)"]
  L3AL --> L3B["L3b: VaultSigningPort, VaultNodeSeatPort & KeyringAdapter (14–20 h)"]
  L3B --> L3C1["L3c-1: Estate Import, Service Quarantine & h2a Cutover (12–18 h)"]
  L3C1 --> QUAL(("E2E Qualification Gate (VaultQualificationReceiptV1)"))
  QUAL --> L3C2["L3c-2: O_NOFOLLOW Secure Purge & Doctor Guard (6–9 h)"]

  EXT_WORM[/"EXT-WORM: cm-host M3.4 audit.append_event + S3 WORM Anchor"/] -.-> L2B & L5A & L3D
  EXT_FED[/"EXT-FED: cm-host M4-F :8443 mTLS + AuthorityLeaseV1"/] -.-> L5A
  EXT_WET[/"EXT-WET: Remote r17 RM-C/RM-E WET-2.2 & /trunk/v1"/] -.-> L3B & L5B & L3D

  L2B & L4B --> L5A["L5a: S2S <=800ms Revocation, 100ms Watchdog & Commit Clamp (16–24 h)"]
  L5A & L3B --> L5B["L5b: /trunk/v1 Sync, Snapshot Fallback & Person Cascade (12–18 h)"]
  L2B & L3B & L4B & L5A & L5B --> L3D["L3d: Vault Transfer, Dual 2FA+Passphrase & O(1) Vault Fence (22–32 h)"]
```

| Step | Lot | Repo Lane | Deliverable Summary | Verification Make Target (`ENV` Last) | Effort (Hours) |
|---|---|---|---|---|---|
| **Pre** | `H0`–`H3` | `h2a` | Merge `#689` S2 guard (`spkiSha256`), `H2ASessionSigner`, strip `privateKeyPem` in 3 MCP tools (`LEGACY_PRIVATE_KEY_PEM_FORBIDDEN`), async CLI seams (`CONSUMER-VIEW-h2a` §6) | `h2a` CI gates (no `#1146` upstream code dependency) | `8–10 h` (`h2a`) |
| **1** | `L1` | `sentropic` (+ `h2a` `H4`, `engram`) | `@sentropic/canonical-json` (`jcs-nfc` permanent for mandates/`h2a`, `jcs-raw` for `engram`, `parseCanonicalJcs`, `vectors/`), `BRxx-EX1` CI/Makefile exception | `make test-canonical-json ENV=test-vault-l1` & `make check-publishable-manifests ENV=test-vault-l1` | `8–12 h` (`+2–4 h` `h2a`, `+3–4 h` `engram`) |
| **2** | `L2a` | `sentropic` | PG (`009-trust-directory.sql`) + SQLite TrustRoot, full `spkiSha256` `kid`, stable `spiffe_id` (`E2`), `directory_revoked_vaults` `O(1)` tombstone, `503 DIRECTORY_UNAVAILABLE` fix | `make test-cluster-mesh SCOPE="tests/directory/trust-directory-storage.spec.ts" ENV=test-vault-l2a` | `14–20 h` |
| **2** | `L2b` | `sentropic` (+ `h2a` `H5`) | Signed write API (`attestVaultRoot`, `updateInstancePolicyConfig`, `commandJti`), `spiffe_id` hijack & `v1` policy-floor guards, `CONTROL` tightening, `audit.append_event` | `make test-cluster-mesh SCOPE="tests/directory/directory-write-authz.spec.ts" ENV=test-vault-l2b` | `14–20 h` (`+3–4 h` `h2a`) |
| **3** | `L3a-core` | `sentropic` | `vault.sqlite` AEAD format, `OVSK→MCK→WK` + `owner-exception`, `parseCanonicalJcs` anti-oracle guard, attachment-scoped `connId` lease state machine | `make test-cluster-mesh SCOPE="tests/vault/single-holder-lease.spec.ts" ENV=test-vault-l3ac` | `16–22 h` |
| **3** | `L3a-linux` | `sentropic` | Dedicated `cm-vault` system service (`PR_SET_DUMPABLE=0`, `memfd_secret`), Polkit `auth_self`, `systemd-creds`/TPM2 `OS_KEK`, `O_CLOEXEC`-safe tmpfs spawn tickets | `make test-cluster-mesh SCOPE="tests/vault/daemon-isolation-linux.spec.ts" ENV=test-vault-l3al` | `20–28 h` |
| **3** | `L3b` | `sentropic` | `VaultSigningPort` (`revokeInstanceKey` authz, `h2a-operator-grant`), `VaultNodeSeatPort` (`WET-2.2`), `VaultKeyringAdapter` (`SeatBundleV1`), `nhi.ts` `--key-ref` | `make test-cluster-mesh SCOPE="tests/vault/enrolled-seats.spec.ts" ENV=test-vault-l3b` | `14–20 h` |
| **3** | `L3c-1` | `sentropic` + `h2a` (`H6`–`H9`) | `27k` SPKI-matched `.key.pem` + `remote/keyring` + `llm-mesh-keyring` import, `MigrationReceiptV1`, `cm-vault`-owned quarantine, full `h2a` cutover (`K1`–`K4` excluded) | `make test-cluster-mesh SCOPE="tests/vault/legacy-pem-import.spec.ts" ENV=test-vault-l3c1` | `12–18 h` (`+9–12 h` `h2a`) |
| **3** | `L3c-2` | `sentropic` | **Post-`VaultQualificationReceiptV1` gate:** `O_NOFOLLOW` symlink-safe zero-fill + `syncfs`/`unlinkat` purge + `doctor_no_plaintext_keys` | `make test-cluster-mesh SCOPE="tests/vault/legacy-secure-purge.spec.ts" ENV=test-vault-l3c2` | `6–9 h` |
| **4** | `L4a` | `sentropic` | `MandateReplayStorePort` (`aud`-authoritative PG `010-mandate-jti-replay.sql`, local SQLite, memory), per-issuer/domain quotas, zero live eviction | `make test-cluster-mesh SCOPE="tests/runtime/mandate-replay-store.spec.ts" ENV=test-vault-l4a` | `10–14 h` |
| **4** | `L4b` | `sentropic` + `h2a` (`H10`) | `H2AMandateV2` (`aud`, verifier-`now` TTL caps, `300s` `single-use`), holder-signed `H2AInvocationProofV1` (`cm-invocation/v1`), `mcp-platform` sync, `h2a-mandate-v2.vector.json` | `make test-cluster-mesh SCOPE="tests/runtime/h2a-mandate-verifier.spec.ts" ENV=test-vault-l4b` | `10–14 h` (`+2–4 h` `h2a`) |
| **5** | `L5a` | `sentropic` | Persistent `:8443` HTTP/2 `/_cm/fed/v1/authority-stream`, `650 ms + 150 ms <= 800 ms` lease, `100 ms` stream watchdog, PG commit clamp, immediate WORM anchor (`O1`) | `make test-cluster-mesh SCOPE="tests/directory/replicated-revocation-s2s.spec.ts" ENV=test-vault-l5a` | `16–24 h` |
| **5** | `L5b` | `sentropic` | `/trunk/v1` ch=0 revocation push, compacted-delta `SignedDirectorySnapshotV1` fallback, local `cm-vaultd` fence, `AgentPlaneRevocationPort` cascade | `make test-cluster-mesh SCOPE="tests/directory/workstation-revocation-sync.spec.ts" ENV=test-vault-l5b` | `12–18 h` |
| **6** | `L3d` | `sentropic` | **Post-`L4 + L5` gate:** Cross-instance Vault Transfer (online dual 2FA binding `targetNodeId` + Passphrase, `O(1)` `vaultId` fence, paged re-attestation, eager seat refresh) | `make test-cluster-mesh SCOPE="tests/vault/vault-transfer.spec.ts" ENV=test-vault-l3d` | `22–32 h` |
| **OS** | `L3a-win` / `L3a-mac` | `sentropic` (OS runners) | `NT SERVICE\cm-vaultd` + CNG/Hello (`28–40 h`); macOS signed Hardened Runtime SEA + Secure Enclave (`22–32 h`); parallel to Linux track (`BRxx-EXn`) | Dedicated Windows & macOS CI workflows | `50–72 h` (cross-OS) |
| — | **Totals** | — | **Linux-First Production Path:** `sentropic` `164–231 h` + `h2a` `24–34 h` + `engram` `3–4 h` = **`191–269 h`**<br/>**Full 3-OS Estate (`+ Win/macOS`):** **`241–341 h`** *(atomic commits `<= 150` lines; semver bump per PR)* | — | **`191–269 h` (Linux) / `241–341 h` (3-OS)** |

---

## 10. Open Points: `source-gap` Inventory & `OWNER-QUESTION` Register

### 10.1 Verified `source-gap` Items

| ID | `source-gap` Description & Evidence | Resolution Path |
|---|---|---|
| **`SG-1`** | `packages/llm-mesh/src/node/keyring/{linux-secretstore-keyring,macos-keychain-keyring}.ts` are in-memory `Map` stubs, no Windows service keyring exists, and `EncryptedFileKeyring` stores a plaintext `.key` file on disk. | Closed in **`L3a-*` / `L3b`** (`cm-vaultd` OS service + `VaultKeyringAdapter`). |
| **`SG-2`** | External `EXT-WET`: `@sentropic/cluster-mesh/node-enrolment` and `./trunk` (`SPEC_EVOL_REMOTE_FASTLANE.md` r17 `RM-C`/`RM-E`) are not yet merged on `origin/main`. | `L3b`/`L5b`/`L3d` build against injectable `WET-2.2` r17 port seams in unit tests; live runtime activation gates on `RM-C`/`RM-E` merge. |
| **`SG-3`** | External `EXT-WORM` & `EXT-FED`: `InterServerDirectoryPort` (`membership.ts:43-52`) throws `CapabilityGatedError`, `AgentPlaneRevocationPort` (`cascade.ts`) is `queued`, and `cm-host` `M3.4` (`audit.append_event` + S3 WORM `cm-audit-anchor` + `FencingAuthorityLedgerV1`) & `M4-F` (`:8443` mTLS) are in `cm-host` build queue. | `L2b`/`L5a`/`L3d` consume `AuditSinkPort` and `FederationStreamPort` seams for unit tests and bind to `cm-host` `M3.4` & `M4-F` before production activation. |
| **`SG-4`** | `h2a` has not yet shipped `H2ARolePolicyDefinitionV1` (`role-policy.ts`) or the `h2a coach policy propose|ratify` swarm assistant (`OWNER-ANSWERS.md` Q2). | Delivered in `h2a` increment **`H5`** (`CONSUMER-VIEW-h2a` §4 & §6) against `L2b`'s `TrustDirectoryWritePort.registerRolePolicy`. |
| **`SG-5`** | `h2a_nhi_offboard` (`h2a:mcp/handlers.ts:1122`) currently checks no caller authorization, and `keys`/`nhi`/`coach ratify` CLI routes are synchronous (`G6`). | Closed in `h2a` **`H3` & `H7`** + `cm-vaultd`'s mandatory `VaultRevokeAuthzProof` on `revokeInstanceKey`. |
| **`SG-6`** | Workstation host preconditions: if `uid 1000` has `NOPASSWD` `sudo`, unmediated rootful `docker.sock`, or `kernel.yama.ptrace_scope == 0`, same-UID/root isolation degrades (`M-1`). | Enforced mechanically by `h2a doctor` (`ptrace_scope >= 1` required on Linux, `!NOPASSWD` `sudo`, no plaintext `.key.pem`/`.key`). |

### 10.2 `OWNER-QUESTION` Register (At Most 4, Plain Words — Closed `OQ-VAULT-1` & `OQ-VAULT-4` Removed)

*(Note: Former `OQ-VAULT-1` [NFC with JCS] was closed on `2026-12-05` by owner ruling « Ecarter des elements de norme me semble impossible »; former `OQ-VAULT-4` [package name] was settled by Addendum 4 as `@sentropic/canonical-json`. IDs below keep their numbers so cross-references in `CONSUMER-VIEW-h2a.md` stay intact.)*

| ID | Plain-Language Question for Owner | Options | Recommended Default Applied in `r2` |
|---|---|---|---|
| **`OQ-VAULT-2`** | **Offline laptop time limit for saved roles:** When your laptop has no internet, how long may it keep trusting its saved role list for strictly local work before asking to reconnect? | **(A) `24 hours` (Recommended)** — matches daily remote refresh;<br/>**(B) `14 days`** — for multi-day travel offline;<br/>**(C) `0 seconds`** — role-checked tools require internet (plain local `h2a` signing still works offline). | **(A) `24 hours`** for strictly local workstation tools (`cm-aud:local:<nodeId>`). Remote servers always check live (`<= 1 s`), and critical acts always ask for your passphrase. |
| **`OQ-VAULT-3`** | **When the workstation vault locks itself:** After you unlock the vault through the system password prompt, when should `cm-vaultd` lock the keys in memory again? | **(A) On screen lock, sleep, or logout (Recommended)** — matches standard system keyrings;<br/>**(B) After `30 minutes` idle / `60 minutes` max** — even while your screen stays unlocked. | **(A) Lock automatically on screen lock, sleep, or logout** (plus manual `h2a vault lock` anytime; `L3` critical acts still ask for your passphrase every time). |
| **`OQ-VAULT-5`** | **Old `h2a` journals after a vault transfer:** Moving a vault from computer `S` to computer `T` retires `S`'s old signing keys so `S` cannot be cloned. Should past `h2a` negotiation records signed before the move still count as valid history? | **(A) Yes, keep past records valid as history (Recommended)** — live access with old keys is blocked, while records dated before the move still verify as pre-transfer history;<br/>**(B) No, treat old keys as untrusted everywhere** — even in old history logs. | **(A) Block old keys for all live access (`KEY_REVOKED`), while keeping pre-transfer `h2a` history auditable** (`superseded_by_transfer`). |
| **`OQ-VAULT-6`** | **One-time admin install for the local vault service:** Blocking rogue programs under your own user account from reading the vault file requires installing `cm-vaultd` once as a system background service (`sudo` on Linux, UAC prompt on Windows). Is this one-time install step OK? | **(A) Yes, require the one-time system service install (Recommended)** — gives real OS protection against same-account programs without creating extra per-agent user accounts;<br/>**(B) Also allow a degraded user-mode fallback** on machines without admin rights (warns loudly and blocks enrolled seats & `L2`/`L3` acts). | **(A) Require the one-time system service install** so `vault.sqlite` and unlock keys are unreadable by same-account processes on Linux, Windows, and macOS. |

---

## 11. Revision `r2` Changelog (`Finding → Section → Resolution`)

| Source & Finding ID | Target Section(s) | Exact `r2` Resolution |
|---|---|---|
| **`GPT-1` & Neon `M-1`** (Linux same-UID bypasses: Secret Service, `@u` keyring, `systemd --user`, `PR_SET_DUMPABLE` startup race, Master oracle) | `§1.1`, `§1.2`, `§1.3`, `§1.6` (`L3a-linux`), `§10.1` (`SG-6`), `§10.2` (`OQ-VAULT-6`) | Moved `cm-vaultd` to **one dedicated system service principal** (`User=cm-vault`, root-owned `/lib/systemd/system/cm-vaultd.service`, `/var/lib/sentropic/cm-vault/<uid>/vault.sqlite` `0600 cm-vault:cm-vault`) with **zero per-agent OS accounts** (preserving Q3); removed `org.freedesktop.secrets` and `KEY_SPEC_USER_KEYRING` (`@u`), sealing `OS_KEK` via `systemd-creds`/TPM2 unlocked only after Polkit `auth_self`; elevated `kernel.yama.ptrace_scope >= 1` to a required `doctor` check and explicitly documented the same-UID Master `L0`/`L1` IPC oracle boundary. |
| **`GPT-1` & Neon `M-2`, `N-3`** (Windows `WRITE_DAC` bypass, user DPAPI, false CNG/TPM Ed25519 claim; macOS Hardened Runtime SEA) | `§1.1`, `§1.2`, `§1.3`, `§1.6` (`L3a-windows`, `L3a-macos`) | Specified Windows `cm-vaultd` as **`NT SERVICE\cm-vaultd`** owning `%ProgramData%\...\vault.sqlite` (zero user-SID read/`WRITE_DAC` access); stated explicitly that **CNG/TPM 2.0 does not support Ed25519** and holds only the non-exportable RSA/ECDH `OS_KEK` wrapper while Ed25519 seeds unwrap inside service RAM after Windows Hello verification; specified macOS signed Hardened Runtime binary/SEA without `get-task-allow` or JS CLI flags. |
| **`GPT-2` & Neon `M-3`, `m-5`** (Transfer `--offline-cutover`, CAP partition/snapshot clone reality, Source 2FA target binding, `OVSK` anchor, 27k-key scale, `owner-exception` & `quarantined` keys) | `§4.1`–`§4.6`, `§5.2`, `§5.3` | Removed `--offline-cutover` for mesh vaults (online dual-2FA + Passphrase mandatory; zero pre-commit wipe on `S`); bound `(targetVaultId, targetNodeId, T_eph_pk_fp)` and same-owner check into Step 4 Source 2FA; anchored `OVSK` via `attestVaultRoot`; fenced `S` in **`O(1)`** via `RevocationTargetV1 { kind: 'vault' }` (`directory_revoked_vaults`), paged active key re-attestation (`<= 500`/page), kept `owner-exception` at `depth = 1` under `OVSK_T`, excluded `quarantined_unregistered` keys, compacted WORM audit (`< 2 KiB`), required **eager OAuth refresh** at Step 6, and stated the exact CAP/snapshot boundary across online mesh (`<= 800 ms`), offline laptop (`24 h`), and external SaaS static keys (`providerRotationRequired`). |
| **`GPT-3` & Neon `M-6`, `N-2`** (`single-use` cross-node `jti` replay, unauthenticated `invocationId`, far-future `createdAt` saturation DoS, `issuedAt` typo) | `§6.1`–`§6.3` | Added mandatory `aud` to `H2AMandateV2` and required atomic `consumeSingleUse` on the single authoritative PG store per networked `aud`; specified holder-signed **`H2AInvocationProofV1` (`cm-invocation/v1`)** (`±30 s` `invokedAt`, `65 s` cache) for `bounded-multi-use`; enforced verifier-`now` ceilings (`createdAt <= now + 60s`, `single-use <= 300s`, `bounded-multi-use <= maxMandateTtlSeconds`) plus per-issuer/domain quotas; replaced `issuedAt` with `wireEnvelope.createdAt`. |
| **`GPT-4`, `engram` `E1`, `h2a` `G4` & Neon `M-7`, `N-1`** (`OQ-VAULT-1` closed as `jcs-nfc`, `h2a` `jcs-raw` mismatch, pre-parse dup keys, RFC 8785 raw UTF-8 vectors & missing categories, `descriptors.ts` ref) | `§0.1`, `§0.2`, `§0.3`, `§8.1`–`§8.4`, `§10.2` | **Closed `OQ-VAULT-1`** with verbatim owner quote (*« Ecarter des elements de norme me semble impossible »*); deleted `verifyWithDualCanonicalWindow` and all `jcs-raw` mandate transition text; wired `h2a` permanently to `jcs-nfc` (`canonicalizeMandateJcs`) and kept `jcs-raw` for `engram` only; added `parseCanonicalJcs` (pre-parse duplicate raw/`\uXXXX`/NFC key & BOM/UTF-8 rejection); mandated direct UTF-16 sorted serialization (banning `JSON.stringify(rebuiltObj)`); fixed raw UTF-8 vector bytes (`ee8080`, `c3a9`) in `vectors/canonical-json-v1.vector.json` and added post-NFC sort, control/solidus escapes, number bounds, array `undefined`/holes, and `h2a-mandate-v2.vector.json`; pinned `h2a@6c681f3d74` for `src/registry/descriptors.ts:141-170`. |
| **`GPT-5`, `GPT-6`, `GPT-7` & Neon `M-8`, `m-6`** (Effort realism, `L3a` OS split, external DAG nodes, `L4b` unblocked, `L3d` after `L4+L5`, `L3c` wipe after qualification, `BRxx-EXn`) | `§1.6`, `§3.2`, `§3.3`, `§4`, `§6.3`, `§8.1`, `§9` | Split `L3a` into `L3a-core`, `L3a-linux`, `L3a-windows`, `L3a-macos`; decoupled `L4b` from `L3c`; gated **`L3d` strictly after `L4b + L5a + L5b`**; split `L3c` into `L3c-1` (import + `cm-vault` quarantine) → **`VaultQualificationReceiptV1`** → `L3c-2` (irreversible purge); added `EXT-WORM`, `EXT-FED`, `EXT-WET` to §9 DAG; documented `BRxx-EXn` scope exceptions and `h2a` historical journal reader; updated estimates to **`191–269 h` (Linux-first) / `241–341 h` (3-OS)**. |
| **`engram` `E2`** (Stable agent identifier for memory authorship) | `§0.3`, `§4.4`, `§5.2`, `§5.4`, `§6.1` | Named **`spiffe_id`** (`spiffe://<trust_domain>/h2a/<encoded_instance>`) and **`instance`** in `directory_trust_keys`, `directory_role_grants`, and `VerifiedH2AMandateV1` as the perennial agent identifiers invariant across key rotation, lease takeover, and vault transfer for `engram` `actorId`. |
| **`engram` / Host `O1` (`cm-host` `D1 A` & `D2 A`) & Neon `m-3`** (`<= 1 s` revocation written scope, external WORM audit anchor, `originKeyId`, stream watchdog, snapshot fallback) | `§0.1`, `§4.5`, `§7.1`–`§7.6` | Added §7.2 **Written Scope of `<= 1 s` Revocation** covering servers, rights, and in-flight PG/S3 commit clamping + **`100 ms` active stream watchdog** (`D1 A`); mandated production S3 Object Lock `COMPLIANCE` `cm-audit-anchor` (`60 s` + immediate `t=0` on revocations/transfers) + `FencingAuthorityLedgerV1` (`D2 A`); added `originKeyId` on `SignedRevocationDeltaV1`, persistent HTTP/2 `/_cm/fed/v1/authority-stream`, and `SignedDirectorySnapshotV1` fallback for compacted deltas. |
| **`h2a` `G1` & Neon `M-4.4`** (`mcp-central` N attachments in one PID, `O_CLOEXEC` kills `FD=3`, human CLIs) | `§1.4`, `§1.6`, `§2.1` | Indexed leases per dedicated IPC `connId` + `(shimPid, shimStartTime, attachmentId?)` so `mcp-central` hosts `N` attachments cleanly; replaced `FD=3` with `O_CLOEXEC`-safe per-user tmpfs `spawn-ticket` (`H2A_VAULT_TICKET_ID`, never `/tmp`) and `interactive-os-session` bootstrap mode. |
| **`h2a` `G2`** (20-bit short `kid` birthday collisions across 26,964 keys) | `§1.5`, `§2.1`, `§3.2`, `§5.2` | Changed canonical `kid` to full 256-bit **`spkiSha256`** (`"sha256:" + 64 hex` over 44B Ed25519 SPKI DER) with `PRIMARY KEY (trust_domain, spiffe_id, kid)` and non-unique `legacy_short_kid` metadata for legacy import. |
| **`h2a` `G3`, Neon `M-4.1..5`, `m-2`** (`remote-agent` keyring, `VaultNodeSeatPort`, `safeKeyName`, `owner-terminal`, anti-oracle `sign()`, `adoptFromInstance`, `VaultAdminPort`, `O_NOFOLLOW` wipe, realistic timing) | `§1.5`, `§2.1`, `§2.2`, `§3.1`–`§3.3` | Added `<h2aConfigDir>/remote/keyring` + `VaultNodeSeatPort` (`G3a`), SPKI-based `.key.pem` matching (`G3b`), `h2a-operator-grant` under `OVSK` (`G3c`), `K1`–`K4` explicit exclusion, `VaultAdminPort` TS interface, `fingerprint*` on `VaultH2ASignResult`, in-daemon JCS/purpose/escalation verification (`M-4.1`), removal of key-cloning `adoptFromInstance` (`M-4.3`), `O_NOFOLLOW`/reparse-point-safe wipe (`M-4.5`), and realistic `27k`-key batch timing (`~8–25 s` import, `~15–45 s` purge). |
| **`h2a` `G5` & Neon `N-4`** (Stale `@0.91.0` MCP lines, cross-agent `args.instance`, `additionalProperties:false` masking `LEGACY_PRIVATE_KEY_PEM_FORBIDDEN`, MCP error shape) | `§0.2`, `§2.2` | Updated §0.2/§2.2 to `h2a@0.98.12-rc.14` (`6c681f3d74`) lines; made `instance` optional and enforced `=== sessionSigner.instance` (`IDENTITY_MISMATCH`); intercepted `"privateKeyPem" in rawArgs` **before** `additionalProperties:false` schema validation with log scrubbing; standardized `VaultCustodyError` MCP `structuredContent` mapping. |
| **`h2a` `G6`, Neon `M-4.2`, `M-5`, `m-1`, `m-4`** (`revokeInstanceKey` authz, `spiffe_id` hijack, `v1` policy floor, `CONTROL` policy tightening, `503` verifier fix, local-vs-remote offline boundary) | `§2.1`, `§2.2`, `§2.3`, `§5.2`–`§5.4` | Added mandatory `VaultRevokeAuthzProof` on `revokeInstanceKey` (blocking worker IPC revocation of `kid_master`) + `h2a` async CLI routes (`G6`); blocked `attestChainedAgentKey` `spiffe_id` hijack (`M-5.1`); enforced immutable `L3` floor + Owner 2FA on `v1` policy creation (`M-5.2`); admitted `CONTROL` pure policy tightenings & tightened `EXECUTIF`/`Master` `revoke` (`m-1`); added `updateInstancePolicyConfig` & `commandJti` (`M-5.3`); fixed `verifyH2AMandateCarrier` `503 DIRECTORY_UNAVAILABLE` propagation (`M-5.4`); restricted `24 h` offline cache strictly to `cm-aud:local:<nodeId>` non-proxying tools (`m-4`). |
