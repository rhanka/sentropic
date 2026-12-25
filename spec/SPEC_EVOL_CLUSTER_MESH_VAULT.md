# SPEC_EVOL — Cluster-Mesh Encrypted Vault, CustodySigningPort, Persistent Trust Directory, Mandate Anti-Replay, Replicated Revocation & Shared Canonical JSON

Status: **Proposed EVOL `r3` (`r1`–`r2` design: Carbon; `r3` revision: Fable 5.2, 2026-12-06) — specification only; pre-build.**
Revision lineage: **`r1` (`c581d7c8d4`, SHA-256 `9444b4fd…7e58`) → `r2` (`5b94afea2d`, SHA-256 `4f49b832…0577`; reconciles `REVIEW-1146-chatgpt.md`, `REVIEW-1146-neon.md`, `FINDINGS-engram.md`, and `CONSUMER-VIEW-h2a.md` §5; mapping in §11) → `r3` (targeted correction that keeps the `r2` architecture; resolves every finding of the two independent `r2` delta reviews `REVIEW-1146-r2-chatgpt.md` and `REVIEW-1146-r2-carbon.md`; mapping in §12).**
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
     4. A vault can be **transferred** from one instance to another **without a live clone** (§4). `r3` states the exact reach of that rule instead of narrowing it silently to "online": (a) for every resource the mesh gates, the old holder is rejected everywhere **before** the new holder is activated (fenced handover, §4.2–§4.3); (b) a copy of the old vault kept **off the network** can still do local-only work on its own machine for the offline window the owner chooses in `OQ-VAULT-2` (`0 s` refuses it); (c) credentials honoured directly by **external providers** are outside Sentropic's enforcement — exclusivity is **not claimed** there, such credentials are blocked by default until renewed (§4.3 Surface C), and accepting more is an explicit owner `L3` act.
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
| `h2a` identity, envelopes, authority, MCP & node keyring | `h2a` `origin/main` @ `6c681f3d74` (`@sentropic/h2a@0.98.12-rc.14`); every `src/…` path in this row is relative to **`packages/h2a/`** in the `h2a` repository (e.g. `packages/h2a/src/registry/descriptors.ts`, re-read for `r3`, `N-1`): `src/runtime/identity/{live.ts:149-260,operator-grant.ts:13-17,58-71}`, `src/envelope.ts:58-103`, `src/signature.ts:11-47`, `src/canonical.ts:11-55`, `src/authority.ts:27-103`, `src/registry/descriptors.ts:141-170`, `src/runtime/mcp/{tools.ts:208-228,246-271,478-510,handlers.ts:506-563,602-690,1068-1135,stdio.ts:1044,1122}`, `src/runtime/{mcp-central.ts:94,mcp-central-attachment.ts:60-145,handover/shim-bridge.js:528-531}`, `src/runtime/remote-agent/{keyring.ts:8-13,382,node-key.ts:33-58}` | `live.ts:217-235` writes unencrypted PKCS#8 `<root>/keys/<safeKeyName>.key.pem` (`0600`; `26,964` files observed under `uid 1000`, `drive/consent.ts:14`); `nhi.ts:88-90` slices short 20-bit `kid` (`sha256:<5 hex>`). Three MCP tools (`h2a_sign`, `h2a_attest_comprehension`, `h2a_nhi_attest`) require raw `privateKeyPem` (`tools.ts:219,258,485`). `mcp-central` hosts `N` agent attachments inside one daemon PID (`mcp-central.ts:94`). `remote-agent/keyring.ts` stores `<keyId>.json` (`privateKeyPem`), `node.json`, and `node-key.json` on disk. Open `h2a#689` (`3aa919db21`) guards `org provision --ratified` via detached `PRINCIPAL`-signed `H2AEnvelope`. |
| `engram` JCS preimage serializer | `engram` (`@sentropic/engram` @ `02d0d805bc`): `src/mcp/memory/policy.ts:1262-1300` | `stringifyRfc8785JcsPreservingValidatedStrings` serializes validated `MemoryMutationPreimageV1` to RFC 8785 JCS UTF-8 without mutating strings (`jcs-raw`), duplicating JCS logic alongside `h2a/src/canonical.ts` and `cluster-mesh/src/engram-memory/codec.ts`. |
| Remote `r17` (`WET-2.2`) & Host `r6b` | `spec/SPEC_EVOL_REMOTE_FASTLANE.md` r17 §6 (`wet2TextHash = 54d975b19305d2837e31d40f783731248e3fd8e4ac397c9b9330815022a28bc3`); `.tmp/cm-host/DESIGN.md` r6b §6.2, §6.4, §7.2 | `WET-2.2` defines `(meshId, tenantId)` pair addressing, node + `instances[]` sub-identities, 80-bit base-32 key fingerprints (`XXXX-XXXX-XXXX-XXXX`, Clause 24), request-bound 2FA (`RM-L`), PoP refresh, `90 d` hard expiry, and Clause 27 `2 s` `probeId` active displacement probe. Host r6b defines `EXECUTE`-only `audit.append_event` + `60s` / immediate WORM S3 Object-Lock `cm-audit-anchor` + `FencingAuthorityLedgerV1`, `cm_lease.fence_transaction` `FOR SHARE` commit clamping, and `<= 800 ms < 1 s` `AuthorityLeaseV1` (`650 ms` lease + `150 ms` inline check) — this is Host r6b's own figure; §7.2 of this spec keeps the `650 ms` / `150 ms` parameters and replaces the single `800 ms` figure with an end-to-end account (effect `<= 655 ms`, teardown `<= 955 ms`). `RM-C`/`RM-E`, `M3.4`, and `M4-F` are external prerequisites (`source-gap`). |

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
- **Container engine:** **SQLite in WAL mode (`vault.sqlite`)** via `@sentropic/cluster-mesh/storage/sqlite`. The workstation's local Trust Directory replica (`directory.sqlite`) lives in the **same service-exclusive directory** and is written only by `cm-vaultd` (§2.3, §7.4); `cm-vaultd` creates no file anywhere else (no ticket file, nothing under the owner's home or runtime directory).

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
    readonly state: 'INITIALIZING' | 'STAGED_INACTIVE' | 'ACTIVE' | 'FROZEN_EXPORTING' | 'TRANSFERRED_TOMBSTONED'; // STAGED_INACTIVE: transfer target before activation (§4.2)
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
   - **Ordinary Workstation Unlock (`L0`/`L1` signing & Master Agent bootstrap):** Gated by the **Native OS System Authentication Service** and unwrapped **solely inside the dedicated `cm-vaultd` service principal** (never stored in a user-readable D-Bus keyring, kernel `@u` keyring, or user-SID DPAPI blob). **Owner presence is always a verifiable, request-bound result (`r3`):** every owner prompt — unlock, identity approval (§1.4), operator grant, takeover, migration, passphrase — yields an `OwnerPresenceProofV1 { kind: 'cm-vault-owner-presence/v1', vaultId, purpose, requestDigest, peer: { pid, startTime, exe }, nonce, expiresAt }` that `cm-vaultd` itself can check (a system-bus Polkit authority answer for that exact subject and action on Linux; credentials validated by the service, or a signature by a presence-gated hardware key over `nonce`, on Windows and macOS). A bare "approved" message from a process of the owner's account is never accepted. Per OS:
     - **Linux (`M-1` closure):**
       - *Interactive password verification:* **Polkit** (`org.freedesktop.PolicyKit1.Authority.CheckAuthorization` on the system D-Bus for action `ca.sent-tech.cluster-mesh.vault.unlock`, policy `auth_self`, invoked by `cm-vaultd` against the caller's verified `unix-process` `(pid, startTime, uid)` subject via `polkit-gnome`/`polkit-kde` or `pkttyagent` over SSH). Polkit verifies the owner's Linux login password via PAM; neither `cm-vaultd` nor any agent ever receives the password.
       - *Service-exclusive `OS_KEK` custody (NO `org.freedesktop.secrets`, NO `KEY_SPEC_USER_KEYRING` `@u`):* Because `org.freedesktop.secrets` and `@u` are readable by any co-resident `uid 1000` process once unlocked, `OS_KEK` is **never** placed in the user's desktop keyring or `@u`. Instead, `OS_KEK` lives in `/var/lib/sentropic/cm-vault/<ownerUid>/os-kek.cred` (`0600 cm-vault:cm-vault`), sealed via **`systemd-creds encrypt --with-key=auto` (TPM 2.0 PCR7/host key when TPM2 is present, or `0400 root:root` `/var/lib/systemd/credential.secret` host key)** and exposed to `cm-vaultd.service` via `LoadCredentialEncrypted=`. `cm-vaultd` (`User=cm-vault`) unwraps `VRK` into `memfd_secret(FD_CLOEXEC)` RAM **only after** Polkit returns `is_authorized = true` for `ownerUid`. On headless containers/servers without Polkit, `cm-vaultd` unwraps via projected `0400` systemd/K8s credential or interactive `systemd-ask-password`.
     - **Windows (`M-2` closure):**
       - *Explicit cryptographic boundary:* **Neither TPM 2.0 nor Windows CNG supports `Ed25519` (`EdDSA`)**. CNG (`MS_PLATFORM_CRYPTO_PROVIDER` TPM 2.0 when available, fallback `MS_KEY_STORAGE_PROVIDER` `KeyIso` in `lsass.exe`, machine/service key container ACL'd **exclusively** to `NT SERVICE\cm-vaultd` and `SYSTEM` with `NCRYPT_ALLOW_EXPORT_FLAG = 0`) holds **only a non-exportable RSA-2048-OAEP / P-256 ECDH wrapping key** that seals the 256-bit `OS_KEK` (paired with `CryptProtectData(..., CRYPTPROTECT_LOCAL_MACHINE)` + service-SID entropy inside `NT SERVICE\cm-vaultd`, **never** user-scoped DPAPI). All `Ed25519` signing keys are unwrapped strictly inside `NT SERVICE\cm-vaultd` RAM (`VirtualLock` + `CryptProtectMemory(..., CRYPTPROTECTMEMORY_SAME_PROCESS)`).
       - *Interactive password/PIN/biometric verification (Session 0 corrected in `r3`, Carbon `R2-M2`):* `NT SERVICE\cm-vaultd` runs in non-interactive **Session 0 and cannot display any credential UI itself**. When an interactive client requests unlock over the Named Pipe, `cm-vaultd` verifies `UserSID === ownerOsPrincipal` through `ImpersonateNamedPipeClient` + token inspection (and `GetNamedPipeClientProcessId`), then launches the signed helper `cm-vault-consent.exe` **into the caller's Session `N`** (`WTSQueryUserToken` + `CreateProcessAsUser`). The helper only collects: (a) a password through `CredUIPromptForWindowsCredentialsW` with `CREDUIWIN_SECURE_PROMPT` (Secure Desktop), returning the packed authentication buffer that **the service validates itself** (`LogonUserW`); or (b) a Windows Hello gesture expressed as a **signature over the service's nonce by a Hello-protected key** (`Microsoft Passport Key Storage Provider`) whose public key was registered at `cm-vault init`. The service unwraps `VRK` only on a credential it validated or a signature it verified; a `UserConsentVerifier` boolean, forgeable by any program in the user session, is never an input.
     - **macOS (`N-3` closure):**
       - `cm-vaultd` ships as an **Apple-signed, notarized native binary / Node Single Executable Application (SEA)** running as LaunchDaemon `/Library/Application Support/Sentropic/cm-vaultd` (`_cmvault`), compiled with **Hardened Runtime**, **without** `com.apple.security.get-task-allow`, and with arbitrary JS CLI flags (`--eval`, `--require`, `NODE_OPTIONS`, `ELECTRON_RUN_AS_NODE`) disabled at compile/launcher level. `OS_KEK` is wrapped by a non-exportable P-256 Secure Enclave / System Data Protection Keychain key (`kSecAttrTokenIDSecureEnclave`, `kSecAttrAccessGroup` bound to the signed binary's code requirement) unlocked after owner presence is proven for `ownerUid`. Like the Windows service, the LaunchDaemon has no GUI session: a per-user signed LaunchAgent helper shows the **`LocalAuthentication.framework`** prompt (Touch ID or login password), and the result reaches the daemon as a **signature over the daemon's nonce by a Secure Enclave key created with `kSecAccessControlUserPresence`** (public key registered at `cm-vault init`), never as a boolean.
   - **Critical Acts (`L3`) & Vault Recovery / Transfer (`OWNER-ANSWERS.md` Q4):** Dual-wrapped! In addition to the Native OS Service (and WebAuthn Passkey `passkey-fresh` for online escalations/transfers), `cm-vaultd` holds a second wrapping slot encrypted under `Passphrase_KEK = Argon2id(ownerPassphrase, passphraseSalt, m=64MiB, t=3, p=4)`. Critical acts (`L3`) require a fresh passphrase proof verified against `passphraseCommitmentBase64Url` (collected via the native OS prompt path above / TTY direct to `cm-vaultd`, rate-limited inside `cm-vaultd` to `5` attempts per `15 min`, persisted counter `fsync`ed in `vault_meta` *before* Argon2id evaluation). The outcome leaves `cm-vaultd` only as an act-bound local ticket and, for remote verifiers, as an **`OVSK`-signed `PassphraseAttestationV1`** (§2.1 item 4) — never as a `passphraseVerified` flag.
   - **Server `cm-host` Nodes:** Server-side `cm-vaultd` unwraps node/issuer keys via a `0400` projected K8s Secret / KMS slot (`vap-cm-workload-isolation`, `cm-host` §5.3), while user/owner mandate approvals still require the owner's remote WebAuthn Passkey (`passkey-fresh`) + Passphrase for `L3`.

2. **Chained Encryption under the Owner's Initial Signature (`OWNER-ANSWERS.md` Q3):**
   - **Step A — Owner Initial Signature (`OwnerRootAnchorV1`):** At `cm-vault init`, after native OS authentication + passphrase setup, `cm-vaultd` generates `VRK` (`32 B`) and `OVSK` (`Ed25519`, `ovskKid = spkiSha256(ovskPublicKeyPem)`), signs `OwnerRootAnchorV1 { kind: 'cm-vault-owner-root/v1', vaultId, nodeId, trustDomain, ovskKid, ovskPublicKeyPem, createdAt }`, and seals `OVSK` under `HKDF-SHA256(VRK, vaultId, 'cm-vault/ovsk/v1', 32)`. Upon online mesh attachment, `attestVaultRoot` (§5.3) anchors `ovskPublicKeyPem` in the Trust Directory.
   - **Step B — Master Agent Validation (`depth = 1`, `mode = 'master'`):** The owner validates a Master Agent (`masterInstance`, e.g., the workstation's root `h2a` conductor) through the native OS prompt. `cm-vaultd` generates `MasterSigningKey` (`Ed25519`, `kid_master = spkiSha256`) and a 256-bit `MasterChainKey` (`MCK`), constructs `DelegationLinkV1 { kind: 'cm-vault-delegation-link/v1', version: 1, vaultId, vaultEpoch, linkId, mode: 'master', depth: 1, parentInstance: 'owner', parentKid: ovskKid, childInstance: masterInstance, childKid: kid_master, childPublicKeyPem, issuedAt }`, signs `JCS(DelegationLinkV1)` with **`OVSK`**, and wraps `(MCK, MasterSigningKey)` under `HKDF-SHA256(VRK, linkDigest, 'cm-vault/master-wrap/v1', 32)` with `AAD = JCS(DelegationLinkV1)`.
   - **Step C — Worker Agent Chained Validation (`depth = 2`, `mode = 'chained'`):** An active Master Agent holding its valid single-holder lease (§1.4) requests key creation/unlock for a worker agent `workerInstance`. `cm-vaultd` verifies `OVSK` → `Master` link validity, constructs `DelegationLinkV1 { ..., mode: 'chained', depth: 2, parentLinkDigest: masterLinkDigest, parentInstance: masterInstance, parentKid: kid_master, childInstance: workerInstance, childKid: kid_worker, childPublicKeyPem, issuedAt }`, signs it with **`MasterSigningKey`** (an internal `cm-vaultd` operation: the mandatory `kind: 'cm-vault-delegation-link/v1'` discriminator is refused by every `sign()` purpose schema of §2.1, so a Master can never be made to sign a delegation link through the signing port), and wraps `WorkerSigningKey` under **`HKDF-SHA256(MCK, masterLinkDigest, 'cm-vault/worker-wrap/v1:' + workerInstance, 32)`**.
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
3. **Mandatory Same-UID Inter-Agent Hardening & Explicit Signing-Oracle Boundary (`M-1.4`; `r3`: GPT `R2-M1`):**
   - **Kernel `ptrace_scope` requirement on Linux:** Because all agents share `uid 1000`, `sysctl kernel.yama.ptrace_scope >= 1` is elevated from informational to a **required workstation security control** (`h2a doctor` emits `ERROR` when `ptrace_scope == 0`, preventing a non-ancestor worker agent from `ptrace`-attaching to `mcp-central` or the Master conductor).
   - **Process-level hardening without OS accounts (`r3`):** Q3 rules out one OS *account* per agent; it does not rule out hardening each agent *process*. Every `h2a` runtime process that holds a vault connection (launcher/conductor, `h2a mcp-serve`, `shim-bridge`, `mcp-central`) therefore runs **non-dumpable** (`prctl(PR_SET_DUMPABLE, 0)` through the vault client's native shim, which denies same-UID `ptrace` and `/proc/<pid>/mem` access even to ancestors) with `PR_SET_NO_NEW_PRIVS`. On Linux `>= 5.13` the launcher additionally applies a Landlock ruleset (profile `agent-sandbox/v1`) to each worker agent tree, denying writes to the `h2a`/`cluster-mesh` install tree, to the launcher's configuration, and to other agents' runtime directories. Windows uses the restrictive process DACL and service-owned Job Object of §1.4; macOS relies on Hardened Runtime for shipped binaries. `h2a doctor` reports `sandbox: enforced | unavailable` per agent. This narrows the attack surface; it is **not** claimed to be a per-agent trust boundary.
   - **Explicit residual boundary of the single OS account (what `r3` closes and what it does not):**

     | A hostile process running under the owner's account… | Status in `r3` |
     |---|---|
     | reads a private key seed, `VRK`, `MCK`, a `refreshToken`, the vault file or the local directory file | **Cannot** — they never leave the service principal (items 1–2, §1.1). |
     | edits or rolls back the local Trust Directory replica | **Cannot** — service-owned and watermark-protected (§2.3, §7.4). |
     | acquires an identity by copying a ticket, a token or an environment variable | **Cannot** — no bearer artifact exists; authorizations are bound by the kernel to one process tree, attachment tokens to one named process (§1.4). |
     | acquires an identity with no launcher authorization for its own process tree and no owner prompt | **Cannot** (`UNTRUSTED_HOLDER_REFUSED`). |
     | obtains an `L2` or `L3` signature | **Cannot** — needs an IdP-signed step-up and, for `L3`, an `OVSK` passphrase attestation, both bound to the exact act (§2.1 item 4). |
     | obtains a signature over bytes outside the nine closed schemas, or with another instance's key | **Cannot** (§2.1 items 2–3). |
     | **alters code or configuration that the Master/launcher process loads** (user-writable install tree, dotfiles, `NODE_OPTIONS`-style environment), or injects into that process where hardening is unavailable | **Can** — it then acts *as that Master*: it can authorize workers and obtain `L0`/`L1` signatures within the closed schemas while the vault is unlocked. **This is the remaining signing-oracle risk.** |
     | shows the owner a misleading reason to approve a native prompt | **Can** attempt — the prompt displays the requesting executable, pid and identity; the decision rests with the owner. |
     | denies service (floods requests, holds connections) | **Can** — rate limits bound it; nothing is disclosed. |

     Removing the "alters the Master's code" row entirely requires an OS-enforced boundary between agents (separate accounts or mandatory sandbox profiles for all agent code). The owner's Q3 ruling excludes separate accounts; `r3` does not pretend otherwise and records the row as a **boundary of the ruling**. Detection is provided instead: every authorization, acquisition, refusal and takeover is written to the service-owned, hash-chained `vault_audit` with `(pid, startTime, executable)`, and `h2a doctor` lists live holders.
4. **Host Root-Escalation Precondition (`SG-6`):**
   - `root` (`CAP_SYS_PTRACE` / `SYSTEM`) can read any user-space service. Workstation setup requires password-gated `sudo` (**never** `NOPASSWD` for agent shells) and no unmediated rootful `docker.sock` exposure (`h2a doctor` check).

### 1.4 Attachment-Scoped Single-Holder Identity Lease, Process-Bound Bootstrap & Copy Takeover (`G1`, `M-4`; `r3`: GPT `R2-M1`, Carbon `R2-M2`)

```mermaid
stateDiagram-v2
  [*] --> Unbound: Identity attested in vault
  Unbound --> HeldByA: acquireIdentityLease(id, spawnAuthorization | ownerApproval | attachmentBind) on dedicated connA -> epoch = E+1
  HeldByA --> HeldByA: sign() on connA when holder process alive & epoch == E+1
  HeldByA --> HeldByA: connX outside the authorized process tree attempts acquire(id) -> UNTRUSTED_HOLDER_REFUSED / HOLDER_BUSY
  HeldByA --> HeldByA: connA (or same holder process) requests id2 -> IDENTITY_ALREADY_BOUND_TO_HOLDER
  HeldByA --> HeldByB: Authorized copy connB presents Master/Owner IdentityTakeoverProofV1 -> epoch = E+2, fence connA
  HeldByB --> HeldByB: Stale sign() on connA (epoch E+1) -> HOLDER_SUPERSEDED
  HeldByB --> Unbound: connB EOF, holder process exit, fenceHolder(), or releaseIdentityLease()
```

`cm-vaultd` enforces caller-to-identity exclusivity on top of `CanonicalInstanceOwnershipV1` (`packages/cluster-mesh/src/storage/instance-ownership.ts:63-131`), resolving both `mcp-central` multiplexing (`G1`) and third-party CLI `O_CLOEXEC` FD-stripping (`M-4.4`).

> [!IMPORTANT]
> **`r3` bootstrap rule (`B0`):** no identity is ever acquired by presenting a *bearer artifact*. `r2`'s spawn-ticket secret (a `0600` file readable by every process of the shared OS account) is **removed**: there is no ticket file, no ticket secret, and `cm-vaultd` writes nothing outside its own service directories (which also removes the `ProtectHome=yes` vs `$XDG_RUNTIME_DIR` / `%LOCALAPPDATA%` contradiction). Every acquisition derives from exactly one of: **(a)** an authorization issued by an authenticated launcher and bound by the kernel to one target process tree, or **(b)** a request-specific owner approval through the native OS prompt.

1. **Kernel Peer Credentials + Attachment-Scoped Holder Unit (`G1`):**
   - On every IPC connection `connId`, `cm-vaultd` reads kernel peer credentials (Linux: `getsockopt(SO_PEERCRED)` `uid`/`pid`, pinned with `pidfd_open(pid)` and `/proc/<pid>/stat` field 22 `starttime`; Windows: `GetNamedPipeClientProcessId` + `ImpersonateNamedPipeClient` token `UserSID` + `GetProcessTimes` `CreationTime`; macOS: `LOCAL_PEERTOKEN` audit token `(pid, pidversion)` + `proc_pidinfo` `pbi_start_tvsec`). Any caller whose `uid`/`UserSID !== ownerOsPrincipal` is disconnected immediately. A peer whose pid cannot be resolved in the service's PID namespace (agent inside another PID namespace) is refused (`UNTRUSTED_HOLDER_REFUSED`).
   - The **holder unit** of a standalone CLI/worker (`stdio.ts`) is `(holderPid, holderStartTime)` of its own connection. The holder unit of an agent attached through the shared `mcp-central` daemon (`N` attachments in one PID, `h2a:mcp-central.ts:94`) is `(shimPid, shimStartTime, attachmentId)`, reached through one **dedicated IPC socket `conn_i` per attachment** (mode `attachment-bind` below). `cm-vaultd` watches `conn_i` EOF, shim liveness and `mcp-central` liveness; any of the three ending releases the lease.

2. **Four Bootstrap Modes, None of Which Carries a Transferable Secret (`G1`, `M-4.4`, GPT `R2-M1`):**

   | `bootstrap.mode` | Who may use it | What `cm-vaultd` verifies before granting the lease | Why another same-account process cannot reuse it |
   |---|---|---|---|
   | **`spawn-authorization`** | A child process tree started by an **authenticated launcher**: a process already holding a live lease (a Master Agent for its `chained` workers; an owner-approved conductor for itself). | (1) The launcher called `authorizeSpawn({ instance, childPid, attachmentId?, ttlMs <= 30_000 })` **on its own lease-bound connection**; (2) at that call, the kernel reported `childPid` as a direct child of the launcher's verified peer pid and owned by `ownerOsPrincipal`, and `cm-vaultd` pinned `(childPid, childStartTime)`; (3) the connection redeeming the authorization has a kernel peer that **is that child or a live descendant of it** (ancestor walk `<= 8` hops, every hop pinned by pid + start time; a hop reparented to `init`/a subreaper fails closed); (4) same `instance`, launcher lease still at the same `holderEpoch`, authorization pending and unexpired. Redemption burns it (single-use). | The authorization is a record in `cm-vaultd` RAM keyed by an opaque non-secret `authorizationId`; holding the id grants nothing. A process outside the authorized tree is refused `UNTRUSTED_HOLDER_REFUSED` (audited `vault.bootstrap.refused`) and the authorization stays pending for the legitimate child. |
   | **`owner-approval`** (replaces `r2` `interactive-os-session`) | Any process with no launcher authorization: human-started CLIs (`h2a coach ratify`, `h2a keys`, `h2a-rt:enroll.ts`), the first Master Agent of a session, `owner-exception` agents. | A **fresh native OS owner approval for this one acquisition, whatever the identity** (ordinary workers included). An active OS login session (`sd_pid_get_session` / `LogonSessionId` / `audit_session_self`) is only a precondition, never an authentication. The prompt displays `instance`, chain mode / role class, and the requesting executable path + pid. The approval is an `OwnerPresenceProofV1` (§1.2) bound to `(vaultId, connId, peerPid, peerStartTime, instance, requestDigest, nonce)`, valid `<= 60 s`, single-use. | The proof is bound to the requesting connection and process; it cannot be presented from another connection. |
   | **`attachment-bind`** | The shared `mcp-central` daemon, on behalf of one attachment. | The shim (`shim-bridge.js:528`, inside the agent's authorized tree) first calls `mintAttachmentBindToken({ instance, attachmentId, redeemer, bootstrap })` on its **own** connection, where `bootstrap` is one of the three other modes and `redeemer = (pid, startTime)` of the `mcp-central` process the shim is connected to (read by the shim from its own socket's kernel peer credentials). `cm-vaultd` verifies the shim per that mode, then returns a `32 B` CSPRNG token (`<= 10 s`, single-use). `mcp-central` opens `conn_i` and calls `acquireIdentityLease({ bootstrap: { mode: 'attachment-bind', attachmentBindToken }, attachment })`; `cm-vaultd` requires the kernel peer of `conn_i` to equal `redeemer` exactly. | The token is redeemable **only by the named `mcp-central` process**; a copy held by any other process fails the peer check. |
   | **`takeover`** | An authorized copy that becomes the agent (Invariant 3). | A signed `IdentityTakeoverProofV1` naming the target process (below). | The proof names `(targetHolderPid, targetHolderStartTime)`; the kernel peer must match. |

   - **Why this survives commercial CLIs that close every inherited FD:** the launcher spawns `claude` / `codex` / `agy` (the authorized root); that CLI spawns `h2a mcp-serve` with all FDs `> 2` closed; the grandchild opens a fresh connection to `/run/sentropic/cm-vaultd.sock` and is recognised by its ancestry. Nothing is inherited, read from disk, or passed as a secret. `H2A_VAULT_SPAWN_AUTH=<authorizationId>` may be passed in env/config as a lookup hint; when absent, `cm-vaultd` resolves the pending authorization by `(instance, ancestor)`.
   - **Per-OS process-tree verification primitive:**
     - *Linux:* `pidfd`-pinned `(pid, starttime)` + `/proc/<pid>/stat` `ppid` chain.
     - *macOS:* audit token `(pid, pidversion)` + `proc_pidinfo` `pbi_ppid` chain.
     - *Windows:* the parent field of a process is forgeable by a same-user process (`PROC_THREAD_ATTRIBUTE_PARENT_PROCESS`), so ancestry is **not** used. The launcher creates the child `CREATE_SUSPENDED` with a process DACL denying `PROCESS_CREATE_PROCESS | PROCESS_DUP_HANDLE | PROCESS_VM_WRITE` to the user SID (including an `OWNER RIGHTS` ACE), then `authorizeSpawn` makes `NT SERVICE\cm-vaultd` assign it to a **service-owned Job Object** (the service keeps the only handle with `JOB_OBJECT_ASSIGN_PROCESS`; breakaway disabled) before it is resumed. Redemption requires `IsProcessInJob(peer, job)`. When a third party spawns the agent and the launcher cannot create it this way, the only available mode is `owner-approval`.
   - **Launcher quota & audit:** `authorizeSpawn` is rate-limited per launcher lease (`<= 64` pending, `<= 600` per hour by default, instance-configurable) and every call, redemption, refusal and expiry appends a hash-chained `vault_audit` row with `(launcherInstance, instance, pid, startTime, exe)`.

3. **Three Invariants (`OWNER-ANSWERS.md` Q3):**
   - **Invariant 1 — One Agent Attachment = At Most One Identity:** Each `connId` and each holder unit may hold **at most one** active `instance` lease. Requesting a second `instance` without first calling `releaseIdentityLease` fails closed with **`IDENTITY_ALREADY_BOUND_TO_HOLDER`**. (`mcp-central` holds `N` distinct `conn_i` sockets tied to `N` distinct shim processes without collision.)
   - **Invariant 2 — One Identity = At Most One Live Holder:** `cm-vaultd` maps `instance -> { holderEpoch: u64, connId, holderPid, holderStartTime, attachmentId? }`. While `connId` is open and the holder unit is live, `instance` has at most one holder.
   - **Invariant 3 — Takeover on Authorized Copy vs Refusal of Untrusted Attempt:**
     - **Authorized copy (`mode: 'takeover'`):** a copied/resumed session that legitimately becomes the agent presents a signed **`IdentityTakeoverProofV1`** (`{ kind: 'cm-vault-takeover/v1', vaultId, instance, targetHolderPid, targetHolderStartTime, previousEpoch, nonce, expiresAt }`) signed by the **Master Agent** (for its chained workers), produced by an **owner approval** (`OwnerPresenceProofV1`), or minted as a single-use handoff proof by the outgoing holder before `handover`/`shim-bridge` reload. `cm-vaultd` checks that the kernel peer equals the named target, atomically advances `holderEpoch = nextU64(holderEpoch)`, binds `conn_new`, fences `conn_old` (subsequent calls fail **`HOLDER_SUPERSEDED`**), and records `vault.lease.takeover`.
     - **Untrusted attempt:** any connection without a matching process-bound authorization, a fresh owner approval, or a valid takeover proof fails immediately with **`UNTRUSTED_HOLDER_REFUSED`** (or **`HOLDER_BUSY`**), mutating zero state.

4. **Forced Lease Severance (`SG-7`, restores the `r1` `h2a_remote_kill` gap dropped in `r2`):** `VaultAdminPort.fenceHolder({ instance, reason, authorization })` advances `holderEpoch` and closes the holder's connection without designating a successor. It is authorized like `revokeInstanceKey` (§2.1: self, parent Master, signed directory command, or owner approval) and is what `h2a_remote_kill` (`h2a:runtime/mcp/tools.ts:1093`, `server.ts:698`) calls for every identity lease and node-seat holder lease of the killed session; a holder whose process has already exited is released automatically by the liveness watch.

5. **What this does not close:** the residual `L0`/`L1` signing-oracle boundary of the shared OS account is stated in §1.3.3; it is a boundary of the owner's Q3 ruling, not a property this section claims to remove.

### 1.5 Vault Contents: Full-Width `spkiSha256` Mandate Keys & Enrolled Seats (`G2`, `G3`)

| Vault Table | Key / Primary Index | Sealed Payload (`AES-256-GCM`) & Plain Metadata | Authority & Lifecycle Rules |
|---|---|---|---|
| `vault_keys` | `(trust_domain, spiffe_id, kid)` | Sealed: `32-byte Ed25519 seed`. Metadata: `instance`, `keyKind` (`'owner-root' \| 'mandate-instance' \| 'wet-node' \| 'wet-instance'`), `publicKeyPem`, `spkiSha256` (`sha256:<64 hex>` over 44B Ed25519 SPKI DER), `legacyShortKid?` (`sha256:<5 hex>`), `fingerprintHex16` (`live.ts:179`), `fingerprintBase32` (`WET-2.2` Clause 24 `XXXX-XXXX-XXXX-XXXX`), `custodyProvenance` (`'vault-generated' \| 'imported-legacy-plaintext'`, §3.2), `chainMode` (`'owner-root' \| 'master' \| 'chained' \| 'owner-exception' \| 'node'`), `parentKid`, `parentLinkDigest`, `status` (`'active' \| 'revoked' \| 'superseded_by_transfer' \| 'quarantined_unregistered'`), `createdAt`, `revokedAt?`. | **Collision-free `kid` (`G2`):** For all `owner-root` and `mandate-instance` keys, canonical `kid === spkiSha256` (256 bits; eliminates the ~347 birthday collisions of 20-bit `sha256:<5 hex>` across 26,964 keys). For `WET-2.2` keys, `kid === fingerprintBase32` (80 bits). Private seed never leaves `cm-vaultd`. |
| `vault_delegation_links` | `link_id` (`sha256:<64 hex>`) | `DelegationLinkV1` + parent Ed25519 signature + wrapped `MCK` (for `mode = 'master'`). | Verified from `OVSK` down to leaf on every key unlock. |
| `vault_node_seats` (`WET-2.2` §6, `G3a`) | `(mesh_id, tenant_id, enrolment_ref)` | Metadata + Sealed link state: `endpoint`, `userId`, `nodeId`, `keyId` (-> `vault_keys`), `usages[]`, `workspaceScope`, `approvedAt`, `hardExpiresAt`, `refreshExpiresAt`, `status` (`'live' \| 'step-up-required' \| 'refresh-expired' \| 'hard-expired' \| 'revoked'`), `boundInstances[]` (`{ instanceId, kid, status }`). | Replaces `h2a:runtime/remote-agent/{keyring.ts,node-key.ts}` plaintext `0600` JSON files. Enforces exclusive trunk-holder lease per `enrolmentRef` inside `cm-vaultd` (`WET-2.2` Clause 17) via `VaultNodeSeatPort` (§2.1). |
| `vault_llm_seats` (`@sentropic/llm-mesh`) | `seat_ref` | Validated `SeatBundleV1` (`identity`, `provenance`, `authority`, `credentialClass`, `lifecycle: { epoch, generation, operationId, ... }`, `meshUse`) + AEAD-sealed `PreparedCredential` (`accessToken`, `refreshToken?`, `staticApiKey?`, `museDeviceAccessToken?`). | Replaces `~/.sentropic/llm-mesh-keyring/{*.json,.key}` (`encrypted-file-keyring.ts:345`). Implements `VaultKeyringAdapter`; non-custodian projections strip all refresh/secret fields (`seat-bundle.ts:301-335`). |
| `vault_connector_secrets` | `custody_ref` | Sealed `ConnectorCapabilityV1` (`connector-custody.ts:50-53`). | Local workstation personal connector custody under `VRK`. |

### 1.6 Build Lots for Part 1 (Split by OS Platform — `M-8`, `GPT-5`)

Because `rules/MASTER.md` runs standard CI inside Linux Docker containers (`<= 150`-line atomic commits) and Windows/macOS native OS security stacks require dedicated OS CI runners, `L3a` is split into four orthogonal lots (`L3b`/`L3c` unblock as soon as `L3a-core + L3a-linux` pass). Estimates are the `r3` figures of the §9 ledger.

- **Lot `L3a-core` — Vault SQLite AEAD Container, Chained `OVSK → MCK → WK` Crypto, Closed Per-Purpose Signing Guard, Process-Bound Authorization Registry & Lease State Machine (`20–28 h`, `sentropic`):**
  - **Files:** `packages/cluster-mesh/src/vault/{contracts.ts,format.ts,crypto-chain.ts,signing-guard.ts,signing-purpose-schemas.ts,lease-registry.ts,spawn-authorization.ts,ipc-protocol.ts,ipc-client.ts,index.ts}`, `packages/cluster-mesh/package.json` (`./vault` export + minor bump), `packages/cluster-mesh/tests/vault/{crypto-chain.spec.ts,signing-guard.spec.ts,single-holder-lease.spec.ts}`, `packages/cluster-mesh/tests/fixtures/signing-shapes.h2a-6c681f3d74.vector.json`.
  - **Public API:** `VaultAdminPort`, `VaultSigningPort` contracts, pure lease, authorization & chain state machines, `openVaultClient`.
  - **Behavioural RED Tests:**
    1. *Chained revocation:* revoking `kid_master` / `MCK` causes `sign()` on all `depth = 2` worker keys under that master to fail `KEY_REVOKED`, while `depth = 1` `owner-exception` keys continue signing.
    2. *AAD tamper:* swapping encrypted key blobs between two rows in `vault.sqlite` fails GCM authentication (`VAULT_CORRUPT_OR_TAMPERED`).
    3. *Attachment-scoped leases (`G1`):* (a) one holder unit requesting `id2` while holding `id1` fails `IDENTITY_ALREADY_BOUND_TO_HOLDER`; (b) `mcp-central` opening `conn1` (shim 1) for `id1` and `conn2` (shim 2) for `id2` succeeds; (c) a connection with no authorization fails `UNTRUSTED_HOLDER_REFUSED`; (d) `IdentityTakeoverProofV1` bumps `epoch` and fences `conn1` (`HOLDER_SUPERSEDED`); (e) `fenceHolder` severs the lease with no successor.
    4. *Closed per-purpose guard (GPT `R2-M2`, Carbon `R2-M1`):* for each of the nine purposes, the matching fixture shape from `signing-shapes.h2a-6c681f3d74.vector.json` signs and **every other purpose's shape is refused** under it (`9 × 8` negative cells, `PURPOSE_ARTIFACT_MISMATCH`); an `H2AEnvelope<H2AMandateV2>` submitted under `cm-invocation-pop` is refused; a `keyRef` resolving to another instance's key fails `KEY_REF_NOT_OWNED`; an object whose `kind` starts with `cm-vault-` is refused under every purpose.
    5. *Escalation proofs are request-bound and single-use (GPT `R2-M2`):* an `L3` mandate signs only with a `StepUpProofV1` and a passphrase ticket both bound to `sha256(canonicalBytes)`; replaying either on a second `sign()` or on different bytes fails `STEP_UP_REQUIRED` / `CRITICAL_PASSPHRASE_REQUIRED`.
- **Lot `L3a-linux` — Linux `cm-vaultd` System Service (`cm-vault`), Non-Dumpable Native Wrapper, Polkit, `systemd-creds`/TPM2 & Process-Tree Verification (`24–34 h`, `sentropic`):**
  - **Files:** `packages/cluster-mesh/src/vault/{daemon.ts,os-unlock-linux.ts,process-tree-linux.ts,owner-presence-linux.ts}`, `packages/cluster-mesh/native/cm-vaultd-launcher-linux.c`, `packages/cluster-mesh/assets/systemd/{cm-vaultd.service,ca.sent-tech.cluster-mesh.vault.policy}`, `packages/cluster-mesh/tests/vault/{daemon-isolation-linux.spec.ts,process-bound-bootstrap-linux.spec.ts}`.
  - **Behavioural RED Tests:**
    1. *Same-UID file & memory denial:* unprivileged `uid 1000` test process attempting `open('/var/lib/sentropic/cm-vault/1000/vault.sqlite')`, a write to `/var/lib/sentropic/cm-vault/1000/directory.sqlite`, `open('/proc/<cm-vaultd-pid>/mem')`, or `ptrace(PTRACE_ATTACH)` receives `EACCES`/`EPERM`; zero keys appear in `keyctl show @u` or D-Bus Secret Service.
    2. *Process-bound bootstrap (GPT `R2-M1`):* (a) a grandchild spawned with all FDs `> 2` closed (`close_range`) acquires its lease through `spawn-authorization`; (b) a **sibling** `uid 1000` process that knows `authorizationId` is refused `UNTRUSTED_HOLDER_REFUSED` and the legitimate child still succeeds afterwards; (c) a second redemption fails; (d) a child reparented to a subreaper fails closed; (e) an `attachment-bind` token replayed from a process other than the named redeemer is refused.
    3. *No service write outside service directories (Carbon `R2-M2`):* with `ProtectHome=yes` active, a full bootstrap + migration + sign cycle completes and an `strace -f` of `cm-vaultd` shows zero `open`/`unlink` under `/home`, `/root` or `/run/user`.
    4. *Owner approval for any identity:* `owner-approval` for an ordinary worker instance triggers the Polkit prompt (test agent) and fails `UNTRUSTED_HOLDER_REFUSED` when the prompt is declined.
- **Lot `L3a-windows` — Windows `NT SERVICE\cm-vaultd`, Named-Pipe Impersonation, CNG Service Key, Session-`N` Credential Broker & Job-Object Bootstrap (`34–48 h`, `sentropic`, Windows CI runner + `BRxx-EXn` workflow scope exception):**
  - **Files:** `packages/cluster-mesh/src/vault/{os-unlock-windows.ts,process-tree-windows.ts,owner-presence-windows.ts}`, `packages/cluster-mesh/native/{cm-vaultd-service-win.cc,cm-vault-consent-win.cc}`, `packages/cluster-mesh/tests/vault/daemon-isolation-windows.spec.ts`.
  - **Behavioural RED Tests:** medium-integrity user-SID process attempting `OpenProcess(PROCESS_VM_READ | WRITE_DAC)` on `cm-vaultd.exe` or reading `%ProgramData%\Sentropic\ClusterMesh\vault\<SID>\vault.sqlite` receives `ERROR_ACCESS_DENIED`; `OS_KEK` unwraps via service CNG RSA/ECDH key (never claiming CNG Ed25519); the Session 0 service never calls `UserConsentVerifier` / `CredUI` itself and refuses an owner-presence result that is not a verifiable `OwnerPresenceProofV1` (a forged "approved" message from a user-context process is rejected); a process created with a spoofed parent is refused at redemption.
- **Lot `L3a-macos` — macOS Signed Hardened Runtime SEA / LaunchDaemon (`_cmvault`), User-Presence Key & Secure Enclave (`24–34 h`, `sentropic`, macOS CI runner + `BRxx-EXn` workflow scope exception):**
  - **Files:** `packages/cluster-mesh/src/vault/{os-unlock-macos.ts,process-tree-macos.ts,owner-presence-macos.ts}`, `packages/cluster-mesh/native/cm-vaultd-macos.mm`, `packages/cluster-mesh/tests/vault/daemon-isolation-macos.spec.ts`.
  - **Behavioural RED Tests:** `codesign -dv --entitlements -` confirms Hardened Runtime with zero `get-task-allow` and disabled `NODE_OPTIONS`; same-UID process `task_for_pid` is denied; an owner-presence result without a valid user-presence-key signature over the request nonce is refused.
- **Lot `L3b` — `VaultSigningPort`, `VaultNodeSeatPort` (`WET-2.2`) & `VaultKeyringAdapter` (`SeatBundleV1`) (`16–22 h`, `sentropic`, depends on `L3a-core + L3a-linux`):**
  - **Files:** `packages/cluster-mesh/src/vault/{signing-port.ts,node-seats.ts,llm-seats.ts,keyring-adapter.ts,bind-custody-signing-port.ts}`, `packages/cluster-mesh/src/nhi.ts` (replace `--private-key` with `--key-ref`), `packages/cluster-mesh/tests/vault/{signing-port.spec.ts,enrolled-seats.spec.ts}`.
  - **Public API:** `VaultSigningPort`, `VaultNodeSeatPort`, `VaultLlmSeatPort`, `createVaultKeyringAdapter`, `bindCustodySigningPort`.
  - **Behavioural RED Tests:**
    1. *Non-exportability:* scanning every IPC frame across keygen, `h2a` signing, `WET-2.2` trunk auth, `owner-terminal` operator grant, and `SeatBundleV1` projection asserts zero occurrence of any 32-byte Ed25519 private seed or OAuth `refreshToken`.
    2. *`revokeInstanceKey` caller authz, bound to its target (`G6`):* worker holding lease for `worker-1` attempting `revokeInstanceKey({ instance: 'master' })` or `revokeInstanceKey({ instance: 'worker-2' })` fails `REVOKE_UNAUTHORIZED`, while revoking its own `worker-1` succeeds and Master revoking `worker-1` (`parentKid === kid_master`) succeeds; a `signed-directory-command` proof whose signed `target`/`reason` differ from the call arguments fails `REVOKE_AUTHZ_TARGET_MISMATCH`.
    3. *`WET-2.2` & `SeatBundleV1` custody:* `proven-custody` revocation on a `keyId` marks every `vault_node_seats` row sharing that `keyId` `revoked` and refuses `signTrunkAuth` while leaving sibling `keyId`s operational; `signTrunkAuth` without the node-seat holder lease fails `NODE_SEAT_HOLDER_REQUIRED`; `bindInstance` for an instance whose identity lease the caller does not hold fails `IDENTITY_MISMATCH`; `SeatBundleV1` consumer projection rejects any nested refresh field (`refresh-material-present`).

---

## 2. CustodySigningPort Contract (`h2a` Consumer Specification — Addendum 2, `G1`–`G6`)

This section is the authoritative cross-repository contract synchronized with `CONSUMER-VIEW-h2a.md`.

### 2.1 Key Reference Grammar, Anti-Oracle Rules & TypeScript Interfaces

1. **Preservation of OQ5 `CustodySigningPort` (`packages/cluster-mesh/src/runtime/custody-types.ts:128-130`) & Key-Referenced Extension:**
   `CustodySigningPort { signCanonical(payload: Uint8Array): Promise<string> }` (`base64url` over a pre-bound single key) remains **unchanged** for OQ5 `BoundedLocalCustodySource`. `@sentropic/cluster-mesh/vault` exports `VaultSigningPort` (aliased as `MandateCustodySigningPort`), `VaultAdminPort`, `VaultNodeSeatPort` (`G3a`), `VaultMigrationPort` (§3), and `bindCustodySigningPort` (declared in the interface block below — the declaration `r2` dropped is restored, GPT `R2-M9`).

2. **Canonical `CustodyKeyRef` Grammar & Full-Width `kid` (`G2`):**
   - Explicit URI form: `cm-key://<vaultId>/<namespace>/<subjectSegment>/<kid>`
     - Mandate / `h2a` instance key (**full 256-bit `spkiSha256`**):
       `cm-key://vault:7f3a.../h2a/claude.my-repo.a1b2c3d4e5f6/sha256:9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08`
     - Owner operator-grant key (`OVSK`, `G3c`):
       `cm-key://vault:7f3a.../owner/owner-terminal/sha256:<64-hex-spki>`
     - `WET-2.2` node key (80-bit Clause 24 base-32 fingerprint):
       `cm-key://vault:7f3a.../wet-node/node:9b1c.../ABCD-EFGH-IJKL-MNOP`
   - Default-active shorthand: when `keyRef` is **omitted** (`undefined`), `VaultSigningPort.sign({ instance, ... })` resolves the active `mandate-instance` signing key bound to `instance` under the caller's live `holderLease`.
   - **Explicit `keyRef` ownership rule (GPT `R2-M2`, `G5`):** when `keyRef` is supplied, `cm-vaultd` resolves it and requires **all** of: `keyRef.vaultId === this vaultId`; the resolved row's `instance === input.instance === callerLease.instance` (or the `OVSK` row for `h2a-operator-grant`); `keyKind` admitted by the purpose (table below); `status === 'active'`; and an intact, unrevoked delegation chain up to `OVSK`. Any miss fails **`KEY_REF_NOT_OWNED`** before a single byte is parsed. A caller can therefore never name another instance's key, a key of another vault, or a superseded key.

3. **Closed Per-Purpose Signing Schemas Inside `cm-vaultd` (`M-4.1`, `G3c`; `r3`: GPT `R2-M2`, Carbon `R2-M1`):**
   `cm-vaultd` **never** acts as a blind Ed25519 oracle over arbitrary bytes. `r2` applied one envelope-shaped check to "every `h2a-*` purpose", which both rejected four real `h2a` payloads and left `cm-invocation-pop` unchecked. `r3` replaces it with one **closed, mutually exclusive schema per purpose**, covering all nine values of `VaultH2ASignInput['purpose']`. Every `sign()` call runs, in this order: (i) `keyRef` ownership (item 2); (ii) `parseCanonicalJcs(canonicalBytes, { ...profile, requireCanonicalWireBytes: true, maxByteLength: 1_048_576 })` with the profile of the row (§8.2); (iii) the row's discriminator and closed checks; (iv) escalation proofs where the row requires them.

   | `purpose` | Signing key (`keyKind`) | Canonical profile | Top-level discriminator (exclusive) | Closed checks (all mandatory) |
   |---|---|---|---|---|
   | `h2a-envelope` | caller's `mandate-instance` | `h2a-live/v1` | object with `protocol === 'sentropic.h2a'` **and** `artifactKind` absent or any registered kind other than `'MANDATE'` and the NHI attestation kind | `actor.instance === input.instance`; no `signatures` key (signing view, `envelope.ts:58-76`); top-level keys ⊆ the `H2AEnvelope` field list (`types.ts:79-101`). |
   | `h2a-mandate` | caller's `mandate-instance` | `mandate/v1` | object with `protocol === 'sentropic.h2a'` **and** `artifactKind === 'MANDATE'` | `actor.instance === input.instance`; the local directory (service-owned, §2.3) shows an active `PRINCIPAL \| EXECUTIF` grant for `input.instance`; body is a closed `H2AMandateV2` (§6.1); when it carries `L2` (`sensitiveActs`) or `L3` (`criticalActs`) rights, the escalation proofs of item 4. |
   | `h2a-nhi-attestation` | caller's `mandate-instance` | `h2a-live/v1` | object with `protocol === 'sentropic.h2a'` **and** `artifactKind ===` the NHI attestation kind | `actor.instance === input.instance`; attested `kid`/`spkiSha256` equals the resolved key. |
   | `h2a-artifact-signature` | caller's `mandate-instance` | `h2a-live/v1` | object with **exactly one** key `artifactHash` (`handlers.ts:535-538`, `cli.ts:1338`) | `artifactHash` matches `^sha256:[a-f0-9]{64}$`. |
   | `h2a-comprehension-attestation` | caller's `mandate-instance` | `h2a-live/v1` | object with `kind === 'comprehension-attestation'` (`comprehension-attestation.ts:6-14`) | exactly the keys `kind, subject, dossierHash, at`; `subject === input.instance`; `dossierHash` matches `^sha256:[a-f0-9]{64}$`; `at` strict RFC 3339. |
   | `h2a-identity-reclaim` | caller's `mandate-instance` | `h2a-live/v1` | top-level JSON **string** (`live.ts:257-259`) | value `=== "identity-reclaim:" + input.instance + ":" + fingerprintHex16(resolvedKey)`. |
   | `h2a-enrollment-proof` | caller's `mandate-instance` | `h2a-live/v1` | object with `type === 'h2a-enrollment-proof-v1'` (`enrollment/ceremony.ts:221,336-347`) | `instance === input.instance`; `publicKeyPem` equals the resolved key's SPKI PEM; no `signature` key. |
   | `h2a-operator-grant` | `OVSK` (`owner-root`), `signature.by = 'owner-terminal'` | `h2a-live/v1` | object with `version === 1` **and** `kind ∈ {'GRANT','REVOKE','RESERVE'}` and **no** `protocol` / `artifactKind` (`operator-grant.ts:58-71`, `subcontractors/grants.ts:27-49`) | `GRANT`: `issuer.instance === 'owner-terminal'`, `issuer.role === 'PRINCIPAL'`, `issuer.keyId === operatorKeyId(OVSK)`; `REVOKE`/`RESERVE`: closed key lists of `grants.ts:48-49`; **always** a fresh owner approval (`OwnerPresenceProofV1`) displaying `kind` and `target`. |
   | `cm-invocation-pop` | caller's `mandate-instance` | `mandate/v1` | object with `kind === 'cm-invocation/v1'` | exactly the keys of `H2AInvocationProofV1` minus `signature` (§6.2); `invocationId` format; `invokedAt` within `±30 s` of `cm-vaultd`'s clock; a non-local `aud` requires fresh online directory state (§2.3). |

   - **Mutual exclusivity is a tested property, not an intention:** the discriminators partition the input space (string vs object; `protocol` present vs absent; `artifactKind` value; `kind` value; `type` value; single-key `artifactHash`). `L3a-core` RED test 4 asserts every one of the `9 × 8` cross cells is refused.
   - **Exact key lists are frozen from source, not from prose:** the closed key list of each row is pinned by `tests/fixtures/signing-shapes.h2a-6c681f3d74.vector.json`, generated from `h2a@6c681f3d74` and executed identically in `sentropic` and `h2a` CI. If a row above and the fixture ever disagree, the fixture (real shipped shape) wins and the row is corrected in a spec amendment.
   - **`keyKind` domain separation:** `wet-*` calls live exclusively on `VaultNodeSeatPort` and require `wet2/` prefix framing. Every structure `cm-vaultd` signs for itself (`OwnerRootAnchorV1`, `DelegationLinkV1`, `IdentityTakeoverProofV1`, `PassphraseAttestationV1`, `MigrationReceiptV1`, `VaultQualificationReceiptV1`, transfer artifacts) carries a top-level `kind: 'cm-vault-…/v1'`, and **no** purpose schema admits a top-level `kind` starting with `cm-vault-`: a caller can never obtain a delegation link or a passphrase attestation through `sign()`.
   - **Uncovered `h2a` call sites fail closed (`SG-8`):** `h2a@6c681f3d74` has further `signCanonical` sites whose payloads match none of the nine purposes (`runtime/drive/consent-tools.ts:42,69`, `runtime/drive/index.ts:261`, `runtime/identity/quarantine-grant.ts:171`, `runtime/identity/quarantine.ts:414`, `runtime/identity/operator-grant.ts:78`). There is **no generic purpose**: until a closed schema is registered for them in `signing-purpose-schemas.ts` (with the cross-cell test extended), they cannot be vault-signed, and the `L3c-1` cutover gate requires a `100 %` call-site-to-schema inventory (§10.1 `SG-8`).

4. **Request-Bound, Single-Use Escalation Proofs (GPT `R2-M2`, Carbon `R2-M4`):**
   A boolean such as `passphraseVerified: true` is **not** evidence. For a mandate carrying `L2` or `L3` acts, and for every `L3` directory command (§5.3), the proofs are cryptographic objects bound to the digest of the act:
   - **`StepUpProofV1` (`L2` and `L3`)** — a compact JWS issued by the Sentropic IdP (`POST /auth/step-up`, `prompt=login`) over `{ kind: 'cm-step-up/v1', jti, userId, actDigest, aud, issuedAt, expiresAt }` with `expiresAt <= issuedAt + 300 s`. `cm-vaultd` verifies the IdP signature and `actDigest === sha256(canonicalBytes)` before signing (`STEP_UP_REQUIRED` otherwise); the verifier of the act consumes `jti` once (§6.2).
   - **`PassphraseAttestationV1` (`L3` only)** — after the owner enters the passphrase in the native prompt and `cm-vaultd` verifies it against `passphraseCommitmentBase64Url`, `cm-vaultd` signs with **`OVSK`**: `{ kind: 'cm-vault-passphrase-attestation/v1', vaultId, ovskKid, actDigest, aud, attestationJti, verifiedAt, expiresAt }` with `expiresAt <= verifiedAt + 120 s`. Remote verifiers check the signature against `directory_vault_roots.ovsk_public_key_pem` of a vault whose `owner_user_id` equals the `StepUpProofV1.userId`, and consume `attestationJti` once. Inside `cm-vaultd`, the local `passphraseTicket` returned by `verifyCriticalPassphrase` is bound to the same `actDigest` and burned by the first `sign()` that uses it (`CRITICAL_PASSPHRASE_REQUIRED` otherwise).
   - Both proofs travel together on the wire as `EscalationAttestationV1` (§6.1). `vault.recover`, where no `OVSK` is available, is attested by the owner's P-2 offline backup key instead (§5.3).

5. **Wire-Signature Compatibility Rule (`H2ASignature` closed 3-key invariant + `fingerprint` metadata — `m-2`):**
   `h2a-mandate-verifier.ts:95` and `mcp-platform/src/memory/context-validation.ts:55` enforce `closed(sig, ['by', 'alg', 'value'])` with **standard RFC 4648 §4 `base64`** (`h2a:signature.ts:18`). `VaultSigningPort.sign` returns `{ signature: { by, alg: 'ed25519', value }, kid, spkiSha256, keyRef, publicKeyPem, fingerprintHex16, fingerprintBase32 }` so `result.signature` inserts directly into `H2AEnvelope.signatures[]` with zero extra keys.

```ts
// Subpath export: @sentropic/cluster-mesh/vault
export type CustodyKeyRefString =
  `cm-key://vault:${string}/${'h2a' | 'owner' | 'wet-node' | 'wet-instance'}/${string}/${string}`;

export type VaultErrorCode =
  | 'VAULT_UNAVAILABLE'                  // cm-vaultd socket unreachable / service down (fail-closed)
  | 'VAULT_LOCKED'                       // Native OS unlock required before signing
  | 'VAULT_FROZEN_FOR_TRANSFER'          // Source vault frozen or tombstoned by transfer (§4.3)
  | 'VAULT_STAGED_INACTIVE'              // Target vault holds a staged, not yet activated transfer (§4.2)
  | 'VAULT_CORRUPT_OR_TAMPERED'          // GCM tag / header / chain signature failure
  | 'KEY_NOT_FOUND'                      // Unknown instance or keyRef
  | 'KEY_REF_NOT_OWNED'                  // keyRef resolves outside caller's instance / vault / keyKind (G5)
  | 'KEY_REVOKED'                        // Target key, ancestor Master link, or vaultId is revoked/quarantined
  | 'HOLDER_LEASE_REQUIRED'              // Caller holds no active identity lease for instance
  | 'HOLDER_BUSY'                        // Another live holder owns instance without takeover proof
  | 'HOLDER_SUPERSEDED'                  // Caller's lease epoch was superseded by takeover or fenceHolder
  | 'UNTRUSTED_HOLDER_REFUSED'           // No process-bound authorization, owner approval, or takeover proof
  | 'IDENTITY_ALREADY_BOUND_TO_HOLDER'   // Caller connId or holder unit already holds an identity
  | 'IDENTITY_MISMATCH'                  // Requested instance !== caller's bound session instance (G5)
  | 'PURPOSE_ARTIFACT_MISMATCH'          // Payload does not match the closed schema of its purpose (M-4)
  | 'REVOKE_UNAUTHORIZED'                // Caller lacks self/parent-master/role/owner right to revoke target (G6)
  | 'REVOKE_AUTHZ_TARGET_MISMATCH'       // Signed authorization names another target / arguments (G6)
  | 'NODE_SEAT_HOLDER_REQUIRED'          // Caller holds no node-seat holder lease for enrolmentRef
  | 'CHILD_CHAIN_DEPTH_EXCEEDED'         // Delegation chain depth > 2
  | 'STEP_UP_REQUIRED'                   // Act classified L2/L3; valid act-bound StepUpProofV1 missing
  | 'CRITICAL_PASSPHRASE_REQUIRED'       // Act classified L3; act-bound passphrase proof missing/wrong/spent
  | 'DIRECTORY_UNAVAILABLE'              // Service-owned local directory missing/unreadable (fail-closed)
  | 'DIRECTORY_STALE'                    // Local directory older than the allowed freshness for this audience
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
  readonly custodyProvenance: 'vault-generated' | 'imported-legacy-plaintext'; // §3.2 (exposure before migration is not undone by import)
  readonly createdAt: string;
}

export interface StepUpProofV1 { readonly jws: string }  // IdP-signed, bound to actDigest (item 4)

export interface PassphraseAttestationV1 {
  readonly kind: 'cm-vault-passphrase-attestation/v1';
  readonly vaultId: `vault:${string}`;
  readonly ovskKid: `sha256:${string}`;
  readonly actDigest: `sha256:${string}`;
  readonly aud: string;
  readonly attestationJti: string;           // base64url of >= 16 CSPRNG bytes, single-use at the verifier
  readonly verifiedAt: string;
  readonly expiresAt: string;                // <= verifiedAt + 120 s
  readonly signature: { readonly by: 'owner-terminal'; readonly alg: 'ed25519'; readonly value: string }; // OVSK
}

export interface VaultH2ASignInput {
  readonly instance: string;                 // Must match caller lease instance (or 'owner-terminal' for operator grant)
  readonly keyRef?: CustodyKeyRefString;     // Optional: defaults to active key of `instance`; ownership rule of item 2
  readonly canonicalBytes: Uint8Array;       // UTF-8 canonical bytes in the profile of the purpose row (§8.2)
  readonly purpose:
    | 'h2a-envelope'
    | 'h2a-mandate'
    | 'h2a-artifact-signature'
    | 'h2a-comprehension-attestation'
    | 'h2a-nhi-attestation'
    | 'h2a-identity-reclaim'
    | 'h2a-enrollment-proof'
    | 'h2a-operator-grant'                   // Uses OVSK (`by: 'owner-terminal'`) with a fresh owner approval (G3c)
    | 'cm-invocation-pop';                   // Signs H2AInvocationProofV1 (`cm-invocation/v1`) for mandates (§6.2)
  readonly encoding?: 'base64' | 'base64url'; // Default 'base64' for h2a-*, 'base64url' when explicitly requested
  readonly escalationProof?: {
    readonly stepUp?: StepUpProofV1;         // Required for L2/L3; bound to sha256(canonicalBytes)
    readonly passphraseTicket?: string;      // Required for L3; single-use, bound to the same digest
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
  readonly passphraseAttestation?: PassphraseAttestationV1; // Returned for L3 acts, to embed in EscalationAttestationV1
}

/** No variant carries a transferable secret (§1.4, rule B0). */
export type VaultBootstrapInput =
  | { readonly mode: 'spawn-authorization'; readonly authorizationId?: string } // Resolved by (instance, kernel ancestry) when omitted
  | { readonly mode: 'owner-approval' }                                          // Fresh native OS approval for this acquisition
  | { readonly mode: 'attachment-bind'; readonly attachmentBindToken: string }   // Redeemable only by the named mcp-central process
  | { readonly mode: 'takeover'; readonly takeoverProof: IdentityTakeoverProofV1 };

export type VaultRevokeAuthzProof =
  | { readonly kind: 'self-lease' }          // Caller's active lease === target `instance` (never revokes another agent!)
  | { readonly kind: 'parent-master-lease' } // Caller holds Master lease AND target is its depth=2 `chained` child
  | { readonly kind: 'signed-directory-command'; readonly signedEnvelopeJcs: string } // PRINCIPAL/EXECUTIF/CONTROL per §5.3; see binding rule below
  | { readonly kind: 'owner-approval' };     // Fresh native OS owner approval displaying the target

export interface VaultSigningPort {
  /** Creates or returns active key for `instance`. NOTE: `adoptFromInstance` key-copying is FORBIDDEN per Q3 (M-4). */
  ensureInstanceKey(input: {
    readonly instance: string;
    readonly mode?: 'chained' | 'master' | 'owner-exception';
  }): Promise<VaultPublicKeyDescriptor>;

  /** Launcher side of `spawn-authorization` (§1.4). Callable only on a connection holding a live lease. */
  authorizeSpawn(input: {
    readonly instance: string;               // Identity the child tree may acquire (a `chained` worker of the calling Master, or the caller's own)
    readonly childPid: number;               // Direct child of the caller, verified by the kernel
    readonly attachmentId?: string;
    readonly ttlMs?: number;                 // <= 30_000
  }): Promise<{ readonly authorizationId: string; readonly expiresAt: string }>;

  /** Shim side of `attachment-bind` (§1.4). The token is bound to `redeemer`'s kernel identity. */
  mintAttachmentBindToken(input: {
    readonly instance: string;
    readonly attachmentId: string;
    readonly redeemer: { readonly pid: number; readonly startTime: string }; // The mcp-central process
    readonly bootstrap: Exclude<VaultBootstrapInput, { readonly mode: 'attachment-bind' }>;
  }): Promise<{ readonly attachmentBindToken: string; readonly expiresAt: string }>;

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

/** Administrative & owner surface (`m-2.1`). `mintSpawnTicket` no longer exists (§1.4). */
export interface VaultAdminPort {
  status(): Promise<{ readonly initialized: boolean; readonly unlocked: boolean; readonly state: VaultHeaderV1['state']; readonly vaultId?: `vault:${string}`; readonly ovskPublicKeyPem?: string; readonly directory?: { readonly restoreGeneration: number; readonly directoryEpoch: string; readonly freshAt: string } }>;
  initVault(input: { readonly trustDomain: string; readonly nodeId: string }): Promise<VaultHeaderV1>;
  unlockVault(): Promise<{ readonly lockPolicy: 'full-lock-on-screen-lock' | 'owner-away-mode'; readonly hardLockAt?: string }>; // Native OS prompt; policy per OQ-VAULT-3
  lockVault(): Promise<void>;
  /** Native passphrase prompt inside cm-vaultd; ticket is bound to actDigest and burned by the first sign() using it. */
  verifyCriticalPassphrase(input: { readonly actDigest: `sha256:${string}`; readonly aud: string }): Promise<{ readonly passphraseTicket: string; readonly expiresAt: string }>;
  /** L3 directory commands (§5.3) that are not `sign()` calls obtain their OVSK attestation here. */
  attestCriticalAct(input: { readonly actDigest: `sha256:${string}`; readonly aud: string; readonly passphraseTicket: string }): Promise<PassphraseAttestationV1>;
  validateMasterAgent(input: { readonly masterInstance: string }): Promise<VaultPublicKeyDescriptor>;
  validateExceptionAgent(input: { readonly instance: string }): Promise<VaultPublicKeyDescriptor>;
  fenceHolder(input: { readonly instance: string; readonly reason: string; readonly authorization: VaultRevokeAuthzProof }): Promise<{ readonly holderEpoch: string }>; // §1.4 item 4 (SG-7)
}

/** WET-2.2 remote-agent node seat signing & custody port (`G3a`; holder authorization & instance binding added in r3, GPT `R2-M9`). */
export interface VaultNodeSeatPort {
  listNodeSeats(filter?: { readonly meshId?: string; readonly tenantId?: string }): Promise<readonly VaultNodeSeatSummary[]>;
  getNodeKey(input: { readonly meshId: string; readonly tenantId: string; readonly enrolmentRef?: string }): Promise<VaultPublicKeyDescriptor>;
  /** Exclusive trunk-holder lease per enrolmentRef (WET-2.2 Clause 17). Same bootstrap rules and single-holder invariants as identity leases. */
  acquireNodeSeatHolderLease(input: { readonly enrolmentRef: string; readonly bootstrap: VaultBootstrapInput }): Promise<{ readonly enrolmentRef: string; readonly holderEpoch: string }>;
  releaseNodeSeatHolderLease(input: { readonly enrolmentRef: string }): Promise<void>;
  /** Adds/removes an `instances[]` sub-identity. Caller must hold BOTH the node-seat holder lease and the identity lease of `instance`. */
  bindInstance(input: { readonly enrolmentRef: string; readonly instance: string }): Promise<{ readonly instanceId: string; readonly kid: string; readonly bindingProofBase64Url: string }>;
  unbindInstance(input: { readonly enrolmentRef: string; readonly instance: string; readonly reason: string }): Promise<void>;
  /** Both signing calls require the node-seat holder lease (`NODE_SEAT_HOLDER_REQUIRED`) and `wet2/`-prefixed closed payloads. */
  signTrunkAuth(input: { readonly enrolmentRef: string; readonly challengeBytes: Uint8Array }): Promise<{ readonly keyId: string; readonly signatureBase64Url: string }>;
  signEnrolmentRefresh(input: { readonly enrolmentRef: string; readonly refreshPayloadJcsBytes: Uint8Array }): Promise<{ readonly keyId: string; readonly signatureBase64Url: string }>;
  revokeNodeSeat(input: { readonly enrolmentRef: string; readonly reason: string; readonly authorization: VaultRevokeAuthzProof }): Promise<void>;
}

/** Legacy estate migration (§3). Every call is made by the `h2a` CLI in the owner's own user context; cm-vaultd never opens a user file. */
export interface VaultMigrationPort {
  beginImport(input: { readonly estate: LegacyEstateDescriptorV1 }): Promise<{ readonly migrationId: string; readonly resumedFrom?: MigrationFileState }>; // Requires owner approval
  streamLegacyBatch(input: { readonly migrationId: string; readonly batchNo: number; readonly files: readonly LegacyFileFrameV1[] }): Promise<{ readonly accepted: number; readonly refused: readonly MigrationRefusalV1[] }>;
  sealQuarantine(input: { readonly migrationId: string }): Promise<{ readonly archiveManifestSha256: `sha256:${string}`; readonly receipt: MigrationReceiptV1 }>; // Returns only after the archive is verified and durable
  confirmOriginalsRemoved(input: { readonly migrationId: string; readonly removed: readonly { readonly pathDigest: `sha256:${string}`; readonly fileSha256: `sha256:${string}` }[] }): Promise<{ readonly remaining: number }>;
  getMigrationState(input: { readonly migrationId: string }): Promise<MigrationStateV1>;
  qualify(input: { readonly migrationId: string; readonly evidence: QualificationEvidenceV1 }): Promise<VaultQualificationReceiptV1>;
  purgeQuarantine(input: { readonly migrationId: string }): Promise<{ readonly purged: true }>; // QUALIFICATION_REQUIRED without a valid receipt
}

/** OQ5 single-key adapter over the vault (restored declaration, GPT `R2-M9`). */
export function bindCustodySigningPort(
  vault: VaultSigningPort,
  binding: {
    readonly instance: string;
    readonly keyRef?: CustodyKeyRefString;
    readonly purpose: VaultH2ASignInput['purpose'];
    readonly encoding?: 'base64' | 'base64url'; // Default 'base64url' (OQ5 CustodySigningPort contract)
  },
): CustodySigningPort;

export type MandateCustodySigningPort = VaultSigningPort;
```

**Binding rule for `signed-directory-command` revocation proofs (`G6`):** the signed envelope must be a §5.3 `revoke` command whose signed fields are `{ command: 'revokeKey', vaultId, target: { spiffeId, instance, kid | '*' }, reason, commandJti, issuedAt, expiresAt }`. `cm-vaultd` requires `vaultId`, `target.instance`, `target.kid` (or `'*'` when `kid` is omitted) and `reason` to equal the call arguments exactly (`REVOKE_AUTHZ_TARGET_MISMATCH` otherwise) and consumes `commandJti` once. An `owner-approval` proof is bound to the digest of the same argument tuple and displays the target in the prompt.

### 2.2 Replacement of `privateKeyPem` Across `h2a`'s 3 MCP Tools & Runtime (`G5`, `G6`, `N-4`)

1. **Exact MCP Tool Schema & Handler Changes (`h2a` `origin/main` @ `6c681f3d74`, `@sentropic/h2a@0.98.12-rc.14`):**

   | MCP Tool (`tools.ts` / `handlers.ts`) | Verified `origin/main` (`0.98.12-rc.14`) | Target Contract (with `H2ASessionSigner` + `@sentropic/cluster-mesh/vault`) |
   |---|---|---|
   | `h2a_sign` (`tools.ts:208-228` [`:219`], `handlers.ts:506-563`) | `required: ["negotiationId", "instance", "artifact", "privateKeyPem"]`; hardcodes `"CONDUCTOR"` role at `handlers.ts:553` | `required: ["negotiationId", "artifact"]`; optional `instance?: string` (defaults to `sessionSigner.instance`; refuses `IDENTITY_MISMATCH` if `!== sessionSigner.instance`); optional `keyRef?: CustodyKeyRefString`; resolves actor `role` from effective registry. |
   | `h2a_attest_comprehension` (`tools.ts:246-271` [`:258`], `handlers.ts:602-690`) | `required: ["instance", "privateKeyPem"]` | `required: []`; optional `instance?: string` (bound to `sessionSigner.instance`, else `IDENTITY_MISMATCH`); optional `keyRef?: CustodyKeyRefString` (`dossier` or `dossierHash` validated as today). |
   | `h2a_nhi_attest` (`tools.ts:478-495` [`:485`], `handlers.ts:1068-1119`) | `required: ["instance", "privateKeyPem"]` | `required: []`; optional `instance?: string` (bound to `sessionSigner.instance`, else `IDENTITY_MISMATCH`); optional `keyRef?: CustodyKeyRefString`. |

2. **Cross-Agent Signing Prohibition & Reachable `LEGACY_PRIVATE_KEY_PEM_FORBIDDEN` (`G5`, `N-4`):**
   - **Zero cross-agent signing:** An MCP session is bound at attachment open (`stdio.ts:1044,1122`, `mcp-central-attachment.ts:138`) to `sessionSigner.instance`. Passing `args.instance !== sessionSigner.instance` is rejected immediately with `IDENTITY_MISMATCH` — no agent may ever sign on behalf of another agent.
   - **Rejection of `privateKeyPem` at the earliest ingress (`0 s` secret-acceptance window; moved earlier in `r3`, `G5`):** `privateKeyPem` is removed completely from advertised `inputSchema.properties` and `required` across `tools.ts`, `mcp-central-descriptor.js:326,380,706`, `registry/manifest.h2a.json`, `registry/entries.v1.json`, and `docs/contracts/golden/mcp-tools.json`. The check runs in the **JSON-RPC frame decoder** of each transport (`stdio.ts`, the `mcp-central` attachment ingress), i.e. **before** request logging, crash capture (`h2a-rt:crash-log.ts:198`), Track capture (`track:capture/secrets.ts:29`), schema validation (`additionalProperties: false` would otherwise hide it behind a generic error) and `McpServer.callTool` (`server.ts:213`): if `params.arguments` of **any** tool call has a `privateKeyPem` property, or any string argument matches `-----BEGIN [A-Z ]*PRIVATE KEY-----`, the decoder overwrites the value in memory, passes on only a redacted frame, and answers `LEGACY_PRIVATE_KEY_PEM_FORBIDDEN` (code kept for 1 minor release, then the property is simply unknown). No later layer ever holds the secret.
   - **Canonical MCP error shape (`N-4`):** Every `VaultCustodyError` maps deterministically in `handlers.ts` to `{ isError: true, content: [{ type: 'text', text: `${err.code}: ${err.message}` }], structuredContent: { ok: false, error: { code: err.code, retryable: err.retryable, message: err.message } } }`.

3. **Remaining `h2a` & `cluster-mesh` Call Sites Replaced in Lockstep (`G3c`, `G6`):**
   - `h2a:src/signature.ts:18,36` & `envelope.ts`: add `signCanonicalAsync` / `signEnvelopeAsync` (bridging `CustodySigningPort` `base64url` → `H2ASignature` `base64` when using single-key `CustodySigningPort`, or calling `VaultSigningPort.sign` directly with `encoding: 'base64'`) and wrap `canonicalize(value)` at `signature.ts:36` in `try/catch -> false`.
   - `h2a:src/runtime/identity/live.ts:149-260`: `resolveLiveIdentity` cuts over to `vault.ensureInstanceKey` + `vault.acquireIdentityLease` (zero `.key.pem` writes; zero `copyFileSync` key cloning).
   - `h2a:src/runtime/identity/operator-grant.ts:58-71` & `subcontractors/grants.ts:63` (`G3c`): sign operator grants via `VaultSigningPort.sign({ instance: 'owner-terminal', purpose: 'h2a-operator-grant' })` under `OVSK`. `<root>/identity/quarantine-grants/owner.pub.pem` is **not** overwritten (`r3`, Carbon `R2-M1.3`): `readSignedOperatorEvents` (`operator-grant.ts:40-52`) verifies the journal prefix recorded in `MigrationReceiptV1` against the previous pin and every later line against `ovskPublicKeyPem` read from `VaultAdminPort.status()` (§3.2 Step 6).
   - `h2a:src/bin-heavy.ts` & `cli.ts:4183-4235,7052-7150` (`G6`): convert `coach ratify` (S2 `#689` producer), `keys *`, `nhi *`, `negotiate sign`, `attest-comprehension`, and `h2a_nhi_offboard` (`handlers.ts:1122`) to `async` routes passing `VaultRevokeAuthzProof` and `--key-ref` (keeping `#689`'s `org provision --ratified` consumer flags/signature unchanged).
   - `h2a:src/runtime/remote-agent/{keyring.ts,node-key.ts,trunk-client.ts}` (`G3a`) & `h2a-rt:llm-mesh-accounts.ts`: cut over to `VaultNodeSeatPort` and `createVaultKeyringAdapter`.
   - `sentropic:packages/cluster-mesh/src/nhi.ts:14,41`: replace `privateKey: string` (`--private-key`) with `keyRef?: CustodyKeyRefString` (`--key-ref`).

### 2.3 Error Handling, Offline Workstation Mode & Local-vs-Remote Boundary (`m-4`)

- **Offline Workstation Signing (100% Local, Zero Network Dependency):**
  `cm-vaultd`, `vault.sqlite`, Native OS verification, and workstation `directory.sqlite` all run locally. With **zero internet connectivity**:
  1. `vaultAdmin.unlockVault()` succeeds locally via Polkit / Windows Hello / Touch ID.
  2. `ensureInstanceKey`, `acquireIdentityLease`, and `sign` for `h2a` envelopes, negotiation journals, comprehension attestations, NHI attestations, and **strictly local** `L0`/`L1` mandates succeed in `< 2 ms` over local IPC.
  3. **Strict Non-Overridable Local-vs-Remote Classification (`m-4`):** The offline directory cache (`offlineDirectoryFreshnessCeilingMs`, `OQ-VAULT-2`) is permitted **solely** for in-workstation tools executing against local filesystem/SQLite resources (`aud = cm-aud:local:<nodeId>`) with zero outbound network or proxy hop. Any local MCP proxy/bridge (`sentropic-daemon`, `remote`, `cluster-mesh` HTTP/WSS client) forwarding to a networked endpoint is classified `remote` and **always** undergoes live server verification (`AuthorityLeaseV1`, §7.2). If local `directory.sqlite` is missing, unreadable, or corrupt, `createSqliteTrustDirectory` fails closed with **`DIRECTORY_UNAVAILABLE`**, never falling back to permissive mode. **How the classification is enforced rather than declared (`r3`, GPT `R2-M8`, `m-4`):** (a) *by audience binding* — a networked verifier only accepts its own `cm-aud:<meshId>:<service>`, so a mandate or invocation proof issued for `cm-aud:local:<nodeId>` is refused by every server whatever a local proxy claims, and a local verifier accepts the local audience only for its own `nodeId` on a local IPC transport; (b) *in the signer* — the closed schemas of §2.1 expose `aud` to `cm-vaultd`, which refuses to sign an `h2a-mandate` or `cm-invocation-pop` for a non-local audience unless its directory state is fresh from the mesh (`DIRECTORY_STALE` otherwise; the offline cache never serves that case). **The local directory is service-protected state, not a user file:** the authoritative replica is `/var/lib/sentropic/cm-vault/<ownerUid>/directory.sqlite` (`0600 cm-vault:cm-vault`; the equivalent service-only locations of §1.1 on Windows and macOS), written **only** by `cm-vaultd` from signature-verified deltas and snapshots, with the rollback-resistant watermark and offline-age rules of §7.4. Every local authorization decision (the signing guard's role check, local mandate verification) is answered by `cm-vaultd` from that state over IPC. For the few synchronous readers that only need public data (`h2a#689` `resolvePrincipalPublicKeys`), `cm-vaultd` publishes a read-only projection limited to vault roots, authorities and protected-role keys/grants at `/run/sentropic/cm-vault/<ownerUid>/directory-public.sqlite` (service-owned directory, file `0644`, rollback-journal mode, replaced atomically by `rename`, stamped with `(restoreGeneration, directoryEpoch, publishedAt)`): readable by the owner's processes, writable by none of them.
  4. Operations requiring live remote assurance — `WET-2.2` enrolment, online `L2` passkey step-ups, or vault transfer (`§4`) — fail closed with `STEP_UP_REQUIRED` or `DIRECTORY_UNAVAILABLE` (`retryable: true`).
- **Zero Legacy Fallback:** `VAULT_UNAVAILABLE` fails closed immediately; `h2a` never falls back to reading or generating `.key.pem` files (`MASTER.md`).

---

## 3. Two-Phase Import of Legacy `h2a` `.pem` Files, Keyrings & Qualified Secure Wipe (`L3c`, `GPT-7`, `G3`, `M-4.5`, `m-2`; `r3`: GPT `R2-M5`, Carbon `R2-M1.3`/`R2-M2.1`)

### 3.1 Complete Legacy Estate Scope (`IN` vs `OUT`)

- **IN Scope (Migrated & Wiped):**
  1. **`h2a` instance keys (`h2a:live.ts:149-235`):** `<h2aRoot>/keys/<safeKeyName>.key.pem` (`26,964+` PKCS#8 files) & `.pub.pem`, correlated with `<h2aRoot>/registry/{instances,keys,offboard}.jsonl` (`paths.ts:58-62`).
  2. **`h2a` `WET-2.2` remote-agent node keyring (`G3a`, `h2a:remote-agent/keyring.ts:8-13,382`, `node-key.ts:33-58`):** `<h2aConfigDir>/remote/keyring/<keyId>.json` (`privateKeyPem`), `node.json`, and legacy `node-key.json`.
  3. **`@sentropic/llm-mesh` file keyring (`llm:encrypted-file-keyring.ts:74-93,345`):** `~/.sentropic/llm-mesh-keyring/*.json` + plaintext 32-byte `.key` (plus `resolveKeyringMasterKey` env-var key unwrap when configured, `m-2.4`).
  4. **Operator grant owner key & pin (`G3c`, `h2a:operator-grant.ts:13-71`):** the legacy owner signing key is retired; the pin `<h2aRoot>/identity/quarantine-grants/owner.pub.pem` is **kept unmodified as a historical pin** (never overwritten — see §3.2 Step 6).
- **OUT of Scope (`01M93X9M7CR793ZKZ1VZ4410DT`):** `@sentropic/artifacts` git-live draft content keys `K1`–`K4` (`art:server/live-crypto.ts:5-9`, `live-host/keys.ts:4-14`).

> [!IMPORTANT]
> **What migration does and does not achieve (GPT `R2-M5`):** importing a key removes the *plaintext file*; it cannot undo a copy made while that key was a `0600` file readable by every process of the owner's account. `r3` therefore records `custodyProvenance: 'imported-legacy-plaintext'` on every imported key and treats *removal of files* and *protection against earlier copies* as two separate outcomes: the second is obtained only by **rotation** (§3.2 Step 7).

### 3.2 Crash-Safe Import → Verified Archive → Removal of Originals → Qualification → Purge

**Who touches which files (Carbon `R2-M2.1`, GPT `R2-M5`):** `cm-vaultd` runs as `cm-vault` under `ProtectHome=yes` and **cannot and must not** open anything under `/home` (nor a user profile on Windows/macOS). All reads and removals of legacy files are done by the **`h2a` CLI in the owner's own user context**; secrets travel to `cm-vaultd` over the local IPC socket only (`VaultMigrationPort`, §2.1), inside an owner-approved migration session. The archive lives only in the service directory.

**Safe path resolution, used for every read and every removal (GPT `R2-M5`):**
- *Linux:* each path is resolved from a directory FD of the estate root with `openat2(RESOLVE_BENEATH | RESOLVE_NO_SYMLINKS | RESOLVE_NO_MAGICLINKS)` (kernel `>= 5.6`; otherwise a component-by-component `openat(O_NOFOLLOW | O_DIRECTORY)` walk) — a symlink in **any** component, not only the last one, fails `UNSAFE_PATH`. Each directory on the path must be owned by `ownerUid` and not group/world-writable. The file is opened `O_NOFOLLOW | O_CLOEXEC`, must be `S_ISREG`, owned by `ownerUid`, and is identified from then on by `(st_dev, st_ino, size, sha256)`.
- *Windows:* every component is opened with `FILE_FLAG_OPEN_REPARSE_POINT`, any `FILE_ATTRIBUTE_REPARSE_POINT` is refused, and `GetFinalPathNameByHandle` must equal the expected path. *macOS:* `O_NOFOLLOW_ANY`.
- **Hardlinks are refused, not overwritten:** a file with `st_nlink > 1` is **never** zero-filled or unlinked (another name for the same data would survive, and overwriting through a shared inode destroys data the owner may hold under the other name). It is reported `HARDLINK_REFUSED` with `(st_dev, st_ino, nlink)`, its key is **not** imported as active, and the migration cannot reach qualification until the owner resolves each such file (remove the extra link and rerun, or `--dispose-as-revoked <path>` which records the key `revoked`).

**Per-file state machine (durable in `vault_migration_files`, one row per legacy file, keyed by `(migrationId, pathDigest)`):**

```mermaid
stateDiagram-v2
  [*] --> DISCOVERED: CLI enumerates estate (safe path resolution)
  DISCOVERED --> STREAMED: bytes received over IPC, sha256 verified by cm-vaultd
  STREAMED --> IMPORTED: vault row sealed + import-check signature verified
  IMPORTED --> ARCHIVED: file bytes inside the verified, durable quarantine archive
  ARCHIVED --> ORIGINAL_REMOVED: CLI removed the original (same dev/ino/size/sha256) and reported it
  ORIGINAL_REMOVED --> PURGED: after qualification, archive + archive DEK destroyed
  DISCOVERED --> REFUSED: UNSAFE_PATH / HARDLINK_REFUSED / changed since discovery
```

**Invariant checked at every crash point:** *until `PURGED`, each legacy secret exists in at least one of {original file, verified durable archive}, and an original is removed only after its row is `ARCHIVED`.*

1. **Phase 1 — `h2a vault migrate --import` (`Lot L3c-1`), idempotent and resumable under `<h2aRoot>/registry/.lock`, `<h2aConfigDir>/remote/.keyring-write.lock`, and `cm-vaultd`'s migration lock:**
   - **Step 1 (Owner approval):** a native OS owner approval opens the migration session (`beginImport`); `OVSK` + `MCK` are unlocked inside `cm-vaultd`.
   - **Step 2 (Stream & lossless SPKI classification — `G2`, `G3b`, `m-2.4`):** the CLI streams files in `500`-file batches (`streamLegacyBatch`). Because `safeKeyName(instance)` (`live.ts:149-151`, mapping `[:/]` → `"-"`) is non-invertible, `cm-vaultd` derives `publicKeyPem` and full 256-bit `spkiSha256` from each PKCS#8 seed and matches `instances.jsonl` / `keys.jsonl` / `offboard.jsonl` (streamed alongside) **strictly by `spkiSha256`**:
     - *Active registered key:* sealed into `vault_keys` (`kid = spkiSha256`, `legacyShortKid = sha256:<5 hex>`, `status = 'active'`, `custodyProvenance = 'imported-legacy-plaintext'`, `DelegationLinkV1` under `MCK` or `OVSK`).
     - *Revoked or offboarded key:* private seed **not** imported; public SPKI + `spkiSha256` recorded as irreversible `status = 'revoked'`.
     - *Orphan `.key.pem` (unmatched SPKI):* imported as `status = 'quarantined_unregistered'` (`sign()` refuses `KEY_REVOKED`).
   - **Step 3 (Enrolled seats absorption — `G3a`):** `remote/keyring/<keyId>.json` + `node.json` + `node-key.json` → `vault_keys` (`wet-node`, preserving `(nodeId, keyId)` with zero 2FA re-enrolment) + `vault_node_seats`; `llm-mesh-keyring/*.json` (decrypted by the CLI's stream via `.key` or `resolveKeyringMasterKey`) → `vault_llm_seats` (preserving `SeatBundleV1` `(epoch, generation, operationId)` across all 5 CLIs) + `vault_connector_secrets`.
   - **Step 4 (Proof per key & realistic timing — `m-2.3`):** each imported key signs the deterministic challenge `"cm-vault-import-check/v1:" + spkiSha256`, verified with `node:crypto`, before its row moves to `IMPORTED`; batches commit with `PRAGMA synchronous = FULL` (`~8–25 s` for `27,000` keys on NVMe/ext4, plus IPC transfer).
   - **Step 5 (Verified archive barrier — the durable point before anything is removed):** `sealQuarantine` makes `cm-vaultd`: (a) write `/var/lib/sentropic/cm-vault/<ownerUid>/legacy-quarantine.<migrationId>.tar.enc.partial` (chunked `AES-256-GCM`, `64 KiB` chunks, chunk index and final-chunk flag in the AAD, one-time archive DEK sealed under `VRK`); (b) `fsync` it; (c) **read it back in full**, verifying every chunk tag and every entry's `sha256` against `ArchiveManifestV1 { migrationId, entries: [{ pathDigest, kind, size, sha256 }], entryCount, archiveSha256 }`; (d) `rename` to the final name and `fsync` the directory; (e) persist `archiveManifestSha256` and `migrationState = 'ARCHIVE_VERIFIED'` in `vault_meta`; (f) move every row to `ARCHIVED`. There is **no "atomic move of thousands of files"**: the archive is a new file built and verified inside the service directory, and no original has been touched yet.
   - **Step 6 (Receipt, issued only after Step 5):** `cm-vaultd` signs with `OVSK` and returns `MigrationReceiptV1 { kind: 'cm-vault-migration-receipt/v1', migrationId, vaultId, migratedAt, activeImportedCount, skippedRevokedCount, quarantinedCount, refusedCount, nodeSeatsImportedCount, llmSeatsImportedCount, archiveManifestSha256, previousOwnerPubPem, operatorJournalCutovers: [{ journal, lineCount, prefixSha256 }] }`. The CLI `fsync`s it as `<h2aRoot>/registry/vault-migration-receipt.json`.
     - **Operator-grant history is preserved, by position (Carbon `R2-M1.3`):** `owner.pub.pem` is **not** overwritten. For each operator journal (`subcontractors/grants.jsonl`, the quarantine-grant journal) the receipt records how many lines existed at migration and the SHA-256 of that exact prefix. `readSignedOperatorEvents` (`operator-grant.ts:40-52`) then verifies lines **inside** the recorded prefix against `previousOwnerPubPem` (after checking the prefix hash), and every line **after** it against `ovskPublicKeyPem` only. The split is by position and hash, not by a timestamp inside the record: a holder of the retired owner key cannot append a new grant, and the prefix cannot be edited. The trust anchor read by `h2a` is `VaultAdminPort.status().ovskPublicKeyPem` (service-owned), never a user-writable file.
   - **Step 7 (Removal of originals by the CLI, then rotation of exposed keys):** only with a persisted receipt, the CLI removes each original through the safe path resolution above, after re-checking `(st_dev, st_ino, size, sha256)` equals what was streamed (a file changed since discovery is left in place and `REFUSED`): zero-fill of the exact length, `fsync`, `unlinkat`, `fsync` of the directory, in resumable batches reported through `confirmOriginalsRemoved` (rows → `ORIGINAL_REMOVED`). Immediately after, `<h2aRoot>/keys/*.key.pem` count is **`0`** and `h2a` runs 100% through `cm-vaultd` with zero fallback.
     - *Rotation of keys exposed before migration:* every `imported-legacy-plaintext` key that is a `master`, an `owner-exception`, or holds a `PRINCIPAL` / `EXECUTIF` / `CONTROL` grant **must be rotated** (new key generated inside the vault under the same `spiffe_id`, old `kid` revoked) before qualification; ordinary worker keys rotate lazily at their next `ensureInstanceKey`. `h2a doctor` reports the remaining count of imported, not-yet-rotated keys.

2. **Qualification Gate — `h2a vault qualify` (Mandatory Gate Between `L3c-1` and `L3c-2`, `GPT-7`):**
   - Verifies, against **live** components (no mocks — GPT `R2-M9`): `cm-vaultd` `sign()` across migrated `h2a` identities; mandate verification through the service-owned local directory by `spkiSha256` (`L2a + L2b`); a `single-use` mandate and an `H2AInvocationProofV1` round trip (`L4a + L4b`); `VaultNodeSeatPort.signTrunkAuth` against the live `/trunk/v1` when node seats were imported (`EXT-WET`; `N-A` when none); `VaultKeyringAdapter` read projection; `0` fallback file reads (`strace`/`doctor`); zero `REFUSED` rows left undisposed; zero unrotated protected-role imported keys; receipt audit row anchored (`EXT-WORM`).
   - Writes `OVSK`-signed `VaultQualificationReceiptV1 { kind: 'cm-vault-qualification-receipt/v1', migrationId, archiveManifestSha256, checks[], qualifiedAt }`. A functional dry run against mocks (`--dry-run`) is allowed during development but **never** produces this receipt.

3. **Phase 2 — `h2a vault migrate --purge-legacy` (`Lot L3c-2`, Irreversible):**
   - Refuses unless a valid `VaultQualificationReceiptV1` for this `migrationId` and `archiveManifestSha256` is present (`QUALIFICATION_REQUIRED`).
   - `purgeQuarantine` destroys the archive DEK first (one `fsync`ed `vault_meta` update — the point of no return, after which the archive is undecipherable), then unlinks `legacy-quarantine.<migrationId>.tar.enc` and moves rows to `PURGED`; a crash between the two leaves an undecipherable file that the next run removes.
   - **Storage caveat (unchanged):** zero-fill on CoW filesystems and NVMe flash does not guarantee physical erasure; this relies on host LUKS / BitLocker / FileVault full-disk encryption.
   - **Post-migration guard (`doctor_no_plaintext_keys`):** scans `<h2aRoot>/keys/*.key.pem`, `<h2aConfigDir>/remote/keyring/*.json`, `<h2aConfigDir>/remote/node-key.json`, and `~/.sentropic/llm-mesh-keyring/{*.json,.key}`, failing CI/health checks if any plaintext private material exists.

### 3.3 Build Lots for Part 3 (`L3c-1` & `L3c-2`)

- **Lot `L3c-1` — Legacy Estate Import over IPC, Verified Archive Barrier, Operator-Journal Cutover & `h2a` Consumer Cutover (`18–26 h` `sentropic` + `h2a` increments `H6`–`H9` `12–16 h`):**
  - **Files (`sentropic`):** `packages/cluster-mesh/src/vault/{migration-port.ts,migration-import.ts,migration-archive.ts,migration-state.ts,qualification.ts}`, `packages/cluster-mesh/tests/vault/{legacy-pem-import.spec.ts,migration-crash-matrix.spec.ts}`.
  - **Behavioural RED Tests:**
    1. *SPKI collision-free import + remote & LLM seats:* fixture with `100` active `.key.pem` (including two keys colliding on 5-hex `legacyShortKid` `G2` and lossy `safeKeyName` `G3b`), `5` revoked, `3` offboarded, `2` orphan `.key.pem`, `2` `remote/keyring/<keyId>.json` node seats (`G3a`), and `3` `EncryptedFileKeyring` LLM seats → imports all `100` distinct `spkiSha256` active keys, `2` node seats, and `3` LLM seats; refuses `sign()` on the `8` revoked/offboarded and `2` quarantined keys; leaves `0` plaintext files in `<h2aRoot>/keys/`, `remote/keyring/`, and `llm-mesh-keyring/`; excludes `K1`–`K4` fixtures untouched.
    2. *Crash injection at every irreversible transition (GPT `R2-M5`):* the process is killed at each of: mid-stream; after import commit, before archive; mid-archive write; after archive `rename`, before `ARCHIVE_VERIFIED`; after the receipt is signed, before the CLI `fsync`s it; mid-removal of originals; after removal, before `confirmOriginalsRemoved`; after DEK destruction, before archive unlink. After every kill the run resumes to completion with no duplicate `spkiSha256` row, and the invariant above holds at the kill point (asserted by listing both locations).
    3. *Path & hardlink safety:* a symlink planted in an **intermediate** directory component fails `UNSAFE_PATH` leaving `canary.txt` byte-identical; a hardlinked `.key.pem` is reported `HARDLINK_REFUSED`, is neither overwritten nor imported as active, and blocks qualification until disposed.
    4. *Operator journal continuity (Carbon `R2-M1.3`):* a journal with `3` pre-migration grants still verifies after migration; a 4th line signed with the retired owner key is refused; a 4th line signed through `h2a-operator-grant` (`OVSK`) verifies; editing one byte of the prefix is refused.
- **Lot `L3c-2` — Post-Qualification Purge & `doctor_no_plaintext_keys` (`6–9 h`, `sentropic`, gated on `L3c-1` + live qualification):**
  - **Files:** `packages/cluster-mesh/src/vault/{migration-purge.ts,doctor-guard.ts}`, `packages/cluster-mesh/tests/vault/legacy-secure-purge.spec.ts`.
  - **Behavioural RED Tests:**
    1. *Qualification gate:* calling `purgeQuarantine` before `VaultQualificationReceiptV1`, or with a receipt for another `archiveManifestSha256`, fails `QUALIFICATION_REQUIRED`; a `--dry-run` qualification never unlocks it.
    2. *Final-component symlink refusal (`M-4.5`):* replacing a target `.key.pem` with a symlink to `canary.txt` before removal fails closed with `UNSAFE_PATH` while leaving `canary.txt` byte-identical.

---

## 4. Vault Transfer Between Instances (`L3d` — Activated Strictly After `L4` & `L5`)

> [!WARNING]
> **Hard Activation Gate (`GPT-6`):** Cross-instance Vault Transfer (`L3d`) **MUST NOT** be enabled in production before **both** `L4` (`MandateReplayStorePort` + `aud` + `invocationId` PoP) **and** `L5` (`<= 1 s` replicated `vaultId` revocation across federated servers and `/trunk/v1`) are active. Without `L4 + L5`, fencing `sourceVaultId` cannot guarantee cluster-wide rejection of pre-transfer mandates or snapshots.

### 4.1 Threat Model (`GPT-2`, `M-3`)

| # | Threat | Attack Scenario | Control Closing the Threat |
|---|---|---|---|
| **T1** | **Bundle theft in transit or at rest** | Attacker intercepts the transfer file/stream or steals it from disk/relay. | Outer HPKE seal to Target `T`'s ephemeral `X25519` key (`T_eph_sk` lives only in `T`'s `cm-vaultd` non-dumpable RAM, `10 min` TTL) **inner-wrapped** with `Argon2id(ownerPassphrase, freshSalt)` and AAD-bound to `{ transferId, sourceVaultId, targetVaultId, targetNodeId, T_eph_pk_fp, manifestSha256 }`, signed by `S`'s Directory-anchored `OVSK`. |
| **T2** | **Transfer bundle replay or target swap** | Attacker replays a bundle to `T` or redirects `S` to encrypt for rogue host `U`. | **Source 2FA explicitly binds `(targetVaultId, targetNodeId, T_eph_pk_fp, manifestSha256)` (`M-3.3`)**, and `Dir` verifies **identical authenticated Owner `userId`** across Step 2 (`TargetReceivePermitV1`) and Step 4 (`SourceSendPermitV1`). `transferId` is single-use in `directory_vault_transfers`. |
| **T3** | **Duplicated vault / VM snapshot restore** | Source `S` keeps signing after export, or an attacker restores a pre-freeze VM/disk snapshot of `S`. | **Freeze-before-export + atomic commit + fencing barrier before activation (§4.2, §4.3):** `S` is `FROZEN_EXPORTING` before any ciphertext exists; the commit tombstones `sourceVaultId` in `O(1)` (`RevocationTargetV1 { kind: 'vault' }`); `T` is activated only after every server has either installed that revocation or failed closed. A restored snapshot of `S` is rejected by every mesh server. |
| **T4** | **Stolen unlocked phone OR compromised workstation** | Thief with phone pulls vault to rogue host, or malware on `S` exfiltrates vault silently. | Requires **three independent proofs**: (1) Target Owner 2FA + Target Native OS unlock, (2) Source Owner 2FA (displaying `targetNodeId`, `T_eph_pk_fp` and the seat disposition summary) + Source Native OS unlock, **and** (3) **Owner Passphrase (`phrase-secrete`)** (`OWNER-ANSWERS.md` Q4), attested by `OVSK_S` (`PassphraseAttestationV1`, §2.1). **No `--offline-cutover` bypass exists for mesh-enrolled vaults (`M-3.1`).** |
| **T5** | **Enrolled seat split-brain (`WET-2.2` & `SeatBundleV1`)** | Both `S` (or a snapshot of `S`) and `T` use the same `WET-2.2` `enrolmentRef` or external LLM `SeatBundleV1`. | `WET-2.2`: `S`'s enrolments are revoked by the vault tombstone (trunk brokers close `<= 1 s`); `T` enrols its own node key through the unmodified `WET-2.2` flow. `SeatBundleV1`: mesh-mediated use by `S` is fenced at commit; provider-side renewal runs **only after the commit**, per-seat and forward-only (§4.4); what the provider itself still honours is an explicit boundary (§4.3 Surface C). |
| **T6** | **Crash or lost message at any step** (`r3`) | `T`, `S` or `Dir` crashes; the commit receipt never reaches `T` or `S`. | Durable state machines on `S`, `T` and `Dir`; idempotent, authenticated `getTransferStatus`; the receipt is fetched from `Dir`, never relayed peer-to-peer as the only copy (§4.2). |

### 4.2 Durable Transfer State Machine, Atomic Commit & Fenced Activation (`M-3.3`, `M-3.4`; `r3`: GPT `R2-M3`)

**Three durable state machines, each advanced only by a verified, signed input:**

| Party | Durable states (`fsync`ed before the next action) |
|---|---|
| **Directory** (`directory_vault_transfers.state`) | `INTENT_OPEN` → `TARGET_PERMITTED` → `SOURCE_PERMITTED` → `STAGING` → **`COMMITTED`** → **`ACTIVATED`**, or `ABORTED` from any state before `COMMITTED`. `COMMITTED`/`ABORTED` are decided by one compare-and-set on the row: exactly one of them can ever happen for a `transferId`. |
| **Source `S`** (`vault_meta.state`) | `ACTIVE` → `FROZEN_EXPORTING` → `TRANSFERRED_TOMBSTONED` (on `COMMITTED`), or back to `ACTIVE` (on `ABORTED`). |
| **Target `T`** (`vault_meta.state`) | `INITIALIZING` → **`STAGED_INACTIVE`** (bundle unwrapped, re-keyed and sealed under `VRK_T`; every `sign()` and seat use refuses `VAULT_STAGED_INACTIVE`) → `ACTIVE` (on a verified `TransferActivationReceiptV1`), or staging destroyed (on `ABORTED`). |

**Immutable manifest (GPT `R2-M3`):** before Step 4, `S` computes `VaultTransferManifestV1 { kind: 'cm-vault-transfer-manifest/v1', transferId, sourceVaultId, targetVaultId, sourceNodeId, targetNodeId, targetEphKeyFingerprint, sourceVaultEpoch, keyEntryCount, keyEntriesRoot, seatDispositionDigest, nodeSeatDigest, connectorSecretDigest, historyAnchorDigest }`, where `keyEntriesRoot = sha256(JCS(sorted [ { spiffeId, instance, oldKid, chainMode } ]))`. `manifestSha256` is signed by `OVSK_S`, bound into the Source 2FA (Step 4), into the bundle AAD, into every staged page, and into the commit. `Dir` recomputes `keyEntriesRoot` from the union of staged pages at commit and refuses any difference (`TRANSFER_MANIFEST_MISMATCH`): what is committed is exactly what the owner approved.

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
  Dir-->>T: Signed TargetReceivePermitV1 (ownerUserId, single-use target2faJti) [TARGET_PERMITTED]
  T-->>S: TransferIntentPacketV1 (transferId, targetVaultId, targetNodeId, T_eph_pk, TargetReceivePermitV1)

  Owner->>S: 3. Verify targetNodeId, T_eph_pk_fp & seat disposition -> Native OS unlock + Owner Passphrase on S
  Owner->>Dir: 4. Source 2FA step-up (purpose='vault-transfer-send', ..., manifestSha256) + OVSK_S PassphraseAttestationV1
  Note over Dir: Assert same ownerUserId as Step 2, OVSK_S active, attestation valid & single-use
  Dir-->>S: Signed SourceSendPermitV1 (single-use source2faJti) [SOURCE_PERMITTED]

  Note over S: 5. NO-LIVE-CLONE BARRIER — S fsyncs FROZEN_EXPORTING, closes all holder leases, refuses sign() BEFORE sealing
  S->>S: Seal active non-quarantined keys & seats (inner Argon2id(passphrase), outer HPKE(T_eph_pk)); sign with OVSK_S
  S-->>T: EncryptedVaultTransferBundleV1

  Owner->>T: 6. Enter Owner Passphrase on T -> verify OVSK_S against Dir, unwrap bundle, zeroize T_eph_sk
  T->>T: Mint OVSK_T + MCK_T; re-key under OVSK_T / MCK_T; fsync STAGED_INACTIVE (no external side effect, no provider call)
  T->>Dir: 7a. stageTransferKeyBatch pages (<=500/page, each bound to manifestSha256) [STAGING]
  T->>Dir: 7b. VaultTransferCommitV1 (manifestSha256, targetStagingDigest, signed by OVSK_T)
  Note over Dir: ONE PG transaction, epoch D+1: tombstone vault S + insert T root 'pending-activation' + T keys + rebind grants [COMMITTED]
  Dir-->>T: TransferCommitReceiptV1 (directoryEpoch D+1)
  Note over Dir: FENCING BARRIER — wait until every pre-commit lease has expired (§7.2 effect bound + margin = 1,250 ms on Dir's monotonic clock)
  Dir->>Dir: 8. Epoch D+2: T root 'pending-activation' -> 'active' [ACTIVATED]
  Dir-->>T: TransferActivationReceiptV1 (directoryEpoch D+2)
  T->>T: 9. Verify receipt -> ONE SQLite transaction STAGED_INACTIVE -> ACTIVE; then per-seat provider renewal (§4.4)
  S->>Dir: 10. getTransferStatus(transferId) -> COMMITTED
  S->>S: Zeroize & vacuum all secret tables; persist TRANSFERRED_TOMBSTONED stub only
```

1. **Inactive target staging.** Everything `T` does before the commit (unwrap, re-key, seal) ends in `STAGED_INACTIVE`, which is durable and inert: no signature, no seat use, **no call to any external provider**. A crash of `T` in this state loses nothing and exposes nothing.
2. **Atomic commit.** `VaultTransferCommitV1` is applied by `Dir` in **one PostgreSQL transaction** under `cm_lease.fence_transaction`, at directory epoch `D+1`: (a) compare-and-set `STAGING → COMMITTED`; (b) insert `directory_revoked_vaults(sourceVaultId)` — the `O(1)` fence of all `26,964+` keys of `S`; (c) insert `directory_vault_roots(targetVaultId, status = 'pending-activation')`; (d) promote the staged pages to `directory_trust_keys` rows of `targetVaultId` with `supersedes_kid` pointing at the old key (§5.2); (e) **rebind role grants**: every active `directory_role_grants` row of a transferred `spiffe_id` whose `allowed_node_ids_json` contains `sourceNodeId` is replaced by a row naming `targetNodeId` instead (same scope, audiences, `granted_at` and `stored_expires_at` — a transfer never widens or lengthens a grant; old row `revoked`, reason `vault-transfer`; approval = the ceremony's `source2faJti` + passphrase attestation); (f) WORM-anchored audit (§4.5). Either all of (a)–(f) happen or none.
3. **Old-holder fencing barrier before target activation — the exact guarantee.** A key of `T` is usable only when its vault root is `active` (§5.2). `Dir` flips the root to `active` in a second transaction (epoch `D+2`) **no earlier than `1,250 ms`** after the commit became durable, measured on `Dir`'s monotonic clock: the §7.2 *effect bound* (`655 ms`, after which no server still acts on pre-commit state) plus margin. Consequence, stated without the word "linearizable" that `r2` misused: **for mesh-gated resources there is no instant at which a server accepts `S` and a server accepts `T`.** The price is a deliberate window (≈ `1.25 s`) in which neither is accepted. This is a *bounded-time fenced handover*; it relies on the lease mechanism and bounded clock-rate error of §7.2, not on instantaneous global agreement.
4. **Atomic local activation.** On a verified `TransferActivationReceiptV1`, `T` flips `vault_meta.state` `STAGED_INACTIVE → ACTIVE` in one SQLite transaction; all staged keys become usable together because key usability is gated by that single header row.
5. **Receipt recovery (commit succeeded, receipt lost).** `getTransferStatus(transferId)` is an idempotent read on `Dir`, authenticated by an `OVSK_T` or `OVSK_S` proof of possession over a fresh `Dir` nonce (no 2FA: it reveals only the state and re-serves the already signed receipts). `T` in `STAGED_INACTIVE` and `S` in `FROZEN_EXPORTING` call it on restart and on a timer: `COMMITTED`/`ACTIVATED` → proceed (activate / wipe); `ABORTED` → `T` destroys its staging, `S` returns to `ACTIVE`; unreachable → both stay where they are (fail closed). `S` never depends on `T` to learn the outcome, and `S` **never** wipes without a verified `COMMITTED` status.
6. **Abort.** `VaultTransferAbortV1(transferId)` (owner request, or automatic at the `10 min` TTL) succeeds only while the state is before `COMMITTED`; it burns `transferId` and discards staged pages, so `T` can never commit that bundle later (`TRANSFER_ABORTED_OR_CONSUMED`). Because nothing external happened before the commit (item 1), an abort is always safe for `S`, enrolled seats included. After `COMMITTED` there is no abort: recovery is forward only.

### 4.3 Source Invalidation, Partition Reality & Snapshot Boundary (`GPT-2`, `M-3.1`, `M-3.2`)

1. **Online Trust Directory Mandatory for Mesh Vaults (`--offline-cutover` Removed — `M-3.1`):**
   - Any vault enrolled in a `cluster-mesh` Trust Directory (`directory_vault_roots`) **MUST** perform transfer online with both `TargetReceivePermitV1` and `SourceSendPermitV1` issued by `Dir`.
   - *Purely un-enrolled air-gapped vaults:* If a standalone vault has never registered in any mesh directory, local-only handover still keeps `S` in `FROZEN_EXPORTING` until `T` returns an `OVSK_T`-signed `LocalImportReceiptV1`, and `T` cannot later attach to a mesh directory without an interactive fresh Owner 2FA + Passphrase `attestVaultRoot` ceremony (zero automatic outbox replay).
2. **Exact guarantee per surface (the owner's "no live clone" rule, §0.1, stated where it holds and where it cannot):**
   - **Surface A — All Online Mesh-Gated Resources (`cm-host`, `remote`, `pages`, `kvm`/`browser`/`cowork` brokers, hosted `mcp-platform`/`engram`):** fenced handover of §4.2 item 3. After the commit, every mesh server rejects every signature from `sourceVaultId` with `KEY_REVOKED` within the §7.2 bounds, even if `S` is partitioned or restored from a pre-freeze snapshot; partitioned servers fail closed (`503 DIRECTORY_STALE`). `T` is not accepted anywhere before `S` is rejected everywhere.
   - **Surface B — A Copy of `S` Kept Off the Network:** a restored pre-freeze snapshot of `S` that never connects can still sign *strictly local* artifacts on its own machine until its local directory copy exceeds `offlineDirectoryFreshnessCeilingMs` (`OQ-VAULT-2`; `0` removes this window). Nothing it signs is accepted by any mesh server. The moment it connects to `/trunk/v1`, channel `0` delivers the vault tombstone before `ready`. This residual is a property of an unreachable machine; **the owner's answer to `OQ-VAULT-2` is the explicit acceptance (or, with `0 s`, the rejection) of it**.
   - **Surface C — External Third-Party Providers (`SeatBundleV1`: `claude`, `codex`, `agy`, `vibe`, `muse`; connector secrets):** providers do not consult the Trust Directory. **Q3 exclusivity ("one live holder") is not claimed at the provider.** What `r3` enforces and what remains:
     1. *Mesh-mediated use:* `llm-mesh` brokers fence `S` at commit via `(epoch: oldEpoch + 1, generation: 0, operationId: transferId)` (`stale-generation`).
     2. *Rotating OAuth (`renewable-material` with refresh-token rotation):* `T` renews **after** activation (§4.4); a successful renewal invalidates the refresh token `S` held. An access token already issued stays valid at the provider until its own expiry (typically `<= 1 h`).
     3. *Non-rotating OAuth and `static-key-material` API keys (`seat-bundle.ts:96`):* nothing Sentropic does can invalidate the old credential; only the owner can, at the provider. **Default `block-until-rotated`:** such a seat arrives on `T` in state `rotation-required` and is **unusable** until the owner replaces the credential with a newly issued one. The instance policy `transferNonRotatingSeatPolicy` may be relaxed to `allow-with-warning` only through `updateInstancePolicyConfig` (an `L3` act: Owner 2FA + passphrase attestation, WORM-anchored) — that act **is** the owner's recorded acceptance.
     4. *Per-transfer owner acknowledgement:* the Source 2FA screen (Step 3–4) lists how many seats are `rotating`, `rotation-required` and `mesh-mediated`; `seatDispositionDigest` is part of the manifest the owner approves. The owner may exclude seats from a transfer (`--exclude-seat`), in which case they are re-enrolled from scratch on `T`.

### 4.4 Scaled Key & Seat Handling During Transfer (`M-3.4`, `m-5`; `r3`: GPT `R2-M4`, Carbon `R2-M3`)

| Asset Class on `S` | Handling on `S` → `T` & Trust Directory | Scaling & Lineage Invariant |
|---|---|---|
| **`quarantined_unregistered` & `revoked` keys** (`m-5`) | **Excluded from export.** Never sent to `T` and never re-attested as active. | Eliminates dead historical/orphan clutter during transfer. |
| **Active `owner-exception` keys (`depth = 1`)** (`m-5`) | `T` mints fresh `kid_new = spkiSha256` per exception `instance` and signs `DelegationLinkV1 { mode: 'owner-exception', depth: 1 }` directly under **`OVSK_T`** (never demoted under `MCK_T`). | Preserves `depth = 1` independence from Master Agent revocation on `T`. |
| **Active `master` & standing `chained` keys (`26,964+` estate)** (`M-3.4`) | `S` is fenced in **`O(1)`** via `directory_revoked_vaults(vault_id = sourceVaultId)`. `T` mints `kid_new` for `Master` + currently active standing/role-bound `instance`s, staged in bounded pages (`<= 500` keys per `stageTransferKeyBatch(transferId, pageNo)`, each bound to `manifestSha256`) and promoted atomically by the commit. Dormant worker `instance`s with zero standing grants are listed in the manifest (so the lineage is committed) and mint `kid_new` lazily under `MCK_T`; §5.3 accepts that later attestation because the committed transfer links `S` to `T`. | Keeps agent **`spiffe_id` / `instance` unchanged** (`E2`), avoids 10 MB single-payload spikes, and fences all old keys with a single 300-byte revocation delta. *(Historical records: see §4.5 and `OQ-VAULT-5`.)* |
| **Role grants bound to `sourceNodeId`** (`r3`) | Rebound to `targetNodeId` inside the commit transaction (§4.2 item 2e), same scope, audiences and expiry. | A transferred agent keeps exactly the rights it had, on the new node only. |
| **`WET-2.2` Node Seats** (`vault_node_seats`) | **Not copied as live seats.** `S`'s enrolments die with the vault tombstone (trunk brokers consume the directory revocation, `L5b`; trunk closed `<= 1 s`, `keyId_S` blacklisted). The bundle carries only the seat *list* (`meshId`, `tenantId`, `workspaceScope`) as `pendingReEnrolment[]`; after activation `T` enrols its own `keyId_T` through the **unmodified** `WET-2.2` enrolment flow (its own request-bound 2FA per `(meshId, tenantId)`). | **No new `WET-2.2` endpoint is assumed** (GPT `R2-M9`): `EXT-WET` as specified in Remote `r17` is sufficient. Seeding from `T`'s own `clientMeta` avoids Clause 27 `client.meta_change` false alarms. |
| **`SeatBundleV1` LLM Seats** (`vault_llm_seats`) | Staged inert in `STAGED_INACTIVE`. After activation, each seat follows the per-seat transition record below. | Zero provider call before the commit; forward-only recovery after it. |
| **Connector secrets** (`vault_connector_secrets`, `ConnectorCapabilityV1`) (`r3`) | Re-sealed under `VRK_T` at staging, usable at activation. Classified like seats: a capability the mesh mediates is rebound to `targetVaultId` at commit; a bearer secret honoured directly by a third party is `rotation-required` under the same `transferNonRotatingSeatPolicy`. | Same boundary statement as Surface C. |

**Per-seat transition records (GPT `R2-M4`) — `vault_seat_transitions(transfer_id, seat_ref, state, attempt, last_error, updated_at)` on `T`, durable, forward-only:**

| State | Meaning | Next |
|---|---|---|
| `staged` | Present on `T`, inert (before activation). | `fenced` at activation. |
| `fenced` | `S` can no longer use the seat through the mesh; `T` has not yet renewed it. | `renewal-in-flight` (rotating OAuth) or `rotation-required` (non-rotating / static). |
| `renewal-in-flight` | Written and `fsync`ed **before** the provider call, with the attempt number. | `transferred` on success; on restart in this state, `T` retries once with the old refresh token: success → `transferred`; `invalid_grant` → `failed`. |
| `transferred` | New credential sealed on `T`; usable. | terminal. |
| `rotation-required` | The provider will not invalidate the old credential; unusable under `block-until-rotated` until the owner installs a new one. | `transferred` after owner rotation. |
| `failed` | Renewal refused or its response was lost after the provider had already rotated; the seat needs a fresh login on `T`. | `transferred` after re-login. |

- **Why this no longer breaks abort (GPT `R2-M4`, Carbon `R2-M3.2`):** `r2` refreshed tokens at Step 6, before the commit, so an abort could leave `S` with an already-invalidated refresh token. In `r3` the first provider call happens after `ACTIVATED`, when no abort is possible; before that point nothing external has changed.
- `TransferCommitReceiptV1` and the activation receipt report counts per state; `h2a vault seats` lists every seat not yet `transferred`.

### 4.5 Compact WORM-Anchored Transfer Audit & History Anchor (`O1` `D2 A`, `M-3.4`)

Every transition (`intent_opened`, `target_2fa_verified`, `source_2fa_verified`, `source_frozen`, `staged`, `committed`, `activated`, `source_wiped`, `aborted`, and each seat transition) appends JCS-serialized, hash-chained audit rows to `S`'s `vault_audit`, `T`'s `vault_audit`, and PostgreSQL `audit.append_event('cm.vault', ...)` with **immediate (`t = 0`) WORM checkpoint push** via `cm-audit-anchor` to S3 Object Lock `COMPLIANCE` (`365 d` retention, outside DBA delete authority per Owner Decision `D2 A`):
- Bounded payload (`< 2 KiB`, **never** inlining 27k-element arrays): `{ transferId, sourceVaultId, targetVaultId, sourceNodeId, targetNodeId, targetEphKeyFingerprint, source2faJti, target2faJti, passphraseAttestationJti, manifestSha256, historyAnchorDigest, fencedSourceVaultId: sourceVaultId, reattestedKeyCount, skippedQuarantinedCount, reboundGrantCount, pendingReEnrolmentCount, seatCountsByState, commitEpoch, activationEpoch }`. Zero secrets, zero raw IP/`asn`/`country` (`WET-2.2` Clause 27). The passphrase is evidenced by the `OVSK_S` attestation `jti`, not by a boolean.
- **History anchor (basis for `OQ-VAULT-5`, GPT review of that question):** a date written inside a record by the key that signed it proves nothing about when the record existed. At Step 5, before export, `S` computes `HistoryAnchorV1 { sourceVaultId, journals: [{ journalId, lineCount, headSha256 }], signedArtifactRoot }` over its local signed stores; its digest is in the manifest and therefore in the commit and the WORM anchor. Independently of any transfer, an online workstation pushes the same checkpoint to `Dir` at each trunk connect and at least daily. A record signed by a superseded key can be shown to have existed **before a given anchored checkpoint** — that, and nothing weaker, is what "valid pre-transfer history" means in this specification.

### 4.6 Build Lot for Part 2 / Transfer (`L3d`)

- **Lot `L3d` — Cross-Instance Vault Transfer: Durable State Machine, Atomic Commit, Fenced Activation, Receipt Recovery & Per-Seat Transitions (`30–44 h`, `sentropic`, depends on `L2b + L3b + L4b + L5a + L5b` + external `EXT-WORM` & `EXT-WET`):**
  - **Files:** `packages/cluster-mesh/src/vault/{transfer-crypto.ts,transfer-ceremony.ts,transfer-state.ts,transfer-types.ts,seat-transitions.ts,history-anchor.ts}`, `packages/cluster-mesh/src/directory/{transfer-commit.ts,transfer-activation.ts}`, `packages/cluster-mesh/tests/vault/{vault-transfer.spec.ts,vault-transfer-crash-matrix.spec.ts}`.
  - **Public API:** `VaultTransferPort` (`openReceiveIntent`, `freezeAndExport`, `stageImport`, `commit`, `getTransferStatus`, `activate`, `confirmSourceWipe`, `abort`).
  - **Behavioural RED Tests:**
    1. *End-to-end transfer + `O(1)` snapshot fence:* `S` (holding `5,000` keys + `owner-exception` + `quarantined_unregistered`) exports to `T` → `S` refuses `sign()` (`VAULT_FROZEN_FOR_TRANSFER`) before ciphertext leaves `S`; `T` refuses `sign()` (`VAULT_STAGED_INACTIVE`) until activation; restoring a pre-freeze byte snapshot of `S`'s `vault.sqlite` produces signatures rejected with `KEY_REVOKED` by `verifyH2AMandateCarrier` within the §7.2 effect bound.
    2. *No instant of double acceptance (GPT `R2-M3`):* with two verifier nodes, one held at epoch `D` by dropping its pushes, a probe signing alternately as `S` and `T` every `10 ms` across the commit never observes `S` accepted on one node while `T` is accepted on the other; `T`'s first acceptance occurs `>= 1,250 ms` after the commit.
    3. *Target-swap, manifest & factor refusal (`M-3.3`):* mismatching `targetNodeId`/`T_eph_pk_fp` or `ownerUserId` between Target 2FA and Source 2FA, a wrong Passphrase, a reused passphrase attestation, or a staged page not covered by `manifestSha256` (`TRANSFER_MANIFEST_MISMATCH`) fails closed; `--offline-cutover` does not exist on mesh-enrolled vaults.
    4. *Crash matrix with receipt recovery (GPT `R2-M3`):* killing `T` before staging, in `STAGED_INACTIVE`, after `Dir` committed but before the receipt arrives, and between the two receipts; killing `S` while frozen; killing `Dir` between commit and activation — every case converges through `getTransferStatus` to exactly one of {`S` active and `T` empty; `T` active and `S` tombstoned}, with `S` never wiped before a verified `COMMITTED`.
    5. *Abort is safe for seats (GPT `R2-M4`, Carbon `R2-M3.2`):* aborting at any state before `COMMITTED` leaves every `S` seat refreshable (a fake rotating provider records **zero** refresh calls before `ACTIVATED`); after abort, a late commit fails `TRANSFER_ABORTED_OR_CONSUMED`.
    6. *Per-seat forward recovery:* a rotating seat killed in `renewal-in-flight` after the provider rotated ends `failed` (re-login), not silently usable; a `static-key-material` seat is `rotation-required` and refuses use under `block-until-rotated`; `allow-with-warning` is reachable only through the `L3` config act.
    7. *Grant rebinding:* a grant with `allowed_node_ids = [sourceNodeId]` is honoured on `T` after activation and refused for `sourceNodeId`, with unchanged scope and `stored_expires_at`.

---

## 5. Persistent Trust Directory, Stable Agent Identifier & Role Write API (`L2`)

### 5.1 Split of Responsibilities (`h2a` Framework vs `cluster-mesh` Directory)

- **`@sentropic/h2a` owns the Role Framework:** defines `H2ARole` (`PRINCIPAL`, `EXECUTIF`, `CONDUCTOR`, `AGENTS`, `CONTROL`, `MANDATAIRE`), `H2A_AUTHORITY_MATRIX` (`authority.ts:27-80`), and the versioned **`H2ARolePolicyDefinitionV1`** schema (`rolePolicyId`, `version`, `h2aRole`, `channel?: 'mcp' | 'kvm' | 'browser' | 'cowork' | 'remote'`, `standingScopes[]`, `escalationScopes[]`, `sensitiveActs[]` [`L2`], `criticalActs[]` [`L3`]) plus pure `diffRolePolicyEscalation(prev, next)`, authored and edited through `h2a` (including the `h2a coach policy propose|ratify` swarm-like policy assistant over `h2a_open_negotiation` + Focus `DecisionDossier` per `OWNER-ANSWERS.md` Q2).
- **`@sentropic/cluster-mesh` owns the Persistent Trust Directory (`@sentropic/cluster-mesh/directory`):** stores vault roots, public keys, revoked vault tombstones, `H2AAuthority` records, registered `H2ARolePolicyDefinitionV1` versions, instance policy config, and active `RoleGrantRecordV1` bindings in **PostgreSQL** (`cm_directory` schema governed by `@sentropic/sentbase-cloudnative` 5+4 roles, `cm_lease.fence_transaction` `FOR SHARE`, and `EXECUTE`-only `audit.append_event`, `cm-host` §6.1–§6.4) and in **SQLite** (`directory.sqlite` local workstation replica, owned and written only by `cm-vaultd` in its service directory; synchronous public-data readers such as `h2a#689` `resolvePrincipalPublicKeys` use the read-only projection of §2.3 via `node:sqlite`), implementing `H2AMandateTrustRootPort`.

### 5.2 Directory Schema, Stable `engram` Agent ID (`E2`) & Role Duration / Escalation Rules

1. **Stable Perennial Agent Identifier for `engram` Memory Authorship (`E2`):**
   - Under `OWNER-ANSWERS.md` Q3 (*1 identity = 1 live agent*) and Vault Transfer (§4.4), signing keys (`kid`), holder epochs (`holderEpoch`), vaults (`vault_id`), and hosts (`node_id`) rotate over an agent's lifecycle, **whereas the agent's logical identity never changes**.
   - **Authoritative Directory Fields (`E2`):**
     - **`spiffe_id`** (`TEXT NOT NULL`, format `spiffe://<trust_domain>/h2a/<encoded_instance>` computed via `h2aNhiSpiffeId(trustDomain, instance)`): the **globally unique, federation-qualified stable agent identifier**.
     - **`instance`** (`TEXT NOT NULL`, perennial `h2a` actor id `<host>:<label>:<uuid12>`, identical to `H2AEnvelope.actor.instance` and `VerifiedH2AMandateV1.instance`): the **domain-local stable agent identifier**.
   - **`engram` binding rule:** `engram` records **`spiffe_id`** (or `(trust_domain, instance)` in single-domain stores, carried on `VerifiedH2AMandateV1`) as the **durable memory author (`actorId`)** — **never** `kid`, `vault_id`, `node_id`, or `holderEpoch`. Key rotation and cross-instance vault transfer preserve `spiffe_id` and `instance` 1:1.

2. **Ten Authoritative Directory Tables (Identical Logical Schema in PG & SQLite — `G2`, `M-3`, `M-5`; count corrected and tables numbered in `r3`, GPT `R2-m5`):**
   1. `directory_vault_roots(trust_domain, vault_id, node_id, owner_user_id, ovsk_kid, ovsk_public_key_pem, status, revocation_epoch, attested_at, activated_at, revoked_at, PRIMARY KEY (trust_domain, vault_id))` — anchors each vault's `OVSK` (`M-3.3`, `M-5.3`). `status ∈ { 'pending-activation', 'active', 'revoked' }`; `'pending-activation'` exists only between a transfer commit and its activation (§4.2).
   2. `directory_revoked_vaults(trust_domain, vault_id, revocation_epoch, reason, revoked_at, PRIMARY KEY (trust_domain, vault_id))` — enables **`O(1)` vault fencing** (`M-3.4`).
   3. `directory_trust_keys(trust_domain, spiffe_id, kid, instance, public_key_pem, spki_sha256, legacy_short_kid, fingerprint_base32, chain_mode, parent_kid, supersedes_kid, status, revocation_epoch, node_id, vault_id, attested_by, attested_at, revoked_at, revocation_reason, PRIMARY KEY (trust_domain, spiffe_id, kid))` — `kid === spki_sha256` (`"sha256:" + 64 hex`, `G2`), indexed on `(trust_domain, legacy_short_kid)` and `(trust_domain, vault_id)`. `supersedes_kid` is the lineage pointer written on rotation and on transfer re-keying (§5.3).
      - **One public key, one identity, forever (GPT `R2-M8`):** `UNIQUE (trust_domain, spki_sha256)` over **all** rows whatever their status, and no `spki_sha256` may equal any `directory_vault_roots.ovsk_kid`. A public key ever attested for one `spiffe_id` can never be attested for another (`SPKI_ALREADY_BOUND`); the composite primary key alone did not prevent that.
   4. `directory_authorities(trust_domain, authority_id, authority_kind, members_json, threshold, scope, revision, status, revocation_epoch, signed_envelope_jcs, PRIMARY KEY (trust_domain, authority_id))` — enforces `authority_kind = 'instance' => members.length === 1 && threshold === 1`, and distinct `members` on `'quorum'` (`H2A-ANSWER.md` Q3).
   5. `directory_role_policies(trust_domain, role_policy_id, version, h2a_role, channel, standing_scopes_json, escalation_scopes_json, sensitive_acts_json, critical_acts_json, schema_digest, signed_envelope_jcs, owner_2fa_jti, registered_at, status, PRIMARY KEY (trust_domain, role_policy_id, version))`.
   6. `directory_role_grants(trust_domain, grant_id, spiffe_id, instance, role_policy_id, role_policy_version, h2a_role, scope, audiences_json, allowed_node_ids_json, granted_at, stored_expires_at, status, expired_at, revocation_epoch, approval_jti, signed_proof_jcs, PRIMARY KEY (trust_domain, grant_id))` — `status ∈ { 'active', 'expired', 'revoked' }`, both exits irreversible.
   7. `directory_instance_config(trust_domain PRIMARY KEY, role_grant_max_duration_seconds, offline_directory_freshness_ceiling_ms, max_mandate_ttl_seconds, transfer_non_rotating_seat_policy, vault_lock_policy, updated_at, signed_proof_jcs)`.
   8. `directory_vault_transfers(trust_domain, transfer_id, source_vault_id, target_vault_id, source_node_id, target_node_id, owner_user_id, manifest_sha256, state, commit_epoch, activation_epoch, committed_at, activated_at, PRIMARY KEY (trust_domain, transfer_id))` — the §4.2 state machine and the lineage link used by §5.3.
   9. `directory_write_command_jtis(trust_domain, command_jti, expires_at, PRIMARY KEY (trust_domain, command_jti))` — single-use consumption of signed write commands, step-up `jti`s and passphrase `attestationJti`s.
   10. `directory_revocation_deltas(trust_domain, directory_epoch, restore_generation, delta_jcs, anchored_at, PRIMARY KEY (trust_domain, directory_epoch))` — the signed delta log of §7.

   **Effective key status served by `H2AMandateTrustRootPort.keys(spiffeId)` (GPT `R2-M7`):** a key is `active` **only if all** of the following hold; otherwise it is served as `revoked` and every signature under it fails `6a KEY_REVOKED`:
   - its own row `status = 'active'`;
   - its vault is not in `directory_revoked_vaults` **and** its `directory_vault_roots.status = 'active'` (so a `pending-activation` target is not yet usable, and a tombstoned source no longer is);
   - **its ancestor chain is active:** for `chain_mode = 'chained'`, the row `(trust_domain, parent_kid)` of its Master is itself effectively active. Revoking a Master key therefore invalidates, in `O(1)` at lookup, every worker key under it — including for mandates and invocation proofs those workers signed **before** the revocation and that are presented after it.

3. **Configurable Role Grant Lifetime (`OWNER-ANSWERS.md` Q1) with Irreversible Expiry (GPT `R2-M8`):**
   - `directory_instance_config.role_grant_max_duration_seconds: number | null` (**default `null` = until revocation**; when fixed, integer `[3600 .. 31_536_000]`).
   - `r2` recomputed the expiry at read time from the *current* configuration, so lengthening the configured duration could bring an already expired grant back. `r3` makes expiry a stored, one-way fact:
     1. At grant time, `stored_expires_at = granted_at + role_grant_max_duration_seconds` (or `NULL` when the config is `null`).
     2. A grant is valid only while `status = 'active'` **and** (`stored_expires_at IS NULL` **or** `now < stored_expires_at`). A sweeper (and any read that observes `now >= stored_expires_at`) sets `status = 'expired'`, `expired_at`, irreversibly; an expired or revoked grant can only be replaced by a new `grantRole`.
     3. **Tightening** (`updateInstancePolicyConfig` to a shorter duration, or from `null` to a duration): the same transaction first marks every grant already past its *old* expiry as `expired`, then sets `stored_expires_at = LEAST(stored_expires_at, granted_at + new)` on the remaining active grants. It takes effect immediately.
     4. **Lengthening** (longer duration or `null`): existing rows are **not** touched; it applies to grants issued afterwards only.

4. **One Act-Level Classification Enforced Identically by the Vault, the Directory and the Brokers (`OWNER-ANSWERS.md` Q2 & Q4, `M-5.2`; GPT `R2-M2`):**
   - **Non-downgradable Trust-Domain Floor (`MANDATORY_TRUST_DOMAIN_ACT_FLOOR`), exported once from `@sentropic/cluster-mesh/directory` and imported by `cm-vaultd`'s signing guard, `TrustDirectoryWritePort` and every resource broker (a single constant, so the three cannot drift):**

     | Act | Level | Where it is enforced |
     |---|---|---|
     | `vault.transfer`, `vault.recover` | `L3` | `cm-vaultd` + `Dir` (§4, §5.3) |
     | `directory.policy.downgrade` (= any `registerRolePolicy` that widens `standingScopes` or removes a `sensitiveAct`/`criticalAct`) | `L3` | `Dir` `registerRolePolicy` (§5.3) |
     | `directory.instance_config.update` | `L3` | `Dir` `updateInstancePolicyConfig` (§5.3) |
     | `org.ratify.principal` | `L3` | `cm-vaultd` (`h2a-mandate` / ratification envelope) + `Dir` |
     | `directory.policy.create` (first `v1` of a new `rolePolicyId`), `directory.vault_root.attest`, `directory.key.attest_master_or_exception` | `L2` | `Dir` (§5.3) |
     | Remote host-control mutations (`kvm.*`, `remote.exec`, `subcontractor.launch`) | at least `L2`; cannot be placed lower without an `L3` `directory.policy.downgrade` | brokers |

   - Resource brokers classify `(toolName, args)` against `directory_role_policies` + the floor:
     - **`L0`/`L1` (`standingScopes`):** active role grant + valid signed `H2AMandateV2` (`bounded-multi-use` + per-call `H2AInvocationProofV1`, §6.2).
     - **`L2` (`sensitiveActs`):** `single-use` `H2AMandateV2` (`TTL <= 300 s`) whose `escalationAttestation.stepUp` is an IdP-signed `StepUpProofV1` bound to the act digest (§2.1 item 4, §6.1).
     - **`L3` (`criticalActs`):** everything in `L2` **plus** an `OVSK`-signed `PassphraseAttestationV1` bound to the same act digest, verified against `directory_vault_roots` and consumed once. A boolean flag is never accepted as proof of the passphrase.

### 5.3 Signed Directory Write API — Authorization & Anti-Escalation Rules (`M-5`, `m-1`; `r3`: GPT `R2-M2`/`R2-M8`, Carbon `R2-M3`/`R2-M4`)

Every write to `TrustDirectoryWritePort` carries a signed canonical JCS envelope (profile `mandate/v1`) with mandatory **`{ commandJti, issuedAt, expiresAt }`** (`expiresAt <= issuedAt + 300 s`, consumed atomically in `directory_write_command_jtis` so non-2FA commands cannot be replayed, `M-5.3`). `L2` commands carry `escalationAttestation.stepUp`; `L3` commands carry `escalationAttestation.stepUp` **and** `escalationAttestation.passphrase` (`EscalationAttestationV1`, §6.1), both bound to `actDigest = sha256(JCS(command without escalationAttestation and signatures))`, both single-use.

| Write Operation | Required Signer & Cryptographic Proof | Anti-Escalation & Policy Guards |
|---|---|---|
| `attestVaultRoot` (`directory_vault_roots`) (`M-3.3`, `M-5.3`) | `L2`: **Owner `StepUpProofV1` (`passkey-fresh`)** + `OVSK` PoP signature over `OwnerRootAnchorV1`. | Rejects previously revoked or already bound `ovsk_spki_sha256` (`PUBLIC_KEY_BLACKLISTED` / `SPKI_ALREADY_BOUND`). Anchors `OVSK` for subsequent Master/Exception attestation and Vault Transfer verification. |
| `attestMasterOrExceptionKey` (`directory_trust_keys`) | `L2`: **Owner** (`StepUpProofV1` + `OVSK`-signed `DelegationLinkV1` from `vaultId`). | `chain_mode IN ('master', 'owner-exception')`, `depth = 1`; rejects blacklisted or already bound `spki_sha256`. **Master succession:** when the same Master `spiffe_id` already has a key in this `vault_id`, the new row sets `supersedes_kid` to it (Owner-attested succession) and the old key is revoked in the same transaction. |
| `attestChainedAgentKey` (`directory_trust_keys`) (`M-5.1`; Carbon `R2-M3`) | **Active Master Agent** (`kid_master` effectively active + valid `DelegationLinkV1` chain from `OVSK`). | **`spiffe_id` hijack lock with lineage continuity.** Refused `SPIFFE_HIJACK_FORBIDDEN` if (a) any key (active or historical) of `spiffe_id` has `chain_mode !== 'chained'`, or (b) `spiffe_id` holds (or belongs to any `directory_authorities` member holding) `PRINCIPAL`, `EXECUTIF`, or `CONTROL` grants, or (c) the new `(parent_kid, vault_id, node_id)` is **not a continuation** of the latest key `K` of that `spiffe_id`. It is a continuation iff **one** of: (i) identical triple (plain rotation); (ii) same `vault_id` and `node_id`, and `parent_kid` descends from `K.parent_kid` through `supersedes_kid` links of the same Master `spiffe_id` (Owner-attested Master succession); (iii) `vault_id` is reached from `K.vault_id` through `directory_vault_transfers` rows in state `ACTIVATED` (`source_vault_id → target_vault_id`, `node_id = target_node_id`), and `parent_kid` is the active Master of that target vault for the same Master `spiffe_id`. `r2`'s rule compared against *every* historical triple and so refused every worker after a legitimate transfer or Master rotation; an un-transferred cross-vault or cross-Master claim is still refused. Bound to `depth = 2`; the new row sets `supersedes_kid = K.kid`. |
| `registerRolePolicy` (`directory_role_policies`) (`M-5.2`, `m-1`; GPT `R2-M2`) | Signed `H2AEnvelope<H2APolicy>` verified against effectively active directory keys:<br/>- **Pure tightening** (narrowing `standingScopes` or adding `sensitiveActs`/`criticalActs` on an existing `rolePolicyId`): **`PRINCIPAL`, `EXECUTIF`, or `CONTROL`** (`H2A_AUTHORITY_MATRIX.POLICY`, `DEC-016`/`DEC-023`).<br/>- **Initial `v1` of a new `rolePolicyId`** (`directory.policy.create`): **`PRINCIPAL` or `EXECUTIF` + `L2`** (Owner `StepUpProofV1`).<br/>- **Any widening/relaxation** (`diffRolePolicyEscalation` detects wider `standingScopes` or removed `sensitiveActs`/`criticalActs`) **is `directory.policy.downgrade` = `L3`**: `PRINCIPAL` or `EXECUTIF` + Owner `StepUpProofV1` **+ `OVSK` `PassphraseAttestationV1`**. | Rejects any policy violating the floor (`ESCALATION_POLICY_DOWNGRADE_FORBIDDEN`). Closes the "mint fresh `rolePolicyId v1` with empty `sensitiveActs`" bypass (`M-5.2`). `r2` classified the downgrade `L3` in §5.2 but asked only for 2FA here; the two are now the same rule. |
| `grantRole` (`directory_role_grants`) | - For `PRINCIPAL`, `EXECUTIF`, `CONTROL`, or any policy with non-empty `sensitiveActs`/`criticalActs` or remote channel (`kvm`, `browser`, `cowork`, `remote`): **`L2` Owner `StepUpProofV1` MANDATORY**.<br/>- For workspace-bounded `AGENTS` / `CONDUCTOR` / `MANDATAIRE` standing policies (already Owner-ratified at `v1`) with empty `sensitiveActs`/`criticalActs`: **`PRINCIPAL` or `EXECUTIF`** (`DEC-021`) holding an active grant covering `scope` and `audiences`. | **Subset ceiling:** issuer cannot grant scopes or audiences outside its own active effective grants (`PRIVILEGE_ESCALATION_FORBIDDEN`); chained `depth = 2` keys cannot receive `PRINCIPAL`/`EXECUTIF`/`CONTROL`. `stored_expires_at` is fixed at grant time (§5.2 item 3). |
| `registerAuthority` (`directory_authorities`) | Signed `H2AEnvelope<H2AAuthority>` by **`PRINCIPAL` or `EXECUTIF`** + **`L2`** when constituting `PRINCIPAL`/`EXECUTIF`/`CONTROL` authorities. | `instance => members.length === 1 && threshold === 1`; `quorum => 1 <= threshold <= distinct(members).length`; all members must hold effectively active keys. |
| `updateInstancePolicyConfig` (`directory_instance_config`) (`M-5.3`) | **`L3`:** Owner `StepUpProofV1` + `OVSK` `PassphraseAttestationV1`. | Governs `roleGrantMaxDurationSeconds` (with the tightening/lengthening rule of §5.2 item 3), `offlineDirectoryFreshnessCeilingMs`, `maxMandateTtlSeconds`, `transferNonRotatingSeatPolicy`, `vaultLockPolicy`. |
| `revoke` (`revokeKey`, `revokeRoleGrant`, `revokeAuthority`, `revokeMandateJti`) (`m-1`) | - **Owner** (passkey `StepUpProofV1`, or P-2 offline backup key): unrestricted.<br/>- **`CONTROL`**: within `ENFORCEMENT_PLAN` scope (never revoking Owner/`OVSK`).<br/>- **`PRINCIPAL`**: within scope (never revoking Owner/`OVSK`).<br/>- **`EXECUTIF`**: within scope, **never** revoking Owner, `PRINCIPAL`, or `CONTROL` (`m-1`).<br/>- **Master Agent (`kid_master`)**: **solely** keys with `chain_mode = 'chained' AND parent_kid = kid_master` (never `owner-exception` or sibling keys).<br/>- **Self**: own `spiffe_id`/`kid` offboard. | **Strictly monotonic** (`revocationEpoch = nextU64(directoryEpoch)`): idempotent on already-revoked targets; reactivation permanently refused (`REVOCATION_IRREVERSIBLE`). The signed command names its exact target and reason (§2.1 binding rule). |
| `revokeVault`, `revokeNode` (GPT `R2-M8`, `m-1`) | **Transitive rule:** a caller may revoke a container only if it would be allowed to revoke **every** active key, grant and authority membership the container holds. Every vault holds its owner root (`OVSK`), which only the Owner may revoke; therefore `revokeVault` and `revokeNode` are **Owner-only** (passkey `StepUpProofV1` or P-2 key), plus three system paths that already carry owner or evidence-class authority: the transfer commit (§4.2), `person-cascade` (§7.4), and `proven-custody` (`WET-2.2` Clause 27). | A `CONTROL`, `PRINCIPAL` or `EXECUTIF` can still revoke, one by one, the keys and grants within its scope; it cannot use a vault-level revocation to reach the protected keys and roles it is forbidden to revoke directly. |

**Fail-Closed Error Propagation (`M-5.4` — Fixing `h2a-mandate-verifier.ts:167,179-184`):**
Shipped `verifyH2AMandateCarrier` currently swallows `trustRoot.keys()` exceptions into `SIGNATURE_INVALID` and leaves `trustRoot.authority()` uncaught. In `L2a`/`L4b`, `H2AMandateTrustRootPort` throws typed `DirectoryUnavailableError` / `DirectoryStaleError`, and `verifyH2AMandateCarrier` propagates/maps them to dedicated fail-closed refusal codes **`'DIRECTORY_UNAVAILABLE' | 'DIRECTORY_STALE'`** → HTTP **`503 Service Unavailable`** (and MCP `unavailable`, **never** `403 SIGNATURE_INVALID`).

### 5.4 Build Lots for Part 4 (`L2a`, `L2b`)

- **Lot `L2a` — Persistent Trust Directory Schema (`spki_sha256`, `spiffe_id`, `directory_revoked_vaults`), Effective Key Status & Fail-Closed `H2AMandateTrustRootPort` (`16–22 h`, `sentropic`, depends on `L1`):**
  - **Files:** `packages/cluster-mesh/src/directory/{contracts.ts,errors.ts,act-floor.ts,schema-postgres.ts,schema-sqlite.ts,postgres-store.ts,sqlite-store.ts,trust-root-adapter.ts,index.ts}`, `packages/cluster-mesh/assets/storage/postgres/009-trust-directory.sql`, `packages/cluster-mesh/src/runtime/h2a-mandate-verifier.ts` (fix `:167,:179-184` `DIRECTORY_UNAVAILABLE` propagation + `Q3`/`Q4` `6a KEY_REVOKED > 6b SIGNATURE_INVALID` full-array check), `packages/cluster-mesh/package.json` (`./directory` export + minor bump), `packages/cluster-mesh/tests/directory/trust-directory-storage.spec.ts`.
  - **Behavioural RED Tests:**
    1. *Persistence, `spkiSha256` & `O(1)` vault tombstone:* keys (`kid = spkiSha256`), authorities, policies, and grants persist across PG/SQLite reopen; inserting `vaultId` into `directory_revoked_vaults` flips all keys of `vaultId` to `KEY_REVOKED` immediately; PEM re-armoring of a revoked key still fails `KEY_REVOKED`.
    2. *Stable `spiffe_id` across key rotation (`E2`):* rotating `kid_1 -> kid_2` for `instance` preserves identical `spiffe_id` and `instance` on verified mandates.
    3. *Fail-closed `503` vs `403` (`M-5.4`):* simulating PG connection failure or a corrupt local directory returns `DIRECTORY_UNAVAILABLE` (never `SIGNATURE_INVALID`).
    4. *One key, one identity (GPT `R2-M8`):* attesting an SPKI already present (active or revoked) under another `spiffe_id`, or equal to an `OVSK`, fails `SPKI_ALREADY_BOUND`.
    5. *Ancestor and vault-root status (GPT `R2-M7`):* revoking a Master key makes a mandate signed earlier by one of its workers fail `KEY_REVOKED`; a key whose vault root is `pending-activation` fails `KEY_REVOKED` until activation.
    6. *No grant revival (GPT `R2-M8`):* a grant expired under a `1 h` configuration stays `expired` after the configuration is raised to `24 h` or to `null`; shortening the configuration expires matching grants in the same transaction.
- **Lot `L2b` — Signed Directory Write API, Lineage-Aware Anti-Hijack, `L3` Attestation Verification, Transitive Revocation & Audit (`18–26 h`, `sentropic`, depends on `L2a`, injectable `AuditSinkPort` seam for `EXT-WORM`):**
  - **Files:** `packages/cluster-mesh/src/directory/{write-service.ts,authorization.ts,escalation-classifier.ts,escalation-attestation.ts,lineage.ts,hono-router.ts}`, `packages/cluster-mesh/tests/directory/directory-write-authz.spec.ts`.
  - **Behavioural RED Tests:**
    1. *`spiffe_id` hijack blocked, lineage admitted (`M-5.1`, Carbon `R2-M3`):* Master Agent calling `attestChainedAgentKey` for an existing `PRINCIPAL`, `EXECUTIF`, `CONTROL`, or `owner-exception` `spiffe_id` fails `SPIFFE_HIJACK_FORBIDDEN`; a Master of an unrelated vault claiming a worker `spiffe_id` fails; after an `ACTIVATED` transfer `S → T`, the Master of `T` attests a dormant worker successfully; after an Owner-attested Master succession, the new Master rotates an existing worker key successfully.
    2. *New-policy `v1` & downgrade (`M-5.2`, GPT `R2-M2`):* `EXECUTIF` registering a brand-new `rolePolicyId v1` without `StepUpProofV1` fails; `v2` dropping a `criticalAct` with `StepUpProofV1` **but without** a valid `PassphraseAttestationV1` fails `CRITICAL_PASSPHRASE_REQUIRED`; with both it succeeds; `CONTROL` adding a `sensitiveAct` (pure tightening) succeeds.
    3. *`L3` proof is cryptographic, bound and single-use (GPT `R2-M2`, Carbon `R2-M4`):* `updateInstancePolicyConfig` carrying `passphraseVerified: true` and no attestation fails; an attestation signed by an `OVSK` whose vault belongs to another `owner_user_id`, bound to another `actDigest`, expired, or already consumed fails.
    4. *Command anti-replay & `revoke` boundaries (`M-5.3`, `m-1`, GPT `R2-M8`):* replaying a signed `grantRole` `commandJti` fails `COMMAND_REPLAYED`; `EXECUTIF` attempting to revoke `CONTROL`, Master attempting to revoke an `owner-exception` key, and `CONTROL` or `PRINCIPAL` attempting `revokeVault` fail `REVOKE_UNAUTHORIZED`.

---

## 6. Mandate `jti`, Audience Binding & Authenticated PoP Anti-Replay (`L4`, `GPT-3`, `M-6`; `r3`: GPT `R2-M6`, Carbon `R2-M4`/`R2-m1`)

### 6.1 `H2AMandateV2` Wire Contract (`aud`, Verifier-`now` TTL Bounds, Escalation Attestation & Standing vs Single-Use)

```ts
export interface H2AMandateV2 {
  readonly kind: 'MANDATE';
  readonly id: string;
  readonly jti: string;                  // Mandatory: base64url of >= 16 CSPRNG bytes, 22..64 chars, ^[A-Za-z0-9_-]{22,64}$ (R2-m3)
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
  readonly escalationAttestation?: EscalationAttestationV1; // Mandatory for L2 (stepUp) and L3 (stepUp + passphrase)
  readonly authorityId?: string;         // Absent => implicit single-instance; null/"" => INVALID_ENVELOPE
  readonly conditions?: Readonly<Record<string, unknown>>;
}

/** Remote-verifiable proof of owner escalation (§2.1 item 4). Both members are bound to the same actDigest and consumed once. */
export interface EscalationAttestationV1 {
  readonly actDigest: `sha256:${string}`;          // sha256(JCS({ aud, operation, argsDigest, nodeId })) for mandates; command digest for §5.3 writes
  readonly stepUp: StepUpProofV1;                  // IdP-signed JWS: { kind:'cm-step-up/v1', jti, userId, actDigest, aud, issuedAt, expiresAt }
  readonly passphrase?: PassphraseAttestationV1;   // OVSK-signed; mandatory for L3
}

/** Exact closed projection handed to resource servers (cluster-mesh AND mcp-platform use this one list — Carbon R2-M4). */
export interface VerifiedH2AMandateV1 {
  readonly mandateId: string;
  readonly instance: string;
  readonly spiffeId: string;             // r3: stable federation-qualified author id (E2)
  readonly role: H2ARole;
  readonly scope: string;
  readonly rights: readonly string[];
  readonly expiresAt?: string;
  readonly envelopeDigest: `sha256:${string}`;
  readonly signatures: readonly { readonly by: string; readonly alg: string; readonly value: string }[];
  readonly jti?: string;                 // r3: present for every H2AMandateV2
  readonly aud?: string;                 // r3
  readonly usageMode?: 'single-use' | 'bounded-multi-use'; // r3
  readonly boundAct?: { readonly operation: string; readonly argsDigest: `sha256:${string}` }; // r3: present iff single-use
}
```

**Identifier entropy (GPT `R2-m3`):** a UUIDv7 carries 74 random bits, not 128. `jti`, `invocationId`, `attestationJti` and `commandJti` are therefore the `base64url` encoding of at least 16 bytes from a CSPRNG (`22..64` characters); UUID-formatted values are refused (`2 INVALID_ENVELOPE`).

**Remote verification of `L2`/`L3` (Carbon `R2-M4`, GPT `R2-M2`):** a verifier that classifies the requested act as `L2` or `L3` requires `escalationAttestation` and checks, before execution: `actDigest` recomputed from the live request; `stepUp` JWS signature against the IdP JWKS, its `actDigest`, `aud` and `expiresAt`, and single-use consumption of its `jti`; for `L3`, the `passphrase` signature against `directory_vault_roots.ovsk_public_key_pem` of an effectively active vault whose `owner_user_id === stepUp.userId`, its `actDigest`, `aud`, `expiresAt <= verifiedAt + 120 s`, and single-use consumption of `attestationJti`. Missing or invalid → `STEP_UP_REQUIRED` / `CRITICAL_PASSPHRASE_REQUIRED`.

**Strict Verifier-`now` Timestamp & TTL Bounds (Closing Far-Future `createdAt` Saturation DoS — `M-6.3`, `N-2`; formula corrected, GPT `R2-m2`):**
At Step 2 (`INVALID_ENVELOPE`) and Step 8 (`MANDATE_EXPIRED`), **strictly before touching `MandateReplayStorePort`**, the verifier validates both `wireEnvelope.createdAt` (outer `H2AEnvelope` timestamp — `H2AMandateV2` has no separate `issuedAt`, fixing `N-2`) and `body.expiresAt` against strict RFC 3339 calendar grammar and **verifier `nowMs = Date.parse(options.now)`**:
1. `createdAtMs <= nowMs + 60_000` (rejects future-dated envelopes beyond `+60 s` clock skew with `2 INVALID_ENVELOPE`). The `60 s` allowance applies to this check **only**.
2. `expiresAtMs > createdAtMs` (`2 INVALID_ENVELOPE` if `<= createdAtMs`) and **`nowMs < expiresAtMs`** (`8 MANDATE_EXPIRED` when `nowMs >= expiresAtMs`, half-open interval matching `H2A-ANSWER.md` Q4).
3. **Ceiling relative to `Math.min(createdAtMs, nowMs)`, with no added skew** (`r2` added `+ 60_000` here, which let a "300 s" mandate live 360 s):
   - When `usageMode === 'single-use'`: `expiresAtMs <= Math.min(createdAtMs, nowMs) + 300_000` — a single-use mandate is never valid for more than **`300 s`**, measured both from its own `createdAt` and from the verifier's clock.
   - When `usageMode === 'bounded-multi-use'`: `expiresAtMs <= Math.min(createdAtMs, nowMs) + maxMandateTtlSeconds * 1_000` (default `3_600 s`, instance-policy hard ceiling `86_400 s`).
   - Any mandate exceeding this ceiling fails `2 INVALID_ENVELOPE` before reaching the replay store — a compromised issuer can **never** mint year-`2099` `jti`s to wedge the store.
   - *(Replay rows are **retained** until `expiresAtMs + 60_000` so that a verifier whose clock lags by the tolerated skew still finds them; that is a retention margin, not extra validity.)*

### 6.2 Replay Namespaces, Global Single-Use Consumption, Standing-Mandate Pinning & Signed `cm-invocation/v1` PoP (`M-6.1`, `M-6.2`; GPT `R2-M6`)

1. **Order of Operations & Refusal Priority (`H2A-ANSWER.md` Q4 + Step 9):**
   `1a INVALID_CARRIER` (`1..6,144 B` JCS byte cap, strict `base64url`, no BOM, pre-parse dup-key check via `parseCanonicalJcs`, 4-cell no-fallback matrix) → `1b INVALID_DIGEST` (`header !== _meta`) → `2 INVALID_ENVELOPE` (schema, `aud === verifierExpectedAud`, `createdAt`/`expiresAt` bounds, identifier formats) → `3 INVALID_DIGEST` (`timingSafeEqual`) → `4 ISSUER_ROLE_FORBIDDEN` → `5 AUTHORITY_UNRESOLVED` → `6a KEY_REVOKED` / `6b SIGNATURE_INVALID` (across **all** `1..64` `signatures[]` without early exit, using the *effective* key status of §5.2, and requiring the grantee `body.instance` to have at least one effectively active key; or `DIRECTORY_UNAVAILABLE`/`DIRECTORY_STALE` → `503`) → `7 QUORUM_NOT_MET` → `8a MANDATE_EXPIRED` → **`8b MANDATE_REVOKED`** → `8c STEP_UP_REQUIRED` / `CRITICAL_PASSPHRASE_REQUIRED` → **`9 MANDATE_REPLAYED` / `REPLAY_STORE_SATURATED` / `REPLAY_STORE_UNAVAILABLE`**. Unauthenticated traffic **never** mutates the replay store.

2. **Targeted mandate revocation is checked before execution (restored from `r1`, GPT `R2-M6`):** step `8b` refuses `MANDATE_REVOKED` when the directory holds a `RevocationTargetV1 { kind: 'mandate-jti', aud, jti }` tombstone for `(trustDomain, body.aud, body.jti)` (replicated within the §7.2 bounds), for both usage modes and on every presentation, before any replay-store write and before the tool runs.

3. **Replay namespace (GPT `R2-M6`):** every replay row is keyed by the full tuple **`(trustDomain, tenantId, aud, issuerInstance, jti)`** (plus `holderInstance, invocationId` for invocation proofs). A `jti` seen under one trust domain, tenant, audience or issuer never collides with, nor can be replayed into, another.

4. **Global Atomicity for `usageMode === 'single-use'` (`M-6.1`):**
   - Verifier checks `body.aud === expectedResourceAud` (and `body.boundAct` matches `(operation, sha256(JCS(args)))`).
   - **No independent per-replica stores in multi-server clusters:** for every networked/mesh audience `cm-aud:<meshId>:<service>`, `replayStore.consumeSingleUse({ trustDomain, tenantId, aud, issuerInstance, jti, envelopeDigest, expiresAtMs: expiresAtMs + 60_000, nowMs })` executes `INSERT ... ON CONFLICT DO NOTHING` against the **single authoritative PostgreSQL database** governing `aud` (under `cm_lease.fence_transaction`). Replaying a captured `single-use` mandate on Replica B after use on Replica A is rejected atomically with **`MANDATE_REPLAYED`**. (SQLite `MandateReplayStorePort` is permitted **solely** for workstation-local `aud = cm-aud:local:<nodeId>`.)

5. **Immutable `jti` → envelope-digest pin for standing mandates (restored from `r1`, GPT `R2-M6`):** the first accepted presentation of a `bounded-multi-use` mandate inserts `mandate_jti_pins(trustDomain, tenantId, aud, issuerInstance, jti, envelope_digest, expires_at)` in the same authoritative store. Every later presentation of that `jti` must carry the **same** `envelopeDigest`; a different envelope reusing the `jti` is refused `MANDATE_REPLAYED`. The pin is never updated and is removed only by expiry retention.

6. **Holder-Signed Proof-of-Possession (`H2AInvocationProofV1`) for `bounded-multi-use` Mandates (`M-6.2`):**
   Standing session mandates (`L0`/`L1`) are reused across calls, so an unsigned `invocationId` header could be stripped and replaced by a wire attacker. Therefore, every mutating or networked call under `usageMode === 'bounded-multi-use'` MUST carry **`H2AInvocationProofV1`** in `params._meta['sentropic.h2a.invocation']` (MCP JSON-RPC) or `X-Sentropic-Invocation` (HTTP `base64url` of `mandate/v1` canonical bytes). This signed carrier **replaces** the unsigned invocation-id headers still described in the `h2a` consumer plan (`H10`, §9).
   ```ts
   export interface H2AInvocationProofV1 {
     readonly kind: 'cm-invocation/v1';
     readonly invocationId: string;           // base64url of >= 16 CSPRNG bytes, 22..64 chars (UUIDs refused)
     readonly invokedAt: string;              // Strict RFC 3339 UTC timestamp; |Date.parse(invokedAt) - nowMs| <= 30_000 ms
     readonly mandateJti: string;             // Must equal body.jti
     readonly aud: string;                    // Must equal body.aud === expectedResourceAud
     readonly operation: string;              // Exact MCP tool name or "METHOD /canonical/path"
     readonly argsDigest: `sha256:${string}`; // sha256(canonicalizeJcs(requestArgsOrBody, CANONICAL_PROFILES['mandate/v1']))
     readonly signature: {                    // Signed via VaultSigningPort (purpose: 'cm-invocation-pop') by holder!
       readonly by: string;                   // Must equal body.instance (the mandate grantee/holder)
       readonly alg: 'ed25519';
       readonly value: string;                // Standard base64 Ed25519 signature over mandate/v1 bytes of the proof without `signature`
     };
   }
   ```
   - Verifier checks: `|invokedAtMs - nowMs| <= 30_000`, `mandateJti === body.jti`, `aud === body.aud`, `operation` & `argsDigest` match the live request, `signature` verifies under an **effectively active** key of `body.instance` (`KEY_REVOKED` if the holder key, its Master, or its vault was revoked), then **`replayStore.consumeInvocation({ trustDomain, tenantId, aud, holderInstance, mandateJti, invocationId, expiresAtMs: invokedAtMs + 65_000 })`**.
   - **Atomic across every replica of the audience (GPT `R2-M6`, Carbon `R2-m1`):** exactly like `consumeSingleUse`, for a networked audience `consumeInvocation` is an `INSERT ... ON CONFLICT DO NOTHING` in the **shared authoritative PostgreSQL store of `aud`**, never per-pod memory: a valid signed invocation cannot be accepted by two replicas (`MANDATE_REPLAYED` on the second). In-memory or SQLite stores are allowed only for `cm-aud:local:<nodeId>`.
   - Legitimate network retries mint a fresh `invocationId` + holder signature while keeping the logical `idempotencyKey`.

7. **Durability of replay state across failover and restore (GPT `R2-M6`):**
   - *PostgreSQL failover:* transactions writing replay, pin, command-`jti` and revocation rows commit with synchronous replication to at least one standby (`synchronous_commit = on`, quorum `ANY 1`). A consumption acknowledged to a verifier therefore exists on the node that is promoted. If no synchronous standby is attached, these writes fail closed with **`REPLAY_STORE_UNAVAILABLE`** (`503`) rather than degrade to asynchronous commit.
   - *Backup restore (or any promotion that may have lost acknowledged rows):* consumed entries newer than the backup are gone and cannot be rebuilt. The restore procedure (§7.5) records `replayFloorMs = restoreCompletedAtMs` together with the new `restoreGeneration` in the WORM `FencingAuthorityLedgerV1`, and every verifier of the audience then refuses, as `MANDATE_REPLAYED`: any `single-use` mandate with `createdAtMs <= replayFloorMs + 60_000`, any invocation proof with `invokedAtMs <= replayFloorMs + 30_000`, and any step-up or passphrase attestation issued at or before `replayFloorMs`. These windows cover everything that could have been consumed before the restore under the tolerated clock skew; issuers simply mint new ones. Standing-mandate pins are re-established on first presentation; lost `mandate-jti` revocation tombstones are rebuilt from the WORM delta log (§7.5).

8. **Quotas That Cannot Starve Another Domain + Zero Live Eviction (`M-6.3`; GPT `R2-m4`):**
   - Expired entries (`expiresAtMs <= nowMs`) are swept lazily on write and every `60 s`. **Live entries are never evicted.**
   - `maxActiveJtisPerIssuer = 1_024`, and each trust domain (and each tenant within it) has a **reserved** quota `reservedJtisPerTrustDomain = 16_384`. There is **no independent global cap that can refuse a domain still inside its reservation**: store capacity is provisioned as the sum of the reservations (PostgreSQL: a capacity alarm, not an admission rule; in-memory local store: a single trust domain, sized to its reservation, `~2 MiB`). A domain or issuer can thus be refused only by its **own** quota, with fail-closed **`REPLAY_STORE_SATURATED`** (`429` / `Retry-After: 1`); one noisy domain cannot exhaust another's capacity.
   - **Sibling `@sentropic/mcp-platform` closed-key sync (Carbon `R2-M4`):** Lot `L4b` updates `packages/mcp-platform/src/memory/{context-validation.ts:60,74,frozen-context.ts:11-20}` in the same PR (with coordinated semver bumps on `@sentropic/mcp-platform` and `@sentropic/cluster-mesh`) so that `closed(mandate, [...])`, `copyMandate` and the `VerifiedH2AMandateV1` declaration admit **exactly** the field list of §6.1: the eight shipped keys (`mandateId, instance, role, scope, rights, expiresAt, envelopeDigest, signatures`) plus `spiffeId, jti, aud, usageMode, boundAct`. `r2` listed only `jti, aud, usageMode`, which would have made `projectVerifiedMandate` (`context-validation.ts:83-99`) throw as soon as `spiffeId` or `boundAct` was populated. `requireJti: false` stays an opt-in solely for the legacy frozen `V-mandate` v1 unit vector (`e220d7e0…e498`).

### 6.3 Build Lots for Part 5 (`L4a`, `L4b` — Decoupled from `L3c` per `M-8.3`)

- **Lot `L4a` — `MandateReplayStorePort` (Authoritative PG, Local SQLite & Memory), Namespaces, Pins, Reserved Quotas, Durability & `H2AInvocationProofV1` Store (`12–18 h`, `sentropic`, depends on `L1 + L2a`):**
  - **Files:** `packages/cluster-mesh/src/runtime/mandate-replay-store.ts`, `packages/cluster-mesh/src/directory/{replay-postgres.ts,replay-sqlite.ts,replay-floor.ts}`, `packages/cluster-mesh/assets/storage/postgres/010-mandate-jti-replay.sql`, `packages/cluster-mesh/tests/runtime/mandate-replay-store.spec.ts`.
  - **Behavioural RED Tests:**
    1. *Cross-replica atomic `single-use` and invocation (`M-6.1`, GPT `R2-M6`, Carbon `R2-m1`):* `20` concurrent `consumeSingleUse` calls, then `20` concurrent `consumeInvocation` calls, across two store instances sharing PG for `aud = 'cm-aud:prod:kvm'` each yield **exactly `1` success and `19` `MANDATE_REPLAYED`**.
    2. *Namespace isolation:* the same `jti` under two tenants, two audiences or two issuers is accepted once in each and never cross-rejected.
    3. *Standing-mandate pin:* a second envelope reusing a pinned `jti` with a different digest fails `MANDATE_REPLAYED`.
    4. *Quota isolation & zero live eviction (`M-6.3`, GPT `R2-m4`):* issuer `A` filling `1,024` active `jti`s receives `REPLAY_STORE_SATURATED` on `1,025` without evicting `jti #1`; trust domain `X` filling its whole reservation does not cause a single refusal in trust domain `Y`.
    5. *Durability:* with the synchronous standby detached, `consumeSingleUse` fails `REPLAY_STORE_UNAVAILABLE`; after a simulated restore with `replayFloorMs` set, a mandate created before the floor and a proof stamped before the floor are refused.
- **Lot `L4b` — Verifier `H2AMandateV2` (`aud`, Verifier-`now` Caps, Escalation Attestation, Revoked-Mandate Check, `H2AInvocationProofV1` PoP) & `mcp-platform` Wiring (`12–16 h` `sentropic` + `H10` `3–5 h` `h2a`, depends ONLY on `L4a` — unblocked from `L3c`!):**
  - **Files:** `packages/cluster-mesh/src/runtime/h2a-mandate-verifier.ts`, `packages/mcp-platform/src/memory/{context-validation.ts,frozen-context.ts}`, `packages/cluster-mesh/tests/fixtures/h2a-mandate-v2.vector.json`, `packages/cluster-mesh/tests/runtime/h2a-mandate-verifier.spec.ts`.
  - **Behavioural RED Tests:**
    1. *Bounds refused pre-store (`M-6`, GPT `R2-m2`):* mandates with `createdAt = now + 120s`, `single-use` `expiresAt = createdAt + 301s` (and `= now + 301s`), a UUID-formatted `jti`, or mismatched `aud` fail `INVALID_ENVELOPE` leaving `replayStore.size === 0`; `1,000` invalid-signature floods leave `replayStore.size === 0`.
    2. *Authenticated `H2AInvocationProofV1` PoP (`M-6.2`):* substituting a fresh `invocationId` without a valid Ed25519 signature by `body.instance` (or with `|invokedAt - now| > 30s` or altered `argsDigest`) fails closed; repeating a valid `H2AInvocationProofV1` fails `MANDATE_REPLAYED`.
    3. *Revoked mandate & revoked grantee (GPT `R2-M6`/`R2-M7`):* a `mandate-jti` tombstone makes the next presentation fail `MANDATE_REVOKED` with zero replay-store write; a mandate whose grantee's Master was revoked fails `KEY_REVOKED`.
    4. *Remote `L2`/`L3` proof (Carbon `R2-M4`):* an `L3` mandate without `escalationAttestation.passphrase`, or with one bound to another `actDigest`, fails `CRITICAL_PASSPHRASE_REQUIRED`; replaying a consumed `stepUp.jti` fails.
    5. *`mcp-platform` projection (Carbon `R2-M4`):* `projectVerifiedMandate` accepts a mandate carrying `spiffeId`, `jti`, `aud`, `usageMode` and `boundAct`, and still rejects any key outside the §6.1 list.

---

## 7. Replicated Revocation (`<= 1 s` Written Scope & External WORM Anchor — `L5`, `O1`, `m-3`; `r3`: GPT `R2-M7`)

### 7.1 Monotonic Epoch Model, `originKeyId` & Revocation Semi-Lattice

```mermaid
flowchart LR
  subgraph Origin["Revoking Authority (t = 0 = durable PG commit)"]
    OWN["Owner Passkey / P-2 Key or Authorized Role (PRINCIPAL/EXECUTIF/CONTROL) or Anomaly / Person Cascade"]
    WORM[("External WORM S3 Object-Lock Anchor: signed delta written BEFORE the commit (cm-audit-anchor + FencingAuthorityLedgerV1, Owner D2 A)")]
    PG_O[("Origin PG Directory (directoryEpoch = E+1)")]
  end

  subgraph MeshPeers["Federated Server Nodes (effect <= 655 ms, teardown <= 955 ms, owner bound 1,000 ms)"]
    STREAM_S["Persistent :8443 HTTP/2 mTLS /_cm/fed/v1/authority-stream (Push + 200 ms nonce-bound lease poll)"]
    WATCH_S["650 ms CLOCK_MONOTONIC lease, renewed only for an installed epoch + write-gated streams + 50 ms watchdog + PG commit clamp"]
  end

  subgraph Workstation["Online Connected Workstation"]
    TRUNK["WET-2.2 /trunk/v1 ch=0 — directory.revocation Push or Snapshot Fallback"]
    SQL_W[("Service-owned local directory + cm-vaultd signer fence once installed")]
  end

  OWN --> WORM --> PG_O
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
     readonly reason: 'owner-revoked' | 'role-revoked' | 'role-expired' | 'proven-custody' | 'vault-transfer' | 'person-cascade' | 'offboard';
     readonly revokedAt: string;
     readonly issuerProofDigest: `sha256:${string}`;
     readonly originSignatureBase64Url: string; // Ed25519 signature over mandate/v1 canonical view without originSignatureBase64Url
   }
   ```
2. **Irreversible Semi-Lattice:** Across every PG primary, federated server, and workstation replica, `status` transitions strictly `active -> revoked` (`revocationEpoch = max(existing, incoming)`); nothing ever moves a target back to `active`.
3. **Restore does not un-revoke — by reconstruction, not by a counter alone (GPT `R2-M7`):** advancing `restoreGeneration` only *marks* a restore; it does not bring back tombstones the backup never contained. The reconstruction rule is in §7.5 (anchor-before-commit + mandatory replay of the WORM delta log + fail-closed gap check).

### 7.2 Written Scope of the `<= 1 s` Federated Revocation Guarantee (Owner Decision `D1 A` — `O1`)

Per verbatim Owner Decision **`D1 A — Une seconde, avec un périmètre écrit`** (`2026-12-05 ~20:15`), `t = 0` is the durable PostgreSQL commit of the revocation in the origin Trust Directory. `r2` announced one figure (`<= 800 ms`) that did not add up once its own watchdog was counted (`650 + 150 + 100 = 900 ms`) and ignored scheduling delay. `r3` replaces it with an **end-to-end deadline account** and two distinct bounds, both inside the owner's `1,000 ms`:

| # | Component (per receiving node) | Budget | Cumulative |
|---|---|---|---|
| a | Lease validity, counted on the receiver's `CLOCK_MONOTONIC` **from the instant it sent the lease poll** (`requestSentMono`), so network and authority delay only shorten it (`cm-host` r6b §7.2) | `650 ms` | `650 ms` |
| b | Monotonic clock-rate error allowance (`<= 0.75 %`) | `5 ms` | `655 ms` |
| — | **Effect bound — `<= 655 ms`:** after it, the node admits no request, starts no commit and writes no further stream byte on the strength of the revoked right. Every admission check, every commit entry and every stream chunk write re-reads `leaseExpiresAtMono`; a lease can only be renewed for an epoch the node has installed (§7.3), so a lease obtained after `t = 0` always reflects the revocation. | | **`655 ms`** |
| c | One inline `/_cm/fed/v1/authority-check` after expiry. During it nothing is admitted and open streams are **suspended** (write-gated), not flowing. | `150 ms` | `805 ms` |
| d | Watchdog tick that tears down sockets whose lease was not renewed (`r2`: `100 ms`; `r3`: `50 ms`) | `50 ms` | `855 ms` |
| e | Scheduler / event-loop stall allowance. A node that observes its own watchdog firing more than `100 ms` late treats its lease as expired at once and tears everything down before serving anything. A stalled process cannot write while stalled, so a stall delays the teardown, never the effect bound. | `100 ms` | `955 ms` |
| — | **Teardown bound — `<= 955 ms`:** every stream and socket that depended on the revoked right is destroyed (`1008 Policy Violation` / `destroy()`). | | **`955 ms`** |
| — | Unallocated margin to the owner's bound | `45 ms` | `1,000 ms` |

The scope below uses these two bounds. Where `r2` wrote "`<= 800 ms`", read "effect `<= 655 ms`, teardown `<= 955 ms`".

| Scope Dimension | Covered Within the Owner's `<= 1 s` | Explicitly Outside the `<= 1 s` Bound (Governed by Dedicated Controls) |
|---|---|---|
| **1. Servers & Nodes** | - **100% of live federated `cluster-mesh` server nodes & host groups** (`cm-host` `control` & `content` pods, `remote` trunk brokers, `pages`/`cm-artifacts` servers, `kvm`/`browser`/`cowork` brokers, hosted `mcp-platform`/`engram` servers).<br/>- **Partitioned / unreachable peer servers:** fail closed with **`503 DIRECTORY_STALE`** (`authority_unreachable`) at the effect bound.<br/>- **Online workstations, as seen by the servers:** within the bounds, every server rejects whatever the workstation signs and the trunk broker closes its `/trunk/v1` WebSocket if the delta is not acknowledged. | - **The workstation's own local signer (GPT `R2-M7`):** closing a trunk does not, by itself, stop a program on that machine. The local `cm-vaultd` is fenced **when it installs the delta** (acknowledged push); a workstation that drops off or withholds the acknowledgement keeps only *local* use (`cm-aud:local:<nodeId>`), bounded by `offlineDirectoryFreshnessCeilingMs` (`OQ-VAULT-2`), because `cm-vaultd` refuses to sign for any non-local audience without fresh online directory state (§2.3).<br/>- **Physically offline / air-gapped workstations:** same local-only bound, and fenced before `ready` at the next connection (§7.4). |
| **2. Rights, Credentials & Targets** | - Every `RevocationTargetV1` class: signing key (`kid`/`spkiSha256`), agent identity (`spiffeId`/`instance`), `role-grant`, standing/single-use `mandate-jti`, quorum `authority`, transferred/compromised `vault` (`O(1)`), `node`, and `userId` `person-cascade`; **and, through the effective-status rule of §5.2, every worker key under a revoked Master**.<br/>- Blocks **all new reads, RPCs, mandate verifications, token exchanges, and browser/cookie session continuations** (`__Host-art_grant` cookies never bypass `AuthorityLeaseV1`, `cm-host` §7.2). | - **External third-party providers (`claude`, `codex`, `agy`, `vibe`, `muse`):** Sentropic-mediated `llm-mesh` brokers block within the bounds, whereas a provider `accessToken` already held by an external CLI process stays valid at the provider until its own expiry (typically `<= 1 h`), and a static API key until the owner rotates it (§4.3 Surface C). |
| **3. In-Flight Writes & Open Streams** | - **In-flight PostgreSQL writes (`cm-host` §6.4 / §7.2):** every mutating `COMMIT` (`cm_lease.fence_transaction` `FOR SHARE` + deferred commit trigger `cm_tx_fence_commit`) requires `leaseExpiresAtMono - monoNow() >= 50 ms` at commit entry and clamps `statement_timeout` / `AbortSignal` to `min(150 ms, leaseRemainingMs)` — no mutation commits past `leaseExpiresAtMono`.<br/>- **Object-store writes — the commit point is PostgreSQL, never S3 (GPT `R2-M7`):** aborting an S3 request does not guarantee the upload will not finish later. Uploads therefore go to a content-addressed staging key that confers nothing; an object becomes visible **only** through a pointer row committed in PostgreSQL under the same fence. A late-finishing upload leaves an unreferenced staging object that garbage collection removes; no server-side S3 copy is ever the act that publishes data.<br/>- **Open long-lived streams (`m-3.3`):** write-gated at the effect bound and destroyed at the teardown bound, **without waiting for a client frame**. | - **Already-committed writes:** mutations whose PostgreSQL `COMMIT` completed before the effect bound remain historically committed and immutably recorded in `audit.events` + WORM `cm-audit-anchor` (remediated via domain compensating actions, never silent history erasure). |

### 7.3 Server-to-Server Streaming Transport, Epoch-Conditional Leases, HA Failover & Delta Compaction (`m-3.2`, `m-3.3`)

Reuses `cm-host` §7.2 (`M4-F2`/`M4-F3`) directly (replacing `createGatedInterServerDirectory` in `membership.ts:43-52` — zero second federation stack):
1. **Multiplexed Persistent HTTP/2 Stream (`/_cm/fed/v1/authority-stream` over `:8443` mTLS `PeerIdentityBindingV1`):** Eliminates connection-setup amplification (`m-3.3`) by holding one persistent stream per peer node over which the authority pushes `SignedRevocationDeltaV1` at `t = 0`, and the receiver polls every `200 ms` with a fresh nonce stamped `requestSentMono`; the authority answers `AuthorityLeaseV1 { directoryEpoch, restoreGeneration, nonce, originKeyId }`.
2. **A lease is renewed only for an installed epoch (GPT `R2-M7`):** on a lease frame naming `directoryEpoch = E`, the receiver sets `leaseExpiresAtMono = requestSentMono + 650 ms` **only if** it has already *installed* every delta up to `E` (signature verified, row applied, in-memory index swapped) and `restoreGeneration` is not lower than the one it holds. Otherwise the frame does **not** renew the lease: the receiver requests the missing deltas, and if it has not installed epoch `E` by the time its current lease expires it serves `503 DIRECTORY_STALE`. Receiving a fresh frame is never sufficient on its own.
3. **Origin PG High Availability:** Origin directory authority runs active/standby PG under `cm_lease` + WORM `FencingAuthorityLedgerV1`, with synchronous replication for revocation and replay writes (§6.2 item 7); if the authority is unavailable past the effect bound, peers fail closed (`503 DIRECTORY_STALE` — explicit CP choice over stale-revocation acceptance) and recover within `< 200 ms` once the standby acquires `cm_lease`.
4. **Delta Log Compaction & Full-Snapshot Fallback (`m-3.2`):** Ephemeral `mandate-jti` rows in `directory_revocation_deltas` are pruned `1 h` after `expiresAt` (advancing `minRetainedDeltaEpoch`), while permanent revocations (`kid`, `vault`, `spiffe`, `role-grant`, `authority`, `node`) stay in the authoritative tables forever. Compaction never removes anything from the WORM log.

### 7.4 Workstation Sync, Service-Protected Local Directory, Snapshot Fallback & Person Cascade (`m-3.2`; GPT `R2-M8`)

1. **Connected Workstations (`/trunk/v1` channel `0`):** live links receive `directory.revocation`; the delta is installed by **`cm-vaultd` itself** into the service-owned local directory (§2.3) and acknowledged; from that instant the local signer refuses the revoked target (`KEY_REVOKED`). No acknowledgement within the teardown bound → the broker closes the trunk (servers already reject; the local signer is then limited as stated in §7.2 row 1).
2. **Reconnect Barrier & Snapshot Fallback (`m-3.2`):** On `/trunk/v1` open/resume, if `workstationLastEpoch >= minRetainedDeltaEpoch`, the server streams contiguous `SignedRevocationDeltaV1` rows before `ready`. Otherwise it delivers a signed **`SignedDirectorySnapshotV1`** at current `directoryEpoch` (`originKeyId` verified; semi-lattice merged so no local `revoked` row is ever un-revoked) before `ready`.
3. **Rollback-resistant freshness (GPT `R2-M8`, `m-4`):** `cm-vaultd` keeps the high-watermark `(restoreGeneration, directoryEpoch)` and `lastFreshAt` inside `vault_meta` (AEAD-authenticated under `VRK`, in the service directory). It refuses any snapshot or delta that would lower the watermark (`DIRECTORY_ROLLBACK_REFUSED`). Offline age is measured on `CLOCK_BOOTTIME` and cross-checked against the wall clock; a wall clock that moved backwards, or a reboot with no fresh contact, counts as stale. A same-account program can neither edit the local directory nor replace it with an older copy.
4. **Person-Cascade Binding (`AgentPlaneRevocationPort`):** Wires `packages/cluster-mesh/src/identity/cascade.ts`'s `agent_plane` step so disabling/deleting a `userId` atomically emits `SignedRevocationDeltaV1` deltas for all `vaultId`s, `nodeId`s, `spiffeId`s, and `directory_role_grants` of `userId`.

### 7.5 External Immutable WORM Audit Anchor in Production & Restore Reconciliation (Owner Decision `D2 A` — `O1`; GPT `R2-M7`)

Per verbatim Owner Decision **`D2 A — Ancrage immuable externe en production`**, every directory revocation, role/key write, escalation step-up, vault transfer event, and `remote.*` session event writes exclusively through `SECURITY DEFINER` `audit.append_event` (`cm-host` §6.2 — zero `INSERT`/`UPDATE`/`DELETE`/`TRUNCATE` table privileges for runtime or admin app roles) **AND** is anchored in production by **`cm-audit-anchor`** (`ServiceAccount: cm-sa-audit-anchor`) into an **independent S3 bucket configured with S3 Object Lock `COMPLIANCE` mode (`365 d` minimum retention)** outside `remote`, `stp-apps`, and `cm_db_admin` DBA delete authority:
- **Cadence:** Periodic every `60 s` **plus immediate checkpoint push** on every `SignedRevocationDeltaV1`, `VaultTransferCommitV1`/activation/`AbortV1`, `attestVaultRoot`, `registerRolePolicy` downgrade, and `updateInstancePolicyConfig`.
- **Anchor-before-commit for revocations (`r3`):** the origin allocates the epoch, signs the full `SignedRevocationDeltaV1`, writes it to WORM (`revocations/<restoreGeneration>/<directoryEpoch>.json`), and **only then** commits it in PostgreSQL (`t = 0` stays the commit; the WORM write happens before the clock starts). A crash in between leaves an anchored delta not yet committed; the origin retries the commit of that same delta and never reuses the epoch for another one. An anchored revocation is thus always at least as complete as the database.
- **Restore reconciliation — rebuilt from durable external evidence, or closed:** `cm-db-restore` reopens a restored directory only after, in order: (1) `FencingAuthorityLedgerV1` records `restoreGeneration + 1`, the WORM `epoch_high_watermark`, and `replayFloorMs` (§6.2 item 7); (2) **every** WORM revocation delta with an epoch above the backup's epoch is fetched, signature-verified against the origin key set, and applied through the semi-lattice (including `mandate-jti` tombstones still unexpired); (3) the epochs applied are contiguous from the backup's epoch to the high-watermark. A gap, an unverifiable object, or an unreachable WORM bucket leaves the authority **closed** (`RESTORE_INCOMPLETE`; peers serve `503 DIRECTORY_STALE`) until resolved — completeness is proven or nothing is served. Non-revocation writes lost in the restore (grants, attestations) are simply absent and must be reissued; their absence only removes rights.
- **Reconciliation in steady state:** `cm-audit-reconcile` (every `15 min`) verifies PostgreSQL `audit.stream_heads` and the revocation epoch range against the latest WORM `SignedAuditCheckpointV1`, halting on any tail truncation or history replacement.

### 7.6 Build Lots for Part 6 (`L5a`, `L5b`)

- **Lot `L5a` — Server-to-Server Replicated Revocation, Epoch-Conditional `650 ms` Lease, Write-Gated Streams, `50 ms` Watchdog, Commit Clamping & WORM Restore Reconciliation (`20–30 h`, `sentropic`, depends on `L2b + L4b` + external `EXT-FED` & `EXT-WORM`):**
  - **Files:** `packages/cluster-mesh/src/directory/{revocation-replicator.ts,authority-lease.ts,stream-watchdog.ts,federated-directory.ts,worm-revocation-log.ts,restore-reconcile.ts}`, `packages/cluster-mesh/src/membership.ts` (`createFederatedInterServerDirectory`), `packages/cluster-mesh/tests/directory/{replicated-revocation-s2s.spec.ts,restore-reconcile.spec.ts}`.
  - **Behavioural RED Tests:**
    1. *Deadline account (`O1`, GPT `R2-M7`):* with an injectable monotonic clock, revoking `kid` or `vaultId` on Node A under `100%` dropped pushes: Node B admits nothing, starts no commit and writes no stream byte after `655 ms`; every dependent socket is destroyed by `955 ms` **with zero client frames sent**; with a `120 ms` injected event-loop stall the node self-fences and still meets `955 ms`.
    2. *Epoch-conditional renewal:* a lease frame for epoch `E+1` delivered while delta `E+1` is withheld does **not** extend the lease; Node B serves `503 DIRECTORY_STALE` at expiry.
    3. *Commit point is PostgreSQL:* an object-store upload that completes after the fence has no pointer row and is never readable.
    4. *`originKeyId` rotation:* rotating `originKeyId` (`k1 -> k2`) verifies seamlessly across overlapping JWKS.
    5. *Restore reconciliation:* restoring a backup taken before `3` revocations reopens with all `3` applied from WORM; deleting one WORM object from the test bucket leaves the authority closed (`RESTORE_INCOMPLETE`); a crash between WORM write and PG commit ends with the revocation committed.
- **Lot `L5b` — Workstation `/trunk/v1` Revocation Sync, Service-Protected Local Directory, Snapshot Fallback, `cm-vaultd` Fence & Person Cascade (`14–20 h`, `sentropic`, depends on `L5a + L3b` + external `EXT-WET`):**
  - **Files:** `packages/cluster-mesh/src/directory/{trunk-sync.ts,snapshot-sync.ts,local-directory-service.ts,person-cascade-adapter.ts}`, `packages/cluster-mesh/src/identity/cascade.ts`, `packages/cluster-mesh/tests/directory/workstation-revocation-sync.spec.ts`.
  - **Behavioural RED Tests:**
    1. *Trunk push -> local vault fence:* an acknowledged `SignedRevocationDeltaV1` makes local `cm-vaultd.sign()` fail `KEY_REVOKED`; with the acknowledgement withheld, the broker closes the trunk within the teardown bound and `sign()` for a non-local audience fails `DIRECTORY_STALE`.
    2. *Compacted delta -> snapshot fallback (`m-3.2`):* workstation reconnecting with `lastEpoch = 2 < minRetainedDeltaEpoch = 50` receives and verifies `SignedDirectorySnapshotV1(epoch = 60)` before `ready` while preserving all local `revoked` tombstones.
    3. *Local integrity & rollback (GPT `R2-M8`):* a `uid 1000` process cannot write the local directory; feeding `cm-vaultd` an older signed snapshot fails `DIRECTORY_ROLLBACK_REFUSED`; setting the wall clock back `2 days` does not extend the offline window.
    4. *Person cascade:* revoking `userId` completes `cascade.ts` `agent_plane` and revokes all vaults, keys, and grants of `userId`.

---

## 8. `L1`: Shared Canonical JSON Package (`@sentropic/canonical-json` — `E1`, `G4`, `M-7`)

### 8.1 Package Identity, Permanent `jcs-nfc` Mandate Rule (`E1`) & Implementation Guardrails

1. **Package (`BRIEF-spec` Addendum 4):** `packages/canonical-json` → published as **`@sentropic/canonical-json`** (`version: "0.1.0"`, `"type": "module"`, `"sideEffects": false`, **zero runtime `dependencies` and zero `peerDependencies`**), with shared vector files in **`packages/canonical-json/vectors/canonical-json-v1.vector.json`**.
   - *Publication & scope-exception gate (`rules/workflow.md:121-129`, `m-6`):* Because adding `canonical_json_publish` / `bootstrap_publish_target=canonical-json` in `.github/workflows/ci.yml` and `make test-canonical-json` / `pack-canonical-json` / `publish-canonical-json` in `Makefile` touches default forbidden paths (`rules/MASTER.md:32`), the `L1` implementation `BRANCH.md` **MUST declare an explicit `BRxx-EX1` scope exception** with rationale, impact, and rollback, followed by one-shot `workflow_dispatch` OIDC bootstrap and `make qualify-published-install PKG=@sentropic/canonical-json@0.1.0 ENV=test-vault-l1`.
2. **`OQ-VAULT-1` CLOSED — Permanent `jcs-nfc` for Mandates & `h2a`, `jcs-raw` for `engram` Only (`E1`, `G4`, `GPT-4`, `M-7`):**
   - Per the owner's binding ruling (*« Ecarter des elements de norme me semble impossible »*, Track `01M9424DJRHCNQ4S521V67N96S`):
     1. **`jcs-nfc` is the permanent normative mode** for **both** `@sentropic/cluster-mesh` mandate verification **and** `@sentropic/h2a` (`canonical.ts`, `descriptors.ts`, live envelopes, mandates, `SEAT_LAUNCH`, and carrier headers). It is exposed as two frozen NFC profiles that differ only outside Unicode handling (§8.2): `mandate/v1` (`canonicalizeMandateJcs`) for mandates and everything `cluster-mesh` verifies, and `h2a-live/v1` (`canonicalizeH2aJcs`) for the other live `h2a` signing views. **There is NO planned transition of mandates to `jcs-raw`, NO deadline, and NO `verifyWithDualCanonicalWindow` helper in `@sentropic/canonical-json`.** Any future change would require a new explicit owner decision.
     2. **`jcs-raw` (`canonicalizeRfc8785Jcs`, profile `engram-raw/v1`) is valid exclusively for `@sentropic/engram` memory preimages** (`src/mcp/memory/policy.ts:1262` `stringifyRfc8785JcsPreservingValidatedStrings` with `undefinedObjectValues: 'reject'`) and raw-byte equality checks (`readH2AMandateCarrier` `_meta` raw-equals-NFC assertion).
3. **Mandatory Direct Serialization & Ordering Rules (`M-7.4`, `M-7.5`):**
   - **Ban on `JSON.stringify(rebuiltObject)`:** Implementations **MUST NOT** copy keys into a JS `{}` object and call `JSON.stringify(out)` (which triggers V8 ECMAScript array-index ordering `"1"`, `"2"`, `"10"` in shipped `h2a/src/canonical.ts:25-29`). `@sentropic/canonical-json` MUST emit `{` + comma-joined `${serializeString(k)}:${serializeValue(v)}` + `}` directly after sorting normalized keys with explicit UTF-16 code-unit comparator `(a, b) => (a < b ? -1 : a > b ? 1 : 0)`.
   - **Exact evaluation order (`undefined` vs NFC & arrays):**
     1. *Arrays:* sparse holes (`!(i in arr)`), non-index own properties, and **`undefined` elements (`[1, undefined, 2]`) ALWAYS throw `NON_JSON_VALUE`** (never coercing `undefined` to `null`).
     2. *Objects:* when `undefinedObjectValues === 'reject'`, any property with value `undefined` throws `NON_JSON_VALUE` immediately; when `undefinedObjectValues === 'omit'`, lone-surrogate validation runs on all own keys first, and own properties whose value is `=== undefined` are then omitted before NFC key-collision checking and UTF-16 sorting run on the remaining serialized keys (so `{ "\u00e9": 1, "e\u0301": undefined }` serializes cleanly to `'{"é":1}'` under `'omit'`, while throwing `NON_JSON_VALUE` under `'reject'`, and `{ "\uD800": undefined }` always throws `LONE_SURROGATE`).
     3. *Post-NFC sort:* in `unicodeMode: 'nfc'`, keys are normalized via `.normalize('NFC')`, checked for `DUPLICATE_NFC_KEY`, and sorted by UTF-16 code units **after** NFC normalization.

### 8.2 Exact API, Pinned Profiles & Consumer Mapping (`h2a`, `cluster-mesh`, `engram` — `G4`, `M-7`, `N-1`; `r3`: GPT `R2-M10`, Carbon `R2-m2`)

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

/** All four fields are REQUIRED on every call: there is no implicit default a consumer could inherit by accident (R2-M10). */
export interface CanonicalizeJcsOptions {
  readonly unicodeMode: 'raw' | 'nfc' | 'assert-nfc';
  readonly undefinedObjectValues: 'omit' | 'reject';
  readonly negativeZeroPolicy: 'zero' | 'reject';      // 'zero': -0 -> "0" (RFC 8785 §3.2.2.3)
  readonly integerPolicy: 'ieee754' | 'safe-integer';  // 'safe-integer': RFC 7493 I-JSON bound
}

/** The only profiles consumers may use. Frozen objects; a profile is never edited, a new one gets a new name. */
export const CANONICAL_PROFILES = {
  'mandate/v1':    { unicodeMode: 'nfc', undefinedObjectValues: 'reject', negativeZeroPolicy: 'reject', integerPolicy: 'safe-integer' },
  'h2a-live/v1':   { unicodeMode: 'nfc', undefinedObjectValues: 'omit',   negativeZeroPolicy: 'zero',   integerPolicy: 'ieee754' },
  'engram-raw/v1': { unicodeMode: 'raw', undefinedObjectValues: 'reject', negativeZeroPolicy: 'zero',   integerPolicy: 'safe-integer' },
} as const;
export type CanonicalProfileId = keyof typeof CANONICAL_PROFILES;

export interface ParseCanonicalJcsOptions extends CanonicalizeJcsOptions {
  readonly maxByteLength?: number;                     // e.g. 6144 for H2A mandate/launch carriers
  readonly requireCanonicalWireBytes?: boolean;        // Default false; true on carriers & cm-vaultd signing guard
}

/** Core RFC 8785 JCS serializer (direct UTF-16 code-unit sorted emission; raw UTF-8 output). */
export function canonicalizeJcs(value: unknown, options: CanonicalizeJcsOptions): string;

/** = canonicalizeJcs(value, CANONICAL_PROFILES['engram-raw/v1']). */
export function canonicalizeRfc8785Jcs(value: unknown): string;

/** = canonicalizeJcs(value, CANONICAL_PROFILES['mandate/v1']). Mandates, invocation proofs, directory commands, revocation deltas. */
export function canonicalizeMandateJcs(value: unknown): string;

/** = canonicalizeJcs(value, CANONICAL_PROFILES['h2a-live/v1']). All other live h2a signing views and digests. */
export function canonicalizeH2aJcs(value: unknown): string;

/** Pre-JSON.parse RFC 8259 scanner + fatal UTF-8 decoder rejecting BOM, lone surrogates, and duplicate raw/escaped/NFC keys (G4). */
export function parseCanonicalJcs(input: Uint8Array | string, options: ParseCanonicalJcsOptions): unknown;

/** sha256:<64 lowercase hex> over UTF-8 bytes of canonicalizeJcs(value, options). */
export function sha256Jcs(value: unknown, options: CanonicalizeJcsOptions): `sha256:${string}`;
```

**Pinned options per consumer and artifact type (GPT `R2-M10`) — the owner's ruling is unchanged: NFC with JCS for mandates and `h2a` live signing, raw strings for `engram` preimages only:**

| Consumer / artifact | Function & profile | Why this exact profile |
|---|---|---|
| `cluster-mesh` mandate carrier & envelope signing view; `H2AInvocationProofV1`; §5.3 directory commands; `SignedRevocationDeltaV1`; `cm-vaultd` guard for `h2a-mandate` and `cm-invocation-pop` | `canonicalizeMandateJcs` — **`mandate/v1`** | Identical value domain to the frozen `C6` codec (`engram-memory/codec.ts:46-91`: NFC, `-0` rejected, unsafe integers rejected, `undefined` not JSON), so a mandate that signs always verifies. |
| Frozen `C6` `packages/cluster-mesh/src/engram-memory/codec.ts` | unchanged, zero external import (`C6-FREEZE.md`) | Byte-equivalence is asserted **only against vectors tagged `mandate/v1`** — its one applicable profile — not against every vector mode (GPT `R2-M10`, Carbon `R2-m2`). |
| `h2a` `packages/h2a/src/canonical.ts` (`canonicalize`, `computeHash`) and every non-mandate signing view (envelopes, artifact signatures, attestations, enrollment proofs, operator grants) | `canonicalizeH2aJcs` — **`h2a-live/v1`** | Explicitly selects **`undefinedObjectValues: 'omit'`**, which shipped `canonical.ts:21-23` relies on (`filter(source[key] !== undefined)`), and `ieee754` / `-0 → 0`, matching shipped `JSON.stringify` number output. |
| `h2a` `packages/h2a/src/registry/descriptors.ts:141-170` (`canonicalJson`, entry digests) | `canonicalizeH2aJcs` — **`h2a-live/v1`** | Path settled (`N-1`): the file is `packages/h2a/src/registry/descriptors.ts` in the `h2a` repository at `6c681f3d74` (re-read for `r3`: lines `146-170` hold `canonicalJson`); earlier citations dropped the `packages/h2a/` prefix. `H4` asserts every shipped registry entry digest is byte-identical before and after the switch. |
| `engram` `src/mcp/memory/policy.ts:1262-1300` | `canonicalizeRfc8785Jcs` — **`engram-raw/v1`** | Validated preimages keep their strings byte-for-byte. |
| `packages/mcp-platform/src/memory/canonical-json.ts` | `canonicalizeRfc8785Jcs` — `engram-raw/v1` | Same memory preimage contract. |

**Historical signatures: read-only compatibility, never an authorization input (GPT `R2-M10`, `m-6`, `G4`):**
- Shipped `h2a` canonicalization (`canonical.ts@6c681f3d74`) differs from `h2a-live/v1` in exactly three ways: it does **not** NFC-normalize, it serializes a rebuilt object with `JSON.stringify` (so integer-like keys come out in numeric order, `"2"` before `"10"`), and it does not reject lone surrogates. Records whose content has none of these features — the overwhelming majority — produce **identical bytes** under both and keep verifying on live paths with no special handling.
- For the rest, `h2a` keeps a frozen byte-for-byte copy of the shipped function as `packages/h2a/src/legacy/canonical-v0.ts`, usable **only** by read-only historical readers, for **every** signed artifact type that predates the cutover, not just negotiation journals: negotiation journals (`journal.ts`), ratifications (`coach ratify` records), comprehension attestations, NHI attestations, drive consent records (`runtime/drive/consent*.ts`), operator and quarantine grants, enrollment proofs. A reader first verifies under `h2a-live/v1`; only if that fails does it try `canonical-v0`, and a success is labelled `verifiedVia: 'legacy-v0'`.
- **No historical fallback on a live authorization path:** a record labelled `legacy-v0` can be displayed and audited; it can never satisfy a live check (`org provision --ratified`, a consent gate, an operator-grant check, a mandate). If such a record is still needed as authority it must be re-signed through the vault. `h2a doctor canonical-compat` reports, per artifact type, how many stored records verify only via `legacy-v0`.
- Byte-exact evidence: `packages/h2a/tests/fixtures/h2a-legacy-v0.vector.json` (generated from `canonical.ts@6c681f3d74`, covering numeric-key order, a non-NFC string, `undefined` omission) pins the legacy bytes; the shared vector file below pins the live ones.

**Three Consumer Integrations (`G4`, `M-7`, `N-1`, `m-6`):**
1. **`@sentropic/cluster-mesh`:** `src/runtime/h2a-mandate-verifier.ts` uses `parseCanonicalJcs` (`{ ...CANONICAL_PROFILES['mandate/v1'], maxByteLength: 6144, requireCanonicalWireBytes: true }`) on carriers and `canonicalizeMandateJcs` on envelope signing views. `packages/mcp-platform/src/memory/canonical-json.ts` delegates to `canonicalizeRfc8785Jcs`. `engram-memory/codec.ts` stays frozen (table above).
2. **`@sentropic/h2a` (`origin/main` @ `6c681f3d74`):** `packages/h2a/src/canonical.ts` and `packages/h2a/src/registry/descriptors.ts` delegate to `canonicalizeH2aJcs`; the mandate builder and the invocation-proof builder use `canonicalizeMandateJcs`, ensuring **byte identity between `h2a` mandate signing and `cluster-mesh` verification (`G4`, `M-7.2`)** while closing lone-surrogate key gaps, `"__proto__"` mutation, and `"2"`-before-`"10"` ordering.
3. **`@sentropic/engram`:** `src/mcp/memory/policy.ts:1262-1300` replaces `stringifyRfc8785JcsPreservingValidatedStrings` with `canonicalizeRfc8785Jcs`, pinning the SHA-256 of `vectors/canonical-json-v1.vector.json`.

### 8.3 Complete Shared Golden Vectors (`vectors/canonical-json-v1.vector.json` — `M-7.3`, `M-7.4`, Addenda 3 & 4; `r3`: GPT `R2-m6`, Carbon `R2-m2`)

Committed at `packages/canonical-json/vectors/canonical-json-v1.vector.json`. **Every case names the options it runs under** (a profile id, or explicit options where a case isolates one option) and **every positive case carries both the expected string and its complete lowercase UTF-8 hex** — `r2` promised the hex and omitted it on several rows. The hex below was computed from the exact output bytes. SHA-256 of the file is pinned across `sentropic`, `h2a`, and `engram`.

| Vector ID | Input Construct / Wire Bytes | Options | Expected Canonical Output — String and Complete UTF-8 Hex, or Refusal |
|---|---|---|---|
| `V-NUM-KEYS-10-BEFORE-2` | (a) `{"2":2,"10":1}`; (b) `{"2":"two","10":"ten","1":"one","a":true}` | all three profiles (identical) | (a) `{"10":1,"2":2}` = `7b223130223a312c2232223a327d`<br/>(b) `{"1":"one","10":"ten","2":"two","a":true}` = `7b2231223a226f6e65222c223130223a2274656e222c2232223a2274776f222c2261223a747275657d`<br/>(RFC 8785 §3.2.3 UTF-16 code units `0x31 0x30 < 0x32`; catches the `JSON.stringify(rebuiltObj)` bug.) |
| `V-UTF16-VS-UTF8-SORT` | `{ "\uE000": 1, "\uD83D\uDE00": 2 }` | all three profiles (identical) | `{"😀":2,"":1}` = `7b22f09f9880223a322c22ee8080223a317d` (UTF-16 order `0xD83D < 0xE000` although UTF-8 `f09f9880 > ee8080`; raw UTF-8 output, **never** `\ue000`; the second key is the single raw private-use character `U+E000`, bytes `ee8080`, which most fonts render as blank). |
| `V-POST-NFC-KEY-SORT` | `{ "z": 1, "e\u0301": 2 }` | `mandate/v1`, `h2a-live/v1`; then `engram-raw/v1` | NFC profiles: `{"z":1,"é":2}` = `7b227a223a312c22c3a9223a327d` (sorting runs **after** NFC, `M-7.4`).<br/>`engram-raw/v1`: `{"é":2,"z":1}` (decomposed `e` + `U+0301`) = `7b2265cc81223a322c227a223a317d`. |
| `V-NFC-STRING-AND-KEY` | `{ "e\u0301": "cafe\u0301" }` | `mandate/v1`, `h2a-live/v1`; `engram-raw/v1`; explicit `unicodeMode: 'assert-nfc'` | NFC profiles: `{"é":"café"}` = `7b22c3a9223a22636166c3a9227d`.<br/>`engram-raw/v1`: decomposed form kept = `7b2265cc81223a2263616665cc81227d`.<br/>`assert-nfc`: throws `NON_NFC_STRING`. |
| `V-NFC-KEY-COLLISION` | (a) `{ "\u00E9": 1, "e\u0301": 2 }`; (b) `{ "\u00E9": 1, "e\u0301": undefined }` | (a) NFC profiles, then `engram-raw/v1`; (b) `h2a-live/v1`, then `mandate/v1` | (a) NFC profiles: throws `DUPLICATE_NFC_KEY`. `engram-raw/v1`: decomposed key first, `{"é":2,"é":1}` = `7b2265cc81223a322c22c3a9223a317d`.<br/>(b) `h2a-live/v1` (`omit`): `{"é":1}` = `7b22c3a9223a317d`. `mandate/v1` (`reject`): throws `NON_JSON_VALUE`. |
| `V-DUPLICATE-RAW-AND-ESCAPED-KEYS` | Wire `'{"a":1,"a":2}'` and `'{"a":1,"\\u0061":2}'` in `parseCanonicalJcs` | all three profiles | Throws `DUPLICATE_RAW_KEY` (pre-`JSON.parse` rejection, `G4`). |
| `V-UTF8-BOM-AND-INVALID-BYTES` | `Uint8Array([0xef,0xbb,0xbf,0x7b,0x7d])` and `Uint8Array([0x7b,0x22,0xff,0x22,0x3a,0x31,0x7d])` | all three profiles | Throws `UTF8_BOM_FORBIDDEN` and `INVALID_UTF8` (`H2A-ANSWER.md` cat. 4). |
| `V-SURROGATE-KEYS-AND-VALUES` | High `"abc\uD800def"` / `"end\uDBFF"`, low `"\uDC00"`, reversed `"\uDC00\uD800"`, object key `{ "\uD800key": 1 }`, valid pair `{ "lock": "\uD83D\uDD10" }` | all three profiles (identical) | The five invalid cases throw `LONE_SURROGATE`; valid pair: `{"lock":"🔐"}` = `7b226c6f636b223a22f09f9490227d`. |
| `V-CONTROL-ESCAPES-AND-SOLIDUS` | `{ "ctl": "\u0000\b\t\n\u000b\f\r\u001f\"\\/" }` | all three profiles (identical) | `{"ctl":"\u0000\b\t\n\u000b\f\r\u001f\"\\/"}` = `7b2263746c223a225c75303030305c625c745c6e5c75303030625c665c725c75303031665c225c5c2f227d` (two-character escapes, lowercase `\u00xx`, and an **unescaped `/`** = byte `2f`, never `\/`; RFC 8785 §3.2.2.2). |
| `V-NUMBERS-SHARED` | `1e-6`, `1e-7`, `0`, `NaN`, `±Infinity` | all three profiles (identical) | `0.000001` = `302e303030303031`; `1e-7` = `31652d37`; `0` = `30`; `NaN` / `±Infinity` throw `NON_FINITE_NUMBER`. |
| `V-NUMBERS-NEGATIVE-ZERO` | value `-0`; wire `"-0"` in `parseCanonicalJcs` with `requireCanonicalWireBytes: true` | `h2a-live/v1` and `engram-raw/v1` (`zero`); `mandate/v1` (`reject`) | `zero`: `0` = `30`, and wire `"-0"` throws `NON_CANONICAL_WIRE_BYTES`. `mandate/v1`: throws `NEGATIVE_ZERO_FORBIDDEN` (matches `codec.ts:56`). |
| `V-NUMBERS-LARGE-INTEGERS` | `1e20`, `1e21`, `9007199254740992` (`2^53`) | **`h2a-live/v1` (`integerPolicy: 'ieee754'`)**; then `mandate/v1` and `engram-raw/v1` (`'safe-integer'`) | `ieee754`: `100000000000000000000` = `313030303030303030303030303030303030303030`; `1e+21` = `31652b3231`; `9007199254740992` = `39303037313939323534373430393932`.<br/>`safe-integer`: all three throw `UNSAFE_INTEGER` (they are integers outside the safe range, exactly as `codec.ts:59-60` rejects them). `r2` expected the successful output without selecting `ieee754`. |
| `V-PROTO-ARRAYS-NONJSON-CYCLES` | (a) own `"__proto__"` key: `{ "__proto__": { "x": 2 }, "a": 1 }` (built with `Object.defineProperty`); (b) `{ a: 1, b: undefined }`; (c) `[1, undefined, 2]`, sparse `[1, , 2]`, `1n`, `Symbol()`, `new Date()`; (d) cyclic `o.self = o` | (a), (c), (d): all three profiles; (b): `h2a-live/v1`, then `mandate/v1` | (a) `{"__proto__":{"x":2},"a":1}` = `7b225f5f70726f746f5f5f223a7b2278223a327d2c2261223a317d`.<br/>(b) `h2a-live/v1`: `{"a":1}` = `7b2261223a317d`; `mandate/v1`: throws `NON_JSON_VALUE`.<br/>(c) all throw `NON_JSON_VALUE`. (d) throws `CYCLIC_OBJECT`. |

*(Note on Addendum 4's remaining mandate-layer categories 6–9 — `base64url` / `6,144 B` 4-cell carrier matrix, `quorum` `[execA,execA]` → `QUORUM_NOT_MET`, `spkiSha256` DER revocation across PEM re-armoring, and permutation-invariant simultaneous errors `6a KEY_REVOKED > 6b SIGNATURE_INVALID`: these depend on Ed25519 + envelope schemas and are shipped in `packages/cluster-mesh/tests/fixtures/h2a-mandate-v2.vector.json` in `L2a`/`L4b` and executed identically by `sentropic` and `h2a` per `H2A-ANSWER.md` §Bilateral Validation.)*

### 8.4 Build Lot for Part 7 (`L1`)

- **Lot `L1` — `@sentropic/canonical-json` Package, Named Profiles, `parseCanonicalJcs`, `vectors/canonical-json-v1.vector.json` & Consumer Wiring (`10–14 h` `sentropic` + `H4` `4–6 h` `h2a` + `3–4 h` `engram`; requires `BRxx-EX1` in `BRANCH.md` for `Makefile` & `.github/workflows/ci.yml`):**
  - **Files (`sentropic`):** `packages/canonical-json/{package.json,tsconfig.json,vitest.config.ts,README.md,LICENSE,src/index.ts,src/profiles.ts,src/parse.ts,vectors/canonical-json-v1.vector.json,tests/canonical-json.spec.ts}`, `packages/cluster-mesh/src/runtime/h2a-mandate-verifier.ts`, `packages/mcp-platform/src/memory/canonical-json.ts`, `.github/workflows/ci.yml`, `Makefile`.
  - **Public API:** `canonicalizeJcs`, `canonicalizeRfc8785Jcs`, `canonicalizeMandateJcs`, `canonicalizeH2aJcs`, `CANONICAL_PROFILES`, `parseCanonicalJcs`, `sha256Jcs`, `CanonicalJsonError`.
  - **Behavioural RED Tests:**
    1. *Full vector & hex-byte suite:* asserts exact UTF-8 byte hex equality and exact `CanonicalJsonError.code` across all 13 vector groups, each case run under the options it names (including raw `ee8080` / `c3a9` bytes, post-NFC key sort, pre-parse `"\u0061"` dup key, array `undefined` rejection, unescaped `/`, and both outcomes of the large-integer group).
    2. *`C6` parity on its own profile:* `engram-memory/codec.ts` `canonicalizeMemoryJcs` is byte-identical to `canonicalizeMandateJcs` on every case tagged `mandate/v1`, and refuses exactly the cases `mandate/v1` refuses.
    3. *Cross-repo mandate parity:* NFD input `"cafe\u0301"` signed via `canonicalizeMandateJcs` verifies identically in `verifyH2AMandateCarrier`; `V-mandate` v1 (`e220d7e0…e498`) passes unchanged.
    4. *No implicit options:* calling `canonicalizeJcs(value)` without options is a type error and a runtime `TypeError`.
    5. *Publishable manifest & clean-container install gate:* `make check-publishable-manifests ENV=test-vault-l1` passes.
  - **`h2a` `H4` RED Tests:** shipped registry entry digests unchanged under `h2a-live/v1`; `h2a-legacy-v0.vector.json` byte-exact; a `legacy-v0`-only ratification is refused by `org provision --ratified` and reported by `h2a doctor canonical-compat`.

---

## 9. Master Build Order, Corrected Dependency DAG & Effort Ledger (`GPT-5..7`, `M-8`; `r3`: GPT `R2-M9`, `R2-m1`)

Reconciled against `REVIEW-1146-chatgpt.md` (`L3d` strictly after `L4 + L5`; `L3c-2` irreversible wipe strictly after qualification), `REVIEW-1146-neon.md` (`L3a` split by OS; `L4b` unblocked from `L3c`; external prerequisites explicit in DAG), and the `r2` delta reviews (qualification and activation depend on the **live** security chain; ledger arithmetic recomputed).

**Two kinds of dependency (GPT `R2-M9`):** a solid arrow is a *build* dependency (code can be developed and unit-tested against the injectable seams/mocks of §10.1). The **production activation** of a lot, and above all the **qualification that authorizes the irreversible purge**, additionally require every node on the path to be live — the mesh directory (`L2a + L2b`), the replay and proof-of-possession chain (`L4a + L4b`), and the external services a migrated estate actually uses (`EXT-WORM` always; `EXT-WET` when node seats were imported).

```mermaid
flowchart LR
  REV(("GATE 0: ChatGPT Pro + second max-tier re-verify")) --> L1["L1: @sentropic/canonical-json + profiles + vectors/ (10–14 h)"]
  L1 --> L1_EXT["h2a H4 (4–6 h) + engram (3–4 h) L1 Pin"]
  L1 --> L2A["L2a: PG + SQLite Directory, effective key status & 503 Fix (16–22 h)"]
  L2A --> L2B["L2b: Signed Write API, Lineage Anti-Hijack, L3 Attestation (18–26 h)"]
  L2A --> L4A["L4a: MandateReplayStorePort (namespaces, pins, durability) (12–18 h)"]
  L4A --> L4B["L4b: H2AMandateV2 (aud, TTL, escalation, cm-invocation/v1 PoP) (12–16 h)"]

  L1 --> L3AC["L3a-core: Vault AEAD, OVSK->MCK->WK, closed signing schemas, process-bound leases (20–28 h)"]
  L3AC --> L3AL["L3a-linux: cm-vault System Service, Polkit, TPM2/creds, process-tree checks (24–34 h)"]
  L3AC -.-> L3AW["L3a-windows: NT SERVICE\\cm-vaultd, CNG, Session-N broker, Job Objects (34–48 h)"]
  L3AC -.-> L3AM["L3a-macos: Hardened SEA, user-presence key & SE (24–34 h)"]
  L3AL --> L3B["L3b: VaultSigningPort, VaultNodeSeatPort & KeyringAdapter (16–22 h)"]
  L3B --> L3C1["L3c-1: Estate Import over IPC, Verified Archive & h2a Cutover (18–26 h)"]
  L3C1 --> QUAL(("LIVE Qualification Gate (VaultQualificationReceiptV1)"))
  L2B --> QUAL
  L4B --> QUAL
  QUAL --> L3C2["L3c-2: Post-Qualification Purge & Doctor Guard (6–9 h)"]

  EXT_WORM[/"EXT-WORM: cm-host M3.4 audit.append_event + S3 WORM Anchor"/] -.-> L2B & L5A & L3D & QUAL
  EXT_FED[/"EXT-FED: cm-host M4-F :8443 mTLS + AuthorityLeaseV1"/] -.-> L5A
  EXT_WET[/"EXT-WET: Remote r17 RM-C/RM-E WET-2.2 & /trunk/v1 (no new endpoint needed)"/] -.-> L3B & L5B & L3D & QUAL

  L2B & L4B --> L5A["L5a: S2S Revocation, epoch-conditional lease, watchdog, WORM restore (20–30 h)"]
  L5A & L3B --> L5B["L5b: /trunk/v1 Sync, service-protected local directory & Person Cascade (14–20 h)"]
  L2B & L3B & L4B & L5A & L5B --> L3D["L3d: Vault Transfer: state machine, atomic commit, fenced activation (30–44 h)"]
```

| Step | Lot | Repo Lane | Deliverable Summary | Verification Make Target (`ENV` Last) | `sentropic` (h) | `h2a` (h) | `engram` (h) |
|---|---|---|---|---|---|---|---|
| **Pre** | `H0`–`H3` | `h2a` | Merge `#689` S2 guard (`spkiSha256`), `H2ASessionSigner`, strip `privateKeyPem` in 3 MCP tools at earliest ingress (`LEGACY_PRIVATE_KEY_PEM_FORBIDDEN`), async CLI seams, `signCanonical` call-site inventory (`SG-8`) (`CONSUMER-VIEW-h2a` §6) | `h2a` CI gates (no `#1146` upstream code dependency) | — | `8–10` | — |
| **1** | `L1` | `sentropic` (+ `h2a` `H4`, `engram`) | `@sentropic/canonical-json` (three named profiles, `parseCanonicalJcs`, `vectors/`), `BRxx-EX1` CI/Makefile exception; `H4`: profile switch, `legacy-v0` reader, `doctor canonical-compat` | `make test-canonical-json ENV=test-vault-l1` & `make check-publishable-manifests ENV=test-vault-l1` | `10–14` | `4–6` | `3–4` |
| **2** | `L2a` | `sentropic` | PG (`009-trust-directory.sql`) + SQLite directory, full `spkiSha256` `kid`, global SPKI uniqueness, effective key status (vault root + ancestor chain), irreversible grant expiry, `503 DIRECTORY_UNAVAILABLE` fix | `make test-cluster-mesh SCOPE="tests/directory/trust-directory-storage.spec.ts" ENV=test-vault-l2a` | `16–22` | — | — |
| **2** | `L2b` | `sentropic` (+ `h2a` `H5`) | Signed write API, lineage-aware `spiffe_id` lock, `L3` = step-up + `OVSK` attestation, transitive `revokeVault`, `audit.append_event`; `H5`: `H2ARolePolicyDefinitionV1` + policy assistant | `make test-cluster-mesh SCOPE="tests/directory/directory-write-authz.spec.ts" ENV=test-vault-l2b` | `18–26` | `3–4` | — |
| **3** | `L3a-core` | `sentropic` | `vault.sqlite` AEAD format, `OVSK→MCK→WK` + `owner-exception`, nine closed signing schemas + `keyRef` ownership, process-bound authorization registry, attachment-scoped lease state machine | `make test-cluster-mesh SCOPE="tests/vault/signing-guard.spec.ts" ENV=test-vault-l3ac` | `20–28` | — | — |
| **3** | `L3a-linux` | `sentropic` | Dedicated `cm-vault` system service (`PR_SET_DUMPABLE=0`, `memfd_secret`), Polkit, `systemd-creds`/TPM2 `OS_KEK`, `pidfd` process-tree verification, zero service write under `/home` | `make test-cluster-mesh SCOPE="tests/vault/process-bound-bootstrap-linux.spec.ts" ENV=test-vault-l3al` | `24–34` | — | — |
| **3** | `L3b` | `sentropic` | `VaultSigningPort` (target-bound `revokeInstanceKey` authz, `h2a-operator-grant`), `VaultNodeSeatPort` (holder lease, instance binding), `VaultKeyringAdapter`, `bindCustodySigningPort`, `nhi.ts` `--key-ref` | `make test-cluster-mesh SCOPE="tests/vault/enrolled-seats.spec.ts" ENV=test-vault-l3b` | `16–22` | — | — |
| **3** | `L3c-1` | `sentropic` + `h2a` (`H6`–`H9`) | `VaultMigrationPort` over IPC, per-file state machine, verified archive barrier, `MigrationReceiptV1`, operator-journal cutover, crash matrix; `H6`–`H9`: CLI-side safe reads/removals, full cutover (`K1`–`K4` excluded) | `make test-cluster-mesh SCOPE="tests/vault/migration-crash-matrix.spec.ts" ENV=test-vault-l3c1` | `18–26` | `12–16` | — |
| **3** | `L3c-2` | `sentropic` | **Post-`VaultQualificationReceiptV1` gate (live chain):** archive-DEK destruction + purge + `doctor_no_plaintext_keys` | `make test-cluster-mesh SCOPE="tests/vault/legacy-secure-purge.spec.ts" ENV=test-vault-l3c2` | `6–9` | — | — |
| **4** | `L4a` | `sentropic` | `MandateReplayStorePort` (`aud`-authoritative PG `010-mandate-jti-replay.sql`, local SQLite, memory), full namespaces, standing pins, shared invocation store, reserved quotas, sync-replication + replay floor | `make test-cluster-mesh SCOPE="tests/runtime/mandate-replay-store.spec.ts" ENV=test-vault-l4a` | `12–18` | — | — |
| **4** | `L4b` | `sentropic` + `h2a` (`H10`) | `H2AMandateV2` (`aud`, exact `300 s` cap, `EscalationAttestationV1`, `MANDATE_REVOKED`), holder-signed `H2AInvocationProofV1`, `mcp-platform` field-list sync; **`H10` (updated): produce the signed `cm-invocation/v1` carrier and the escalation attestation, removing the obsolete unsigned invocation-id headers** | `make test-cluster-mesh SCOPE="tests/runtime/h2a-mandate-verifier.spec.ts" ENV=test-vault-l4b` | `12–16` | `3–5` | — |
| **5** | `L5a` | `sentropic` | Persistent `:8443` HTTP/2 `/_cm/fed/v1/authority-stream`, epoch-conditional `650 ms` lease, effect `<= 655 ms` / teardown `<= 955 ms`, PG-only commit point, anchor-before-commit, WORM restore reconciliation (`O1`) | `make test-cluster-mesh SCOPE="tests/directory/replicated-revocation-s2s.spec.ts" ENV=test-vault-l5a` | `20–30` | — | — |
| **5** | `L5b` | `sentropic` | `/trunk/v1` ch=0 revocation push, service-protected local directory with rollback-resistant freshness, snapshot fallback, local `cm-vaultd` fence, `AgentPlaneRevocationPort` cascade | `make test-cluster-mesh SCOPE="tests/directory/workstation-revocation-sync.spec.ts" ENV=test-vault-l5b` | `14–20` | — | — |
| **6** | `L3d` | `sentropic` | **Post-`L4 + L5` gate:** Vault Transfer (durable state machine, immutable manifest, atomic commit, fenced activation, receipt recovery, per-seat transitions, grant rebinding) | `make test-cluster-mesh SCOPE="tests/vault/vault-transfer-crash-matrix.spec.ts" ENV=test-vault-l3d` | `30–44` | — | — |
| — | **Linux-first subtotal** | — | Column sums (checked: low `10+16+18+20+24+16+18+6+12+12+20+14+30 = 216`, high `14+22+26+28+34+22+26+9+18+16+30+20+44 = 309`; `h2a` low `8+4+3+12+3 = 30`, high `10+6+4+16+5 = 41`) | — | **`216–309`** | **`30–41`** | **`3–4`** |
| **OS** | `L3a-windows` | `sentropic` (Windows runner) | `NT SERVICE\cm-vaultd` + CNG + Session-`N` credential broker + Job-Object bootstrap (`BRxx-EXn`) | Dedicated Windows CI workflow | `34–48` | — | — |
| **OS** | `L3a-macos` | `sentropic` (macOS runner) | Signed Hardened Runtime SEA + user-presence key + Secure Enclave (`BRxx-EXn`) | Dedicated macOS CI workflow | `24–34` | — | — |
| — | **Totals** | — | **Linux-first production path:** `216–309` + `30–41` + `3–4` = **`249–354 h`**.<br/>**Full three-OS estate:** `249–354` + (`34–48` + `24–34` = `58–82`) = **`307–436 h`**.<br/>*(atomic commits `<= 150` lines; semver bump per PR)* | — | — | — | — |

**Ledger notes (GPT `R2-m1`):** `r2` printed `191–269 h` / `241–341 h` although its own rows summed to `201–289 h` / `251–361 h`, and gave `H6`–`H9` as `11 h` in §3.3 but `9–12 h` in this table. `r3` shows each column sum explicitly and uses one figure per lot everywhere (§1.6, §3.3, §4.6, §5.4, §6.3, §7.6, §8.4 quote this table). The `r3` figures are higher than the arithmetic correction of `r2` because the `r3` findings add real scope (process-bound bootstrap, transfer state machine, crash-safe migration, restore reconciliation, service-protected local directory). They are design-time estimates, not validated delivery commitments.

---

## 10. Open Points: `source-gap` Inventory & `OWNER-QUESTION` Register

### 10.1 Verified `source-gap` Items

| ID | `source-gap` Description & Evidence | Resolution Path |
|---|---|---|
| **`SG-1`** | `packages/llm-mesh/src/node/keyring/{linux-secretstore-keyring,macos-keychain-keyring}.ts` are in-memory `Map` stubs, no Windows service keyring exists, and `EncryptedFileKeyring` stores a plaintext `.key` file on disk. | Closed in **`L3a-*` / `L3b`** (`cm-vaultd` OS service + `VaultKeyringAdapter`). |
| **`SG-2`** | External `EXT-WET`: `@sentropic/cluster-mesh/node-enrolment` and `./trunk` (`SPEC_EVOL_REMOTE_FASTLANE.md` r17 `RM-C`/`RM-E`) are not yet merged on `origin/main`. | `L3b`/`L5b`/`L3d` build against injectable `WET-2.2` r17 port seams in unit tests; live runtime activation gates on `RM-C`/`RM-E` merge. Vault transfer needs **no** `WET-2.2` endpoint beyond r17: `T` re-enrols through the standard flow and `S` is cut by the directory revocation that trunk brokers consume in `L5b` (§4.4). |
| **`SG-3`** | External `EXT-WORM` & `EXT-FED`: `InterServerDirectoryPort` (`membership.ts:43-52`) throws `CapabilityGatedError`, `AgentPlaneRevocationPort` (`cascade.ts`) is `queued`, and `cm-host` `M3.4` (`audit.append_event` + S3 WORM `cm-audit-anchor` + `FencingAuthorityLedgerV1`) & `M4-F` (`:8443` mTLS) are in `cm-host` build queue. | `L2b`/`L5a`/`L3d` consume `AuditSinkPort` and `FederationStreamPort` seams for unit tests and bind to `cm-host` `M3.4` & `M4-F` before production activation. `r3` asks two things of `cm-host` that its r6b text does not yet state: revocation deltas written to WORM **before** commit, and `replayFloorMs` in `FencingAuthorityLedgerV1` (§7.5) — to be carried into the `cm-host` design as an amendment. |
| **`SG-4`** | `h2a` has not yet shipped `H2ARolePolicyDefinitionV1` (`role-policy.ts`) or the `h2a coach policy propose\|ratify` swarm assistant (`OWNER-ANSWERS.md` Q2). | Delivered in `h2a` increment **`H5`** (`CONSUMER-VIEW-h2a` §4 & §6) against `L2b`'s `TrustDirectoryWritePort.registerRolePolicy`. |
| **`SG-5`** | `h2a_nhi_offboard` (`h2a:mcp/handlers.ts:1122`) currently checks no caller authorization, and `keys`/`nhi`/`coach ratify` CLI routes are synchronous (`G6`). | Closed in `h2a` **`H3` & `H7`** + `cm-vaultd`'s mandatory, target-bound `VaultRevokeAuthzProof` on `revokeInstanceKey`. |
| **`SG-6`** | Workstation host preconditions: if `uid 1000` has `NOPASSWD` `sudo`, unmediated rootful `docker.sock`, or `kernel.yama.ptrace_scope == 0`, same-UID/root isolation degrades (`M-1`). | Enforced mechanically by `h2a doctor` (`ptrace_scope >= 1` required on Linux, `!NOPASSWD` `sudo`, no plaintext `.key.pem`/`.key`, agent hardening profile status of §1.3.3). |
| **`SG-7`** | `h2a_remote_kill` (`h2a:runtime/mcp/tools.ts:1093`, `server.ts:698`) does not sever the vault leases of the session it kills. Listed in `r1` (`SG-5`), dropped from `r2` without resolution (GPT `R2-m7`). | `VaultAdminPort.fenceHolder` (§1.4 item 4, §2.1), called by `h2a_remote_kill` for every identity lease and node-seat holder lease of the killed session, in `h2a` **`H7`**; exited holders are already released by the liveness watch. |
| **`SG-8`** | `h2a@6c681f3d74` has `signCanonical` call sites with no matching purpose among the nine of §2.1: `runtime/drive/consent-tools.ts:42,69`, `runtime/drive/index.ts:261`, `runtime/identity/quarantine-grant.ts:171`, `runtime/identity/quarantine.ts:414`, `runtime/identity/operator-grant.ts:78`. Their payload shapes were not frozen for this revision (`unverified`). | `h2a` **`H2`** produces the complete call-site inventory and proposes a closed schema per remaining site; each is added to `signing-purpose-schemas.ts` with the mutual-exclusivity test extended. No generic purpose is ever introduced; the `L3c-1` cutover gate fails while any site is unmapped. |
| **`SG-9`** | `CONSUMER-VIEW-h2a.md` still describes `r2` contracts: spawn-ticket bootstrap, unsigned invocation-id headers under `H10`, `owner.pub.pem` rotation. | Amended in the `h2a` repository to the `r3` contracts (§1.4 bootstrap modes, §6.2 signed carrier, §3.2 Step 6 journal cutover) before the `H` increments start; tracked as a Gate 0 follow-up, not a `sentropic` code change. |

### 10.2 `OWNER-QUESTION` Register (Four Questions, Plain Words — Closed `OQ-VAULT-1` & `OQ-VAULT-4` Removed)

*(Former `OQ-VAULT-1` [NFC with JCS] was closed on `2026-12-05` by owner ruling « Ecarter des elements de norme me semble impossible »; former `OQ-VAULT-4` [package name] was settled by Addendum 4 as `@sentropic/canonical-json`. IDs keep their numbers so cross-references stay intact. `r3` keeps the same four questions and rewrites them so that every option states what it costs and what it leaves exposed; the recommendation is given separately from the options. No fifth question is added — see the note under the table.)*

| ID | Plain-Language Question | Options, Each With Its Consequence | Recommendation (also the default the design assumes until you answer) |
|---|---|---|---|
| **`OQ-VAULT-2`** | **How long may a computer with no connection keep trusting its saved role list?** This only concerns work that stays on that computer; anything reaching a server is always checked live.<br/>*What this also decides:* the same duration is how long a **revoked** identity, a **stolen laptop kept offline**, or an **old copy of the vault restored from a disk backup and kept off the network** can go on doing local-only work. Nothing such a copy signs is ever accepted by a server. On a copy like that, the limit is applied by the copy's own software and clock. | **(A) 24 hours.** A day of offline work. A revoked or copied vault keeps local-only use for up to a day.<br/>**(B) 14 days.** Multi-day travel without a connection. The same residual use lasts up to two weeks.<br/>**(C) 0 seconds.** Role-checked local tools stop working without a connection, for you too. No residual role-checked use by an offline copy. | **(A) 24 hours.** Your answer is recorded as your explicit acceptance of that residual local-only use (or, with (C), your refusal of it). |
| **`OQ-VAULT-3`** | **After you unlock the vault with your system password, when should it lock again?**<br/>*Same in every option:* sleep, logout and reboot lock it fully; and while your screen is locked, nothing that needs you can be approved (no new agent identity, no sensitive or critical act). On a machine with no screen locker (SSH, headless), "screen locked" means your last interactive session has closed. | **(A) Full lock as soon as the screen locks.** Keys leave memory. Agents running unattended, such as overnight loops, stop signing when the screen locks itself and resume only after you unlock.<br/>**(B) "Owner away" mode on screen lock, with a hard time limit.** Agents you already approved keep doing routine signing while the screen is locked; nothing new can be approved; the vault locks fully a fixed time after your last unlock (proposed: 12 hours) even if agents are still running. Keys stay in memory longer than in (A).<br/>**(C) As (B), plus an idle limit.** The vault also locks fully after 30 minutes without any signing activity. | **(B), 12 hours.** It keeps unattended runs working and still blocks every act that needs you. (A) is the strictest choice; it is the right one if unattended runs do not matter to you. |
| **`OQ-VAULT-5`** | **After a vault moves from computer `S` to computer `T`, what should records signed by `S`'s old keys still count for?**<br/>*Same in every option:* the old keys are blocked for all live use. *Why the question exists:* a date written inside a record does not prove when the record was made — whoever holds the key can write any date. Only a checkpoint recorded by the mesh at the time proves a record already existed. | **(A) Keep as verified history what was checkpointed before the move.** For a routine move, records covered by a checkpoint taken before the move stay verified; records not covered are shown as unverified. If you declare the move a response to a compromise and give a date, only records checkpointed before that date stay verified.<br/>**(B) Treat everything signed by the old keys as unverified, after any move.** Simplest and strictest. The past audit trail stays readable but loses its verified status, including records that were genuine. | **(A).** |
| **`OQ-VAULT-6`** | **Should the local vault service require a one-time system installation with administrator rights (`sudo` on Linux, an administrator prompt on Windows and macOS), or should it also be able to run without it, as an ordinary program of your account?** | **(A) Require the one-time system installation.** The vault file, the keys in memory and the local role list are out of reach of every other program running under your account, with no extra user account per agent. A computer where you cannot get administrator rights cannot host a vault.<br/>**(B) Also support running without it.** On such a computer the vault has **no protection at all** against other programs under your account: they can read the vault file and the keys. It is not a lighter but equivalent mode. It also adds a second way of running the service to build and maintain, against the project's single-path rule (`rules/MASTER.md`: no legacy fallback). | **(A).** `r3` specifies only (A). (B) is not designed here; if chosen it needs its own threat model and review. |

**Why no fifth question (GPT review §6, "missing owner arbitration" on residual duplicate use):** the review asks that the owner explicitly accept or reject what a copy of an old vault can still do where the mesh cannot reach. `r3` handles the two places as follows, without adding to the register:
- *A copy kept off the network* — this is exactly the dial of `OQ-VAULT-2`, now stated as such in the question; the answer is the explicit acceptance or rejection.
- *External providers* — `r3` does not claim exclusivity there (§0.1, §4.3 Surface C) and applies the **reject-by-default** posture: a credential the provider will not invalidate is blocked on the new computer until the owner replaces it. Accepting more than that exists only as an explicit owner act (`updateInstancePolicyConfig`, 2FA + passphrase, recorded), and each transfer shows the owner the affected seats before approval. What remains — a credential copied *before* the move staying valid at the provider until the owner rotates it there — cannot be removed by any design choice, so it is stated as a boundary rather than offered as an option.

---

## 11. Revision `r2` Changelog (`Finding → Section → Resolution`) — Historical Record

*(Kept unchanged as the record of what `r2` did. Where an `r2` resolution below was replaced in `r3` — the tmpfs spawn ticket, the `interactive-os-session` mode, the eager OAuth refresh at Step 6, the single `<= 800 ms` ceiling, the `191–269 h` / `241–341 h` totals, the rotation of `owner.pub.pem`, the `(parent_kid, vault_id, node_id)` historical lock — §12 is authoritative.)*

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

---

## 12. Revision `r3` Changelog (`r2` → `r3`: `Finding → Section → Resolution`)

`r3` keeps the `r2` architecture (dedicated vault service, responsibility split, permanent NFC + JCS, full-width SPKI identifiers, `O(1)` vault fence) and resolves every finding of the two independent `r2` delta reviews. The two reviews reuse the same labels for different findings; they are prefixed here: **`G-`** = `REVIEW-1146-r2-chatgpt.md` (GPT 6.2 Extra High), **`C-`** = `REVIEW-1146-r2-carbon.md` (Carbon). Owner rulings are untouched: `OQ-VAULT-1` stays closed (NFC with JCS), the identity answers Q1–Q4 are applied as written, the revocation bound stays `<= 1 s` with a written scope, the audit keeps its external WORM anchor.

### 12.1 MAJOR findings

| Finding | Section(s) changed | `r3` resolution |
|---|---|---|
| **`G-R2-M1`** — bootstrap tickets not protected against a hostile same-account process; login session is not an agent authentication; `interactive-os-session` did not require fresh approval for workers | §1.3.3, §1.4, §1.6, §2.1 | Bearer tickets removed entirely (rule `B0`). Bootstrap is either `spawn-authorization` — issued by an authenticated launcher on its lease-bound connection and bound by the kernel to one process tree (`pidfd`/ancestry on Linux, audit token on macOS, service-owned Job Object on Windows), single-use, no secret — or `owner-approval`, a fresh request-specific native OS approval required for **every** identity. Attachment tokens are redeemable only by the named `mcp-central` process. The remaining `L0`/`L1` signing-oracle risk is written as an explicit boundary with a can/cannot table; process-level hardening without OS accounts is added. |
| **`G-R2-M2`** — `keyRef` not checked against the instance; `cm-invocation-pop` outside the guard; policy downgrade `L3` in §5.2 but 2FA-only in §5.3; `passphraseVerified: true` is not evidence | §2.1 items 2–4, §5.2 item 4, §5.3, §6.1 | `KEY_REF_NOT_OWNED` ownership rule; nine closed, mutually exclusive per-purpose schemas (tested on all `9 × 8` cross cells); one exported act-floor table used by vault, directory and brokers, with `registerRolePolicy` widening = `L3`; `StepUpProofV1` (IdP-signed) and `PassphraseAttestationV1` (`OVSK`-signed), both bound to the act digest and single-use. |
| **`G-R2-M3`** — no durable target staging; no recovery when the commit succeeds and the receipt is lost; "strict linearizability" claimed with stale leases still valid; no atomic activation; `allowedNodeIds` rebinding dropped; staged pages not bound to a manifest | §4.1 (`T6`), §4.2, §4.3, §4.4, §4.6, §5.2 | Three durable state machines (`Dir`, `S`, `T`); `STAGED_INACTIVE` target; one-transaction commit; `VaultTransferManifestV1` bound into 2FA, bundle, pages and commit; activation only after a `1,250 ms` fencing barrier (`pending-activation` → `active`), so no instant of double acceptance — wording changed to *bounded-time fenced handover*; idempotent `getTransferStatus` for receipt recovery; grants rebound to `targetNodeId` inside the commit. |
| **`G-R2-M4`** — provider refresh before commit breaks abort; access tokens and non-rotating credentials stay usable; connector secrets missing; external exclusivity needs owner acceptance | §0.1, §4.1 (`T5`), §4.3 Surface C, §4.4, §4.6, §10.2 | No provider call before `ACTIVATED`; durable per-seat transition records (`staged`, `fenced`, `renewal-in-flight`, `transferred`, `rotation-required`, `failed`) with forward-only recovery; connector secrets row added; exclusivity at providers explicitly **not claimed**; default `block-until-rotated`, relaxation only by an owner `L3` act; seat disposition shown and approved at each transfer. |
| **`G-R2-M5`** — "atomic move" into an archive undefined; receipt before a verified archive; service cannot read user files; `O_NOFOLLOW` covers only the last component; hardlinks overwritten; crash tests incomplete; removal of files vs earlier copies | §3.1, §3.2, §3.3, §2.1 (`VaultMigrationPort`) | Import over IPC from the CLI in the owner's context; per-file durable state machine; archive built, read back, verified and made durable **before** the receipt and before any original is touched; `openat2(RESOLVE_BENEATH\|RESOLVE_NO_SYMLINKS)` on every component; hardlinks refused, not overwritten; crash injection at eight named transitions with a stated invariant; `custodyProvenance` + mandatory rotation of protected-role imported keys. |
| **`G-R2-M6`** — standing-mandate `jti` → digest pin and targeted mandate revocation dropped; invocation store not shared; namespaces; durability over failover and restore | §6.2 items 1–7, §6.3 | `mandate_jti_pins` restored; step `8b MANDATE_REVOKED` before execution; `consumeInvocation` in the shared authoritative PG store; namespace `(trustDomain, tenantId, aud, issuer, jti)`; synchronous replication or `REPLAY_STORE_UNAVAILABLE`; `replayFloorMs` after a restore. |
| **`G-R2-M7`** — `800 ms` ceiling does not add up; lease renewal not tied to epoch installation; S3 cancel is not a fence; `restoreGeneration` does not rebuild tombstones; revoked Master vs earlier worker mandates; closing a trunk does not fence the local signer | §5.2 (effective key status), §7.1–§7.6 | End-to-end deadline table: effect `<= 655 ms`, teardown `<= 955 ms`, `45 ms` spare under the owner's `1,000 ms`; lease renewed only for an installed epoch; PostgreSQL pointer commit is the only publication point for objects; anchor-before-commit and mandatory WORM replay with gap check, else `RESTORE_INCOMPLETE`; ancestor-chain status in `keys()`; scope table corrected for the workstation's local signer. |
| **`G-R2-M8`** — local directory writable/rollbackable by same-account programs; grant revival by lengthening the duration; one SPKI under several identities; `revokeVault` bypasses protected-role limits | §1.1, §2.3, §5.2 items 2–3, §5.3, §7.4 | Local directory owned and written only by `cm-vaultd`, with an authenticated high-watermark and `DIRECTORY_ROLLBACK_REFUSED`; stored one-way grant expiry (tightening rewrites, lengthening never touches existing rows); `UNIQUE (trust_domain, spki_sha256)` → `SPKI_ALREADY_BOUND`; transitive revocation rule making `revokeVault`/`revokeNode` Owner-only plus three system paths. |
| **`G-R2-M9`** — `bindCustodySigningPort` declaration missing; `VaultMigrationPort` incomplete; node-seat holder authorization and instance binding; WET transfer endpoint; `H10` obsolete; qualification before the live chain | §2.1, §3.2, §4.4, §9, §10.1 (`SG-2`, `SG-9`) | Declaration restored; full `VaultMigrationPort`; `acquireNodeSeatHolderLease` / `bindInstance` / `unbindInstance`; transfer uses the unmodified `WET-2.2` enrolment (no new endpoint assumed); `H10` redefined around the signed carrier; qualification requires live `L2 + L4` and the external services actually used; build vs activation dependencies separated in the DAG. |
| **`G-R2-M10`** — vectors expect `1e20`/`1e21` under a policy that rejects them; `h2a` needs `'omit'` explicitly; historical compatibility beyond journals; `C6` tested against all modes | §8.1, §8.2, §8.3, §8.4 | Options made mandatory and frozen in three named profiles (`mandate/v1`, `h2a-live/v1`, `engram-raw/v1`), pinned per consumer and artifact; large-integer vectors split by policy; `legacy-v0` read-only reader for every pre-cutover signed artifact type, never on a live authorization path; `C6` parity scoped to `mandate/v1` vectors. |
| **`C-R2-M1`** — guard rejects four real `h2a` payloads; `cm-invocation-pop` is an unguarded cross-purpose oracle; overwriting `owner.pub.pem` breaks existing operator-grant journals | §2.1 item 3, §2.2, §3.1, §3.2 Step 6, §1.6, §3.3 | The exhaustive nine-row discriminator table requested (shapes re-read at `h2a@6c681f3d74`, frozen in a shared fixture); `cm-invocation-pop` has its own closed schema; `owner.pub.pem` kept as a historical pin, with `previousOwnerPubPem` and a position-and-hash cutover per journal in the `OVSK`-signed receipt. Uncovered call sites found during the re-read are listed as `SG-8` and fail closed. |
| **`C-R2-M2`** — `User=cm-vault` + `ProtectHome=yes` cannot write ticket files or read/unlink legacy PEMs; Windows Session 0 cannot show credential UI; `mintAttachmentBindToken` and `attachment-bind` mode missing | §1.2, §1.4, §1.6, §2.1, §3.2 | The service writes nothing outside its own directories: tickets no longer exist (stronger than returning the secret to the caller, which `G-R2-M1` rules out), and the CLI streams and removes legacy files itself. Windows: `ImpersonateNamedPipeClient` for token checks and a service-brokered Session-`N` helper whose result is a verifiable `OwnerPresenceProofV1`, never a bare boolean. `mintAttachmentBindToken` and the `attachment-bind` variant are declared. |
| **`C-R2-M3`** — `attestChainedAgentKey` refuses workers after a transfer or a Master rotation; eager OAuth refresh before the commit | §4.2, §4.4, §5.2 (`supersedes_kid`, `directory_vault_transfers`), §5.3, §5.4 | Lineage-continuity rule (same triple, Owner-attested Master succession, or `ACTIVATED` transfer link) replacing the comparison with every historical triple; provider renewal moved after activation. |
| **`C-R2-M4`** — no wire fields for remote `L2`/`L3` proofs; `VerifiedH2AMandateV1` closed list missing `spiffeId` and `boundAct` | §2.1 item 4, §5.3, §6.1, §6.2 item 8, §6.3 | `escalationAttestation` (`EscalationAttestationV1`) on `H2AMandateV2` and on `L3` directory commands, verified against the IdP key set and `directory_vault_roots`; exact thirteen-key `VerifiedH2AMandateV1` list fixed for `cluster-mesh` and `mcp-platform`. |

### 12.2 MINOR findings

| Finding | Section(s) changed | `r3` resolution |
|---|---|---|
| **`G-R2-m1`** — effort ledger arithmetic | §9, and every lot heading | Column sums shown explicitly; one figure per lot everywhere; `H6`–`H9` discrepancy removed; new totals `249–354 h` / `307–436 h`. |
| **`G-R2-m2`** — "300 s" TTL allowed 360 s | §6.1 | `+ 60_000` removed from the ceiling; the skew allowance applies to the `createdAt` check and to row retention only. |
| **`G-R2-m3`** — UUIDv7 is not 128 bits of entropy | §6.1, §6.2 | Identifiers are `base64url` of `>= 16` CSPRNG bytes; UUID forms refused. |
| **`G-R2-m4`** — per-domain quotas under a smaller global cap | §6.2 item 8 | Reserved per-domain quotas; no independent global admission cap. |
| **`G-R2-m5`** — seven tables under "six" | §5.2 item 2 | Ten numbered tables, heading and list in agreement. |
| **`G-R2-m6`** — positive vectors without complete hex | §8.3 | Complete UTF-8 hex on every positive case, computed from the output bytes. |
| **`G-R2-m7`** — `h2a_remote_kill` lease severance gap vanished | §1.4 item 4, §2.1, §10.1 (`SG-7`) | Gap restored and resolved through `VaultAdminPort.fenceHolder`. |
| **`C-R2-m1`** — invocation replay store scope across replicas | §6.2 item 6 | Shared authoritative PG store for networked audiences, stated like `single-use`. |
| **`C-R2-m2`** — `1e20`/`1e21` vs `safe-integer`; `C6` parity scope | §8.2, §8.3, §8.4 | Vectors tagged with their options; `C6` compared on `mandate/v1` only. |
| **`C-R2-m3`** — neutrality of the four owner questions | §10.2 | See 12.4. |

### 12.3 Items left "partly closed" or "open" in the reviewers' reconciliation tables

| Reviewer status on `r2` | Covered by | Note |
|---|---|---|
| `GPT-1`, Neon `M-1`, `G1` (same-account bootstrap) | `G-R2-M1`, `C-R2-M2` | — |
| `GPT-2`, Neon `M-3` (transfer exclusivity, provider rotation) | `G-R2-M3`, `G-R2-M4`, `C-R2-M3` | — |
| `GPT-3`, Neon `M-6`, `m-3`, `m-4` (replay, revocation timing, classification, freshness) | `G-R2-M6`, `G-R2-M7`, `G-R2-M8` | `m-4`: a local-audience mandate is refused by every networked verifier by audience binding, and `cm-vaultd` will not sign for a non-local audience on stale state (§2.3). |
| `GPT-4`, Neon `M-7`, `m-6`, `G4` (canonicalization compatibility) | `G-R2-M10`, `C-R2-m2` | — |
| `GPT-5`, Neon `M-8` (ledger, qualification, activation) | `G-R2-m1`, `G-R2-M9` | — |
| `GPT-7`, Neon `M-4`, `m-2`, `G3` (migration safety, migration API, node-seat lease, operator-grant payload) | `G-R2-M5`, `G-R2-M9`, `C-R2-M1` | — |
| Neon `M-5`, `m-1` (`L3` downgrade, transitive revocation) | `G-R2-M2`, `G-R2-M8` | — |
| `G5` (`keyRef` ownership; earliest-ingress rejection of `privateKeyPem`) | `G-R2-M2`; §2.2 | The check moves from the tool handler to the JSON-RPC frame decoder, before any logging or capture. |
| `G6` (signed revocation authorization must name its target) | §2.1 binding rule, §1.6 (`L3b` test 2) | `REVOKE_AUTHZ_TARGET_MISMATCH`. |
| Neon `N-1` — **open** for GPT, closed for Carbon (`descriptors.ts` path) | §0.2, §8.2 | The two reviews disagreed. Re-read for `r3`: the file exists at `packages/h2a/src/registry/descriptors.ts` in the `h2a` repository at `6c681f3d74` and `canonicalJson` is at lines `146-170`. Citations now carry the full repository-relative path. |

### 12.4 Owner questions (`§10.2`) — quality and neutrality

| Question | Reviewer request | `r3` wording change |
|---|---|---|
| `OQ-VAULT-2` | `G`: say that longer offline time lets revoked identities keep local access and that snapshots complicate enforcement. `C`: the chosen duration is also the grace window of a restored snapshot or stolen offline laptop. | Both consequences are in the question, on every option; the answer is recorded as the acceptance or refusal of that residual. |
| `OQ-VAULT-3` | `G`: screen-lock protection in both options; ask about idle timeout and hard lifetime. `C`: disclose that locking on screen lock pauses unattended runs; cover SSH. | A common base applies to every option (nothing needing the owner while the screen is locked; full lock on sleep/logout/reboot). Options now differ on whether running agents continue, with a hard lifetime and an optional idle limit; the unattended-run cost of (A) and the longer key-in-memory time of (B) are both stated; headless case defined. Recommendation changed from (A) to (B) and shown separately. |
| `OQ-VAULT-5` | `G`: a signed date proves nothing; validity needs independently anchored evidence. `C`: frame it as routine move vs compromise. | Question explains why a date is not proof; option (A) is defined by checkpoints (§4.5 `HistoryAnchorV1`) and distinguishes a routine move from a declared compromise; option (B) states what it loses. |
| `OQ-VAULT-6` | `G`: a user-mode fallback is not a security-equivalent option. `C`: neutral stem; say (B) gives zero isolation and breaks the single-path rule. | Stem reworded as a neutral either/or; (B) states plainly that it gives no protection against same-account programs and adds a second runtime path; `r3` designs only (A). |
| Missing arbitration (`G` §6) — residual duplicate use off-network and at external providers | — | No fifth question (register stays at four). Off-network copies: the `OQ-VAULT-2` dial, now explicit. Providers: exclusivity not claimed, reject-by-default (`block-until-rotated`), acceptance only as an explicit owner `L3` act, per-transfer display; the physical remainder is stated as a boundary. §0.1 no longer narrows the "no live clone" rule silently. |
