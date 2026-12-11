// V1a core human vault, first slice (erratum r4 section 4, V1a row):
// default locking at startup, scope-specific unlock configuration refused,
// size-limit atomicity and padding boundaries. Owner ruling 5: locking is
// configurable with the DEFAULT LOCKED AT STARTUP. No secret values appear
// here: identifiers, counts and lengths only.
import { describe, expect, it } from 'vitest';
import { resolveVaultStartupState } from '../../src/vault/core.js';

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
