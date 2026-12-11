// V0 qualification (design r3 section 11, r4 section 4): agent isolation and
// session identity. Policies are configurable with safe defaults (owner
// rulings); configuration can never fabricate a trusted principal or an
// isolation boundary that does not exist (r3 section 1.2 invariant 6).
import { describe, expect, it } from 'vitest';
import type { VerifiedH2AMandateV1 } from '../../src/runtime/h2a-mandate-verifier.js';
import {
  DEFAULT_VAULT_QUALIFICATION_POLICY, evaluateAgentIsolationProfile,
  resolveVaultQualificationPolicy, verifyVaultSessionBinding,
} from '../../src/vault/qualification.js';

const qualifiedEvidence = {
  provisionedBy: 'h2a-cluster-mesh', dedicatedUid: true, sharesUidWithHuman: false,
  separateFromHumanBrowserProfile: true, separateFromHumanDesktopSession: true,
  canReadVaultStorage: false, canInspectDaemonMemory: false, hostAdminAccess: false,
  privilegedProfile: false, sessionBindingAuthenticated: true,
} as const;

describe('V0 vault policy defaults', () => {
  it('defaults to locked startup and required witness', () => {
    expect(DEFAULT_VAULT_QUALIFICATION_POLICY).toEqual({ startupMode: 'locked', witnessMode: 'required' });
    expect(resolveVaultQualificationPolicy()).toEqual({ ok: true, policy: DEFAULT_VAULT_QUALIFICATION_POLICY });
  });

  it('refuses unattended startup and local-custody witness without ORK plus 2FA evidence', () => {
    expect(resolveVaultQualificationPolicy({ startupMode: 'unattended' })).toMatchObject({ ok: false, code: 'POLICY_AUTHORIZATION_REQUIRED' });
    expect(resolveVaultQualificationPolicy({ witnessMode: 'local-custody' })).toMatchObject({ ok: false, code: 'POLICY_AUTHORIZATION_REQUIRED' });
    expect(resolveVaultQualificationPolicy({
      witnessMode: 'local-custody', authorization: { orkAuthorized: true, humanTwoFactor: false },
    })).toMatchObject({ ok: false, code: 'POLICY_AUTHORIZATION_REQUIRED' });
    expect(resolveVaultQualificationPolicy({
      startupMode: 'unattended', witnessMode: 'local-custody',
      authorization: { orkAuthorized: true, humanTwoFactor: true },
    })).toEqual({ ok: true, policy: { startupMode: 'unattended', witnessMode: 'local-custody' } });
  });

  it('refuses unknown policy values instead of inventing a mode', () => {
    expect(resolveVaultQualificationPolicy({ startupMode: 'open' })).toMatchObject({ ok: false, code: 'POLICY_INVALID' });
    expect(resolveVaultQualificationPolicy('locked')).toMatchObject({ ok: false, code: 'POLICY_INVALID' });
  });
});

describe('V0 agent isolation profile', () => {
  it('accepts only a fully qualified h2a/cluster-mesh provisioned profile', () => {
    expect(evaluateAgentIsolationProfile(qualifiedEvidence)).toEqual({ ok: true });
  });

  it('refuses a privileged agent profile', () => {
    expect(evaluateAgentIsolationProfile({ ...qualifiedEvidence, privilegedProfile: true }))
      .toMatchObject({ ok: false, code: 'PRIVILEGED_PROFILE_REFUSED' });
  });

  it('refuses profiles that can inspect the human UI, vault memory or protected files', () => {
    for (const patch of [
      { separateFromHumanBrowserProfile: false }, { separateFromHumanDesktopSession: false },
      { canInspectDaemonMemory: true }, { canReadVaultStorage: true },
      { sharesUidWithHuman: true }, { dedicatedUid: false },
      { hostAdminAccess: true }, { sessionBindingAuthenticated: false },
    ]) {
      expect(evaluateAgentIsolationProfile({ ...qualifiedEvidence, ...patch }))
        .toMatchObject({ ok: false, code: 'ISOLATION_NOT_QUALIFIED' });
    }
  });

  it('refuses missing, malformed or caller-fabricated evidence (safe default: no boundary, no access)', () => {
    expect(evaluateAgentIsolationProfile(undefined)).toMatchObject({ ok: false, code: 'ISOLATION_EVIDENCE_INVALID' });
    expect(evaluateAgentIsolationProfile({ provisionedBy: 'self-declared' })).toMatchObject({ ok: false });
    expect(evaluateAgentIsolationProfile({ ...qualifiedEvidence, provisionedBy: 'manual-owner-step' }))
      .toMatchObject({ ok: false, code: 'ISOLATION_NOT_QUALIFIED' });
  });
});

const mandate: VerifiedH2AMandateV1 = {
  mandateId: 'mandate-1', instance: 'agent-instance-1', role: 'AGENTS', scope: 'workspace-1',
  rights: ['vault:invoke'], envelopeDigest: `sha256:${'a'.repeat(64)}`, signatures: [],
};
const session = {
  holderInstance: 'agent-instance-1', workspaceId: 'workspace-1', projectId: 'project-1',
  sessionId: 'session-1', incarnation: 'incarnation-1',
};
const bindingInput = (patch: object = {}) => ({
  mandate, session: { ...session, ...patch }, expected: { workspaceId: 'workspace-1', projectId: 'project-1' },
  now: '2026-12-10T00:00:00.000Z',
});

describe('V0 session identity binding', () => {
  it('accepts a mandate whose holder matches the authenticated runtime session', () => {
    expect(verifyVaultSessionBinding(bindingInput())).toEqual({ ok: true });
  });

  it('rejects mismatched holder, workspace, project and unbound incarnation', () => {
    expect(verifyVaultSessionBinding(bindingInput({ holderInstance: 'other-instance' })))
      .toMatchObject({ ok: false, code: 'SESSION_BINDING_MISMATCH' });
    expect(verifyVaultSessionBinding(bindingInput({ workspaceId: 'workspace-2' })))
      .toMatchObject({ ok: false, code: 'SESSION_BINDING_MISMATCH' });
    expect(verifyVaultSessionBinding(bindingInput({ projectId: 'project-2' })))
      .toMatchObject({ ok: false, code: 'SESSION_BINDING_MISMATCH' });
    expect(verifyVaultSessionBinding(bindingInput({ incarnation: '' })))
      .toMatchObject({ ok: false, code: 'SESSION_BINDING_INVALID' });
    expect(verifyVaultSessionBinding(bindingInput({ sessionId: '' })))
      .toMatchObject({ ok: false, code: 'SESSION_BINDING_INVALID' });
  });

  it('rejects an expired mandate at the vault boundary', () => {
    expect(verifyVaultSessionBinding({
      ...bindingInput(), mandate: { ...mandate, expiresAt: '2026-12-09T00:00:00.000Z' },
    })).toMatchObject({ ok: false, code: 'MANDATE_EXPIRED' });
  });
});
