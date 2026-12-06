# SPEC_EVOL — Cluster-Mesh Encrypted Vault, CustodySigningPort, Persistent Trust Directory, Mandate Anti-Replay, Replicated Revocation & Shared Canonical JSON

Status: **Proposed EVOL (`design: Carbon`, 2026-12-05) — specification only; pre-build.**
Pre-build gate: **Mandatory independent ChatGPT Pro review AND a second max-tier review (Neon or Hydrogen) BEFORE any build lot starts.**

---

## 0. Mandate, Owner Rulings & Verified Baselines

### 0.1 Verbatim Owner Decisions (Binding)

1. **Vault, Custody, Directory, Transfer & Enrolled Seats** (`2026-12-05`, Track `01M9424DJRHCNQ4S521V67N96S`):
   - Owner vision (`2026-12-05`, verbatim): *« en cluster mesh les cles doivent etre la partie. Je voyais sentropic comme gardien crypto et annuaire et h2a garant du framework des roles enregistré dans l annuaire »*.
   - `sentropic` confirmation question: *« Les clés privées des agents vivent dans la bibliothèque cluster-mesh embarquée sur chaque poste (signature hors ligne possible). h2a ne fait que demander la signature et définit les rôles, que l'annuaire cluster-mesh enregistre et sert à la vérification. D'accord ? »*
   - Owner decision (`2026-12-05`, verbatim): **« 1 - et transferts de coffre entre instance possible. Coffre inclu les sieges enrolés »**.
   - **Normative meaning:**
     1. Private keys live in an encrypted **vault** owned by `@sentropic/cluster-mesh`, embedded on each node (workstation and server).
     2. Offline signing runs exclusively through `CustodySigningPort` (`VaultSigningPort`); **`h2a` holds zero private keys** on disk, in memory, in CLI flags, or in MCP tool arguments.
     3. The persistent trust directory and role storage belong to `@sentropic/cluster-mesh`; the role framework (role taxonomy, authority matrix, sensitive/critical act policy schemas) is defined by `@sentropic/h2a` and registered in the directory.
     4. A vault can be **transferred** from one instance to another without creating a live clone.
     5. The vault also holds **enrolled seats** (both `WET-2.2` workstation/node enrolments and `@sentropic/llm-mesh/enrollment` CLI/provider seats, plus personal connector custody secrets).

2. **Agent Identity, Chained Encryption, Native OS Unlock, Single-Holder Lease & Escalation Policy** (`2026-12-05`, Identity Dossier `id-39hi/v3/OWNER-ANSWERS.md`, verbatim):
   - **Q1 (`duree-role`):** *« 1 de base mais configurable a duree fixe par policy d instance cluster-mesh »* — Role approval lasts **until revocation** by default; a `cluster-mesh` instance policy may configure a fixed maximum duration.
   - **Q2 (`actes-sensibles`):** *« Policy par roles, configurables avec un assistant type swarn.. Dans le cadre du framework h2a »* — Sensitive acts (`L2`) are per-role policies defined inside the `h2a` role framework (editable via a swarm-like assistant) and stored in the `cluster-mesh` directory.
   - **Q3 (`separation-identifiants`):** *« Chiffrement par chainage sous ma signature initiale (validation d un agent maitre, potentiellement d aitres en direct par exception) - signature par ma saisie de mdp via service system natif. Un agent ne peut pas avoir deux identités. S il recopie c est qu il devient l agent. Il n y a qu un agent en un temps pour une identité. Si tentative non trustée est simplement deboutee. Je ne vois pas la faille la dedanse »* — Agent identity uses **chained encryption under the owner's initial signature** (owner validates a master agent, which validates worker agents; other agents may be validated directly by owner exception). The owner signs/unlocks by entering a password through a **native OS system service** (never exposing the password to agents). **One agent = one identity; one identity = one live holder at a time**; an authorized copy takes the identity over; an untrusted attempt is refused. **Do NOT reintroduce one OS account per agent** — the owner explicitly rejected per-agent OS users; same-UID memory exposure is closed instead via an isolated, non-dumpable `cm-vaultd` vault process (§1.3).
   - **Q4 (`telephone-vole`):** *`phrase-secrete` (recommended)* — Critical acts (`L3`, including vault transfer and root recovery) additionally require the **owner passphrase** on top of 2FA / native OS verification.

3. **Enrolment Security & Shared Tenant Baseline** (`2026-11-22` & `2026-12-05`, `SPEC_EVOL_REMOTE_FASTLANE.md` r17 §6 `WET-2.2`):
   - Per-workstation request-bound 2FA (`POST /auth/step-up` `prompt=login`, single-use `jti`), silent HTTPS PoP refresh (`POST /enrolment/v1/refresh`), configurable `maxEnrolmentAge` (`90 d` default), Clause 27 evidence-class anomaly detection (`link.active_supersede` active `2 s` `probeId` pong proof → `proven-custody` revoke; soft signals → snapshot-bound `step-up-2fa`), and `tenantId = sentropic`.

### 0.2 Verified Source Baselines (Read-Only Inspection on `2026-12-05`)

| Repository / Input | Verified Ref / Path | Shipped Fact vs Gap (`FAIT` / `source-gap`) |
|---|---|---|
| `sentropic` | `origin/main` @ `0f872278d1` (`@sentropic/cluster-mesh@0.29.3`, `@sentropic/contracts@0.3.0`) | `runtime/custody-crypto.ts:21-49` only mints ephemeral in-memory `Ed25519` keys for OQ5 connector tokens (`base64url`); **no mandate or persistent vault keystore exists** (`source-gap`). |
| `cluster-mesh` mandate verifier | `packages/cluster-mesh/src/runtime/h2a-mandate-verifier.ts:1-232`, `src/nhi.ts:1-128`, `tests/fixtures/h2a-mandate.vector.json` (`e220d7e0…e498`) | `verifyH2AMandateCarrier` implements S6A §2.3 Checks 1–4 over RFC 8785 JCS + NFC (`engram-memory/codec.ts:103`). `H2AMandateTrustRootPort` (`:45-50`) has only `createInMemoryH2AMandateTrustRoot` (`:207`). `nhi.ts:41` shells out `h2a nhi attest --private-key`. Mandates have **no `jti`** and **no replay store** (`source-gap`). *(In-flight `mem-row20b` `0.29.4` tightens fatal UTF-8 and `_meta` raw-vs-NFC equality without changing NFC.)* |
| `cluster-mesh` membership, leases & custody | `src/membership.ts:32-52`, `src/storage/instance-ownership.ts:23-131`, `src/forge/custody.ts:6-60`, `src/identity/connector-custody.ts:89-158`, `src/storage/identity/replica-sync.ts:313-357` | `InterServerDirectoryPort` throws `CapabilityGatedError` (`source-gap`). `CanonicalInstanceOwnershipV1` (`u64` monotonic epochs, single live holder, fail-fast refusal) and AES-256-GCM + HKDF + zeroize patterns exist and are reused. `AgentPlaneRevocationPort` in `identity/cascade.ts` is `queued` (`source-gap`). |
| `llm-mesh` seats & OS keyrings | `packages/llm-mesh/src/enrollment/{contracts.ts,seat-bundle.ts}`, `src/node/keyring/{encrypted-file-keyring,linux-secretstore-keyring,macos-keychain-keyring}.ts` | `SeatBundleV1` (`seat-bundle.ts:106-115, 366-374`) freezes 5-CLI seat lineage `(epoch, generation, operationId)` and `epoch-replacement-required`. **However**, `LinuxSecretstoreKeyring` (`:3-29`) and `MacOSKeychainKeyring` (`:3-29`) are **in-memory `Map` stubs**, no Windows keyring exists, and `EncryptedFileKeyring` (`:345-378`) stores a plaintext 32-byte `.key` file in `~/.sentropic/llm-mesh-keyring/.key` (`source-gap`). |
| `h2a` identity, envelopes, authority & MCP tools | `h2a` (`@sentropic/h2a@0.91.0`): `src/runtime/identity/live.ts:140-251`, `src/envelope.ts:58-103`, `src/signature.ts:11-20`, `src/canonical.ts:11-55`, `src/authority.ts:27-103`, `src/runtime/mcp/{tools.ts,handlers.ts}`, `src/runtime/local-files/{store.ts,paths.ts}` | `live.ts:232-235` writes unencrypted PKCS#8 `<root>/keys/<safeKeyName(instance)>.key.pem` (`0600`; `26,964` files observed under `uid 1000`). Three MCP tools (`h2a_sign`, `h2a_attest_comprehension`, `h2a_nhi_attest`) require raw `privateKeyPem` in tool JSON inputs (`tools.ts:131,174,383`). `H2ASignature` (`types.ts:73-77`) is `{ by, alg: 'ed25519', value }` with standard `base64` (`signature.ts:18`), closed-key checked at `h2a-mandate-verifier.ts:95` and `mcp-platform/src/memory/context-validation.ts:55`. |
| `engram` JCS preimage serializer | `engram` (`@sentropic/engram`): `src/mcp/memory/policy.ts:1262-1300` | `stringifyRfc8785JcsPreservingValidatedStrings` serializes validated `MemoryMutationPreimageV1` to RFC 8785 JCS UTF-8 without mutating strings (`SPEC-memory-mcp-v3.1.md:610,688`), duplicating JCS logic alongside `h2a/src/canonical.ts` and `cluster-mesh/src/engram-memory/codec.ts`. |
| Remote `r17` (`WET-2.2`) & Host `r6b` | `spec/SPEC_EVOL_REMOTE_FASTLANE.md` r17 §6 (`wet2TextHash = 54d975b19305d2837e31d40f783731248e3fd8e4ac397c9b9330815022a28bc3`); `.tmp/cm-host/DESIGN.md` r6b §6.2, §7.2 | `WET-2.2` defines `(meshId, tenantId)` pair addressing, node + `instances[]` sub-identities, 80-bit base-32 key fingerprints (`XXXX-XXXX-XXXX-XXXX`, Clause 24), request-bound 2FA (`RM-L`), PoP refresh, `90 d` hard expiry, and Clause 27 `2 s` `probeId` active displacement probe. Host r6b defines `audit.append_event` + `60s` WORM S3 Object-Lock `cm-audit-anchor` + `FencingAuthorityLedgerV1` and `<= 800 ms < 1 s` `AuthorityLeaseV1` (`650 ms` lease + `150 ms` inline check). `RM-C`/`RM-E` are not yet built on `origin/main` (`source-gap`). |

### 0.3 Cross-Library Responsibility Matrix

| Responsibility | `@sentropic/canonical-json` (`L1`) | `@sentropic/cluster-mesh` (`L2`–`L5`) | `@sentropic/h2a` (Consumer) | `@sentropic/engram` (Consumer) |
|---|---|---|---|---|
| Canonical JSON (RFC 8785 JCS + NFC / raw) | **Owns** implementation & shared golden vectors | Consumes (`jcs-nfc` for mandates until `OQ-VAULT-1`; `C6` `engram-memory/codec.ts` frozen) | Consumes in `canonical.ts` & carrier headers | Consumes `jcs-raw` in `src/mcp/memory/policy.ts` |
| Private key generation, storage & signing | — | **Owns** (`@sentropic/cluster-mesh/vault` + `cm-vaultd` daemon + `VaultSigningPort`) | Calls `VaultSigningPort` by `keyRef`; **stores zero private keys** | Never touches signing keys |
| Enrolled seats (`WET-2.2` nodes & `SeatBundleV1` LLMs) | — | **Owns** encrypted storage, custody leases & transfer epoch replacement | Calls node/instance signing & trunk client through vault | — |
| Role framework & sensitive/critical act schemas | — | Stores & enforces versioned schemas in directory | **Owns** `H2ARole`, `H2AAuthorityMatrix`, `RolePolicySchemaV1` & swarm policy assistant | Consumes verified `VerifiedH2AMandateV1` |
| Trust directory, role grants, `jti` replay & revocation | — | **Owns** PG + SQLite directory, signed write API, `jti` store & `<= 1 s` replication | Submits signed role/mandate envelopes; keeps local journal check | Enforces mutating-tool rights via verified context |

---

## 1. The Cluster-Mesh Encrypted Vault (`@sentropic/cluster-mesh/vault` & `cm-vaultd`)

### 1.1 Vault Format & Storage Layout

Each node (developer workstation or `cm-host` server) embeds a single local encrypted vault instance rooted at `$XDG_DATA_HOME/sentropic/cluster-mesh/vault/` on Linux (`%LOCALAPPDATA%\Sentropic\ClusterMesh\vault\` on Windows; `~/Library/Application Support/Sentropic/ClusterMesh/vault/` on macOS; directory mode `0700` on POSIX, user-SID-only ACL on Windows), backed by **SQLite in WAL mode (`vault.sqlite`, mode `0600`)** through `@sentropic/cluster-mesh/storage/sqlite`:

- **Why SQLite single-container instead of one file per key:** Verified workstation estates hold **`26,964+` `h2a` instance keys** (`WET-2.2` Clause 3). A single transactional SQLite file imports `30,000` keys in `< 1.5 s` with one `fsync` commit, provides ACID crash safety across chained delegations and seat updates, and avoids inode exhaustion or partial-directory copy states.
- **Outer header & integrity table (`vault_meta`, single row `id = 1`):**
  ```ts
  export interface VaultHeaderV1 {
    readonly magic: 'sentropic.cm-vault';
    readonly formatVersion: 1;
    readonly vaultId: `vault:${string}`;          // UUIDv4 minted once per vault incarnation
    readonly nodeId: string;                      // 128-bit workstation/server nodeId (WET-2.2 Clause 3)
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
    readonly osWrap: VaultOsWrappedShareV1;       // OS-service-sealed VRK share (§1.2)
    readonly passphraseCommitmentBase64Url: string; // HMAC-SHA256(Passphrase_KEK, "cm-vault/passphrase-verify/v1" || vaultId)
    readonly ownerRootAnchor: OwnerRootAnchorV1;  // Signed by OVSK (§1.2)
    readonly createdAt: string;
    readonly updatedAt: string;
  }
  ```
- **Per-record AEAD envelope (`AES-256-GCM`, 96-bit CSPRNG `nonce`, 128-bit `authTag`):**
  Every secret row in `vault_keys`, `vault_delegation_links`, `vault_node_seats`, and `vault_llm_seats` is individually sealed with **record-unique derived keys** and **canonical JCS Additional Authenticated Data (`AAD`)**:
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
    OS_SVC["Native OS Prompt & Secret Store — Linux Polkit + Secret Service / Windows Hello + CNG KeyIso / macOS LocalAuthentication + Keychain"]
    PASS["Owner Passphrase (phrase-secrete) — Argon2id (64 MiB, t=3, p=4) for L3 Critical Acts & Transfer"]
    IDP["Sentropic IdP WebAuthn Passkey (passkey-fresh, single-use jti) for Online Attestation & Transfer"]
  end

  subgraph VaultProc["Isolated Vault Process: cm-vaultd (Non-Dumpable, Zero Agent Heap Access)"]
    VRK["Vault Root Key (VRK, 256-bit) in mlock / memfd_secret RAM"]
    OVSK["Owner Vault Root Signing Key (OVSK, Ed25519) — Signs OwnerRootAnchorV1 & Direct Exceptions"]
    MCK["Master Agent Chain Key (MCK, 256-bit) + Master Ed25519 Key (kid_master) under HKDF(VRK) + OVSK Sig"]
    WK["Worker Agent DEKs & Ed25519 Keys (kid_1..N) under HKDF(MCK, parentLinkDigest) + Master Sig (Depth = 2)"]
    EXK["Direct Exception Agent DEKs & Keys under HKDF(VRK) + OVSK Sig (Depth = 1, Independent of MCK)"]
    SEATS["Enrolled Seats Subtree — WET-2.2 Node Keys + SeatBundleV1 Credentials under HKDF(VRK, 'seats/v1')"]
  end

  OS_SVC -->|"Unlocks OS_KEK"| VRK
  PASS -->|"Unlocks Passphrase_KEK (L3 / Transfer)"| VRK
  IDP -.->|"Attests OVSK & Node Enrolment"| OVSK
  VRK --> OVSK
  VRK --> MCK
  OVSK -->|"Validates Master Agent"| MCK
  MCK -->|"Validates Chained Agents"| WK
  VRK --> EXK
  OVSK -->|"Validates Direct Exception"| EXK
  VRK --> SEATS
```

1. **Who holds the unlock key (per environment & act class):**
   - **Ordinary Workstation Unlock (`L0`/`L1` signing & Master Agent bootstrap):** Held by the **Native OS System Service** gated by the owner's interactive OS user authentication (never entered into an agent terminal or MCP tool):
     - **Linux:**
       - *Interactive password verification:* **Polkit** (`org.freedesktop.PolicyKit1.Authority.CheckAuthorization` on the system D-Bus for action `ca.sent-tech.cluster-mesh.vault.unlock`, policy `auth_self`, invoked by `cm-vaultd` against the desktop Polkit agent `polkit-gnome`/`polkit-kde` or `pkttyagent` over SSH). Polkit verifies the owner's Linux login password via PAM; `cm-vaultd` and agents **never receive the password**.
       - *Secret custody:* **freedesktop.org Secret Service D-Bus API** (`org.freedesktop.secrets`, provided by `gnome-keyring-daemon` or `kwalletd6`), storing the 256-bit `OS_KEK` item (`application = "ca.sent-tech.cluster-mesh.vault"`, `vault_id = <vaultId>`), cached while unlocked inside the **Linux kernel user session keyring** (`keyctl`, `KEY_SPEC_USER_KEYRING`). On headless Linux servers/containers with no D-Bus Secret Service (`source-gap` fallback), `cm-vaultd` prompts directly via `systemd-ask-password` / `/dev/tty` (`ECHO` off) or reads a `0400` K8s/systemd credential (`LOAD_CREDENTIAL` `/run/credentials/cm-vaultd.service/os-kek`, matching `cm-host` §3.3).
     - **Windows:**
       - *Interactive password/PIN/biometric verification & custody:* **Windows CNG Key Storage Provider (`NCryptOpenStorageProvider`)** — preferring **`MS_PLATFORM_CRYPTO_PROVIDER` (TPM 2.0)** when hardware TPM is available and falling back to **`MS_KEY_STORAGE_PROVIDER` (CNG Key Isolation service `KeyIso` inside `lsass.exe`)**, configured with `NCRYPT_ALLOW_EXPORT_FLAG = 0` and `NCRYPT_UI_POLICY` (`dwFlags = NCRYPT_UI_FORCE_HIGH_PROTECTION_FLAG`), paired with **Windows Security Credential UI / Windows Hello (`UserConsentVerifier` / `CredUIPromptForWindowsCredentialsW`)** and user-scoped **DPAPI (`CryptProtectData` / `CryptUnprotectData`)** for symmetric wrapping of `OS_KEK`. The Windows Secure Desktop / Hello prompt collects the credential; neither agents nor `cm-vaultd` ever see the password or PIN.
     - **macOS** *(workstation parity for Mac cowork/CLI nodes)*:
       - **macOS `LocalAuthentication.framework` (`LAContext.evaluatePolicy(.deviceOwnerAuthentication)`)** + **Data Protection Keychain / Secure Enclave** (`SecAccessControlCreateWithFlags` with `.userPresence`, `kSecAttrTokenIDSecureEnclave` non-exportable P-256 unwrapping key).
   - **Critical Acts (`L3`) & Vault Recovery / Transfer (`OWNER-ANSWERS.md` Q4):** Dual-wrapped! In addition to the Native OS Service (and WebAuthn Passkey `passkey-fresh` for online escalations/transfers), `cm-vaultd` holds a second wrapping slot encrypted under `Passphrase_KEK = Argon2id(ownerPassphrase, passphraseSalt, m=64MiB, t=3, p=4)`. Critical acts (`L3`) require a fresh passphrase proof verified against `passphraseCommitmentBase64Url` (rate-limited inside `cm-vaultd` to `5` attempts per `15 min`, persisted counter in `vault_meta` before attempt evaluation).
   - **Server `cm-host` Nodes:** No human TTY sits on a K8s pod; server-side `cm-vaultd` (when signing node/issuer assertions) unwraps via a `0400` projected K8s Secret / KMS slot (`vap-cm-workload-isolation`, `cm-host` §5.3), while user/owner mandate approvals still require the owner's remote WebAuthn Passkey (`passkey-fresh`) + Passphrase for `L3`.

2. **Chained Encryption under the Owner's Initial Signature (`OWNER-ANSWERS.md` Q3):**
   - **Step A — Owner Initial Signature (`OwnerRootAnchorV1`):** At `cm-vault init`, after native OS authentication + passphrase setup, `cm-vaultd` generates `VRK` (`32 B`) and `OVSK` (`Ed25519`), signs `OwnerRootAnchorV1 { kind: 'cm-vault-owner-root/v1', vaultId, nodeId, trustDomain, ovskPublicKeyPem, createdAt }`, and seals `OVSK` under `HKDF-SHA256(VRK, vaultId, 'cm-vault/ovsk/v1', 32)`.
   - **Step B — Master Agent Validation (`depth = 1`, `mode = 'master'`):** The owner validates a Master Agent (`masterInstance`, e.g., the workstation's root `h2a` conductor) through the native OS prompt. `cm-vaultd` generates `MasterSigningKey` (`Ed25519`, `kid_master`) and a 256-bit `MasterChainKey` (`MCK`), constructs `DelegationLinkV1 { version: 1, vaultId, vaultEpoch, linkId, mode: 'master', depth: 1, parentInstance: 'owner', parentKid: ovskKid, childInstance: masterInstance, childKid: kid_master, childPublicKeyPem, issuedAt }`, signs `JCS(DelegationLinkV1)` with **`OVSK`**, and wraps `(MCK, MasterSigningKey)` under `HKDF-SHA256(VRK, linkDigest, 'cm-vault/master-wrap/v1', 32)` with `AAD = JCS(DelegationLinkV1)`.
   - **Step C — Worker Agent Chained Validation (`depth = 2`, `mode = 'chained'`):** An active Master Agent holding its valid single-holder lease (§1.4) requests key creation/unlock for a worker agent `workerInstance`. `cm-vaultd` verifies `OVSK` → `Master` link validity, constructs `DelegationLinkV1 { ..., mode: 'chained', depth: 2, parentLinkDigest: masterLinkDigest, parentInstance: masterInstance, parentKid: kid_master, childInstance: workerInstance, childKid: kid_worker, childPublicKeyPem, issuedAt }`, signs it with **`MasterSigningKey`**, and wraps `WorkerSigningKey` under **`HKDF-SHA256(MCK, masterLinkDigest, 'cm-vault/worker-wrap/v1:' + workerInstance, 32)`**!
     - *Cryptographic enforcement:* Without an unrevoked `Master` link and intact `MCK`, no `WorkerSigningKey` in its chain can be unwrapped; revoking `kid_master` / `MCK` instantaneously severs every chained worker key in `O(1)` without touching sibling direct-exception keys. Delegation depth is hard-capped at `depth <= 2` (`CHILD_CHAIN_DEPTH_EXCEEDED` for `depth > 2`).
   - **Step D — Direct Owner Exception (`depth = 1`, `mode = 'owner-exception'`):** When an agent must operate independently of the Master Agent, the owner approves via an interactive native OS password prompt; `cm-vaultd` signs `DelegationLinkV1 { mode: 'owner-exception', depth: 1, parentInstance: 'owner', ... }` with `OVSK` and wraps that agent's `Ed25519` key directly under `HKDF-SHA256(VRK, linkDigest, 'cm-vault/exception-wrap/v1', 32)`.

### 1.3 Residual Same-UID Threat & Out-of-Process `cm-vaultd` Closure

> [!IMPORTANT]
> **Plain statement of the same-UID residual threat (Addendum 1):**
> All agents today (`claude`, `codex`, `agy`, `h2a` workers) execute under the **same OS user account** (`uid 1000` on Linux; the user's interactive logon SID on Windows). The owner explicitly chose chained identity encryption **instead of** creating one OS user account per agent, and **this specification does NOT introduce per-agent OS accounts**.
> However, encryption on disk alone leaves a fatal gap once a key is unlocked: if an agent process decrypts a private key in its own memory — or if a vault process runs with default same-UID process permissions — **any co-resident compromised or rogue process under the same OS UID can read the unlocked key bytes directly from process memory** via `ptrace(PTRACE_ATTACH / PTRACE_PEEKDATA)`, `/proc/<pid>/mem`, `process_vm_readv(2)`, core dumps, `/proc/<pid>/environ`, `LD_PRELOAD` / `NODE_OPTIONS` injection on Linux, or `OpenProcess(PROCESS_VM_READ)` / `ReadProcessMemory` / `MiniDumpWriteDump` on Windows, and can connect to a `0600` local socket pretending to be another agent.

**Mandatory four-layer closure (preserving a single OS account):**

1. **Separate Vault Process (`cm-vaultd`) + Non-Exportable IPC Port:**
   - Private keys, `VRK`, `MCK`, and raw seat refresh tokens exist **only** inside a standalone daemon process `cm-vaultd`.
   - `@sentropic/cluster-mesh/vault` inside `h2a` or any agent is a pure IPC stub (`Unix` stream socket `$XDG_RUNTIME_DIR/sentropic/cm-vaultd.sock`, mode `0600`, directory `0700`; Windows Named Pipe `\\.\pipe\sentropic-cm-vaultd-<UserSID>` with Owner-only DACL). No API method on `cm-vaultd` ever serializes a private key, `VRK`, `MCK`, or OAuth `refreshToken` onto the IPC wire.
2. **Kernel Memory Read Denial (`non-dumpable` + `ptrace` block + locked pages):**
   - **Linux:** Immediately at `cm-vaultd` entry — **before** opening `vault.sqlite` or requesting `OS_KEK` — a tiny native C/N-API bootstrap (`cm_vault_hardening.node` / native launcher) executes:
     1. `prctl(PR_SET_DUMPABLE, 0, 0, 0, 0)`: in the Linux kernel (`kernel/ptrace.c` `ptrace_may_access` & `fs/proc/base.c`), setting `dumpable = 0` switches `/proc/<pid>/{mem,maps,fd,environ,auxv}` ownership to `root:root` and **unconditionally denies `ptrace`, `/proc/<pid>/mem`, and `process_vm_readv`/`process_vm_writev` to EVERY same-UID process** (even when `kernel.yama.ptrace_scope == 0`, and even to a parent process when `ptrace_scope == 1`), unless the caller holds `CAP_SYS_PTRACE` (root)!
     2. `setrlimit(RLIMIT_CORE, { rlim_cur: 0, rlim_max: 0 })`: disables core-dump file emission on crash.
     3. Secret slabs (`VRK`, `MCK`, active unwrapped `Ed25519` 32-byte seeds) are allocated in `memfd_secret(FD_CLOEXEC)` pages (Linux ≥ 5.14, unmapped from kernel direct map and non-swappable) with fallback to `mmap(MAP_PRIVATE | MAP_ANONYMOUS)` + `mlock()` + `madvise(MADV_DONTDUMP)`.
     4. `h2a doctor` additionally checks `sysctl kernel.yama.ptrace_scope >= 1` as defense-in-depth.
   - **Windows:** `Ed25519` / unwrapping keys use CNG `MS_PLATFORM_CRYPTO_PROVIDER` (TPM 2.0) or `MS_KEY_STORAGE_PROVIDER` (`KeyIso` inside `NT AUTHORITY\SYSTEM` `lsass.exe`, unreachable by user-SID `OpenProcess(PROCESS_VM_READ)`), and `cm-vaultd` applies `SetKernelObjectSecurity` on its own process handle with a DACL denying `PROCESS_VM_READ | PROCESS_VM_WRITE | PROCESS_DUP_HANDLE | PROCESS_CREATE_THREAD | PROCESS_SUSPEND_RESUME` to medium-integrity user tokens, plus `CryptProtectMemory(..., CRYPTPROTECTMEMORY_SAME_PROCESS)` + `VirtualLock` on seat buffers.
   - **macOS:** Hardened Runtime binary signed **without** `com.apple.security.get-task-allow` (macOS SIP denies `task_for_pid` to all same-UID processes) + `ptrace(PT_DENY_ATTACH, 0, 0, 0)` + `mlock()`.
3. **Startup & Binary-Integrity Protection (closing `LD_PRELOAD` / `NODE_OPTIONS` / binary-overwrite vectors):**
   - If `cm-vaultd` lived in a user-writable `~/.local/bin` or inherited an agent shell's `NODE_OPTIONS` / `LD_PRELOAD`, a rogue same-UID agent could backdoor `cm-vaultd` at launch. Therefore:
     - `cm-vaultd` is launched via a clean supervisor (`systemd --user` unit or Polkit/OS-registered helper) from a **root/admin-owned immutable path** (`/usr/libexec/sentropic/cm-vaultd`, `0755` `root:root` on Linux; `%ProgramFiles%\Sentropic\cm-vaultd.exe` on Windows; `/Library/Application Support/Sentropic/cm-vaultd` on macOS) with an **empty environment allowlist** (`HOME`, `XDG_RUNTIME_DIR`, `XDG_DATA_HOME`, `DBUS_SESSION_BUS_ADDRESS` only — `LD_*`, `NODE_OPTIONS`, `ELECTRON_RUN_AS_NODE`, `DYLD_*` unconditionally stripped, and Node started with `--disallow-code-generation-from-strings` / frozen intrinsics).
   - **Explicit host-privilege boundary (`SG-6`):** `PR_SET_DUMPABLE = 0` stops every unprivileged same-UID process, but `root` (`CAP_SYS_PTRACE`) can read any process. If `uid 1000` has **passwordless** `NOPASSWD` `sudo` or unmediated `docker.sock` membership (`DESIGN-r2.md` Fact U1), an agent can become `root` and defeat any user-space boundary. Host setup MUST keep `sudo` password-gated (never `NOPASSWD` for agent shells) and gate raw `docker.sock` if untrusted agents run on the host (`SG-6`).

### 1.4 Single-Holder Identity Lease, Takeover on Copy & Untrusted Refusal

```mermaid
stateDiagram-v2
  [*] --> Unbound: Identity attested in vault
  Unbound --> HeldByA: acquireIdentityLease(id, bootstrapTokenA) via SO_PEERCRED (pidA, startTimeA) -> epoch = E+1
  HeldByA --> HeldByA: sign() from (pidA, startTimeA, connA) when epoch == E+1
  HeldByA --> HeldByA: Untrusted pidX attempts acquire(id) -> UNTRUSTED_HOLDER_REFUSED / HOLDER_BUSY
  HeldByA --> HeldByA: pidA attempts acquire(secondId) -> IDENTITY_ALREADY_BOUND_TO_HOLDER
  HeldByA --> HeldByB: Authorized copy pidB presents Master/Owner takeoverProof -> epoch = E+2, fence connA
  HeldByB --> HeldByB: Stale sign() from pidA (epoch E+1) -> HOLDER_SUPERSEDED
  HeldByB --> Unbound: Socket EOF, process exit, or releaseIdentityLease()
```

Because every same-UID process can `connect()` to `$XDG_RUNTIME_DIR/sentropic/cm-vaultd.sock`, `cm-vaultd` enforces **cryptographic + kernel-verified caller binding** on top of `CanonicalInstanceOwnershipV1` (`packages/cluster-mesh/src/storage/instance-ownership.ts:63-131`):

1. **Kernel Peer Identity (`PeerProcessIdentity`):** On every IPC connection `connId`, `cm-vaultd` reads kernel-verified peer credentials (`getsockopt(SO_PEERCRED)` `pid`/`uid` + `/proc/<pid>/stat` field 22 `starttime` ticks on Linux to prevent PID-wrap spoofing; `GetNamedPipeClientProcessId` + `GetProcessTimes` `CreationTime` on Windows; `LOCAL_PEERPID` + `proc_pidinfo` `pbi_start_tvsec` on macOS). Any `uid !== vaultOwnerUid` disconnects immediately.
2. **Spawn Bootstrap Token (`leaseBootstrapToken`):** When the Master Agent (or `h2a` launcher) spawns an agent for `instance`, it calls `cm-vaultd.mintSpawnTicket({ instance, parentLeaseToken, ttlMs: 15_000 })`, receiving a single-use 256-bit `leaseBootstrapToken` passed to the child via an **inherited anonymous pipe FD (`H2A_VAULT_BOOTSTRAP_FD=3`)** — **never** on `argv` or `process.env` (`/proc/<pid>/cmdline` and `/proc/<pid>/environ` are readable before `PR_SET_DUMPABLE=0`). The child reads the 32 bytes once, zeroes its buffer, closes FD 3, and calls `acquireIdentityLease`.
3. **Three Invariants (`OWNER-ANSWERS.md` Q3):**
   - **Invariant 1 — One Agent = At Most One Identity:** `cm-vaultd` indexes live leases by `(pid, processStartTime)`. If `(pid, processStartTime)` already holds an active lease for `instance_1` and requests `instance_2` without first calling `releaseIdentityLease(instance_1)` (which permanently invalidates its `instance_1` handle), `cm-vaultd` refuses fail-closed with **`IDENTITY_ALREADY_BOUND_TO_HOLDER`**.
   - **Invariant 2 — One Identity = At Most One Live Holder:** `cm-vaultd` tracks `(instance) -> { holderEpoch: u64, pid, processStartTime, connId, leaseTokenHash }`. While `connId` is open (and `kill(pid, 0)` + `starttime` match), `instance` has exactly one live holder.
   - **Invariant 3 — Takeover on Authorized Copy vs Refusal of Untrusted Attempt:**
     - **Authorized copy (`mode: 'takeover'`):** When a copied/resumed session legitimately becomes the agent, it presents a **signed `IdentityTakeoverProofV1`** (`{ kind: 'cm-vault-takeover/v1', vaultId, instance, targetPid, targetStartTime, previousEpoch, nonce }`) signed either by the **Master Agent** (over its live Master lease), by the **Owner** (via native OS prompt), or by a single-use **handoff ticket** minted by the outgoing holder itself before fork/exec. `cm-vaultd` atomically advances `holderEpoch = nextU64(holderEpoch)`, binds `(pid_new, startTime_new, conn_new)`, closes/fences `conn_old` (any later call on `conn_old` fails with **`HOLDER_SUPERSEDED`**), and appends `vault.lease.takeover` to the vault audit table.
     - **Untrusted attempt:** Any process connecting without a valid single-use `leaseBootstrapToken` or valid `IdentityTakeoverProofV1` is rejected immediately with **`UNTRUSTED_HOLDER_REFUSED`** (or **`HOLDER_BUSY`** if replaying a spent bootstrap token), mutating zero lease state and rate-sampling failed attempts.

### 1.5 Vault Contents: Mandate Keys & Enrolled Seats

| Vault Table | Key / Primary Index | Sealed Payload (`AES-256-GCM`) & Plain Metadata | Authority & Lifecycle Rules |
|---|---|---|---|
| `vault_keys` | `(trust_domain, instance, kid)` | Sealed: `32-byte Ed25519 seed`. Metadata: `keyKind` (`'owner-root' \| 'mandate-instance' \| 'wet-node' \| 'wet-instance'`), `spiffeId`, `publicKeyPem`, `fingerprint` (16-hex for `h2a` `live.ts:179` + 19-char RFC 4648 base-32 `XXXX-XXXX-XXXX-XXXX` for `WET-2.2` Clause 24), `chainMode` (`'master' \| 'chained' \| 'owner-exception' \| 'node'`), `parentLinkDigest`, `status` (`'active' \| 'revoked' \| 'superseded_by_transfer' \| 'quarantined_unregistered'`), `createdAt`, `revokedAt?`. | `kid` = `sha256:<first 5 hex>` (`h2a` `nhi` compat) or `WET-2.2` `keyId = fingerprint`. Private seed never leaves `cm-vaultd`. |
| `vault_delegation_links` | `link_id` (`sha256:<hex>`) | `DelegationLinkV1` + parent Ed25519 signature + wrapped `MCK` (for `mode = 'master'`). | Verified from `OVSK` down to leaf on every key unlock. |
| `vault_node_seats` (`WET-2.2` §6) | `(mesh_id, tenant_id, enrolment_ref)` | Metadata + Sealed link state: `endpoint`, `userId`, `nodeId`, `keyId` (-> `vault_keys`), `usages[]`, `workspaceScope`, `approvedAt`, `hardExpiresAt`, `refreshExpiresAt`, `status` (`'live' \| 'step-up-required' \| 'refresh-expired' \| 'hard-expired' \| 'revoked'`), `boundInstances[]` (`{ instanceId, kid, status }`). | Replaces `h2a` plaintext `0600` node keyring (`SPEC_EVOL_REMOTE_FASTLANE.md:270,279`). Enforces exclusive trunk-holder lease per `enrolmentRef` inside `cm-vaultd` (`WET-2.2` Clause 17). |
| `vault_llm_seats` (`@sentropic/llm-mesh`) | `seat_ref` | Validated `SeatBundleV1` (`identity`, `provenance`, `authority`, `credentialClass`, `lifecycle: { epoch, generation, operationId, ... }`, `meshUse`) + AEAD-sealed `PreparedCredential` (`accessToken`, `refreshToken?`, `museDeviceAccessToken?`). | Replaces `~/.sentropic/llm-mesh-keyring/.key` (`encrypted-file-keyring.ts:345`). Implements `VaultKeyringAdapter`; non-custodian projections strip all refresh fields (`seat-bundle.ts:301-335`). |
| `vault_connector_secrets` | `custody_ref` | Sealed `ConnectorCapabilityV1` (`connector-custody.ts:50-53`). | Local workstation personal connector custody under `VRK`. |

### 1.6 Build Lots for Part 1 (Mapped to Step 3: `L3a`, `L3b`)

- **Lot `L3a` — Vault Container, Chained Encryption, Native OS Unlock & `cm-vaultd` Isolation (`18–26 h`, `sentropic`):**
  - **Files:** `packages/cluster-mesh/src/vault/{contracts.ts,format.ts,crypto-chain.ts,lease-registry.ts,daemon.ts,ipc-client.ts,os-unlock-linux.ts,os-unlock-windows.ts,os-unlock-macos.ts,index.ts}`, native helper `packages/cluster-mesh/native/cm-vault-hardening.c` (or prebuilt N-API / launcher), `packages/cluster-mesh/package.json` (`./vault` export + minor version bump), `packages/cluster-mesh/tests/vault/{crypto-chain.spec.ts,daemon-isolation.spec.ts,single-holder-lease.spec.ts}`.
  - **Public API:** `openVaultClient`, `startVaultDaemon`, `VaultAdminPort` (`initVault`, `unlockVault`, `lockVault`, `validateMasterAgent`, `validateExceptionAgent`, `mintSpawnTicket`).
  - **Behavioural RED Tests:**
    1. *Chained revocation:* revoking `kid_master` / `MCK` causes `sign()` on all `depth = 2` worker keys under that master to fail `KEY_REVOKED`, while a `depth = 1` `owner-exception` key continues signing.
    2. *AAD tamper:* swapping encrypted key blobs between two `instance` rows in `vault.sqlite` fails GCM authentication (`VAULT_CORRUPT_OR_TAMPERED`).
    3. *Same-UID memory read blocked (Linux):* a co-resident same-UID child/sibling test process attempting `fs.open('/proc/<cm-vaultd-pid>/mem', 'r')` and `ptrace(PTRACE_ATTACH)` receives `EACCES` / `EPERM` because `PR_SET_DUMPABLE === 0`.
    4. *Single-holder & copy takeover:* (a) holder A bound to `id1` requesting `id2` fails `IDENTITY_ALREADY_BOUND_TO_HOLDER`; (b) untrusted process C requesting `id1` fails `UNTRUSTED_HOLDER_REFUSED`; (c) process B presenting Master-signed `IdentityTakeoverProofV1` acquires `id1` at `epoch = 2`, and A's next `sign()` fails `HOLDER_SUPERSEDED`.
- **Lot `L3b` — `VaultSigningPort` & Enrolled Seats (`WET-2.2` + `SeatBundleV1`) in Vault (`12–18 h`, `sentropic`):**
  - **Files:** `packages/cluster-mesh/src/vault/{signing-port.ts,node-seats.ts,llm-seats.ts,keyring-adapter.ts}`, `packages/cluster-mesh/src/nhi.ts` (add `keyRef` path), `packages/cluster-mesh/tests/vault/{signing-port.spec.ts,enrolled-seats.spec.ts}`.
  - **Public API:** `VaultSigningPort` (§2.1), `VaultNodeSeatPort`, `VaultLlmSeatPort`, `createVaultKeyringAdapter` (implementing `@sentropic/llm-mesh` `KeyringAdapter`).
  - **Behavioural RED Tests:**
    1. *Non-exportability:* scanning every IPC response frame over a full keygen + `h2a` sign + `WET-2.2` handshake sign + `SeatBundleV1` projection cycle asserts zero occurrence of the 32-byte Ed25519 private seed or OAuth `refreshToken`.
    2. *`WET-2.2` & `SeatBundleV1` custody:* `proven-custody` revocation on a `keyId` marks every `vault_node_seats` row sharing that `keyId` `revoked` and refuses further signing on `keyId` while leaving sibling `keyId`s operational; `SeatBundleV1` `consumer` projection rejects any nested refresh field (`refresh-material-present`).

---

## 2. CustodySigningPort Contract (`h2a` Consumer Specification — Addendum 2)

This section is the authoritative cross-repository contract from which `h2a` authors its consumer cutover.

### 2.1 Key Reference Grammar & TypeScript Interfaces

1. **Preservation of OQ5 `CustodySigningPort` (`packages/cluster-mesh/src/runtime/custody-types.ts:128-130`) & Key-Referenced Extension:**
   `CustodySigningPort { signCanonical(payload: Uint8Array): Promise<string> }` (`base64url` over a pre-bound single key) remains **unchanged** so OQ5 `BoundedLocalCustodySource` breaks nothing. `@sentropic/cluster-mesh/vault` exports `VaultSigningPort` (aliased as `MandateCustodySigningPort`), plus `bindCustodySigningPort(vault, { instance, keyRef, purpose, encoding }): CustodySigningPort` so single-key callers consume the exact `CustodySigningPort` interface seamlessly.

2. **Canonical `CustodyKeyRef` Grammar (replaces `privateKeyPem` everywhere):**
   - Explicit URI form: `cm-key://<vaultId>/<namespace>/<subjectSegment>/<kid>`
     - Mandate / `h2a` instance key: `cm-key://vault:7f3a.../h2a/claude.my-repo.a1b2c3d4e5f6/sha256:34d56`
     - `WET-2.2` node key: `cm-key://vault:7f3a.../wet-node/node:9b1c.../ABCD-EFGH-IJKL-MNOP`
   - Default-active shorthand for `h2a` MCP tools: when `keyRef` is **omitted** (`undefined`), `VaultSigningPort.sign({ instance, ... })` resolves the single active default signing key bound to `instance` under the caller's live `holderLease`.

3. **Wire-Signature Compatibility Rule (`H2ASignature` closed 3-key invariant):**
   `packages/cluster-mesh/src/runtime/h2a-mandate-verifier.ts:95` and `packages/mcp-platform/src/memory/context-validation.ts:55` enforce `closed(sig, ['by', 'alg', 'value'])` with **standard RFC 4648 §4 `base64`** (`signature.ts:18`), whereas OQ5 / `WET-2.2` refresh/handshake signatures use **`base64url`**. `VaultSigningPort` therefore returns `{ signature: { by, alg: 'ed25519', value }, kid, keyRef, publicKeyPem, fingerprint }` so `signature` drops straight into `H2AEnvelope.signatures[]` with **zero extra keys** while callers still receive `kid` and `keyRef` out-of-band.

```ts
// Subpath export: @sentropic/cluster-mesh/vault
export type CustodyKeyRefString = `cm-key://vault:${string}/${'h2a' | 'wet-node' | 'wet-instance'}/${string}/${string}`;

export type VaultErrorCode =
  | 'VAULT_UNAVAILABLE'                  // cm-vaultd socket unreachable / daemon down (fail-closed)
  | 'VAULT_LOCKED'                       // Native OS unlock required before signing
  | 'VAULT_FROZEN_FOR_TRANSFER'          // Source vault frozen or tombstoned by transfer (§4.3)
  | 'VAULT_CORRUPT_OR_TAMPERED'          // GCM tag / header / chain signature failure
  | 'KEY_NOT_FOUND'                      // Unknown instance or keyRef
  | 'KEY_REVOKED'                        // Target key or ancestor Master link is revoked/superseded
  | 'HOLDER_LEASE_REQUIRED'              // Caller holds no active identity lease for instance
  | 'HOLDER_BUSY'                        // Another live process holds instance without takeover proof
  | 'HOLDER_SUPERSEDED'                  // Caller's lease epoch was superseded by authorized takeover
  | 'UNTRUSTED_HOLDER_REFUSED'           // Invalid bootstrap ticket or invalid takeover signature
  | 'IDENTITY_ALREADY_BOUND_TO_HOLDER'   // Caller PID+startTime already holds a different identity
  | 'CHILD_CHAIN_DEPTH_EXCEEDED'         // Delegation chain depth > 2
  | 'STEP_UP_REQUIRED'                   // Act classified L2 sensitive by h2a role policy
  | 'CRITICAL_PASSPHRASE_REQUIRED'       // Act classified L3 critical; owner passphrase missing/wrong
  | 'LEGACY_PRIVATE_KEY_PEM_FORBIDDEN'   // Caller supplied raw privateKeyPem after migration
  | 'INVALID_PAYLOAD';                   // Empty, oversized (> 1 MiB), or malformed payload

export class VaultCustodyError extends Error {
  readonly code: VaultErrorCode;
  readonly retryable: boolean;
}

export interface VaultPublicKeyDescriptor {
  readonly keyRef: CustodyKeyRefString;
  readonly instance: string;
  readonly spiffeId: string;
  readonly kid: string;                  // e.g. "sha256:34d56" or WET-2.2 19-char base32 fingerprint
  readonly publicKeyPem: string;         // SPKI PEM (-----BEGIN PUBLIC KEY-----)
  readonly fingerprintHex16: string;     // Matches h2a live.ts publicKeyFingerprint()
  readonly fingerprintBase32: string;    // Matches WET-2.2 Clause 24 XXXX-XXXX-XXXX-XXXX
  readonly status: 'active' | 'revoked' | 'superseded_by_transfer';
  readonly createdAt: string;
}

export interface VaultH2ASignInput {
  readonly instance: string;
  readonly keyRef?: CustodyKeyRefString; // Optional: defaults to active key of `instance`
  readonly canonicalBytes: Uint8Array;   // UTF-8 canonical JCS bytes built by h2a (L1)
  readonly purpose:
    | 'h2a-envelope'
    | 'h2a-artifact-signature'
    | 'h2a-comprehension-attestation'
    | 'h2a-nhi-attestation'
    | 'h2a-identity-reclaim'
    | 'h2a-enrollment-proof'
    | 'wet-handshake'
    | 'wet-refresh'
    | 'wet-instance-bind';
  readonly encoding?: 'base64' | 'base64url'; // Default 'base64' for h2a-*, 'base64url' for wet-*
  readonly escalationProof?: {
    readonly stepUpProofJti?: string;
    readonly passphraseTicket?: string;
  };
}

export interface VaultH2ASignResult {
  readonly signature: {
    readonly by: string;                 // === input.instance
    readonly alg: 'ed25519';
    readonly value: string;              // Standard base64 (or base64url when requested)
  };
  readonly kid: string;
  readonly keyRef: CustodyKeyRefString;
  readonly publicKeyPem: string;
}

export interface VaultSigningPort {
  ensureInstanceKey(input: {
    readonly instance: string;
    readonly adoptFromInstance?: string; // Replaces live.ts copyFileSync legacy adoption
    readonly mode?: 'chained' | 'master' | 'owner-exception';
  }): Promise<VaultPublicKeyDescriptor>;

  acquireIdentityLease(input: {
    readonly instance: string;
    readonly bootstrapToken?: Uint8Array;
    readonly takeoverProof?: IdentityTakeoverProofV1;
  }): Promise<{ readonly instance: string; readonly holderEpoch: string; readonly key: VaultPublicKeyDescriptor }>;

  releaseIdentityLease(input: { readonly instance: string }): Promise<void>;

  sign(input: VaultH2ASignInput): Promise<VaultH2ASignResult>;

  listInstanceKeys(instance: string): Promise<readonly VaultPublicKeyDescriptor[]>;

  revokeInstanceKey(input: {
    readonly instance: string;
    readonly kid?: string;               // Omitted => revoke all active keys of instance (offboard)
    readonly reason: string;
  }): Promise<readonly VaultPublicKeyDescriptor[]>;
}

export type MandateCustodySigningPort = VaultSigningPort;

export declare function bindCustodySigningPort(
  vault: VaultSigningPort,
  binding: {
    readonly instance: string;
    readonly keyRef?: CustodyKeyRefString;
    readonly purpose: VaultH2ASignInput['purpose'];
    readonly encoding?: 'base64' | 'base64url';
  },
): import('../runtime/custody-types.js').CustodySigningPort;
```

### 2.2 Replacement of `privateKeyPem` Across `h2a`'s 3 MCP Tools & Runtime

1. **Exact MCP Tool Schema Changes (`h2a:packages/h2a/src/runtime/mcp/tools.ts` & `handlers.ts`):**

   | MCP Tool (`tools.ts` / `handlers.ts`) | Today (`@sentropic/h2a@0.91.0`) | Target Contract (with `@sentropic/cluster-mesh/vault`) |
   |---|---|---|
   | `h2a_sign` (`tools.ts:113-133`, `handlers.ts:440-493`) | `required: ["negotiationId", "instance", "artifact", "privateKeyPem"]` | `required: ["negotiationId", "instance", "artifact"]`, optional `keyRef?: string`. Passing `privateKeyPem` returns `{ error: "LEGACY_PRIVATE_KEY_PEM_FORBIDDEN: private keys live in cluster-mesh vault; omit privateKeyPem or pass keyRef" }`. |
   | `h2a_attest_comprehension` (`tools.ts:151-176`, `handlers.ts:532-620`) | `required: ["instance", "privateKeyPem"]` | `required: ["instance"]`, optional `keyRef?: string`. Passing `privateKeyPem` fails `LEGACY_PRIVATE_KEY_PEM_FORBIDDEN`. |
   | `h2a_nhi_attest` (`tools.ts:368-385`, `handlers.ts:929-980`) | `required: ["instance", "privateKeyPem"]` | `required: ["instance"]`, optional `keyRef?: string`. Passing `privateKeyPem` fails `LEGACY_PRIVATE_KEY_PEM_FORBIDDEN`. |

   *Security gain:* No agent LLM prompt, tool call log, or JSON-RPC transcript ever carries a PKCS#8 private key again.

2. **Remaining `h2a` & `cluster-mesh` Call Sites Replaced in Lockstep:**
   - `h2a:packages/h2a/src/signature.ts` & `envelope.ts`: add async `signCanonicalViaVault(value, { by, keyRef, vault, purpose })` and `signEnvelopeViaVault(envelope, { by, keyRef, vault })`; deprecate and remove internal callers of raw-PEM `signCanonical` outside unit-test vector builders.
   - `h2a:packages/h2a/src/runtime/identity/live.ts`: `resolveLiveIdentity` becomes async (`resolveLiveIdentityWithVault`), replacing `ensureKeypair` (`writeFileSync` `.key.pem`, `:209-236`) and `provesLocalKey` (`:238-251`) with `vault.ensureInstanceKey` + `vault.acquireIdentityLease`; `ResolvedLiveIdentity.privateKeyPath` is replaced by `keyRef: CustodyKeyRefString` (`publicKeyPem` stays exposed).
   - `h2a:packages/h2a/src/runtime/enrollment/ceremony.ts:535,916`, `mcp/stdio.ts:116,409`, `mirror/push-daemon.ts:348,519`, `remote/client.ts:15,37`, and `cli.ts` (`--private-key` replaced by optional `--key-ref`).
   - `sentropic:packages/cluster-mesh/src/nhi.ts:14,41`: `NhiLifecyclePort.attest` replaces `privateKey: string` (`--private-key`) with `keyRef?: CustodyKeyRefString` (`--key-ref`).

### 2.3 Error Handling & Offline Mode

- **Offline Workstation Signing (100% Local, Zero Network Dependency):**
  `cm-vaultd`, `vault.sqlite`, Polkit / Windows Hello / Keychain, and the workstation SQLite directory replica all run locally on the node. When a laptop has **zero internet or mesh connectivity**:
  1. Unlocking the vault via native OS authentication succeeds locally.
  2. `ensureInstanceKey`, `acquireIdentityLease`, and `sign` for `h2a` envelopes, negotiation journals, comprehension attestations, NHI posture attestations, and local mandates within cached `L0`/`L1` standing grants succeed in `< 2 ms` over the local IPC socket.
  3. Operations that intrinsically require live remote assurance — new `WET-2.2` site enrolment, online `L2` phone-passkey escalations, or online vault transfer commit (§4.3) — fail closed with `STEP_UP_REQUIRED` or `DIRECTORY_UNAVAILABLE` (`retryable: true`).
- **Deterministic Caller Error Handling:**
  - `VAULT_LOCKED` → `h2a` CLI / desktop triggers `vault.unlock()` (which opens the native OS Polkit / Windows Security / macOS Touch ID prompt, never asking the user to type a password into the agent chat); headless non-interactive MCP calls surface `VAULT_LOCKED` (`retryable: true`) with operator unlock instructions.
  - `VAULT_UNAVAILABLE` → fail closed immediately; **zero fallback** to generating or reading `.key.pem` files on disk (`MASTER.md`: no legacy fallback).

### 2.4 Consumer Migration Contract for `keys/*.pem` & `registry/keys.jsonl` (`h2a` Side)

1. **`keys/*.key.pem` & `keys/*.pub.pem`:** `h2a` adds `h2a vault migrate` invoking `VaultMigrationPort.importLegacyEstate({ h2aRoot, llmMeshKeyringDir })` (§3.2). After `MigrationReceiptV1` is written and all `.key.pem` files are zero-filled + unlinked, `live.ts` never creates `<root>/keys/` private PEM files again, and `h2a_doctor_no_plaintext_keys` enforces `count(*.key.pem) === 0`.
2. **`registry/keys.jsonl` & `registry/instances.jsonl` Keyring (`store.ts:414-477`):** `instances.jsonl` (`publicKeys[]`) and `keys.jsonl` (`added` / `revoked` public-key events) hold **only public SPKI PEMs** and remain valid local `h2a` journal-verification inputs while `h2a` syncs active/revoked public keys and roles into `@sentropic/cluster-mesh/directory` (§5.3). `h2a_nhi_export` reads active public keys from the directory/vault descriptor (`VaultSigningPort.listInstanceKeys`), and `h2a_nhi_offboard` calls `VaultSigningPort.revokeInstanceKey` + `TrustDirectoryWritePort.revoke` under §5.3 caller authorization (closing `SG-5`).

---

## 3. Import of Existing `h2a` `.pem` Files, Keyrings & Secure Deletion (`L3c`)

### 3.1 On-Disk Legacy Estate Inventory

1. **`h2a` instance keys (`live.ts:140-146`):** `<h2aRoot>/keys/<safeKeyName(instance)>.key.pem` (PKCS#8 Ed25519 private key) and `<safeKeyName(instance)>.pub.pem` (SPKI PEM public key), correlated with `<h2aRoot>/registry/instances.jsonl`, `<h2aRoot>/registry/keys.jsonl` (`added` / `revoked`, `store.ts:414-429`), `<h2aRoot>/registry/offboard.jsonl` (`store.ts:567-586`), and `identity-aliases` (`migration.ts`).
2. **`h2a` remote node keyring (`SPEC_EVOL_REMOTE_FASTLANE.md:270,279`):** mode-`0600` local node key files under `<h2aConfigDir>` indexed by `keyId` + local `(meshId, tenantId, enrolmentRef)` records.
3. **`@sentropic/llm-mesh` file keyring (`encrypted-file-keyring.ts:90-93, 345`):** `~/.sentropic/llm-mesh-keyring/*.json` + plaintext 32-byte `.key`.

### 3.2 Classification & Crash-Safe Import-Then-Wipe Protocol

`h2a vault migrate` (calling `VaultMigrationPort.importLegacyEstate` in `@sentropic/cluster-mesh/vault`) executes idempotently under **both** `<h2aRoot>/registry/.lock` (`store.ts:385`) and `cm-vaultd`'s exclusive transaction lock:

1. **Owner Authorization:** Requires an unlocked vault (`OVSK` + active `Master` link) confirmed via one interactive Native OS password prompt.
2. **Three-Way Classification of Every `<name>.key.pem`:**
   - **Active registered key** (`publicKeyPem` is in `store.listInstanceKeys(instance)` and `instance` is not in `offboard.jsonl`): imported into `vault_keys` as `status: 'active'`, wrapped under a chained `DelegationLinkV1` from `Master` (or `mode: 'master'` for the designated conductor instance).
   - **Revoked or offboarded key** (`publicKeyPem` appears as `revoked` in `keys.jsonl` or `instance` is in `offboard.jsonl`): **not** imported into `vault_keys` private material; recorded as public-only `status: 'revoked'` in the local directory replica so historical refusals hold, and queued for secure wipe.
   - **Orphan `.key.pem` (no matching `instances.jsonl` record):** imported into `vault_keys` with `status: 'quarantined_unregistered'` (`sign()` unconditionally refuses `KEY_REVOKED` until owner explicitly adopts or purges), ensuring **100% of plaintext `.key.pem` files can be deleted from `<h2aRoot>/keys/` without risking unrecoverable loss of an unindexed key**.
3. **Batch Cryptographic Verification (`<= 2 s` for `30,000` keys):**
   Inside one SQLite transaction, for every imported key `cm-vaultd` parses the PKCS#8 seed, derives SPKI `publicKeyPem`, asserts byte-equality with `<name>.pub.pem` (when present), signs a deterministic challenge `"cm-vault-import-check/v1:" + instance + ":" + kid`, verifies with `node:crypto` `verify()`, seals the 32-byte seed with `AES-256-GCM`, and zeroes all temporary buffers. Commits `vault.sqlite` (`PRAGMA synchronous = FULL` checkpoint).
4. **LLM-Mesh Keyring Absorption:** Decrypts `~/.sentropic/llm-mesh-keyring/*.json` using `.key`, validates/wraps each credential into `vault_llm_seats` (`vault_connector_secrets`), verifies round-trip decryption inside `cm-vaultd`, and queues `.key` + `*.json` for secure wipe.
5. **Durable Receipt Before Any File Deletion:** Writes signed `<h2aRoot>/registry/vault-migration-receipt.json` (`MigrationReceiptV1 { vaultId, migratedAt, activeImportedCount, skippedRevokedCount, quarantinedCount, llmSeatsImportedCount, manifestSha256, ovskSignature }`). If a crash occurs before step 6, re-running `migrate` skips already-imported `kid`s idempotently and resumes deletion.
6. **Secure Wipe & Post-Migration Guard:**
   - For each migrated `.key.pem` and `~/.sentropic/llm-mesh-keyring/.key`: open `O_RDWR`, verify `st_nlink === 1` and `S_ISREG`, overwrite exact byte length with `0x00`, call `fsync(fd)`, `close(fd)`, `unlink(path)`, and `fsync(parentDirFd)`. *(Stated physical caveat: on CoW filesystems such as btrfs/ZFS or NVMe wear-leveling translation layers, in-place overwrite clears VFS/page-cache visibility to same-UID processes immediately while physical flash blocks rely on host LUKS/BitLocker/FileVault full-disk encryption.)*
   - `<name>.pub.pem` files contain public SPKI material only and may remain read-only or be served from the directory; `<h2aRoot>/keys/*.key.pem` MUST reach count **`0`**.
   - `h2a doctor` (`doctor_no_plaintext_keys`) and `cm-vaultd` startup scan `<h2aRoot>/keys/*.key.pem` and `~/.sentropic/llm-mesh-keyring/.key`, failing health/CI checks if any plaintext private key file exists post-receipt.

### 3.3 Build Lot for Part 3 (`L3c`)

- **Lot `L3c` — Legacy `h2a` `.key.pem` & `llm-mesh` Keyring Import, Secure Wipe & `h2a` Consumer Cutover (`10–15 h` `sentropic` + `8–12 h` `h2a`):**
  - **Files (`sentropic`):** `packages/cluster-mesh/src/vault/{migration.ts,doctor-guard.ts}`, `packages/cluster-mesh/tests/vault/legacy-pem-migration.spec.ts`. *(Consumer PR in `h2a`: `live.ts`, `mcp/tools.ts`, `mcp/handlers.ts`, `signature.ts`, `envelope.ts`, `ceremony.ts`, `cli.ts`.)*
  - **Public API:** `VaultMigrationPort.importLegacyEstate`, `assertZeroPlaintextKeys`.
  - **Behavioural RED Tests:**
    1. *Mixed estate import + wipe:* fixture with `100` active `.key.pem` (plus a `5,000`-key batch benchmark `< 2 s`), `5` revoked in `keys.jsonl`, `3` offboarded in `offboard.jsonl`, `2` orphan `.key.pem`, and `3` `EncryptedFileKeyring` seats → imports `100` active (`sign` succeeds), refuses `sign` on the `8` revoked/offboarded and `2` quarantined keys, imports `3` seats, leaves **`0` `.key.pem` and `0` `.key` files on disk**, and writes a valid `MigrationReceiptV1`.
    2. *Crash-idempotency:* injecting an error after importing 50 keys and re-running completes cleanly with exact counts and zero duplicate `kid`s.
    3. *Post-cutover guard:* placing a stray `rogue.key.pem` in `<h2aRoot>/keys/` causes `assertZeroPlaintextKeys` to fail closed; calling `h2a_sign` with `privateKeyPem` fails `LEGACY_PRIVATE_KEY_PEM_FORBIDDEN`.

---

## 4. Vault Transfer Between Instances (`L3d`)

### 4.1 Threat Model

| # | Threat | Attack Scenario | Control Closing the Threat |
|---|---|---|---|
| **T1** | **Bundle theft in transit or at rest** | Attacker intercepts the transfer file/stream or steals it from disk/relay. | Outer HPKE-style seal to Target `T`'s ephemeral `X25519` key (`T_eph_sk` lives only in `T`'s non-dumpable `cm-vaultd` RAM, `10 min` TTL) **inner-wrapped** with `Argon2id(ownerPassphrase, freshSalt)` and AAD-bound to `{ transferId, sourceVaultId, targetNodeId }`. Stolen bundle is useless without **both** `T`'s live `cm-vaultd` RAM key **and** the owner passphrase. |
| **T2** | **Transfer bundle replay** | Attacker replays a captured bundle to `T` a second time or to a third host `U`. | `T_eph_pk` is destroyed after single use; `transferId` is consumed once in the Trust Directory (`directory_vault_transfers`) and bound to exact `targetVaultId` + `targetNodeId` + `sourceVaultEpoch`. |
| **T3** | **Duplicated vault / "live clone" split-brain** | Source `S` keeps signing after export (or `S` is restored from disk backup / VM snapshot), producing two simultaneous holders of one identity/seat. | **Strict Freeze-Before-Export + Directory Epoch Fence + Key Rotation (§4.3–§4.4):** `S` transitions to `FROZEN_EXPORTING` *before* encrypting a single export byte; `T` rotates signing `kid`s (`kid_old` revoked → `kid_new` attested) and commits `VaultTransferCommitV1` to the Trust Directory, permanently fencing `sourceVaultId` so even a pre-export VM snapshot of `S` fails verification everywhere (`KEY_REVOKED`). |
| **T4** | **Stolen unlocked phone OR compromised workstation** | Thief with phone tries to pull vault to rogue host, or malware on `S` tries to exfiltrate vault silently. | Ceremony requires **three independent proofs**: (1) Target-end Owner 2FA + Target native OS unlock, (2) Source-end Owner 2FA + Source native OS unlock, **and** (3) **Owner Passphrase (`phrase-secrete`)** (`OWNER-ANSWERS.md` Q4). |
| **T5** | **Enrolled seat split-brain (`WET-2.2` & `SeatBundleV1`)** | Both `S` and `T` refresh the same `WET-2.2` `enrolmentRef` or OAuth `SeatBundleV1`. | `WET-2.2` node keys rotate to `newKeyId` on `T` while `S`'s `enrolmentRef` is superseded (`revokedBy: 'vault-transfer'`); `SeatBundleV1` executes controlled epoch replacement `(epoch + 1, generation: 0, operationId: transferId)` (`seat-bundle.ts:355-357`), fencing `S`'s prior seat `epoch`. |

### 4.2 Dual-End Ceremony & No-Live-Clone State Machine

```mermaid
sequenceDiagram
  autonumber
  actor Owner as "Owner (2FA Passkey + Passphrase + Native OS)"
  participant S as "Source cm-vaultd (Instance S)"
  participant Dir as "Cluster-Mesh Trust Directory"
  participant T as "Target cm-vaultd (Instance T)"

  Owner->>T: 1. Initiate receive (Native OS unlock on T)
  T->>T: Mint transferId, 10m X25519 (T_eph_pk, T_eph_sk in non-dumpable RAM)
  Owner->>Dir: 2. Target-end 2FA step-up (purpose='vault-transfer-receive', transferId, T_eph_pk_fp)
  Dir-->>T: Signed TargetReceivePermitV1 (single-use target2faJti)
  T-->>S: TransferIntentPacketV1 (transferId, targetVaultId, targetNodeId, T_eph_pk, TargetReceivePermitV1)

  Owner->>S: 3. Display target fingerprint & manifest -> Native OS unlock + Owner Passphrase on S
  Owner->>Dir: 4. Source-end 2FA step-up (purpose='vault-transfer-send', transferId, sourceVaultId, manifestSha256)
  Dir-->>S: Signed SourceSendPermitV1 (single-use source2faJti)

  Note over S: 5. NO-LIVE-CLONE BARRIER — S atomically sets state=FROZEN_EXPORTING, terminates holderLeases, refuses sign() BEFORE sealing bundle
  S->>S: Seal EncryptedVaultTransferBundleV1 (inner Argon2id(passphrase), outer X25519-HKDF-AES256GCM(T_eph_pk))
  S-->>T: EncryptedVaultTransferBundleV1 (signed by S OVSK)

  Owner->>T: 6. Enter Owner Passphrase on T -> T unwraps outer (T_eph_sk) + inner (passphrase), zeroes T_eph_sk
  T->>T: Mint fresh target OVSK, Master & Agent Ed25519 keys (kid_new) + fresh WET-2.2 nodeKey; advance SeatBundleV1 to (epoch+1, gen=0, op=transferId)
  T->>Dir: 7. Atomic VaultTransferCommitV1 (revoke S kids & sourceVaultId; attest T kids; supersede seats)
  Dir-->>T: Signed TransferCommitReceiptV1 (directoryEpoch = D+1)
  T-->>S: TransferCommitReceiptV1
  S->>S: 8. Zeroize & delete all vault_keys/seats rows; persist TRANSFERRED_TOMBSTONED stub only
```

### 4.3 Source Invalidation Rules ("No Live Clone")

1. **Source IS invalidated — zero live clone permitted:** A vault represents single-custody cryptographic identities and seats. Cloning a live vault is structurally forbidden.
2. **Crash / Network-Drop Recovery Without Either Data Loss or Clone:**
   - At Step 5, `S` flips `vault_meta.state = 'FROZEN_EXPORTING'` (`fsync`ed) **before** emitting ciphertext, so `S` cannot sign while the bundle is in flight (`VAULT_FROZEN_FOR_TRANSFER`). `S` retains its sealed rows on disk *frozen* solely until `TransferCommitReceiptV1` arrives.
   - **Commit path (Step 7–8):** Once `Dir` commits `VaultTransferCommitV1`, `sourceVaultId` and every `kid_old` of `S` are irrevocably marked `superseded_by_transfer` (`KEY_REVOKED` to mandate verifiers) in `Dir` and pushed via `<= 1 s` revocation (§7). `S` then wipes all secret rows (`DELETE` + `VACUUM INTO` / page zeroing) leaving only the `TRANSFERRED_TOMBSTONED` header and audit receipt. Even if `S` never receives Step 8 (e.g., `S` hardware died or was wiped offline) or an attacker restores an old disk backup of `S`, `Dir` and every mesh resource already reject `S`'s keys!
   - **Abort path (`10 min` TTL expiry before Step 7):** `S` may revert from `FROZEN_EXPORTING` back to `ACTIVE` **if and only if** `Dir` atomically records `VaultTransferAbortV1(transferId)` (which permanently tombstones `transferId` so `T` can **never** commit that bundle later!). `S` and `T` can therefore **never** both be `ACTIVE` in any failure, partition, or crash interleaving.
   - **Air-gapped / Offline Workstation-to-Workstation Transfer:** When `Dir` is unreachable and the owner explicitly selects `--offline-cutover` (requiring Native OS unlock + Owner Passphrase on both `S` and `T`), `S` **irreversibly wipes its `VRK` and secret rows at Step 5 before writing the export file**, embedding `S`'s signed `OfflineHandoverCertificateV1` inside the bundle; `T` queues `VaultTransferCommitV1` in its outbox and replays it to `Dir` immediately upon first network attachment.

### 4.4 Revocation & Re-Attestation of Moved Keys and Seats

| Moved Asset Class | Action on Source (`S`) | Action on Target (`T`) & Directory | Why |
|---|---|---|---|
| **Agent / Mandate Keys** (`vault_keys` `h2a`) | Every `(spiffeId, kid_old)` marked `superseded_by_transfer` (`revocationEpoch = D+1`). Verifier (`h2a-mandate-verifier.ts:186`) refuses `kid_old` with `KEY_REVOKED`. | **`T` generates a fresh `Ed25519` key `kid_new` per moved `instance`** under `T`'s new `OVSK`→`Master` chain, and `VaultTransferCommitV1` atomically attests `(spiffeId, kid_new)` as `active` and re-binds standing `directory_role_grants` (`allowedNodeIds: [S] -> [T]`) under the ceremony's dual-end 2FA! | Preserves agent `instance` / `spiffeId` and role grants with **zero extra per-role 2FA**, while ensuring any SSD wear-leveling remnant of `kid_old` on `S` can never forge a signature as `T`. *(See `OQ-VAULT-5` for historical journal verification.)* |
| **`WET-2.2` Enrolled Node Seats** (`vault_node_seats`) | Source `enrolmentRef_S` revoked (`revokedBy: 'vault-transfer'`, `WET-2.2` Clause 18); `S` trunk link closed `<= 1 s`; `keyId_S` blacklisted against re-enrolment. | `T` mints fresh node key `keyId_T` and submits transfer re-attestation (`TargetReceivePermitV1` + `S` node-key handover sig + `keyId_T` PoP), issuing `enrolmentRef_T` seeded with `T`'s `clientMeta` from Target 2FA approval (`knownNetworks[]` carried over only if confirmed, `WET-2.2` Clause 26/27). *(Note `SG-2` fallback before `/enrolment/v1/transfer` lands.)* | Prevents `WET-2.2` Clause 27 `client.meta_change` false step-ups on OS/arch change and avoids `proven-custody` false alarms. |
| **LLM & Connector Seats** (`vault_llm_seats`, `SeatBundleV1`) | `S`'s local seat record wiped; `S`'s custodian lease fenced at `epoch`. | Sealed `PreparedCredential` moves inside the encrypted transfer bundle to `T`; `T` commits controlled replacement `(epoch: oldEpoch + 1, generation: 0, operationId: transferId)` (`seat-bundle.ts:355-357`) and refreshes OAuth token on first use (rotating provider `refresh_token` where supported). | Owner does not have to re-login to all 5 LLM CLIs (`agy`, `codex`, `vibe`, `muse`, `claude`), while `epoch + 1` fences stale copies (`stale-generation`, `seat-bundle.ts:368`). |

### 4.5 Transfer Audit

Every ceremony step appends JCS-serialized, hash-chained audit events to (a) `S`'s local `vault_audit`, (b) `T`'s local `vault_audit`, and (c) the mesh PostgreSQL `audit.append_event('cm.vault', ...)` anchored every `60 s` to WORM S3 Object-Lock `COMPLIANCE` (`cm-audit-anchor`, `cm-host` §6.2):
- Events: `vault.transfer.intent_opened`, `vault.transfer.target_2fa_verified`, `vault.transfer.source_2fa_verified`, `vault.transfer.source_frozen`, `vault.transfer.committed`, `vault.transfer.source_wiped`, `vault.transfer.aborted`.
- Recorded fields: `{ transferId, sourceVaultId, targetVaultId, sourceNodeId, targetNodeId, targetEphKeyFingerprint, source2faJti, target2faJti, passphraseVerified: true, supersededKids[], attestedKids[], movedEnrolmentRefs[], movedSeatRefs: [{ seatRef, newEpoch }], directoryEpoch }`. **Zero** key bytes, **zero** tokens, **zero** passphrase hashes, and **zero** raw IP / `asn` / `country` (`WET-2.2` Clause 27 privacy rule).

### 4.6 Build Lot for Part 2 / Transfer (`L3d`)

- **Lot `L3d` — Cross-Instance Vault Transfer Ceremony, Source Fencing & Seat Epoch Handover (`16–24 h`, `sentropic`, depends on `L2b + L3b`):**
  - **Files:** `packages/cluster-mesh/src/vault/{transfer-crypto.ts,transfer-ceremony.ts,transfer-types.ts}`, `packages/cluster-mesh/src/directory/transfer-commit.ts`, `packages/cluster-mesh/tests/vault/vault-transfer.spec.ts`.
  - **Public API:** `VaultTransferPort` (`openReceiveIntent`, `freezeAndExport`, `importAndCommit`, `confirmSourceWipe`, `abortFrozenExport`).
  - **Behavioural RED Tests:**
    1. *End-to-end transfer + no live clone:* `S` exports to `T` with both 2FA permits + passphrase → `S` immediately refuses `sign()` (`VAULT_FROZEN_FOR_TRANSFER`) *before* `T` imports; after `T` commits, `T` signs under `kid_new` (verified by `verifyH2AMandateCarrier`), `S` wipes secret rows, and restoring a pre-freeze byte copy of `S`'s `vault.sqlite` produces signatures on `kid_old` that `verifyH2AMandateCarrier` rejects with `KEY_REVOKED`.
    2. *Missing factor refusal:* missing Source 2FA, missing Target 2FA, or wrong Owner Passphrase refuses export/import fail-closed.
    3. *Bundle replay & wrong-target refusal:* replaying a committed `EncryptedVaultTransferBundleV1` to `T` or to a third vault `U` fails (`TRANSFER_ALREADY_CONSUMED` / GCM tag failure).
    4. *Crash before commit → safe abort:* if `T` crashes before commit, `S` stays frozen (cannot sign) until `Dir` records `VaultTransferAbortV1(transferId)`, after which `S` resumes and `T` can never commit the stale bundle.
    5. *Seat handover:* transferred `SeatBundleV1` advances `epoch -> epoch + 1, generation -> 0`; any attempt to re-import `epoch` fails `stale-generation`.

---

## 5. Persistent Trust Directory & Role Write API (`L2`)

### 5.1 Split of Responsibilities (`h2a` Framework vs `cluster-mesh` Directory)

- **`@sentropic/h2a` owns the Role Framework:** defines the canonical `H2ARole` union (`PRINCIPAL`, `EXECUTIF`, `CONDUCTOR`, `AGENTS`, `CONTROL`, `MANDATAIRE`), `H2A_AUTHORITY_MATRIX` (`authority.ts:27-80`), and the versioned **`H2ARolePolicyDefinitionV1`** schema (`rolePolicyId`, `version`, `h2aRole`, `channel?: 'mcp' | 'kvm' | 'browser' | 'cowork' | 'remote'`, `standingScopes[]`, `escalationScopes[]`, `sensitiveActs[]` [`L2`], `criticalActs[]` [`L3`]), authored and edited through `h2a` (including the swarm-like policy assistant per `OWNER-ANSWERS.md` Q2).
- **`@sentropic/cluster-mesh` owns the Persistent Trust Directory (`@sentropic/cluster-mesh/directory`):** stores public keys, `H2AAuthority` records, registered `H2ARolePolicyDefinitionV1` versions, and active `RoleGrantRecordV1` bindings in **PostgreSQL** (`cm_directory` schema on mesh servers, governed by `@sentropic/sentbase-cloudnative` 5+4 roles, `cm_lease` `FOR SHARE` fencing, and `EXECUTE`-only `audit.append_event`, `cm-host` §6.1–§6.4) and in **SQLite** (`directory.sqlite` local workstation replica), implementing `H2AMandateTrustRootPort` (`h2a-mandate-verifier.ts:45-50`).

### 5.2 Directory Schema & Role Duration / Escalation Policy Rules

1. **Four Authoritative Tables (identical logical columns across PostgreSQL & SQLite):**
   - `directory_trust_keys(trust_domain, spiffe_id, kid PRIMARY KEY, instance, public_key_pem, fingerprint_base32, status, revocation_epoch, node_id, vault_id, attested_by, attested_at, revoked_at, revocation_reason)` — `status IN ('active', 'revoked')` (`superseded_by_transfer` maps `status = 'revoked'`, `revocation_reason = 'vault-transfer'` so `H2AMandateTrustRootPort.keys()` stays 100% compatible with `h2a-mandate-verifier.ts:31,186`).
   - `directory_authorities(trust_domain, authority_id PRIMARY KEY, authority_kind, members_json, threshold, scope, revision, status, revocation_epoch, signed_envelope_jcs)` — enforces `authority_kind = 'instance' => json_array_length(members_json) = 1` (`ANSWER-mandate-contract` Q3).
   - `directory_role_policies(trust_domain, role_policy_id, version PRIMARY KEY, h2a_role, channel, standing_scopes_json, escalation_scopes_json, sensitive_acts_json, critical_acts_json, schema_digest, signed_envelope_jcs, registered_at, status)`.
   - `directory_role_grants(trust_domain, grant_id PRIMARY KEY, spiffe_id, instance, role_policy_id, role_policy_version, h2a_role, scope, audiences_json, allowed_node_ids_json, granted_at, stored_expires_at, status, revocation_epoch, approval_jti, signed_proof_jcs)`.

2. **Configurable Role Grant Lifetime (`OWNER-ANSWERS.md` Q1):**
   - `DirectoryInstancePolicyConfig` carries `roleGrantMaxDurationSeconds: number | null` (**default `null` = until revocation**; when configured to a fixed positive integer, validated bounds `[3600 .. 31_536_000]`).
   - Every grant lookup and mandate-issuance check evaluates:
     ```ts
     const effectiveGrantExpiresAtMs =
       policy.roleGrantMaxDurationSeconds === null
         ? (grant.storedExpiresAt ? Date.parse(grant.storedExpiresAt) : null)
         : Math.min(
             grant.storedExpiresAt ? Date.parse(grant.storedExpiresAt) : Number.POSITIVE_INFINITY,
             Date.parse(grant.grantedAt) + policy.roleGrantMaxDurationSeconds * 1_000,
           );
     ```
   - Exactly as in `WET-2.2` Clause 26, tightening `roleGrantMaxDurationSeconds` on a `cluster-mesh` instance takes effect **immediately** at read time without waiting for background row rewrites, and lengthening never revives an already-expired or revoked grant.

3. **Sensitive (`L2`) & Critical (`L3`) Act Enforcement (`OWNER-ANSWERS.md` Q2 & Q4):**
   - Resource brokers (`mcp-platform`, `kvm-broker`, `browser` broker, `cowork` broker) classify every tool invocation `(toolName, args)` against the directory's pinned `directory_role_policies` row — **never** trusting agent-declared classification:
     - **`L0`/`L1` (`standingScopes`, not in `sensitiveActs` or `criticalActs`):** permitted under an active role grant + valid signed mandate (plus open local station lock `lms.evidence/v1` where required by channel policy).
     - **`L2` (`sensitiveActs`):** requires a **single-use mandate/escalation** (`usageMode: 'single-use'`, §6) backed by a fresh request-bound Owner 2FA `jti` bound to `{ toolName, argsDigest: sha256(JCS(args)), nodeId }`.
     - **`L3` (`criticalActs`):** requires everything in `L2` **PLUS verified Owner Passphrase** (`passphraseVerified: true` in the signed step-up proof / local vault ticket).

### 5.3 Role & Key Write API — Who May Write What

Every directory write is submitted as a **canonical JCS signed command** to `TrustDirectoryWritePort`. Unauthenticated or ambient-context writes are structurally impossible:

| Write Operation | Required Signer & Cryptographic Proof | Additional Policy Guards |
|---|---|---|
| `attestMasterOrExceptionKey` (`directory_trust_keys`) | **Owner** (`passkey-fresh` single-use `jti` proof on mesh server; + `OVSK` signature from workstation vault). | Rejects previously revoked `publicKeyPem` (`PUBLIC_KEY_BLACKLISTED`, matching `WET-2.2` Clause 9). |
| `attestChainedAgentKey` (`directory_trust_keys`) | **Active Master Agent** (`kid_master` active in directory + valid `DelegationLinkV1` chain from `OVSK`). | Bound to Master's `nodeId` and `trustDomain`; `depth <= 2`. |
| `registerRolePolicy` (`directory_role_policies`, written by `h2a`) | Signed `H2AEnvelope<H2APolicy>` by **`PRINCIPAL` or `EXECUTIF`** (`H2A_AUTHORITY_MATRIX.POLICY`), verified against active directory keys. | **Anti-downgrade guard:** any new policy version that widens `standingScopes` or removes an entry from `sensitiveActs` or `criticalActs` relative to the previous version **additionally requires Owner 2FA co-signature** (`ESCALATION_POLICY_DOWNGRADE_FORBIDDEN` without it). |
| `grantRole` (`directory_role_grants`) | - For `PRINCIPAL`, `EXECUTIF`, `CONTROL`, or any role with non-empty `sensitiveActs`/`criticalActs` or remote-control channel (`kvm`, `browser`, `cowork`): **Owner 2FA (`passkey-fresh`, single-use `jti`) MANDATORY**.<br/>- For workspace-bounded `AGENTS` / `CONDUCTOR` / `MANDATAIRE` standing roles with empty `sensitiveActs`/`criticalActs`: **`PRINCIPAL` or `EXECUTIF`** (`DEC-021`) holding an active grant in `scope`. | **Subset ceiling:** an issuer cannot grant scopes/rights outside its own active effective scopes (`PRIVILEGE_ESCALATION_FORBIDDEN`). |
| `registerAuthority` (`directory_authorities`) | Signed `H2AEnvelope<H2AAuthority>` by **`PRINCIPAL` or `EXECUTIF`** (`DEC-021`) + **Owner 2FA** when constituting `PRINCIPAL`/`EXECUTIF` authorities. | Enforces `1 <= threshold <= members.length` and `instance => members.length === 1`; every member must have at least one active key in `directory_trust_keys`. |
| `revoke` (`revokeKey`, `revokeRoleGrant`, `revokeAuthority`) | **Owner** (passkey or P-2 offline backup key — unrestricted), **`CONTROL`** (within `ENFORCEMENT_PLAN` scope), **`PRINCIPAL`/`EXECUTIF`** (within scope, never revoking Owner), or **Self / Master Agent** (for own key or `proven-custody` cascade). | **Strictly monotonic** (`revocationEpoch = nextU64(directoryEpoch)`): revoking an already-revoked target is idempotent; re-activating a revoked `kid` or `grantId` is permanently refused (`REVOCATION_IRREVERSIBLE`). |

**Unreachable-Directory Fail-Closed Rule:** Whenever PostgreSQL / the directory service is unreachable (or a replica's authority lease has expired, §7.2), `H2AMandateTrustRootPort` throws `DirectoryUnavailableError` and every resource/verifier **denies access by default** (`unauthorized` / `503`).

### 5.4 Build Lots for Part 4 (Mapped to Step 2: `L2a`, `L2b`)

- **Lot `L2a` — Persistent Trust Directory Schema & PG/SQLite `H2AMandateTrustRootPort` (`12–18 h`, `sentropic`, depends on `L1`):**
  - **Files:** `packages/cluster-mesh/src/directory/{contracts.ts,schema-postgres.ts,schema-sqlite.ts,postgres-store.ts,sqlite-store.ts,trust-root-adapter.ts,index.ts}`, `packages/cluster-mesh/assets/storage/postgres/009-trust-directory.sql`, `packages/cluster-mesh/package.json` (`./directory` export + minor bump), `packages/cluster-mesh/tests/directory/trust-directory-storage.spec.ts`.
  - **Public API:** `TrustDirectoryReadPort` (extends `H2AMandateTrustRootPort`), `createPostgresTrustDirectory`, `createSqliteTrustDirectory`.
  - **Behavioural RED Tests:**
    1. *Persistence across restart:* keys, quorum authorities, role policies, and role grants written to PG and SQLite survive store close/reopen and pass all 7 `V-mandate` cases via `verifyH2AMandateCarrier`.
    2. *Configurable `roleGrantMaxDurationSeconds`:* a grant created with `storedExpiresAt = null` passes at `+180 d` under default policy (`null`), immediately fails as expired when instance policy sets `roleGrantMaxDurationSeconds = 90 * 86400`, and is not revived if a `storedExpiresAt` already passed.
    3. *Fail-closed on unreachable store:* simulating DB connection loss causes `verifyH2AMandateCarrier` / access gate to deny fail-closed (never falling back to empty/permissive state).
- **Lot `L2b` — Signed Directory Write API, Authorization Matrix & Audit (`12–16 h`, `sentropic`, depends on `L2a`):**
  - **Files:** `packages/cluster-mesh/src/directory/{write-service.ts,authorization.ts,escalation-classifier.ts,hono-router.ts}`, `packages/cluster-mesh/tests/directory/directory-write-authz.spec.ts`.
  - **Public API:** `TrustDirectoryWritePort`, `classifyInvocationEscalationTier`, `createTrustDirectoryRouter`.
  - **Behavioural RED Tests:**
    1. *Unauthorized role write refused:* `AGENTS`, `CONDUCTOR`, or `MANDATAIRE` attempting `registerRolePolicy` or `grantRole` fails `ISSUER_ROLE_FORBIDDEN`; `EXECUTIF` attempting to grant a `kvm` role with `sensitiveActs` without Owner 2FA `jti` fails `OWNER_2FA_REQUIRED`.
    2. *Policy downgrade blocked:* `EXECUTIF` publishing `RolePolicy v2` that drops an act from `criticalActs` without Owner 2FA co-signature fails `ESCALATION_POLICY_DOWNGRADE_FORBIDDEN`.
    3. *`L3` passphrase enforcement:* invoking an act in `criticalActs` with valid 2FA `jti` but `passphraseVerified: false` fails `CRITICAL_PASSPHRASE_REQUIRED`.
    4. *Audit emission:* every accepted and refused write calls `audit.append_event('cm.directory', ...)` with canonical JCS payload.

---

## 6. Mandate `jti` and Bounded Anti-Replay (`L4`)

### 6.1 `H2AMandate` Wire Evolution & Standing vs Single-Use Semantics

Today `H2AMandate` (`h2a:src/types.ts:239-249`, `h2a-mandate-verifier.ts:126-129`) lacks `jti` and allows `expiresAt: undefined`, which would make any anti-replay set grow without bound. Meanwhile, a standing session mandate (used across 50 `memory:read` calls in 10 minutes) must not lock itself out on call #2 (`cm-host` Finding N2), whereas a sensitive/critical escalation mandate **must** be strictly single-use!

1. **Updated `H2AMandate` Contract (agreed with `h2a`):**
   ```ts
   export interface H2AMandateV2 {
     readonly kind: 'MANDATE';
     readonly id: string;
     readonly jti: string;                  // Mandatory: canonical base64url or UUIDv7, 22..64 chars (>=128 bits entropy)
     readonly instance: string;
     readonly role: H2ARole;
     readonly scope: string;
     readonly rights: readonly string[];
     readonly expiresAt: string;            // Mandatory RFC 3339 UTC timestamp; <= issuedAt + maxMandateTtlSeconds (default 3600s, ceiling 86400s)
     readonly usageMode: 'single-use' | 'bounded-multi-use'; // Mandatory for v2 ('single-use' required for all L2/L3 acts)
     readonly boundAct?: {                  // Required when usageMode === 'single-use' for L2/L3 escalation
       readonly tool: string;
       readonly argsDigest: `sha256:${string}`;
     };
     readonly authorityId?: string;
     readonly conditions?: Readonly<Record<string, unknown>>;
   }
   ```
   *Relationship to `OWNER-ANSWERS.md` Q1:* The **role grant** in `directory_role_grants` lasts until revocation by default, and mints short-lived `H2AMandateV2` envelopes (`expiresAt <= 1 h` default, `<= 24 h` max) automatically via `VaultSigningPort` with zero extra 2FA, keeping every node's `jti` anti-replay store **strictly bounded by `expiresAt`**!

### 6.2 `MandateReplayStorePort` & Two-Layer Anti-Replay Enforcement

1. **Unauthenticated Safety Invariant (Order of Operations):**
   `MandateReplayStorePort` is touched **strictly AFTER Checks 1–8** (`INVALID_CARRIER` through `MANDATE_EXPIRED`, including full Ed25519 signature verification against `H2AMandateTrustRootPort`). An unauthenticated or forged-signature request **never** inserts into or evicts from the `jti` store (`WET-2.2` Clause 23 invariant).

2. **Behaviour by `usageMode`:**
   - **`usageMode === 'single-use'` (all `L2`/`L3` escalations & one-shot delegations):**
     `replayStore.consumeSingleUse({ trustDomain, jti, envelopeDigest, expiresAtMs: Date.parse(expiresAt) + 60_000, nowMs })` executes an atomic `INSERT ... ON CONFLICT DO NOTHING` (PG / SQLite / in-memory). First call succeeds; **every concurrent or later call with the same `(trustDomain, jti)` returns `MANDATE_REPLAYED`**.
   - **`usageMode === 'bounded-multi-use'` (standing session mandates):**
     - **Mandate-level pin & targeted revocation:** First verified presentation records `(trustDomain, jti) -> { envelopeDigest, expiresAtMs, revoked: false }`. Presenting the same `jti` with a different `envelopeDigest` (collision/tamper) or after `revokeMandateJti(jti)` returns `MANDATE_REPLAYED` / `KEY_REVOKED`.
     - **Per-call wire anti-replay (`invocationId`):** Every mutating or remote call carrying a `bounded-multi-use` mandate additionally binds a single-use **`invocationId`** (`params._meta['sentropic.h2a.invocationId']` on MCP JSON-RPC or `X-Sentropic-Invocation-Id` on HTTP, `65 s` TTL window + signature/MAC or DPoP proof, matching `cm-host` §7.2 `N2` and OQ5 `custodyInvocationKey`), refusing captured-packet wire replay with `MANDATE_REPLAYED` while allowing legitimate retries with a fresh `invocationId` and the same `idempotencyKey`.

3. **Memory & Disk Bounds (Zero Live Eviction):**
   - Expired rows (`expiresAtMs <= nowMs`) are swept lazily on write and every `60 s`.
   - Hard per-node active cap: `maxActiveJtis = 65_536` (`~8 MiB` RAM in-memory index; configurable in `MandateVerifierOptions`). **Live unexpired entries are NEVER LRU-evicted** (evicting a consumed `single-use` `jti` before `expiresAt` would reopen replay!); if `activeCount >= maxActiveJtis` after sweeping expired rows, `consume` fails closed with **`REPLAY_STORE_SATURATED`** (`429` / sanitized `unavailable`).

4. **Refusal Code Precedence & `V-mandate` Compatibility:**
   - `H2AMandateRefusalCode` adds `'MANDATE_REPLAYED' | 'REPLAY_STORE_SATURATED'` at **Step 9** (immediately after Step 8 `MANDATE_EXPIRED`).
   - `verifyH2AMandateCarrier` accepts `options: { now: string; replayStore?: MandateReplayStorePort; requireJti?: boolean }`: `requireJti` defaults to **`true`** in production directory/broker wiring (rejecting mandates missing `jti` or `expiresAt` at Step 2 `INVALID_ENVELOPE`), while existing `V-mandate` v1 unit tests (`tests/fixtures/h2a-mandate.vector.json`, SHA-256 `e220d7e0…e498`) pass `requireJti: false` untouched, paired with a new immutable `tests/fixtures/h2a-mandate-jti-v1.vector.json` (`plan/10:228`).
   - **Sibling closed-key guard (`@sentropic/mcp-platform`):** `packages/mcp-platform/src/memory/context-validation.ts:60` (`closed(mandate, [...])`) and `copyMandate` (`:74-80`) enforce a closed property list on `VerifiedH2AMandateV1`; Lot `L4b` updates `frozen-context.ts` and `context-validation.ts:60,74` in the same PR (with coordinated semver bumps on both `@sentropic/mcp-platform` and `@sentropic/cluster-mesh` per `rules/workflow.md:116,124`) to admit optional `jti` and `usageMode`.

### 6.3 Build Lots for Part 5 (Mapped to Step 4: `L4a`, `L4b`)

- **Lot `L4a` — `MandateReplayStorePort` (In-Memory, SQLite & PostgreSQL) & `H2AMandateV2` Validation (`8–12 h`, `sentropic`, depends on `L1 + L2a`):**
  - **Files:** `packages/cluster-mesh/src/runtime/mandate-replay-store.ts`, `packages/cluster-mesh/src/directory/{replay-postgres.ts,replay-sqlite.ts}`, `packages/cluster-mesh/assets/storage/postgres/010-mandate-jti-replay.sql`, `packages/cluster-mesh/tests/runtime/mandate-replay-store.spec.ts`.
  - **Public API:** `MandateReplayStorePort`, `createInMemoryMandateReplayStore`, `createSqliteMandateReplayStore`, `createPostgresMandateReplayStore`.
  - **Behavioural RED Tests:**
    1. *Atomic single-use race:* `20` concurrent `Promise.all` calls to `consumeSingleUse` with the same `(trustDomain, jti)` yield **exactly `1` success and `19` `MANDATE_REPLAYED`**.
    2. *Expiry & saturation:* entries purge strictly after `expiresAt + 60s`; filling `maxActiveJtis` with unexpired entries refuses entry `maxActiveJtis + 1` with `REPLAY_STORE_SATURATED` without evicting entry `1` (replaying entry `1` still returns `MANDATE_REPLAYED`).
- **Lot `L4b` — Verifier & MCP/HTTP Carrier `jti` + `invocationId` Integration (`6–10 h`, `sentropic` + `4–6 h` `h2a`):**
  - **Files:** `packages/cluster-mesh/src/runtime/h2a-mandate-verifier.ts`, `packages/mcp-platform/src/memory/{context-validation.ts,frozen-context.ts}`, `packages/cluster-mesh/tests/fixtures/h2a-mandate-jti-v1.vector.json`, `packages/cluster-mesh/tests/runtime/h2a-mandate-verifier.spec.ts`.
  - **Public API:** Updated `verifyH2AMandateCarrier` (`MANDATE_REPLAYED`, `REPLAY_STORE_SATURATED`, `VerifiedH2AMandateV1.jti?`).
  - **Behavioural RED Tests:**
    1. *Unauthenticated flood immunity:* `1,000` envelopes with invalid signatures and random `jti`s leave `replayStore.size === 0` (`SIGNATURE_INVALID` fires before Step 9).
    2. *Missing `jti` or `expiresAt` refused:* under default `requireJti: true`, a mandate missing `jti` or `expiresAt` fails `INVALID_ENVELOPE`; `V-mandate` v1 SHA-256 remains `e220d7e0…e498`.
    3. *Standing vs single-use:* a `bounded-multi-use` mandate succeeds across `10` distinct `invocationId`s and fails `MANDATE_REPLAYED` on a repeated `invocationId`, whereas a `single-use` mandate fails `MANDATE_REPLAYED` on call #2 even with a fresh `invocationId`.

---

## 7. Replicated Revocation (`L5`)

### 7.1 Monotonic Epoch Model & Revocation Semi-Lattice

```mermaid
flowchart LR
  subgraph Origin["Revoking Authority (t = 0)"]
    OWN["Owner Passkey / P-2 Key or Authorized h2a Role (PRINCIPAL/EXECUTIF/CONTROL) or Anomaly / Person Cascade"]
    PG_O[("Origin PG Directory (directoryEpoch = E+1 + WORM FencingAuthorityLedgerV1)")]
  end

  subgraph MeshPeers["Federated Server Nodes (<= 800 ms < 1 s Ceiling)"]
    PUSH_S["Eager Push :8443 mTLS — POST /_cm/fed/v1/revocations (SignedRevocationDeltaV1)"]
    LEASE_S["650 ms Monotonic AuthorityLeaseV1 + 150 ms Inline Check (Partition => 503 DIRECTORY_STALE)"]
  end

  subgraph Workstation["Embedded Workstation Node"]
    TRUNK["WET-2.2 /trunk/v1 ch=0 — directory.revocation Push (<= 1 s) + Reconnect Full-Delta Sync Barrier"]
    SQL_W[("Local SQLite Directory + cm-vaultd Signer Fence")]
  end

  OWN --> PG_O
  PG_O --> PUSH_S & LEASE_S
  PG_O --> TRUNK --> SQL_W
```

1. **Signed Revocation Record (`SignedRevocationDeltaV1`):**
   ```ts
   export type RevocationTargetV1 =
     | { readonly kind: 'kid'; readonly spiffeId: string; readonly kid: string }
     | { readonly kind: 'spiffe'; readonly spiffeId: string }
     | { readonly kind: 'role-grant'; readonly grantId: string }
     | { readonly kind: 'mandate-jti'; readonly jti: string; readonly expiresAt: string }
     | { readonly kind: 'authority'; readonly authorityId: string }
     | { readonly kind: 'vault'; readonly vaultId: `vault:${string}` }
     | { readonly kind: 'node'; readonly nodeId: string };

   export interface SignedRevocationDeltaV1 {
     readonly version: 'cm.directory.revocation/v1';
     readonly trustDomain: string;
     readonly originNodeId: `node:${string}`;
     readonly directoryEpoch: string;       // Canonical u64 decimal string
     readonly restoreGeneration: number;    // Backed by WORM FencingAuthorityLedgerV1 (cm-host §6.4)
     readonly target: RevocationTargetV1;
     readonly reason: 'owner-revoked' | 'role-revoked' | 'proven-custody' | 'vault-transfer' | 'person-cascade' | 'offboard';
     readonly revokedAt: string;
     readonly issuerProofDigest: `sha256:${string}`;
     readonly originSignatureBase64Url: string; // Ed25519 signature of origin directory authority key over JCS view
   }
   ```
2. **Irreversible Semi-Lattice Join:** Across every PG primary, federated server replica, and SQLite workstation replica, `status` transitions strictly `active -> revoked` (`revocationEpoch = max(existing, incoming)`), matching `replica-sync.ts:328` (`revokedKept`). Out-of-order deliveries commute idempotently; DB restores advance `(restoreGeneration, epoch_high_watermark)` via WORM `FencingAuthorityLedgerV1` (`cm-host` §6.4) so restoring a backup can **never** un-revoke a key.

### 7.2 Server-to-Server Replication (`<= 1 s` Bound Tied to Federation)

Reuses the `cm-host` §7.2 (`M4-F2`/`M4-F3`) federation transport directly (replacing `createGatedInterServerDirectory` in `packages/cluster-mesh/src/membership.ts:43-52` with a live binding — **zero second federation stack**):
- **Eager Push (`t = 0`):** Committing a revocation in PG atomically increments `directoryEpoch`, withholds new `AuthorityLeaseV1` renewals until the row commits, and pushes `SignedRevocationDeltaV1` over `:8443` mTLS (`PeerIdentityBindingV1`) to `POST /_cm/fed/v1/revocations` on every peer in `InterServerDirectoryPort.discover()`.
- **Receiver-Monotonic Lease (`<= 800 ms < 1 s` Hard Ceiling, Even on `100%` Dropped Pushes):** Every peer server polls `/_cm/fed/v1/authority-stream` every `200 ms`, setting `leaseExpiresAtMono = requestSentMono + 650 ms` (`CLOCK_MONOTONIC`, zero wall-clock skew). If a push is lost or delayed, `leaseExpiresAtMono` expires at `650 ms`, triggering one `<= 150 ms` inline epoch/delta check (`650 + 150 = 800 ms < 1_000 ms`). If the authority is unreachable or partitioned past `800 ms`, server-side `H2AMandateTrustRootPort` **fails closed (`DIRECTORY_STALE` → `503` / `unauthorized`)** and aborts active streams/WSS (`1008`) within `<= 800 ms`.

### 7.3 Server-to-Workstation Replication, Offline Boundary & Person Cascade

1. **Connected Workstations (`/trunk/v1` channel `0`):**
   - Live links receive `directory.revocation { delta: SignedRevocationDeltaV1 }` on channel `0` within `<= 1 s` (alongside `WET-2.2` Clause 18 `instance.revoked` / `revoked`). The workstation applies the delta to `directory.sqlite` **and** notifies local `cm-vaultd` (which flips any matching local `vault_keys` row to `revoked` so local `sign()` immediately refuses `KEY_REVOKED`).
   - On link open/resume, `WET-2.2` §7.2 state sync streams all `SignedRevocationDeltaV1` rows with `directoryEpoch > workstationLastEpoch` **before** `ready` is emitted (`WET-2.2` Clause 18). If delivery times out on an open link, the server fences/closes the link at `<= 1 s`.
2. **Disconnected (Air-Gapped / Offline) Workstations — Explicit Security Boundary:**
   - Physics forbids delivering a network revocation to an unplugged laptop in `< 1 s`. The architecture bounds this cleanly:
     1. **Every remote or networked resource (`cm-host`, `remote`, `pages`, `kvm-broker`, hosted MCP)** checks the live server directory (`<= 800 ms` lease), so a stolen/revoked workstation key is blocked at **every remote endpoint in `<= 1 s`** regardless of whether the workstation is offline!
     2. **Local-only resources on the disconnected workstation itself** enforce `offlineDirectoryFreshnessCeilingMs` (configurable in `DirectoryInstancePolicyConfig`, default `86_400_000` [`24 h`] aligned with `WET-2.2` `refreshInterval` and `FED-Q6`, `0` = online-only; see `OQ-VAULT-2`), while `L2`/`L3` acts always require interactive owner verification.
3. **Person-Cascade Binding (`AgentPlaneRevocationPort`):**
   - Binds `packages/cluster-mesh/src/identity/cascade.ts`'s `agent_plane` step (closing `DESIGN-r2.md` Fact A9 `source-gap`): disabling or deleting a user account atomically emits `SignedRevocationDeltaV1` entries revoking all `vaultId`s, `nodeId`s, `spiffeId`s, and `directory_role_grants` owned by `userId`.

### 7.4 Build Lots for Part 6 (Mapped to Step 5: `L5a`, `L5b`)

- **Lot `L5a` — Server-to-Server Replicated Revocation & `<= 800 ms` Monotonic Lease (`14–20 h`, `sentropic`, depends on `L2b + L4b`, coordinates with `cm-host` `M4-F`):**
  - **Files:** `packages/cluster-mesh/src/directory/{revocation-replicator.ts,authority-lease.ts,federated-directory.ts}`, `packages/cluster-mesh/src/membership.ts` (`createFederatedInterServerDirectory`), `packages/cluster-mesh/tests/directory/replicated-revocation-s2s.spec.ts`.
  - **Public API:** `DirectoryRevocationReplicator`, `createLeasedMandateTrustRoot`, `createFederatedInterServerDirectory`.
  - **Behavioural RED Tests:**
    1. *`<= 1 s` push & `100%`-dropped-push partition:* revoking `kid` on Node A causes Node B to reject mandates signed by `kid` with `KEY_REVOKED` in `< 200 ms` on normal network; under `100%` dropped push packets, Node B's `650 ms` lease + `150 ms` inline check either fetches the delta or fails closed with `DIRECTORY_STALE` at `<= 800 ms` (monotonic clock).
    2. *Semi-lattice & replay:* out-of-order `(epoch 5, epoch 4)` deltas keep `revoked` at `epoch 5`; forged `originSignatureBase64Url` is rejected without mutating state.
- **Lot `L5b` — Workstation `/trunk/v1` Revocation Sync, `cm-vaultd` Fence & Person Cascade (`10–15 h`, `sentropic`):**
  - **Files:** `packages/cluster-mesh/src/directory/{trunk-sync.ts,person-cascade-adapter.ts}`, `packages/cluster-mesh/src/identity/cascade.ts` (wire `AgentPlaneRevocationPort`), `packages/cluster-mesh/tests/directory/workstation-revocation-sync.spec.ts`.
  - **Public API:** `WorkstationDirectorySyncClient`, `createDirectoryAgentPlaneRevocationAdapter`.
  - **Behavioural RED Tests:**
    1. *Trunk push -> local vault fence:* pushing `SignedRevocationDeltaV1` for `(spiffeId, kid)` updates `directory.sqlite` and causes local `cm-vaultd.sign()` for that `kid` to fail `KEY_REVOKED` within `< 1 s`.
    2. *Reconnect barrier & offline ceiling:* a disconnected workstation reconnecting with `lastEpoch = 3` applies epochs `4..7` before `ready`; past `offlineDirectoryFreshnessCeilingMs` without sync, local directory access-checks fail closed `DIRECTORY_STALE`.
    3. *Person cascade:* revoking `userId` transitions `cascade.ts` `agent_plane` from `queued` to `completed` and revokes all agent `kid`s and role grants of `userId`.

---

## 8. `L1`: Shared Canonical JSON Package (`@sentropic/canonical-json` — Requirement #7 & Addendum 3)

### 8.1 Package Identity, Zero-Dependency Rule & NFC Transition Policy

1. **Package:** `packages/canonical-json` → published as **`@sentropic/canonical-json`** (`version: "0.1.0"`, `"type": "module"`, `"sideEffects": false`, **zero runtime `dependencies` and zero `peerDependencies`**).
   - *Publication gate (`rules/workflow.md:121-129`):* add `canonical_json_publish` path filter (`packages/canonical-json/**` only) in `.github/workflows/ci.yml`, run one-shot `workflow_dispatch` with `bootstrap_publish_target=canonical-json`, attach npmjs.com OIDC Trusted Publisher, and qualify via `make qualify-published-install PKG=@sentropic/canonical-json@0.1.0 ENV=test-l1`. *(See `OQ-VAULT-4` for the zero-bootstrap `@sentropic/contracts/canonical-json` alternative.)*
2. **Keeping NFC for Mandates Until Pending Owner Decision (`OQ-VAULT-1`):**
   - Per Requirement #7 and `mem-row20b`, **`cluster-mesh` mandate canonicalization keeps Unicode NFC (`mode: 'jcs-nfc'`) until the owner decides on `ANSWER-mandate-contract` Q2**.
   - At the same time, `engram` (`src/mcp/memory/policy.ts:1262` `stringifyRfc8785JcsPreservingValidatedStrings`) requires strict RFC 8785 JCS **preserving already-validated strings verbatim without `.normalize('NFC')`** (`mode: 'jcs-raw'`), and `mem-row20b` item 3b compares `jcs-raw(meta) === jcs-nfc(meta)` to reject NFD `_meta` carriers!
   - Exporting **one parameterized engine + named mode helpers + a dual-accept transition verifier** from `@sentropic/canonical-json` serves all three consumers today **and** allows a 1-line switch (with a 1-mandate-TTL dual-verification window per `ROLES-BY-LIB-sentropic.md` row 12) if the owner later flips mandates from `jcs-nfc` to `jcs-raw`!

### 8.2 Exact API & Consumer Mapping (`h2a`, `cluster-mesh`, `engram`)

```ts
// @sentropic/canonical-json
export type CanonicalJsonErrorCode =
  | 'LONE_SURROGATE'          // Unpaired 0xD800..0xDFFF in any string value OR object key
  | 'NON_FINITE_NUMBER'       // NaN, +Infinity, -Infinity
  | 'UNSAFE_INTEGER'          // Only when integerPolicy === 'safe-integer'
  | 'NEGATIVE_ZERO_FORBIDDEN' // Only when negativeZeroPolicy === 'reject'
  | 'NON_JSON_VALUE'          // bigint, symbol, function, non-plain object, symbol keys, array hole
  | 'CYCLIC_OBJECT'           // Reference cycle
  | 'DUPLICATE_NFC_KEY'       // Two distinct raw keys collide after .normalize('NFC')
  | 'NON_NFC_STRING';         // Only when unicodeMode === 'assert-nfc'

export class CanonicalJsonError extends Error {
  readonly code: CanonicalJsonErrorCode;
}

export interface CanonicalizeJcsOptions {
  readonly unicodeMode?: 'raw' | 'nfc' | 'assert-nfc'; // Default 'raw' (strict RFC 8785)
  readonly undefinedObjectValues?: 'omit' | 'reject';  // Default 'omit' (matches JSON.stringify & h2a)
  readonly negativeZeroPolicy?: 'zero' | 'reject';     // Default 'zero' (-0 -> "0", RFC 8785 §3.2.2.3)
  readonly integerPolicy?: 'ieee754' | 'safe-integer'; // Default 'ieee754' (RFC 8785 §3.2.2.3)
}

/** Core RFC 8785 JCS serializer. */
export function canonicalizeJcs(value: unknown, options?: CanonicalizeJcsOptions): string;

/** Strict RFC 8785 JCS (unicodeMode: 'raw', undefinedObjectValues: 'omit', -0 -> "0").
 *  Drop-in replacement for engram's `stringifyRfc8785JcsPreservingValidatedStrings` and h2a `canonical.ts`. */
export function canonicalizeRfc8785Jcs(value: unknown): string;

/** Mandate profile (unicodeMode: 'nfc' until OQ-VAULT-1 owner decision; rejects duplicate NFC keys). */
export function canonicalizeMandateJcs(value: unknown): string;

/** sha256:<64 lowercase hex> over UTF-8 bytes of canonicalizeJcs(value, options). */
export function sha256Jcs(value: unknown, options?: CanonicalizeJcsOptions): `sha256:${string}`;

/** Migration helper when OQ-VAULT-1 resolves: tries primary mode first, then fallback mode
 *  solely while `nowMs < dualAcceptUntilMs` (bounded to 1 mandate max-TTL window). */
export function verifyWithDualCanonicalWindow(input: {
  readonly view: unknown;
  readonly verifyBytes: (utf8Bytes: Uint8Array) => boolean;
  readonly primary: CanonicalizeJcsOptions;
  readonly fallback?: { readonly options: CanonicalizeJcsOptions; readonly untilMs: number; readonly nowMs: number };
}): { readonly ok: boolean; readonly matchedMode?: 'primary' | 'fallback' };
```

**Three Consumer Integrations:**
1. **`@sentropic/cluster-mesh`:** `src/runtime/h2a-mandate-verifier.ts` imports `canonicalizeMandateJcs` (keeping NFC) and `canonicalizeRfc8785Jcs` (for the `_meta` raw-equals-NFC carrier check). `packages/mcp-platform/src/memory/canonical-json.ts` delegates to `canonicalizeRfc8785Jcs`. **Frozen `C6` guardrail:** `packages/cluster-mesh/src/engram-memory/codec.ts` is governed by `C6-FREEZE.md` ("no import from external packages in neutral declaration closure"); `codec.ts` keeps its frozen `normalizeMemoryCanonicalJson` contract untouched, verified for byte-equivalence against `@sentropic/canonical-json` (`{ unicodeMode: 'nfc', undefinedObjectValues: 'reject', negativeZeroPolicy: 'reject', integerPolicy: 'safe-integer' }`) in tests!
2. **`@sentropic/h2a`:** `packages/h2a/src/canonical.ts` (`canonicalize`, `computeHash`) and `src/registry/descriptors.ts` delegate to `@sentropic/canonical-json` (closing `canonical.ts`'s missing lone-surrogate check and `{}` `'__proto__'` mutation bug while keeping `undefined` object property omission so frozen `signEnvelope` / `verifyEnvelopeSignature` stay 100% compatible).
3. **`@sentropic/engram`:** `src/mcp/memory/policy.ts:1262-1299` replaces private `stringifyRfc8785JcsPreservingValidatedStrings` with `canonicalizeRfc8785Jcs` from `@sentropic/canonical-json` (coupled with `undefinedObjectValues: 'reject'` on closed preimages).

### 8.3 Mandatory Shared Golden Vectors (`canonical-json-v1.vector.json` — Addendum 3)

Committed in `packages/canonical-json/fixtures/canonical-json-v1.vector.json` (with SHA-256 pinned in tests across `sentropic`, `h2a`, and `engram`), containing **all mandatory edge cases**:

| Vector ID | Input Construct | RFC 8785 / Mode Rule Tested | Expected Canonical Output / Refusal |
|---|---|---|---|
| `V-NUM-KEYS-10-BEFORE-2` | `JSON.parse('{"2":"two","10":"ten","1":"one","a":true}')` *(where JS `Object.keys()` yields `["1","2","10","a"]`!)* | **Numeric keys `"10"` before `"2"`:** RFC 8785 §3.2.3 sorts keys by **UTF-16 code units** (`"1"` `0x31`, `"10"` `0x31 0x30`, `"2"` `0x32`, `"a"` `0x61`), catching any serializer that forgets `.sort()` or uses numeric order | `{"1":"one","10":"ten","2":"two","a":true}` (both `jcs-raw` and `jcs-nfc`) |
| `V-UTF16-VS-UTF8-SORT` | `{ "\uE000": 1, "\uD83D\uDE00": 2 }` | **UTF-16 code-unit order vs UTF-8 byte order:** `0xD83D < 0xE000` in UTF-16, whereas `F0 90 98 80 > EE 80 80` in UTF-8 (`Buffer.compare` bug detector) | `{"😀":2,"\ue000":1}` (`"\uD83D\uDE00"` before `"\uE000"`) |
| `V-SURROGATE-VALUE-HIGH` | `{ "s": "abc\uD800def" }` and `{ "s": "end\uDBFF" }` | **Lone high surrogate in value** | Throws `CanonicalJsonError` (`code: 'LONE_SURROGATE'`) |
| `V-SURROGATE-VALUE-LOW` | `{ "s": "\uDC00" }` and `{ "s": "\uDC00\uD800" }` (reversed pair) | **Lone / reversed low surrogate in value** | Throws `CanonicalJsonError` (`code: 'LONE_SURROGATE'`) |
| `V-SURROGATE-OBJECT-KEY` | `{ "\uD800key": 1 }` | **Lone surrogate in object key** (catches `h2a` `descriptors.ts:166` gap) | Throws `CanonicalJsonError` (`code: 'LONE_SURROGATE'`) |
| `V-SURROGATE-VALID-PAIR` | `{ "lock": "\uD83D\uDD10" }` | Valid astral plane surrogate pair `U+1F510` | `{"lock":"🔐"}` |
| `V-NFC-STRING-AND-KEY` | `{ "e\u0301": "cafe\u0301" }` (`U+0065 U+0301` NFD) | **NFC vs Raw vs Assert-NFC:**<br/>- `jcs-nfc` normalizes key & value to `U+00E9`<br/>- `jcs-raw` preserves exact NFD UTF-8 `65 cc 81`<br/>- `assert-nfc` rejects NFD | - `jcs-nfc`: `{"\u00e9":"caf\u00e9"}` (`c3 a9`)<br/>- `jcs-raw`: `{"e\u0301":"cafe\u0301"}` (`65 cc 81`)<br/>- `assert-nfc`: throws `NON_NFC_STRING` |
| `V-NFC-KEY-COLLISION` | `{ "\u00E9": 1, "e\u0301": 2 }` | **Duplicate key after NFC normalization** | - `jcs-nfc`: throws `DUPLICATE_NFC_KEY`<br/>- `jcs-raw`: `{"e\u0301":2,"\u00e9":1}` (`0x0065 < 0x00E9`) |
| `V-NUMBERS-NEG-ZERO-EXP` | `{ "nz": -0, "big": 1e21, "frac": 0.000001 }` | RFC 8785 §3.2.2.3 ECMAScript number formatting (`-0` → `"0"`, `1e+21`) | `{"big":1e+21,"frac":0.000001,"nz":0}` |
| `V-PROTO-AND-UNDEFINED` | `Object.defineProperty({ a: 1, b: undefined }, '__proto__', { value: { x: 2 }, enumerable: true })` | Own `'__proto__'` preserved without prototype pollution; `undefined` property omitted | `{"__proto__":{"x":2},"a":1}` |

### 8.4 Build Lot for Part 7 (Mapped to Step 1: `L1`)

- **Lot `L1` — `@sentropic/canonical-json` Package, Golden Vectors & `sentropic` Consumer Wiring (`6–9 h` `sentropic` + `3–5 h` `h2a` + `3–4 h` `engram`):**
  - **Files (`sentropic`):** `packages/canonical-json/{package.json,tsconfig.json,vitest.config.ts,README.md,LICENSE,src/index.ts,fixtures/canonical-json-v1.vector.json,tests/canonical-json.spec.ts}`, `packages/cluster-mesh/src/runtime/h2a-mandate-verifier.ts`, `packages/mcp-platform/src/memory/canonical-json.ts`, `.github/workflows/ci.yml` (`canonical_json_publish` filter + bootstrap option), `Makefile` (`pack-canonical-json`, `publish-canonical-json`, `test-canonical-json`).
  - **Public API:** `canonicalizeJcs`, `canonicalizeRfc8785Jcs`, `canonicalizeMandateJcs`, `sha256Jcs`, `verifyWithDualCanonicalWindow`, `CanonicalJsonError`.
  - **Behavioural RED Tests:**
    1. *Golden vector suite:* asserts byte-for-byte UTF-8 hex equality and exact `CanonicalJsonError.code` refusals across all 10 vectors in `canonical-json-v1.vector.json` (`"10"` before `"2"`, UTF-16 vs UTF-8 sort, lone surrogates in keys & values, NFC/NFD/collision, `-0`, `__proto__`).
    2. *Mandate NFC preservation:* `V-mandate` (`tests/fixtures/h2a-mandate.vector.json`, SHA-256 `e220d7e0…e498`) passes unchanged through `canonicalizeMandateJcs`, and `verifyWithDualCanonicalWindow` accepts both forms before `untilMs` and rejects fallback at `nowMs >= untilMs`.
    3. *Clean-container install gate:* `make check-publishable-manifests ENV=test-l1` passes with zero `file:`/`workspace:` dependencies.

---

## 9. Master 5-Step Build Order, Dependency DAG & Effort Ledger

Following the 5-step cost/dependency sequence of `ROLES-BY-LIB-sentropic.md` (with Vault Transfer `L3d` sequenced immediately after `L2b + L3b`):

```mermaid
flowchart LR
  REV(("GATE 0: ChatGPT Pro + Neon/Hydrogen Max Reviews")) --> L1["Step 1 — L1: @sentropic/canonical-json & Golden Vectors (6–9 h)"]
  L1 --> L1_EXT["h2a (3–5 h) + engram (3–4 h) L1 Pin"]
  L1 --> L2A["Step 2a — L2a: Persistent Directory PG + SQLite TrustRoot (12–18 h)"]
  L2A --> L2B["Step 2b — L2b: Role Write API, Authz, Duration & L2/L3 Tiers (12–16 h)"]
  L1 --> L3A["Step 3a — L3a: Vault Format, Chained Crypto, Native OS Unlock & cm-vaultd (18–26 h)"]
  L3A --> L3B["Step 3b — L3b: VaultSigningPort & WET-2.2 + SeatBundleV1 Seats (12–18 h)"]
  L3B --> L3C["Step 3c — L3c: .key.pem + Keyring Import, Wipe & h2a Cutover (10–15 h + 8–12 h h2a)"]
  L2B & L3B --> L3D["Step 3d — L3d: Cross-Instance Vault Transfer, Dual 2FA+Passphrase & No-Clone Fence (16–24 h)"]
  L2A --> L4A["Step 4a — L4a: MandateReplayStorePort PG + SQLite + Memory (8–12 h)"]
  L4A & L3C --> L4B["Step 4b — L4b: Verifier jti + invocationId Anti-Replay (6–10 h + 4–6 h h2a)"]
  L2B & L4B --> L5A["Step 5a — L5a: S2S Replicated Revocation & <=800ms AuthorityLeaseV1 (14–20 h)"]
  L5A & L3B --> L5B["Step 5b — L5b: /trunk/v1 Workstation Push, Vault Fence & Person Cascade (10–15 h)"]
```

| Step | Lot | Repo Lane | Deliverable Summary | Verification Make Target (`ENV` Last) | Effort (Hours) |
|---|---|---|---|---|---|
| **1** | `L1` | `sentropic` (+ `h2a`, `engram`) | `@sentropic/canonical-json` (NFC kept for mandates + raw JCS for `engram`/`h2a`), golden vectors (`"10"`<`"2"`, lone surrogates, NFC), OIDC bootstrap | `make test-canonical-json ENV=test-vault-l1` & `make check-publishable-manifests ENV=test-vault-l1` | `6–9 h` (`+3–5 h` `h2a`, `+3–4 h` `engram`) |
| **2** | `L2a` | `sentropic` | PG (`009-trust-directory.sql`) + SQLite persistent `H2AMandateTrustRootPort`, role policy/grant tables, configurable `roleGrantMaxDurationSeconds` | `make test-cluster-mesh SCOPE="tests/directory/trust-directory-storage.spec.ts" ENV=test-vault-l2a` | `12–18 h` |
| **2** | `L2b` | `sentropic` | Signed role/key write API, who-may-write guard, anti-downgrade 2FA check, `L2` sensitive & `L3` passphrase classifier, `audit.append_event` | `make test-cluster-mesh SCOPE="tests/directory/directory-write-authz.spec.ts" ENV=test-vault-l2b` | `12–16 h` |
| **3** | `L3a` | `sentropic` | `vault.sqlite` AEAD format, `OVSK`→`MCK`→`WK` chained crypto + direct exception, Polkit/Secret-Service + Windows Hello/CNG + macOS Keychain, non-dumpable `cm-vaultd` (`PR_SET_DUMPABLE=0`), single-holder lease & takeover | `make test-cluster-mesh SCOPE="tests/vault/daemon-isolation.spec.ts" ENV=test-vault-l3a` | `18–26 h` |
| **3** | `L3b` | `sentropic` | `VaultSigningPort` (`CustodyKeyRef`, wire-exact `H2ASignature`), `WET-2.2` node seats & `SeatBundleV1` LLM seats (`VaultKeyringAdapter`), `nhi.ts` `keyRef` | `make test-cluster-mesh SCOPE="tests/vault/enrolled-seats.spec.ts" ENV=test-vault-l3b` | `12–18 h` |
| **3** | `L3c` | `sentropic` + `h2a` | Batch import of `h2a` `.key.pem` (`26,964+` scale) + `llm-mesh-keyring`, cryptographic check, `MigrationReceiptV1`, zero-fill + `fsync` + `unlink`, `h2a` 3 MCP tools & CLI cutover, `doctor_no_plaintext_keys` | `make test-cluster-mesh SCOPE="tests/vault/legacy-pem-migration.spec.ts" ENV=test-vault-l3c` | `10–15 h` (`+8–12 h` `h2a`) |
| **3** | `L3d` | `sentropic` | Vault transfer (`HPKE X25519` + `Argon2id` passphrase), Owner 2FA on both ends, `FROZEN_EXPORTING` no-live-clone barrier, `kid_old`→`kid_new` re-attestation, `SeatBundleV1` `epoch+1`, WORM-anchored audit | `make test-cluster-mesh SCOPE="tests/vault/vault-transfer.spec.ts" ENV=test-vault-l3d` | `16–24 h` |
| **4** | `L4a` | `sentropic` | `MandateReplayStorePort` (PG `010-mandate-jti-replay.sql`, SQLite, memory) bounded by `expiresAt`, zero live eviction (`REPLAY_STORE_SATURATED`) | `make test-cluster-mesh SCOPE="tests/runtime/mandate-replay-store.spec.ts" ENV=test-vault-l4a` | `8–12 h` |
| **4** | `L4b` | `sentropic` + `h2a` | `H2AMandateV2` (`jti`, mandatory `expiresAt`, `usageMode`), `MANDATE_REPLAYED` at Step 9, standing-mandate `invocationId` binding, `h2a-mandate-jti-v1.vector.json` | `make test-cluster-mesh SCOPE="tests/runtime/h2a-mandate-verifier.spec.ts" ENV=test-vault-l4b` | `6–10 h` (`+4–6 h` `h2a`) |
| **5** | `L5a` | `sentropic` | Live `InterServerDirectoryPort` `:8443` mTLS push + `650 ms` monotonic `AuthorityLeaseV1` + `150 ms` inline check (`<= 800 ms < 1 s`), fail-closed partition | `make test-cluster-mesh SCOPE="tests/directory/replicated-revocation-s2s.spec.ts" ENV=test-vault-l5a` | `14–20 h` |
| **5** | `L5b` | `sentropic` | `/trunk/v1` ch=0 `directory.revocation` push, reconnect full-delta barrier, local `cm-vaultd` key fence, `AgentPlaneRevocationPort` person cascade | `make test-cluster-mesh SCOPE="tests/directory/workstation-revocation-sync.spec.ts" ENV=test-vault-l5b` | `10–15 h` |
| — | **Total** | — | **`sentropic`: `124–183 h`** · **`h2a`: `15–23 h`** · **`engram`: `3–4 h`** · **Combined: `142–210 h`** *(atomic commits `<= 150` lines each; semver bump per PR)* | — | **`142–210 h`** |

---

## 10. Open Points: `source-gap` Inventory & `OWNER-QUESTION` Register

Nothing below is silently invented; every open dependency or policy parameter is explicitly flagged.

### 10.1 Verified `source-gap` Items

| ID | `source-gap` Description & Evidence | Resolution Path |
|---|---|---|
| **`SG-1`** | `packages/llm-mesh/src/node/keyring/{linux-secretstore-keyring,macos-keychain-keyring}.ts` are currently in-memory `Map` stubs, no Windows CNG/DPAPI adapter exists, and `EncryptedFileKeyring` stores a plaintext `.key` file on disk. | Closed in **Lot `L3a` / `L3b`** (`os-unlock-{linux,windows,macos}.ts` + `VaultKeyringAdapter`). |
| **`SG-2`** | `@sentropic/cluster-mesh/node-enrolment` and `./trunk` (`SPEC_EVOL_REMOTE_FASTLANE.md` r17 `RM-C`/`RM-E`) are not yet built on `origin/main`, and `WET-2.2` defines per-workstation `--rotate-key` ceremonies rather than a dedicated `/enrolment/v1/transfer` endpoint. | `L3b` builds against the frozen `WET-2.2` r17 types; until `RM-E` adds `/enrolment/v1/transfer` (or if `RM-E` stays frozen), `L3d` executes `WET-2.2` Target-2FA `--rotate-key` enrolment paired with Source signed `revoke` inside the same transfer wizard. |
| **`SG-3`** | `InterServerDirectoryPort` (`membership.ts:43-52`) throws `CapabilityGatedError` and `AgentPlaneRevocationPort` (`identity/cascade.ts`) is `queued`; `audit.append_event` + `cm-audit-anchor` WORM ledger (`cm-host` r6b `M3.4`) is in specification phase. | Closed in **Lots `L5a` / `L5b`**, sharing `cm-host` `M3.4` (`audit.append_event`) and `M4-F` (`:8443` mTLS + `AuthorityLeaseV1`). |
| **`SG-4`** | `h2a` does not yet export a versioned `H2ARolePolicyDefinitionV1` JSON schema (`sensitiveActs` / `criticalActs`) or the swarm-like policy assistant (`OWNER-ANSWERS.md` Q2), and `S6A` §2.3 Checks 5–7 across `/memory/v1/*` & session-front are scheduled in downstream memory rows. | `h2a` defines and versions `H2ARolePolicyDefinitionV1` + swarm assistant; `L2a`/`L2b` stores and enforces registered versions fail-closed. |
| **`SG-5`** | `h2a_nhi_offboard` (`h2a:mcp/handlers.ts:983`) currently checks no caller authorization, and `h2a_remote_kill` (`DESIGN-r2.md` R2) does not sever active leases. | Closed in `h2a`'s `L3c` consumer cutover: `offboard` routes through `VaultSigningPort.revokeInstanceKey` + `TrustDirectoryWritePort.revoke` under §5.3 caller authorization. |
| **`SG-6`** | Host privilege configuration (`DESIGN-r2.md` Fact U1): if `uid 1000` holds passwordless `NOPASSWD` `sudo` or unmediated rootful `docker.sock` access, a rogue agent can escalate to `root` (`CAP_SYS_PTRACE`) and read `cm-vaultd` despite `PR_SET_DUMPABLE = 0`. | Operational host precondition checked by `h2a doctor`: `sudo` must require interactive password (`!NOPASSWD`) and agent shells must not hold unmediated root-equivalent sockets. |

### 10.2 `OWNER-QUESTION` Register (Safe Defaults Applied Until Answered)

| ID | Question for Owner | Options | Safe Default Applied in Spec Until Decided |
|---|---|---|---|
| **`OQ-VAULT-1`** | **Mandate JCS Unicode normalization (`ANSWER-mandate-contract` Q2):** Drop `.normalize('NFC')` on `H2AEnvelope` mandate signing/verification so `h2a` journals and `cluster-mesh` mandates share plain RFC 8785 JCS (`jcs-raw`), or keep `jcs-nfc`? | **(A)** Switch mandates to `jcs-raw` with a 1-mandate-TTL dual-accept window (`verifyWithDualCanonicalWindow`); **(B)** Keep `jcs-nfc` permanently. | **Keep `jcs-nfc` (`canonicalizeMandateJcs`) as explicitly instructed by Requirement #7** until owner signs off on Q2; `L1` ships both modes + dual-window helper ready. |
| **`OQ-VAULT-2`** | **Offline workstation directory freshness ceiling (`offlineDirectoryFreshnessCeilingMs`):** How long may a completely offline workstation enforce cached `L0`/`L1` standing role grants for *local-only* resources without mesh contact? | **(A)** `24 h` (matches `WET-2.2` `refreshInterval` & `FED-Q6` default); **(B)** `14 d` (matches `WET-2.2` offline `refreshWindow`); **(C)** `0 s` (online-only for directory-gated tools; raw `h2a` journal signing stays offline). | **`24 h` (`86,400,000 ms`)** for local `L0`/`L1` standing grants, configurable per instance; remote resources always check live (`<= 800 ms`), and `L2`/`L3` always require interactive owner proof. |
| **`OQ-VAULT-3`** | **`cm-vaultd` workstation unlock session lifetime:** After the owner enters their OS password via Polkit / Windows Hello, when does `cm-vaultd` re-lock `VRK` in memory? | **(A)** Bound to the interactive OS login/lock-screen session (auto-locks on OS screen lock / logout / sleep, matching OS keyring UX); **(B)** Fixed `30 min` idle / `60 min` hard cap (matching `lms` local lock). | **(A) Auto-lock on OS session lock / sleep / logout** (via D-Bus `org.freedesktop.login1` `Lock`/`PrepareForSleep` / Windows `WTSRegisterSessionNotification` `WTS_SESSION_LOCK`), plus manual `h2a vault lock`; `L3` acts always re-prompt for passphrase per act. |
| **`OQ-VAULT-4`** | **Packaging of `L1`:** Publish standalone `@sentropic/canonical-json` (requires 1-shot `bootstrap_publish_target=canonical-json` + npmjs OIDC attachment) or export `@sentropic/contracts/canonical-json` (zero npm bootstrap)? | **(A)** Standalone `@sentropic/canonical-json`; **(B)** `@sentropic/contracts/canonical-json`. | **(A) `@sentropic/canonical-json`** (cleanest zero-domain-type leaf for `h2a` and `engram`). |
| **`OQ-VAULT-5`** | **Historical `h2a` journal verification after Vault Transfer key rotation:** When `kid_old` is superseded by `kid_new` during vault transfer (`S -> T`), should historical non-mandate negotiation journals with `createdAt < transferredAt` still verify as historical provenance? | **(A)** Yes — directory records `revocation_reason = 'vault-transfer'` + `revoked_at`, allowing historical audit/journal readers to verify pre-transfer entries while live `verifyH2AMandateCarrier` strictly refuses `kid_old` (`KEY_REVOKED`); **(B)** Treat as compromised (`KEY_REVOKED` everywhere including history). | **(A)** Live mandates fail closed (`KEY_REVOKED`), while append-only historical negotiation journals created before `transferredAt` remain auditable as `superseded_by_transfer`. |
