// V1a encrypted vault storage, slice s2 (erratum r4 section 3, V1a row:
// default locking and size-limit atomicity). Owner ruling 5: locking is
// configurable with the DEFAULT LOCKED AT STARTUP, so a restart always comes
// up locked whatever the desktop keyring state. Only synthetic identifiers,
// key material and byte patterns appear here; no real secret ever does.
import { createHash, randomBytes } from 'node:crypto';
import {
  closeSync, existsSync, ftruncateSync, linkSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync,
  readdirSync, rmSync, statSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  encodeVaultBase64, serializeVaultContainer, VAULT_CONTAINER_FORMAT, VAULT_CONTAINER_SCHEMA, vaultContainerLockPath,
  type VaultContainerDocument,
} from '../../src/vault/container.js';
import {
  applyVaultMutationChecked, EMPTY_VAULT_CORE_STATE, padVaultPlaintext, VAULT_MAX_RETAINED_VERSIONS,
  VAULT_MAX_SECRET_VALUE_BYTES, VAULT_MAX_SNAPSHOT_BYTES, VAULT_MAX_WALLETS, type VaultCoreState,
} from '../../src/vault/core.js';
import {
  deriveVaultKek, sealVaultBytes, VAULT_KEY_BYTES, vaultSecretRecordAad, vaultVersionDekAad, vaultWalletWekAad,
} from '../../src/vault/seal.js';
import { openVaultStore } from '../../src/vault/store.js';

/** Synthetic key material only: never a real vault key. */
const SYNTHETIC_VMK = new Uint8Array(VAULT_KEY_BYTES).fill(0x2a);
const OTHER_SYNTHETIC_VMK = new Uint8Array(VAULT_KEY_BYTES).fill(0x2b);

let directory = '';
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'cm-vault-store-'));
});
afterEach(() => {
  rmSync(directory, { recursive: true, force: true });
});

const containerPath = (): string => join(directory, 'vault.container');

const createContainer = (vaultId = 'vault-synthetic-1', hostGeneration?: number) =>
  openVaultStore({
    filePath: containerPath(),
    create: hostGeneration === undefined ? { vaultId, vmk: SYNTHETIC_VMK } : { vaultId, hostGeneration, vmk: SYNTHETIC_VMK },
  });

const readContainer = (): string => readFileSync(containerPath(), 'utf8');

const editContainer = (mutate: (document: Record<string, unknown>) => void): void => {
  const document = JSON.parse(readContainer()) as Record<string, unknown>;
  mutate(document);
  writeFileSync(containerPath(), JSON.stringify(document));
};

/** Serialize a tampered copy without writing it: one file write per case
 * instead of a restore followed by an edit. */
const tamperedContainer = (original: string, mutate: (document: Record<string, unknown>) => void): string => {
  const document = JSON.parse(original) as Record<string, unknown>;
  mutate(document);
  return JSON.stringify(document);
};

describe('V1a vault storage locked at startup', () => {
  it('pins the container format and the synthetic key width', () => {
    expect(VAULT_CONTAINER_FORMAT).toBe('cm-vault-container/v1');
    expect(VAULT_CONTAINER_SCHEMA).toBe(1);
    expect(VAULT_KEY_BYTES).toBe(32);
  });

  it('creates a sealed container but never hands back an unlocked store', () => {
    const opened = createContainer();
    expect(opened).toMatchObject({ ok: true, locked: true, startupMode: 'locked' });
    if (!opened.ok) return;
    expect(opened.store.locked).toBe(true);
    expect(opened.metadata).toMatchObject({
      vaultId: 'vault-synthetic-1', hostGeneration: 1, walletIds: [], versions: [],
    });
    const document = JSON.parse(readContainer()) as Record<string, unknown>;
    expect(document).toMatchObject({
      format: VAULT_CONTAINER_FORMAT, schema: VAULT_CONTAINER_SCHEMA,
      vaultId: 'vault-synthetic-1', hostGeneration: 1, wallets: [], versions: [],
    });
    // The container carries no key material at all, not even the enrolment key.
    const bytes = readContainer();
    expect(bytes).not.toContain(Buffer.from(SYNTHETIC_VMK).toString('base64url'));
    expect(bytes).not.toContain(Buffer.from(SYNTHETIC_VMK).toString('hex'));
    // A vault container is owner-readable only.
    expect(statSync(containerPath()).mode & 0o777).toBe(0o600);
    opened.store.close();
  });

  it('comes up locked on every restart, whatever the desktop keyring state', () => {
    // Design r3 V1 row: "Default restart locks despite desktop keyring".
    const created = createContainer('vault-synthetic-2');
    expect(created.ok).toBe(true);
    if (created.ok) created.store.close();
    for (const startup of [
      undefined,
      {},
      { keyringPresent: true },
      // A keyring plus an explicitly locked policy is still not an unlock: no
      // key ever enters the open path.
      { keyringPresent: true, policy: { startupMode: 'locked' } },
    ]) {
      const opened = openVaultStore(startup === undefined ? { filePath: containerPath() } : { filePath: containerPath(), startup });
      expect(opened).toMatchObject({ ok: true, locked: true, startupMode: 'locked' });
      if (!opened.ok) continue;
      expect(opened.store.locked).toBe(true);
      opened.store.close();
    }
  });

  it('reports an authorized unattended mode yet still comes up locked in this slice', () => {
    // Unattended startup is a configurable policy (owner ruling 5), but the
    // release path that would unseal the vault is V1c, so open never unseals.
    const created = createContainer('vault-synthetic-3');
    if (created.ok) created.store.close();
    const unattended = openVaultStore({
      filePath: containerPath(),
      startup: {
        policy: { startupMode: 'unattended' },
        authorization: { orkAuthorized: true, humanTwoFactor: true },
      },
    });
    expect(unattended).toMatchObject({ ok: true, locked: true, startupMode: 'unattended' });
    if (!unattended.ok) return;
    expect(unattended.store.locked).toBe(true);
    unattended.store.close();
  });

  it('refuses an unauthorized or malformed startup policy instead of opening', () => {
    const created = createContainer('vault-synthetic-4');
    if (created.ok) created.store.close();
    expect(openVaultStore({
      filePath: containerPath(), startup: { policy: { startupMode: 'unattended' } },
    })).toMatchObject({ ok: false, code: 'STARTUP_AUTHORIZATION_REQUIRED' });
    expect(openVaultStore({
      filePath: containerPath(),
      startup: { policy: { startupMode: 'unattended' }, authorization: { orkAuthorized: true, humanTwoFactor: false } },
    })).toMatchObject({ ok: false, code: 'STARTUP_AUTHORIZATION_REQUIRED' });
    expect(openVaultStore({ filePath: containerPath(), startup: { startup: 'open' } }))
      .toMatchObject({ ok: false, code: 'STARTUP_INVALID' });
    expect(openVaultStore({ filePath: containerPath(), startup: { keyringPresent: 'yes' } }))
      .toMatchObject({ ok: false, code: 'STARTUP_INVALID' });
  });

  it('never creates a container implicitly and never overwrites one', () => {
    expect(openVaultStore({ filePath: containerPath() })).toMatchObject({ ok: false, code: 'CONTAINER_NOT_FOUND' });
    expect(existsSync(containerPath())).toBe(false);
    const created = createContainer();
    expect(created.ok).toBe(true);
    if (created.ok) created.store.close();
    const before = readContainer();
    expect(createContainer('vault-synthetic-other')).toMatchObject({ ok: false, code: 'CONTAINER_EXISTS' });
    expect(readContainer()).toBe(before);
  });

  it('refuses to enrol over an occupied path instead of replacing what is there', () => {
    // A dangling symlink occupies the path while an existence check that
    // follows links reports nothing there. The no-overwrite guarantee must
    // come from the atomic no-replace publication, not from that check.
    symlinkSync(join(directory, 'absent-target'), containerPath());
    expect(createContainer('vault-synthetic-15')).toMatchObject({ ok: false, code: 'CONTAINER_EXISTS' });
    expect(lstatSync(containerPath()).isSymbolicLink()).toBe(true);
    expect(existsSync(join(directory, 'absent-target'))).toBe(false);
  });

  it('enrols exactly one container and leaves no temporary behind', () => {
    const created = createContainer('vault-synthetic-16');
    expect(created).toMatchObject({ ok: true, locked: true });
    if (created.ok) created.store.close();
    expect(readdirSync(directory)).toEqual(['vault.container']);
  });

  it('writes nothing when the container cannot be written', () => {
    const missing = join(directory, 'absent-directory', 'vault.container');
    expect(openVaultStore({
      filePath: missing, create: { vaultId: 'vault-synthetic-17', vmk: SYNTHETIC_VMK },
    })).toMatchObject({ ok: false, code: 'STORE_UNAVAILABLE' });
    expect(existsSync(missing)).toBe(false);
  });

  it('refuses malformed create input instead of inventing a vault', () => {
    // An open without `create` is a different behaviour (CONTAINER_NOT_FOUND,
    // asserted above): here every `create` is present but malformed.
    const bad = [
      { filePath: containerPath(), create: { vaultId: '', vmk: SYNTHETIC_VMK } },
      { filePath: containerPath(), create: { vaultId: 'vault id with spaces', vmk: SYNTHETIC_VMK } },
      { filePath: containerPath(), create: { vaultId: 'vault-synthetic-5', vmk: new Uint8Array(31) } },
      { filePath: containerPath(), create: { vaultId: 'vault-synthetic-5' } },
      { filePath: containerPath(), create: { vaultId: 'vault-synthetic-5', hostGeneration: 0, vmk: SYNTHETIC_VMK } },
      { filePath: containerPath(), create: { vaultId: 'vault-synthetic-5', hostGeneration: 1.5, vmk: SYNTHETIC_VMK } },
    ];
    for (const input of bad) {
      expect(openVaultStore(input)).toMatchObject({ ok: false, code: 'OPEN_INVALID' });
    }
    expect(existsSync(containerPath())).toBe(false);
  });

  it('refuses a container outside the closed format instead of trusting it', () => {
    writeFileSync(containerPath(), 'not a container');
    expect(openVaultStore({ filePath: containerPath() })).toMatchObject({ ok: false, code: 'CONTAINER_INVALID' });
    writeFileSync(containerPath(), JSON.stringify({ format: 'cm-vault-container/v0', schema: 1 }));
    expect(openVaultStore({ filePath: containerPath() })).toMatchObject({ ok: false, code: 'CONTAINER_INVALID' });
    writeFileSync(containerPath(), JSON.stringify({ format: VAULT_CONTAINER_FORMAT, schema: 2 }));
    expect(openVaultStore({ filePath: containerPath() })).toMatchObject({ ok: false, code: 'CONTAINER_INVALID' });
    // A valid container must be in place before the wallet defect is the only
    // thing wrong with it: the invalid fixtures above stay on disk otherwise,
    // refuse creation and are refused for their own reason, which would prove
    // nothing about wallet validation.
    rmSync(containerPath());
    const created = createContainer('vault-synthetic-6');
    expect(created).toMatchObject({ ok: true, locked: true });
    if (!created.ok) return;
    created.store.close();
    const baseline = openVaultStore({ filePath: containerPath() });
    expect(baseline).toMatchObject({ ok: true, locked: true });
    if (baseline.ok) baseline.store.close();
    editContainer((document) => { document.wallets = [{ walletId: 'wallet-smuggled' }]; });
    expect(openVaultStore({ filePath: containerPath() })).toMatchObject({ ok: false, code: 'CONTAINER_INVALID' });
  });

  it('refuses a container larger than the complete-state ceiling', () => {
    const created = createContainer('vault-synthetic-7');
    if (created.ok) created.store.close();
    // A sparse file one byte over the ceiling: the gate is the byte count, so
    // no fixture megabyte is written or deleted here.
    const descriptor = openSync(containerPath(), 'w');
    ftruncateSync(descriptor, VAULT_MAX_SNAPSHOT_BYTES + 1);
    closeSync(descriptor);
    expect(statSync(containerPath()).size).toBe(VAULT_MAX_SNAPSHOT_BYTES + 1);
    expect(openVaultStore({ filePath: containerPath() })).toMatchObject({ ok: false, code: 'CONTAINER_INVALID' });
  });

  it('refuses a container path that is not a regular file', () => {
    // The size gate and the bytes read must come from the opened descriptor,
    // so something that is not a regular file is neither measured nor read.
    mkdirSync(containerPath());
    expect(openVaultStore({ filePath: containerPath() })).toMatchObject({ ok: false, code: 'CONTAINER_INVALID' });
  });
});

describe('V1a vault storage unlock', () => {
  const openedStore = () => {
    const created = createContainer('vault-synthetic-8');
    if (!created.ok) throw new Error('container creation failed');
    created.store.close();
    const opened = openVaultStore({ filePath: containerPath() });
    if (!opened.ok) throw new Error('container open failed');
    return opened.store;
  };

  it('unlocks only with the enrolled key and relocks explicitly', () => {
    const store = openedStore();
    expect(store.unlock({ vmk: SYNTHETIC_VMK })).toEqual({ ok: true, locked: false });
    expect(store.locked).toBe(false);
    store.lock();
    expect(store.locked).toBe(true);
    expect(store.unlock({ vmk: SYNTHETIC_VMK })).toEqual({ ok: true, locked: false });
    store.close();
  });

  it('refuses another key with one uniform outcome and stays locked', () => {
    const store = openedStore();
    expect(store.unlock({ vmk: OTHER_SYNTHETIC_VMK })).toMatchObject({ ok: false, code: 'UNLOCK_REFUSED' });
    expect(store.locked).toBe(true);
    expect(store.unlock({ vmk: new Uint8Array(16) })).toMatchObject({ ok: false, code: 'UNLOCK_INVALID' });
    expect(store.unlock({})).toMatchObject({ ok: false, code: 'UNLOCK_INVALID' });
    expect(store.unlock({ vmk: 'not-bytes' as never })).toMatchObject({ ok: false, code: 'UNLOCK_INVALID' });
    expect(store.locked).toBe(true);
    store.close();
  });

  it('forgets the key on restart: a reopened container is locked again', () => {
    const store = openedStore();
    expect(store.unlock({ vmk: SYNTHETIC_VMK })).toMatchObject({ ok: true });
    store.close();
    const reopened = openVaultStore({ filePath: containerPath(), startup: { keyringPresent: true } });
    expect(reopened).toMatchObject({ ok: true, locked: true });
    if (!reopened.ok) return;
    expect(reopened.store.unlock({ vmk: OTHER_SYNTHETIC_VMK })).toMatchObject({ ok: false, code: 'UNLOCK_REFUSED' });
    expect(reopened.store.locked).toBe(true);
    reopened.store.close();
  });

  it('refuses a tampered verifier, salt or identity instead of unlocking', () => {
    const store = openedStore();
    store.close();
    const original = readContainer();
    for (const tamper of [
      (document: Record<string, unknown>) => {
        const bytes = Buffer.from(String(document.kekCheck), 'base64url');
        bytes[bytes.length - 1] ^= 0x01;
        document.kekCheck = bytes.toString('base64url');
      },
      (document: Record<string, unknown>) => {
        const bytes = Buffer.from(String(document.salt), 'base64url');
        bytes[0] ^= 0x01;
        document.salt = bytes.toString('base64url');
      },
      (document: Record<string, unknown>) => { document.hostGeneration = 2; },
      (document: Record<string, unknown>) => { document.vaultId = 'vault-smuggled'; },
    ]) {
      writeFileSync(containerPath(), tamperedContainer(original, tamper));
      const opened = openVaultStore({ filePath: containerPath(), startup: { keyringPresent: true } });
      // Structure still parses, so open succeeds but the store stays locked;
      // the tamper is refused where the key is available, at unlock.
      expect(opened).toMatchObject({ ok: true, locked: true });
      if (!opened.ok) continue;
      expect(opened.store.unlock({ vmk: SYNTHETIC_VMK })).toMatchObject({ ok: false, code: 'UNLOCK_REFUSED' });
      expect(opened.store.locked).toBe(true);
      opened.store.close();
    }
    writeFileSync(containerPath(), original);
    const reopened = openVaultStore({ filePath: containerPath() });
    expect(reopened).toMatchObject({ ok: true, locked: true });
    if (reopened.ok) reopened.store.close();
  });
});

describe('V1a sealed secret versions', () => {
  /** Synthetic marker only: it proves the plaintext never reaches the file and
   * is not a secret. */
  const SYNTHETIC_MARKER = 'SYNTHETIC-VAULT-PLAINTEXT-MARKER';
  const syntheticValue = (length: number): Uint8Array => {
    const bytes = new Uint8Array(length).fill(0x61);
    const marker = Buffer.from(SYNTHETIC_MARKER, 'utf8');
    bytes.set(marker.subarray(0, Math.min(marker.length, length)), 0);
    return bytes;
  };

  const unlockedStore = () => {
    const created = createContainer('vault-synthetic-9');
    if (!created.ok) throw new Error('container creation failed');
    created.store.close();
    const opened = openVaultStore({ filePath: containerPath() });
    if (!opened.ok) throw new Error('container open failed');
    expect(opened.store.unlock({ vmk: SYNTHETIC_VMK })).toEqual({ ok: true, locked: false });
    return opened.store;
  };

  it('refuses to write or read while the store is locked', () => {
    const created = createContainer('vault-synthetic-10');
    if (!created.ok) throw new Error('container creation failed');
    const record = { walletId: 'wallet-a', secretId: 'secret-a', version: 1, value: syntheticValue(32) };
    expect(created.store.writeSecretVersion(record)).toMatchObject({ ok: false, code: 'STORE_LOCKED' });
    expect(created.store.unsealSecretVersion({ walletId: 'wallet-a', secretId: 'secret-a', version: 1 }))
      .toMatchObject({ ok: false, code: 'STORE_LOCKED' });
    created.store.close();
  });

  it('seals a padded frame, stores no plaintext and unseals the exact value', () => {
    const store = unlockedStore();
    const value = syntheticValue(1021);
    const written = store.writeSecretVersion({ walletId: 'wallet-a', secretId: 'secret-a', version: 1, value });
    expect(written).toMatchObject({ ok: true });
    if (!written.ok) return;
    // The bucket, never the exact plaintext length, is the stored metadata.
    expect(written.metadata.versions).toEqual([
      { walletId: 'wallet-a', secretId: 'secret-a', version: 1, bucketBytes: 4096 },
    ]);
    expect(written.metadata.walletIds).toEqual(['wallet-a']);
    const bytes = readContainer();
    expect(bytes).not.toContain(SYNTHETIC_MARKER);
    expect(bytes).not.toContain(Buffer.from(value).toString('base64url'));
    expect(bytes).not.toContain(Buffer.from(value).toString('hex'));
    const unsealed = store.unsealSecretVersion({ walletId: 'wallet-a', secretId: 'secret-a', version: 1 });
    expect(unsealed).toMatchObject({ ok: true, bucketBytes: 4096 });
    if (!unsealed.ok) return;
    expect(Buffer.from(unsealed.value).equals(Buffer.from(value))).toBe(true);
    store.close();
  });

  it('keeps a sealed version across a restart and relock', () => {
    const store = unlockedStore();
    const value = syntheticValue(64);
    expect(store.writeSecretVersion({ walletId: 'wallet-a', secretId: 'secret-b', version: 2, value }))
      .toMatchObject({ ok: true });
    store.close();
    const reopened = openVaultStore({ filePath: containerPath(), startup: { keyringPresent: true } });
    expect(reopened).toMatchObject({ ok: true, locked: true });
    if (!reopened.ok) return;
    expect(reopened.store.unsealSecretVersion({ walletId: 'wallet-a', secretId: 'secret-b', version: 2 }))
      .toMatchObject({ ok: false, code: 'STORE_LOCKED' });
    expect(reopened.store.unlock({ vmk: SYNTHETIC_VMK })).toEqual({ ok: true, locked: false });
    const unsealed = reopened.store.unsealSecretVersion({ walletId: 'wallet-a', secretId: 'secret-b', version: 2 });
    if (!unsealed.ok) throw new Error('unseal failed');
    expect(Buffer.from(unsealed.value).equals(Buffer.from(value))).toBe(true);
    reopened.store.close();
  });

  it('refuses a reused version slot instead of overwriting history', () => {
    const store = unlockedStore();
    expect(store.writeSecretVersion({ walletId: 'wallet-a', secretId: 'secret-a', version: 1, value: syntheticValue(32) }))
      .toMatchObject({ ok: true });
    const before = readContainer();
    expect(store.writeSecretVersion({ walletId: 'wallet-a', secretId: 'secret-a', version: 1, value: syntheticValue(48) }))
      .toMatchObject({ ok: false, code: 'VERSION_IMMUTABLE' });
    expect(readContainer()).toBe(before);
    store.close();
  });

  it('refuses a moved, edited or unknown sealed record', () => {
    const store = unlockedStore();
    expect(store.writeSecretVersion({ walletId: 'wallet-a', secretId: 'secret-a', version: 1, value: syntheticValue(32) }))
      .toMatchObject({ ok: true });
    expect(store.unsealSecretVersion({ walletId: 'wallet-a', secretId: 'secret-a', version: 2 }))
      .toMatchObject({ ok: false, code: 'NOT_FOUND' });
    expect(store.unsealSecretVersion({ walletId: 'wallet-b', secretId: 'secret-a', version: 1 }))
      .toMatchObject({ ok: false, code: 'NOT_FOUND' });
    store.close();

    // The record identity is authenticated: renaming the secret keeps the
    // container well formed but the AEAD no longer opens.
    const original = readContainer();
    for (const tamper of [
      (document: Record<string, unknown>) => {
        const versions = document.versions as Record<string, unknown>[];
        versions[0].secretId = 'secret-renamed';
      },
      (document: Record<string, unknown>) => {
        const versions = document.versions as Record<string, unknown>[];
        const bytes = Buffer.from(String(versions[0].ciphertext), 'base64url');
        bytes[bytes.length - 1] ^= 0x01;
        versions[0].ciphertext = bytes.toString('base64url');
      },
    ]) {
      writeFileSync(containerPath(), tamperedContainer(original, tamper));
      const opened = openVaultStore({ filePath: containerPath() });
      if (!opened.ok) throw new Error('tampered container did not open');
      expect(opened.store.unlock({ vmk: SYNTHETIC_VMK })).toEqual({ ok: true, locked: false });
      const slot = (JSON.parse(readContainer()) as { versions: { secretId: string }[] }).versions[0].secretId;
      expect(opened.store.unsealSecretVersion({ walletId: 'wallet-a', secretId: slot, version: 1 }))
        .toMatchObject({ ok: false, code: 'DECRYPT_FAILED' });
      opened.store.close();
    }
    writeFileSync(containerPath(), original);
  });

  it('clears only its own temporary frames, never the caller bytes or a handed-out value', () => {
    const store = unlockedStore();
    const value = syntheticValue(64);
    const expected = Buffer.from(value).toString('hex');
    expect(store.writeSecretVersion({ walletId: 'wallet-a', secretId: 'secret-a', version: 1, value }))
      .toMatchObject({ ok: true });
    // Clearing happens inside the store: the caller's bytes stay as they were.
    expect(Buffer.from(value).toString('hex')).toBe(expected);
    const first = store.unsealSecretVersion({ walletId: 'wallet-a', secretId: 'secret-a', version: 1 });
    if (!first.ok) throw new Error('unseal failed');
    expect(Buffer.from(first.value).toString('hex')).toBe(expected);
    // A second unseal clears its own frame and leaves the payload already
    // handed out intact.
    expect(store.unsealSecretVersion({ walletId: 'wallet-a', secretId: 'secret-a', version: 1 }))
      .toMatchObject({ ok: true });
    expect(Buffer.from(first.value).toString('hex')).toBe(expected);
    store.close();
  });

  it('refuses a malformed record instead of sealing it', () => {
    const store = unlockedStore();
    for (const record of [
      { walletId: '', secretId: 'secret-a', version: 1, value: syntheticValue(8) },
      { walletId: 'wallet-a', secretId: 'secret a', version: 1, value: syntheticValue(8) },
      { walletId: 'wallet-a', secretId: 'secret-a', version: 0, value: syntheticValue(8) },
      { walletId: 'wallet-a', secretId: 'secret-a', version: 1.5, value: syntheticValue(8) },
      { walletId: 'wallet-a', secretId: 'secret-a', version: 1, value: 'not-bytes' },
      { walletId: 'wallet-a', secretId: 'secret-a', version: 1, value: syntheticValue(8), extra: true },
    ]) {
      expect(store.writeSecretVersion(record as never)).toMatchObject({ ok: false, code: 'RECORD_INVALID' });
    }
    expect(store.metadata().versions).toEqual([]);
    store.close();
  });
});

describe('V1a storage ceilings', () => {
  /** Synthetic filler only: a byte pattern of the requested width. */
  const bytesOf = (length: number): Uint8Array => new Uint8Array(length).fill(0x61);
  const digest = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');

  interface VersionSpec { readonly version: number; readonly valueBytes: number }

  /** Build a container whose wallets and versions are sealed under the
   * enrolled synthetic key, so every ceiling is exercised against real
   * envelopes rather than a bypass. */
  const sealContainer = (walletIds: readonly string[], versions: readonly VersionSpec[]) => {
    const created = createContainer('vault-synthetic-11');
    if (!created.ok) throw new Error('container creation failed');
    created.store.close();
    const original = JSON.parse(readContainer()) as Record<string, unknown>;
    const vaultId = String(original.vaultId);
    const kek = deriveVaultKek(SYNTHETIC_VMK, Buffer.from(String(original.salt), 'base64url'));
    const keys = walletIds.map((walletId) => ({ walletId, wek: new Uint8Array(randomBytes(VAULT_KEY_BYTES)) }));
    const owner = keys[0];
    const records = versions.map(({ version, valueBytes }) => {
      if (owner === undefined) throw new Error('fixture needs one wallet to own the versions');
      const dek = new Uint8Array(randomBytes(VAULT_KEY_BYTES));
      const padded = padVaultPlaintext(bytesOf(valueBytes));
      if (!padded.ok) throw new Error('fixture value does not pad');
      const identity = [vaultId, owner.walletId, 'secret-a', version] as const;
      return {
        walletId: owner.walletId, secretId: 'secret-a', version, bucketBytes: padded.padded.length,
        wrappedDek: encodeVaultBase64(sealVaultBytes(owner.wek, dek, vaultVersionDekAad(...identity))),
        ciphertext: encodeVaultBase64(sealVaultBytes(dek, padded.padded, vaultSecretRecordAad(...identity))),
      };
    });
    const document: VaultContainerDocument = {
      vaultId, hostGeneration: Number(original.hostGeneration),
      salt: String(original.salt), kekCheck: String(original.kekCheck),
      wallets: keys.map((wallet) => ({ walletId: wallet.walletId,
        wrappedWek: encodeVaultBase64(sealVaultBytes(kek, wallet.wek, vaultWalletWekAad(vaultId, wallet.walletId))) })),
      versions: records,
    };
    const text = serializeVaultContainer(document);
    writeFileSync(containerPath(), text);
    return { text, bytes: Buffer.byteLength(text, 'utf8') };
  };

  const openSealed = (walletIds: readonly string[], versions: readonly VersionSpec[]) => {
    const built = sealContainer(walletIds, versions);
    const opened = openVaultStore({ filePath: containerPath() });
    if (!opened.ok) throw new Error('fixture did not open');
    expect(opened.store.unlock({ vmk: SYNTHETIC_VMK })).toEqual({ ok: true, locked: false });
    return { ...built, store: opened.store };
  };

  it('pins each V1 ceiling at and beyond its boundary', () => {
    const at = (state: VaultCoreState, mutation: unknown) => applyVaultMutationChecked(state, mutation);
    expect(at(EMPTY_VAULT_CORE_STATE, { secretValueBytes: VAULT_MAX_SECRET_VALUE_BYTES }).ok).toBe(true);
    expect(at(EMPTY_VAULT_CORE_STATE, { secretValueBytes: VAULT_MAX_SECRET_VALUE_BYTES + 1 }))
      .toMatchObject({ ok: false, code: 'SECRET_VALUE_TOO_LARGE' });
    const fullWallets: VaultCoreState = {
      wallets: Array.from({ length: VAULT_MAX_WALLETS }, (_, index) => `wallet-${index}`),
      retainedVersions: 0, snapshotBytes: 0,
    };
    expect(at(fullWallets, { addWallet: 'wallet-extra' }))
      .toMatchObject({ ok: false, code: 'WALLET_LIMIT_EXCEEDED' });
    const nearVersions: VaultCoreState = { wallets: ['wallet-a'], retainedVersions: VAULT_MAX_RETAINED_VERSIONS - 1, snapshotBytes: 0 };
    expect(at(nearVersions, { addRetainedVersions: 1 }).ok).toBe(true);
    expect(at(nearVersions, { addRetainedVersions: 2 }))
      .toMatchObject({ ok: false, code: 'VERSION_LIMIT_EXCEEDED' });
    const nearSnapshot: VaultCoreState = { wallets: ['wallet-a'], retainedVersions: 0, snapshotBytes: VAULT_MAX_SNAPSHOT_BYTES - 1 };
    expect(at(nearSnapshot, { addSnapshotBytes: 1 }).ok).toBe(true);
    expect(at(nearSnapshot, { addSnapshotBytes: 2 }))
      .toMatchObject({ ok: false, code: 'SNAPSHOT_TOO_LARGE' });
  });

  it('refuses a value past the 16 KiB ceiling and leaves the container byte-identical', () => {
    const opened = openSealed([], []);
    expect(opened.store.writeSecretVersion({
      walletId: 'wallet-a', secretId: 'secret-a', version: 1, value: bytesOf(VAULT_MAX_SECRET_VALUE_BYTES),
    })).toMatchObject({ ok: true });
    const before = readContainer();
    const metadata = opened.store.metadata();
    expect(opened.store.writeSecretVersion({
      walletId: 'wallet-a', secretId: 'secret-b', version: 1, value: bytesOf(VAULT_MAX_SECRET_VALUE_BYTES + 1),
    })).toMatchObject({ ok: false, code: 'SECRET_VALUE_TOO_LARGE' });
    expect(digest(readContainer())).toBe(digest(before));
    expect(readContainer()).toBe(before);
    expect(opened.store.metadata()).toEqual(metadata);
    opened.store.close();
  });

  it('refuses the 33rd wallet and the 513th version without touching the container', () => {
    const walletIds = Array.from({ length: VAULT_MAX_WALLETS }, (_, index) => `wallet-${index}`);
    const versions = Array.from({ length: VAULT_MAX_RETAINED_VERSIONS }, (_, index) => ({ version: index + 1, valueBytes: 1020 }));
    const opened = openSealed(walletIds, versions);
    const before = opened.store.metadata();
    expect(opened.store.writeSecretVersion({
      walletId: 'wallet-extra', secretId: 'secret-a', version: 1, value: bytesOf(32),
    })).toMatchObject({ ok: false, code: 'WALLET_LIMIT_EXCEEDED' });
    expect(opened.store.writeSecretVersion({
      walletId: 'wallet-0', secretId: 'secret-b', version: 1, value: bytesOf(32),
    })).toMatchObject({ ok: false, code: 'VERSION_LIMIT_EXCEEDED' });
    expect(digest(readContainer())).toBe(digest(opened.text));
    expect(opened.store.metadata()).toEqual(before);
    opened.store.close();
  });

  it('refuses a write that would push the complete state past 16 MiB', () => {
    const specs = (count: number): VersionSpec[] =>
      Array.from({ length: count }, (_, index) => ({ version: index + 1, valueBytes: VAULT_MAX_SECRET_VALUE_BYTES }));
    // Largest count of the write shape that still fits: the next version of the
    // same shape then provably crosses the complete-state ceiling.
    let count = 381;
    let built = sealContainer(['wallet-a'], specs(count));
    for (let attempt = 0; attempt < 4 && built.bytes > VAULT_MAX_SNAPSHOT_BYTES; attempt += 1) {
      count -= Math.ceil((built.bytes - VAULT_MAX_SNAPSHOT_BYTES) / 43_000);
      built = sealContainer(['wallet-a'], specs(count));
    }
    for (let attempt = 0; attempt < 4 && built.bytes + 43_700 <= VAULT_MAX_SNAPSHOT_BYTES; attempt += 1) {
      count += 1;
      built = sealContainer(['wallet-a'], specs(count));
    }
    expect(built.bytes).toBeLessThanOrEqual(VAULT_MAX_SNAPSHOT_BYTES);
    expect(built.bytes + 43_700).toBeGreaterThan(VAULT_MAX_SNAPSHOT_BYTES);
    const opened = openVaultStore({ filePath: containerPath() });
    if (!opened.ok) throw new Error('fixture did not open');
    expect(opened.store.unlock({ vmk: SYNTHETIC_VMK })).toEqual({ ok: true, locked: false });
    const before = opened.store.metadata();
    expect(opened.store.writeSecretVersion({
      walletId: 'wallet-a', secretId: 'secret-a', version: count + 1, value: bytesOf(VAULT_MAX_SECRET_VALUE_BYTES),
    })).toMatchObject({ ok: false, code: 'SNAPSHOT_TOO_LARGE' });
    expect(digest(readContainer())).toBe(digest(built.text));
    expect(opened.store.metadata()).toEqual(before);
    opened.store.close();
  });
});

describe('V1a single-writer ownership', () => {
  /** Synthetic bytes only: the marker proves nothing secret reaches the file. */
  const syntheticValue = (length: number): Uint8Array => new Uint8Array(length).fill(0x61);

  it('refuses a second handle on the same container and releases it on close', () => {
    const first = createContainer('vault-synthetic-18');
    if (!first.ok) throw new Error('container creation failed');
    expect(openVaultStore({ filePath: containerPath() })).toMatchObject({ ok: false, code: 'CONTAINER_IN_USE' });
    // The refused handle must not disturb the owner: its version still lands.
    expect(first.store.unlock({ vmk: SYNTHETIC_VMK })).toEqual({ ok: true, locked: false });
    expect(first.store.writeSecretVersion({
      walletId: 'wallet-a', secretId: 'secret-a', version: 1, value: syntheticValue(32),
    })).toMatchObject({ ok: true });
    first.store.close();
    const reopened = openVaultStore({ filePath: containerPath() });
    expect(reopened).toMatchObject({ ok: true, locked: true });
    if (reopened.ok) reopened.store.close();
  });

  it('refuses a second handle reached through another spelling of the same path', () => {
    const first = createContainer('vault-synthetic-19');
    if (!first.ok) throw new Error('container creation failed');
    // A `.` segment and a symlinked directory name the same file: ownership
    // is per canonical container, not per spelling.
    symlinkSync('.', join(directory, 'self'));
    expect(openVaultStore({ filePath: join(directory, '.', 'vault.container') }))
      .toMatchObject({ ok: false, code: 'CONTAINER_IN_USE' });
    expect(openVaultStore({ filePath: join(directory, 'self', 'vault.container') }))
      .toMatchObject({ ok: false, code: 'CONTAINER_IN_USE' });
    first.store.close();
  });

  it('refuses a container reached through a final-component symlink', () => {
    const first = createContainer('vault-synthetic-22');
    if (!first.ok) throw new Error('container creation failed');
    // The directory is already canonical, so only the last component differs
    // here: a file-level symlink names the same encrypted document under a
    // second path, which would take a sidecar of its own and diverge from the
    // real container on the next atomic replace.
    const alias = join(directory, 'alias.container');
    symlinkSync(containerPath(), alias);
    expect(openVaultStore({ filePath: alias })).toMatchObject({ ok: false, code: 'CONTAINER_INVALID' });
    // The refused alias takes no claim of its own: the owner keeps writing and
    // the container reopens once the owner releases it.
    expect(first.store.unlock({ vmk: SYNTHETIC_VMK })).toEqual({ ok: true, locked: false });
    expect(first.store.writeSecretVersion({
      walletId: 'wallet-a', secretId: 'secret-a', version: 1, value: syntheticValue(32),
    })).toMatchObject({ ok: true });
    first.store.close();
    const reopened = openVaultStore({ filePath: containerPath() });
    expect(reopened).toMatchObject({ ok: true, locked: true });
    if (reopened.ok) reopened.store.close();
  });

  it('refuses a container that shares its file with a second hard link', () => {
    const created = createContainer('vault-synthetic-23');
    if (!created.ok) throw new Error('container creation failed');
    created.store.close();
    const second = join(directory, 'second.container');
    linkSync(containerPath(), second);
    expect(statSync(second).nlink).toBe(2);
    // A hard link cannot be told apart from the container by resolving paths:
    // two names for one file would each take their own claim and each replace
    // the path it was opened through, so a shared file is refused instead.
    expect(openVaultStore({ filePath: second })).toMatchObject({ ok: false, code: 'CONTAINER_INVALID' });
    rmSync(second);
    const reopened = openVaultStore({ filePath: containerPath() });
    expect(reopened).toMatchObject({ ok: true, locked: true });
    if (reopened.ok) reopened.store.close();
  });

  it('refuses a container another process holds and never takes its lock', () => {
    const created = createContainer('vault-synthetic-20');
    if (!created.ok) throw new Error('container creation failed');
    created.store.close();
    const lockPath = vaultContainerLockPath(containerPath());
    writeFileSync(lockPath, '');
    expect(openVaultStore({ filePath: containerPath() })).toMatchObject({ ok: false, code: 'CONTAINER_IN_USE' });
    expect(existsSync(lockPath)).toBe(true);
    rmSync(lockPath);
    const reopened = openVaultStore({ filePath: containerPath() });
    expect(reopened).toMatchObject({ ok: true, locked: true });
    if (!reopened.ok) return;
    reopened.store.close();
    expect(existsSync(lockPath)).toBe(false);
  });

  it('a second close never releases the ownership of a newer handle', () => {
    const first = createContainer('vault-synthetic-21');
    if (!first.ok) throw new Error('container creation failed');
    first.store.close();
    const second = openVaultStore({ filePath: containerPath() });
    if (!second.ok) throw new Error('reopen failed');
    first.store.close();
    expect(openVaultStore({ filePath: containerPath() })).toMatchObject({ ok: false, code: 'CONTAINER_IN_USE' });
    second.store.close();
    const third = openVaultStore({ filePath: containerPath() });
    expect(third).toMatchObject({ ok: true });
    if (third.ok) third.store.close();
  });
});
