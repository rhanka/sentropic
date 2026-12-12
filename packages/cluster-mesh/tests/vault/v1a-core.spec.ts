// V1a core human vault, first slice (erratum r4 section 4, V1a row):
// default locking at startup, scope-specific unlock configuration refused,
// size-limit atomicity and padding boundaries. Owner ruling 5: locking is
// configurable with the DEFAULT LOCKED AT STARTUP. No secret values appear
// here: identifiers, counts and lengths only.
import { describe, expect, it } from 'vitest';
import {
  applyVaultMutationChecked, classifyVaultPadding, EMPTY_VAULT_CORE_STATE, padVaultPlaintext,
  resolveVaultStartupState, unpadVaultPlaintext, validateVaultUnlockConfiguration,
  VAULT_INTERNAL_LENGTH_BYTES, VAULT_MAX_RETAINED_VERSIONS, VAULT_MAX_SECRET_VALUE_BYTES,
  VAULT_MAX_SNAPSHOT_BYTES, VAULT_MAX_WALLETS, VAULT_PADDING_BUCKETS_BYTES,
} from '../../src/vault/core.js';

describe('V1a default locking at startup', () => {
  it('starts locked by default with no configuration at all', () => {
    expect(resolveVaultStartupState()).toEqual({
      ok: true, state: { locked: true, startupMode: 'locked', unlockDomain: 'instance' },
    });
    expect(resolveVaultStartupState({})).toEqual({
      ok: true, state: { locked: true, startupMode: 'locked', unlockDomain: 'instance' },
    });
  });

  it('locks at startup despite a desktop keyring being present', () => {
    // Design r3 V1 row: "Default restart locks despite desktop keyring".
    expect(resolveVaultStartupState({ keyringPresent: true })).toMatchObject({
      ok: true, state: { locked: true, startupMode: 'locked' },
    });
  });

  it('allows unattended startup only as an authorized explicit alternative', () => {
    const unattended = { policy: { startupMode: 'unattended', witnessMode: 'required' } };
    expect(resolveVaultStartupState(unattended)).toMatchObject({
      ok: false, code: 'STARTUP_AUTHORIZATION_REQUIRED',
    });
    expect(resolveVaultStartupState({
      ...unattended, authorization: { orkAuthorized: true, humanTwoFactor: false },
    })).toMatchObject({ ok: false, code: 'STARTUP_AUTHORIZATION_REQUIRED' });
    expect(resolveVaultStartupState({
      ...unattended, authorization: { orkAuthorized: true, humanTwoFactor: true },
    })).toEqual({
      ok: true, state: { locked: false, startupMode: 'unattended', unlockDomain: 'instance' },
    });
  });

  it('refuses unknown startup input instead of inventing a mode', () => {
    expect(resolveVaultStartupState('locked')).toMatchObject({ ok: false, code: 'STARTUP_INVALID' });
    expect(resolveVaultStartupState({ startup: 'open' })).toMatchObject({ ok: false, code: 'STARTUP_INVALID' });
    expect(resolveVaultStartupState({ keyringPresent: 'yes' })).toMatchObject({ ok: false, code: 'STARTUP_INVALID' });
    expect(resolveVaultStartupState({ policy: { startupMode: 'open' } }))
      .toMatchObject({ ok: false, code: 'STARTUP_INVALID' });
    expect(resolveVaultStartupState({ policy: { witnessMode: 'local-custody' } }))
      .toMatchObject({ ok: false, code: 'STARTUP_AUTHORIZATION_REQUIRED' });
  });
});

describe('V1a scope-specific unlock configuration refused', () => {
  it('accepts the single instance unlock domain and never claims scope isolation', () => {
    const accepted = { ok: true, configuration: { unlockDomain: 'instance', cryptographicIsolationByScope: false } };
    expect(validateVaultUnlockConfiguration()).toEqual(accepted);
    expect(validateVaultUnlockConfiguration({})).toEqual(accepted);
    expect(validateVaultUnlockConfiguration({ unlockDomain: 'instance' })).toEqual(accepted);
  });

  it('refuses scope-specific unlock domains and per-scope unlock settings', () => {
    for (const input of [
      { unlockDomain: 'scope' },
      { unlockDomain: 'per-scope' },
      { unlockDomain: 'scope-specific' },
      { scopeUnlock: { scope: 'project-1', startupMode: 'unattended' } },
      { scopes: [{ scope: 'project-1', startupMode: 'locked' }] },
      { workspaceUnlock: 'locked' },
      { projectUnlock: 'unattended' },
      { secretUnlock: true },
      { scopeStartupMode: 'locked' },
      { unlockByScope: true },
    ]) {
      expect(validateVaultUnlockConfiguration(input)).toMatchObject({ ok: false, code: 'SCOPE_UNLOCK_REFUSED' });
    }
  });

  it('keeps scope-specific escalation supported without implying an unlock domain', () => {
    for (const mode of ['single-operation', 'bounded-lease', 'operation-set']) {
      expect(validateVaultUnlockConfiguration({
        scopeEscalation: { scope: 'project-1', mode },
      })).toEqual({ ok: true, configuration: { unlockDomain: 'instance', cryptographicIsolationByScope: false } });
    }
    expect(validateVaultUnlockConfiguration({
      scopeEscalation: { scope: 'project-1', mode: 'everything' },
    })).toMatchObject({ ok: false, code: 'UNLOCK_CONFIG_INVALID' });
  });

  it('refuses smuggled keys inside scope escalation instead of passing them through', () => {
    // Review s1 BLOCKER: `scopeEscalation` is a closed record, so an
    // unvalidated per-scope unlock can never ride along with an escalation.
    for (const escalation of [
      { scope: 'project-1', mode: 'single-operation', startupMode: 'unattended' },
      { scope: 'project-1', mode: 'bounded-lease', unlock: true },
      { scope: 'project-1', mode: 'operation-set', scopeUnlock: { scope: 'project-1' } },
    ]) {
      expect(validateVaultUnlockConfiguration({ scopeEscalation: escalation }))
        .toMatchObject({ ok: false, code: 'SCOPE_UNLOCK_REFUSED' });
    }
    // Lease parameters are deferred: only `scope` and `mode` are accepted.
    for (const escalation of [
      { scope: 'project-1', mode: 'single-operation', extra: 1 },
      { scope: 'project-1', mode: 'bounded-lease', leaseSeconds: 3600 },
    ]) {
      expect(validateVaultUnlockConfiguration({ scopeEscalation: escalation }))
        .toMatchObject({ ok: false, code: 'UNLOCK_CONFIG_INVALID' });
    }
  });

  it('refuses unknown unlock configuration instead of inventing a domain', () => {
    expect(validateVaultUnlockConfiguration('instance')).toMatchObject({ ok: false, code: 'UNLOCK_CONFIG_INVALID' });
    expect(validateVaultUnlockConfiguration({ unlockDomain: 'magic' })).toMatchObject({ ok: false, code: 'UNLOCK_CONFIG_INVALID' });
    expect(validateVaultUnlockConfiguration({ isolation: 'absolute' })).toMatchObject({ ok: false, code: 'UNLOCK_CONFIG_INVALID' });
  });
});

describe('V1a size-limit atomicity', () => {
  const state = (patch: object = {}) => ({
    wallets: ['wallet-a'], retainedVersions: 1, snapshotBytes: 100, ...patch,
  });

  it('pins the V1 ceilings from erratum section 3', () => {
    expect(VAULT_MAX_SECRET_VALUE_BYTES).toBe(16 * 1024);
    expect(VAULT_MAX_WALLETS).toBe(32);
    expect(VAULT_MAX_RETAINED_VERSIONS).toBe(512);
    expect(VAULT_MAX_SNAPSHOT_BYTES).toBe(16 * 1024 * 1024);
    expect(EMPTY_VAULT_CORE_STATE).toEqual({ wallets: [], retainedVersions: 0, snapshotBytes: 0 });
  });

  it('enforces each ceiling exactly at and beyond its boundary', () => {
    expect(applyVaultMutationChecked(state(), { secretValueBytes: 16 * 1024 })).toMatchObject({ ok: true });
    expect(applyVaultMutationChecked(state(), { secretValueBytes: 16 * 1024 + 1 }))
      .toMatchObject({ ok: false, code: 'SECRET_VALUE_TOO_LARGE' });
    const full = state({ wallets: Array.from({ length: 31 }, (_, i) => `wallet-${i + 1}`) });
    expect(applyVaultMutationChecked(full, { addWallet: 'wallet-32' })).toMatchObject({ ok: true });
    expect(applyVaultMutationChecked(full, { addWallet: 'wallet-32', addRetainedVersions: 0 }))
      .toMatchObject({ ok: true });
    const atWalletCap = state({ wallets: [...full.wallets, 'wallet-32'] });
    expect(applyVaultMutationChecked(atWalletCap, { addWallet: 'wallet-33' }))
      .toMatchObject({ ok: false, code: 'WALLET_LIMIT_EXCEEDED' });
    expect(applyVaultMutationChecked(state({ retainedVersions: 511 }), { addRetainedVersions: 1 }))
      .toMatchObject({ ok: true });
    expect(applyVaultMutationChecked(state({ retainedVersions: 512 }), { addRetainedVersions: 1 }))
      .toMatchObject({ ok: false, code: 'VERSION_LIMIT_EXCEEDED' });
    expect(applyVaultMutationChecked(state({ snapshotBytes: VAULT_MAX_SNAPSHOT_BYTES - 1 }), { addSnapshotBytes: 1 }))
      .toMatchObject({ ok: true });
    expect(applyVaultMutationChecked(state({ snapshotBytes: VAULT_MAX_SNAPSHOT_BYTES }), { addSnapshotBytes: 1 }))
      .toMatchObject({ ok: false, code: 'SNAPSHOT_TOO_LARGE' });
  });

  it('refuses an oversized multi-part mutation without any partial write', () => {
    const before = state();
    const refused = applyVaultMutationChecked(before, {
      addWallet: 'wallet-b', secretValueBytes: 16 * 1024 + 1, addRetainedVersions: 1, addSnapshotBytes: 10,
    });
    expect(refused).toMatchObject({ ok: false, code: 'SECRET_VALUE_TOO_LARGE' });
    if (!refused.ok) expect(refused.state).toBe(before);
    expect(before).toEqual({ wallets: ['wallet-a'], retainedVersions: 1, snapshotBytes: 100 });
  });

  it('applies a valid multi-part mutation as one immutable transition', () => {
    const before = state();
    const applied = applyVaultMutationChecked(before, {
      addWallet: 'wallet-b', secretValueBytes: 16 * 1024, addRetainedVersions: 2, addSnapshotBytes: 50,
    });
    expect(applied).toEqual({ ok: true, state: { wallets: ['wallet-a', 'wallet-b'], retainedVersions: 3, snapshotBytes: 150 } });
    if (!applied.ok) return;
    expect(Object.isFrozen(applied.state)).toBe(true);
    expect(Object.isFrozen(applied.state.wallets)).toBe(true);
    expect(before.wallets).toEqual(['wallet-a']);
  });

  it('refuses a prior state already beyond a V1 ceiling', () => {
    // Review s1 MAJOR: a deserialized state that already sits over a ceiling
    // must never be stamped valid by a mutation omitting the matching add.
    const overWallets = state({ wallets: Array.from({ length: VAULT_MAX_WALLETS + 1 }, (_, i) => `wallet-${i + 1}`) });
    expect(applyVaultMutationChecked(overWallets, { addSnapshotBytes: 1 }))
      .toMatchObject({ ok: false, code: 'MUTATION_INVALID' });
    expect(applyVaultMutationChecked(state({ retainedVersions: VAULT_MAX_RETAINED_VERSIONS + 1 }), { addRetainedVersions: 0 }))
      .toMatchObject({ ok: false, code: 'MUTATION_INVALID' });
    expect(applyVaultMutationChecked(state({ snapshotBytes: VAULT_MAX_SNAPSHOT_BYTES + 1 }), { addSnapshotBytes: 0 }))
      .toMatchObject({ ok: false, code: 'MUTATION_INVALID' });
  });

  it('refuses state and mutations carrying a non-plain prototype', () => {
    // Review s1 MAJOR: `isRecord` accepts no inherited surface, so a crafted
    // prototype can neither deserialize a state nor smuggle a mutation key.
    class DeserializedState {
      wallets = ['wallet-a'];
      retainedVersions = 1;
      snapshotBytes = 100;
    }
    expect(applyVaultMutationChecked(new DeserializedState() as never, { addSnapshotBytes: 1 }))
      .toMatchObject({ ok: false, code: 'MUTATION_INVALID' });
    expect(applyVaultMutationChecked(state(), Object.create({ addSnapshotBytes: 1 })))
      .toMatchObject({ ok: false, code: 'MUTATION_INVALID' });
    // A null-prototype record is still plain data, never an inherited surface.
    const plain = Object.assign(Object.create(null), state());
    expect(applyVaultMutationChecked(plain as never, { addSnapshotBytes: 1 })).toMatchObject({ ok: true });
  });

  it('refuses malformed mutations and keeps the prior state', () => {
    const before = state();
    for (const mutation of [
      { secretValueBytes: -1 }, { addRetainedVersions: 1.5 }, { addSnapshotBytes: Number.NaN },
      { addWallet: 'wallet-a' }, { addWallet: '' }, { unknownField: 1 },
      // Review s1 MINOR: counts stay safe integers, so a ceiling comparison
      // can never run on a precision-lost number.
      { secretValueBytes: Number.MAX_SAFE_INTEGER + 1 }, { addSnapshotBytes: Number.MAX_SAFE_INTEGER + 1 },
    ]) {
      const result = applyVaultMutationChecked(before, mutation);
      expect(result).toMatchObject({ ok: false, code: 'MUTATION_INVALID' });
      if (!result.ok) expect(result.state).toBe(before);
    }
  });
});

describe('V1a padding boundaries', () => {
  it('pins the fixed buckets and the internal length field', () => {
    expect(VAULT_PADDING_BUCKETS_BYTES).toEqual([1024, 4096, 16384, 32768]);
    expect(VAULT_INTERNAL_LENGTH_BYTES).toBe(4);
  });

  it('classifies payloads at every bucket boundary, length field included', () => {
    // payload -> bucket: the 4-byte internal length counts toward the bucket.
    for (const [payload, bucket] of [
      [0, 1024], [1020, 1024], [1021, 4096], [4092, 4096],
      [4093, 16384], [16380, 16384], [16381, 32768], [16384, 32768],
    ] as const) {
      expect(classifyVaultPadding(payload)).toEqual({ ok: true, bucketBytes: bucket });
    }
    expect(classifyVaultPadding(16384 + 1)).toMatchObject({ ok: false, code: 'PADDED_SIZE_EXCEEDED' });
    for (const bad of [-1, 1.5, Number.NaN, '1024', undefined]) {
      expect(classifyVaultPadding(bad)).toMatchObject({ ok: false, code: 'PADDING_LENGTH_INVALID' });
    }
  });

  it('exposes only the coarse bucket size, never the exact framed or padding length', () => {
    // Review s1 MAJOR: classification metadata is reveal-envelope metadata,
    // so `framedBytes` and `paddingBytes` must never leave the module: either
    // one hands back the exact plaintext length.
    const classified = classifyVaultPadding(10);
    expect(classified).toEqual({ ok: true, bucketBytes: 1024 });
    expect(Object.keys(classified).sort()).toEqual(['bucketBytes', 'ok']);
  });

  it('pads synthetic bytes to the bucket and round-trips through the length field', () => {
    const payload = new Uint8Array(1021).fill(0x61);
    const padded = padVaultPlaintext(payload);
    expect(padded.ok).toBe(true);
    if (!padded.ok) return;
    expect(padded.padded.length).toBe(4096);
    expect(new DataView(padded.padded.buffer).getUint32(0)).toBe(1021);
    expect(padded.padded.subarray(1025)).toEqual(new Uint8Array(4096 - 1025));
    const restored = unpadVaultPlaintext(padded.padded);
    expect(restored).toEqual({ ok: true, payload });
  });

  it('refuses a non-canonical larger bucket for a smaller payload', () => {
    // Review s1 MAJOR: a 10-byte payload classifies to the 1 KiB bucket, so
    // the same frame inflated into any larger bucket must be refused instead
    // of being accepted as a padded value.
    const canonical = padVaultPlaintext(new Uint8Array(10).fill(0x64));
    if (!canonical.ok) throw new Error('padding setup failed');
    for (const inflatedBytes of [4096, 16384, 32768]) {
      const inflated = new Uint8Array(inflatedBytes);
      inflated.set(canonical.padded);
      expect(unpadVaultPlaintext(inflated)).toMatchObject({ ok: false, code: 'PADDING_INVALID' });
    }
  });

  it('refuses tampered, truncated or malformed padded input', () => {
    const padded = padVaultPlaintext(new Uint8Array(10).fill(0x62));
    if (!padded.ok) throw new Error('padding setup failed');
    const tamperedPadding = Uint8Array.from(padded.padded);
    tamperedPadding[tamperedPadding.length - 1] = 1;
    expect(unpadVaultPlaintext(tamperedPadding)).toMatchObject({ ok: false, code: 'PADDING_INVALID' });
    const tamperedLength = Uint8Array.from(padded.padded);
    new DataView(tamperedLength.buffer).setUint32(0, 4096);
    expect(unpadVaultPlaintext(tamperedLength)).toMatchObject({ ok: false, code: 'PADDING_INVALID' });
    expect(unpadVaultPlaintext(padded.padded.subarray(0, 1000))).toMatchObject({ ok: false, code: 'PADDING_INVALID' });
    expect(unpadVaultPlaintext(new Uint8Array(0))).toMatchObject({ ok: false, code: 'PADDING_INVALID' });
    expect(padVaultPlaintext('not-bytes' as never)).toMatchObject({ ok: false, code: 'PADDING_LENGTH_INVALID' });
    expect(padVaultPlaintext(new Uint8Array(16384 + 1))).toMatchObject({ ok: false, code: 'PADDED_SIZE_EXCEEDED' });
  });
});
