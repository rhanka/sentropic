// V0 qualification (design r3 sections 5.3/5.5, r4 sections 1-3): unlock
// proofs, witness rollback detection, effective process protections and
// HPKE availability. A silent authentication (step-up) assertion is never an
// encryption-key release: only the fully bound online-release proof kind,
// carrying released key material for the exact challenge, can unlock.
import { describe, expect, it } from 'vitest';
import {
  classifyVaultCheckpoint, DEFAULT_VAULT_QUALIFICATION_POLICY, evaluateHpkeQualification,
  evaluateProcessProtections, evaluateVaultUnlockProof, probeCryptoCapabilities,
  probeProcessProtections,
} from '../../src/vault/qualification.js';

const context = {
  policy: DEFAULT_VAULT_QUALIFICATION_POLICY, vaultId: 'vault-1', hostGeneration: 3,
  daemonIdentity: 'daemon-1', challenge: 'challenge-1', purpose: 'vault-unlock',
  now: '2026-12-10T00:00:00.000Z',
};
const releaseProof = {
  kind: 'online-release', vaultId: 'vault-1', hostGeneration: 3, daemonIdentity: 'daemon-1',
  challenge: 'challenge-1', purpose: 'vault-unlock', authorizationDigest: `sha256:${'b'.repeat(64)}`,
  expiresAt: '2026-12-10T00:05:00.000Z', releaseKeyPresent: true,
} as const;

describe('V0 unlock proofs', () => {
  it('refuses a silent authentication proof as an unlock mechanism', () => {
    expect(evaluateVaultUnlockProof({
      kind: 'step-up-assertion', subjectId: 'human-1', challenge: 'challenge-1',
      purpose: 'vault-unlock', expiresAt: '2026-12-10T00:05:00.000Z',
    }, context)).toMatchObject({ ok: false, code: 'SILENT_PROOF_CANNOT_UNLOCK' });
  });

  it('accepts only a fully bound, unexpired online release carrying key material', () => {
    expect(evaluateVaultUnlockProof(releaseProof, context)).toEqual({ ok: true, method: 'online-release' });
    expect(evaluateVaultUnlockProof({ ...releaseProof, releaseKeyPresent: false }, context))
      .toMatchObject({ ok: false, code: 'RELEASE_KEY_ABSENT' });
    expect(evaluateVaultUnlockProof({ ...releaseProof, expiresAt: '2026-12-09T00:00:00.000Z' }, context))
      .toMatchObject({ ok: false, code: 'UNLOCK_EXPIRED' });
    for (const patch of [
      { vaultId: 'vault-2' }, { hostGeneration: 4 }, { daemonIdentity: 'daemon-2' },
      { challenge: 'challenge-2' }, { purpose: 'vault-reveal' },
    ]) {
      expect(evaluateVaultUnlockProof({ ...releaseProof, ...patch }, context))
        .toMatchObject({ ok: false, code: 'UNLOCK_BINDING_MISMATCH' });
    }
  });

  it('refuses unattended unlock under the default locked policy', () => {
    const grant = {
      kind: 'unattended-grant', vaultId: 'vault-1', hostGeneration: 3, daemonIdentity: 'daemon-1',
      orkAuthorized: true, expiresAt: '2027-01-01T00:00:00.000Z',
    };
    expect(evaluateVaultUnlockProof(grant, context)).toMatchObject({ ok: false, code: 'UNATTENDED_NOT_AUTHORIZED' });
    expect(evaluateVaultUnlockProof(grant, {
      ...context, policy: { startupMode: 'unattended', witnessMode: 'required' },
    })).toEqual({ ok: true, method: 'unattended' });
    expect(evaluateVaultUnlockProof({ ...grant, orkAuthorized: false }, {
      ...context, policy: { startupMode: 'unattended', witnessMode: 'required' },
    })).toMatchObject({ ok: false, code: 'UNATTENDED_NOT_AUTHORIZED' });
  });

  it('refuses unknown proof kinds', () => {
    expect(evaluateVaultUnlockProof({ kind: 'magic-link' }, context))
      .toMatchObject({ ok: false, code: 'UNLOCK_PROOF_INVALID' });
    expect(evaluateVaultUnlockProof(undefined, context)).toMatchObject({ ok: false, code: 'UNLOCK_PROOF_INVALID' });
  });
});

const checkpoint = (patch: object = {}) => ({
  vaultId: 'vault-1', hostGeneration: 3, epoch: 7,
  stateRootDigest: `sha256:${'c'.repeat(64)}`, auditHeadDigest: `sha256:${'d'.repeat(64)}`, ...patch,
});
const custody = { policy: { startupMode: 'locked', witnessMode: 'local-custody' as const } };

describe('V0 witness rollback detection', () => {
  it('accepts agreement between local state and the witness', () => {
    expect(classifyVaultCheckpoint({ local: checkpoint(), witness: checkpoint(), policy: context.policy }))
      .toEqual({ ok: true, disposition: 'agree' });
  });

  it('detects rollback, divergence, stale generation and unwitnessed commits', () => {
    expect(classifyVaultCheckpoint({ local: checkpoint({ epoch: 6 }), witness: checkpoint(), policy: context.policy }))
      .toMatchObject({ ok: false, code: 'ROLLBACK_DETECTED' });
    expect(classifyVaultCheckpoint({
      local: checkpoint({ stateRootDigest: `sha256:${'e'.repeat(64)}` }), witness: checkpoint(), policy: context.policy,
    })).toMatchObject({ ok: false, code: 'STATE_DIVERGED' });
    expect(classifyVaultCheckpoint({ local: checkpoint({ hostGeneration: 2 }), witness: checkpoint(), policy: context.policy }))
      .toMatchObject({ ok: false, code: 'STALE_GENERATION' });
    expect(classifyVaultCheckpoint({ local: checkpoint({ epoch: 8 }), witness: checkpoint(), policy: context.policy }))
      .toMatchObject({ ok: false, code: 'UNWITNESSED_COMMIT' });
    expect(classifyVaultCheckpoint({ local: checkpoint({ vaultId: 'vault-2' }), witness: checkpoint(), policy: context.policy }))
      .toMatchObject({ ok: false, code: 'VAULT_MISMATCH' });
  });

  it('refuses protected operations when the witness is unavailable under the default policy', () => {
    expect(classifyVaultCheckpoint({ local: checkpoint(), witness: undefined, policy: context.policy }))
      .toMatchObject({ ok: false, code: 'WITNESS_UNAVAILABLE' });
  });

  it('never downgrades to local-custody without ORK authorization and fresh 2FA', () => {
    expect(classifyVaultCheckpoint({ local: checkpoint(), witness: checkpoint(), ...custody }))
      .toMatchObject({ ok: false, code: 'DOWNGRADE_UNAUTHORIZED' });
    expect(classifyVaultCheckpoint({
      local: checkpoint(), witness: undefined, ...custody,
      authorization: { orkAuthorized: true, humanTwoFactor: true },
    })).toEqual({ ok: true, disposition: 'local-custody-unverified' });
  });
});

describe('V0 effective process protections and crypto capabilities', () => {
  const effective = { platform: 'linux', ptraceScope: 1, coreDumpLimitBytes: 0, swapTotalBytes: 0, noNewPrivs: true };
  it('requires effective protections; declarations or missing facts refuse', () => {
    expect(evaluateProcessProtections(effective)).toEqual({ ok: true });
    expect(evaluateProcessProtections({ ...effective, swapTotalBytes: 1 })).toMatchObject({ ok: false });
    expect(evaluateProcessProtections({ ...effective, ptraceScope: undefined })).toMatchObject({ ok: false });
    expect(evaluateProcessProtections({ ...effective, coreDumpLimitBytes: 4096 })).toMatchObject({ ok: false });
    expect(evaluateProcessProtections({ ...effective, platform: 'darwin' })).toMatchObject({ ok: false });
  });

  it('probes this process instead of trusting configuration declarations', () => {
    const facts = probeProcessProtections();
    expect(typeof facts.platform).toBe('string');
    expect(facts.ptraceScope === undefined || typeof facts.ptraceScope === 'number').toBe(true);
    expect(facts.swapTotalBytes === undefined || typeof facts.swapTotalBytes === 'number').toBe(true);
  });

  it('qualifies HPKE only when a real implementation is available', () => {
    expect(evaluateHpkeQualification({ hpkeAvailable: true, hkdfSha256: true, scrypt: true, webCryptoSubtle: true }))
      .toEqual({ ok: true });
    expect(evaluateHpkeQualification({ hpkeAvailable: false, hkdfSha256: true, scrypt: true, webCryptoSubtle: true }))
      .toMatchObject({ ok: false, code: 'HPKE_NOT_QUALIFIED' });
    const caps = probeCryptoCapabilities();
    expect(caps.hkdfSha256).toBe(true);
    expect(caps.scrypt).toBe(true);
    expect(typeof caps.hpkeAvailable).toBe('boolean');
  });
});
