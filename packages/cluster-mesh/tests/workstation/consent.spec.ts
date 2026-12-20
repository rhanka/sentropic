import { describe, expect, it } from 'vitest';
import {
  CLUSTER_ENROLL_MESSAGES,
  assertRemoteControlEnabled,
  formatClusterEnrollCommand,
  parseClusterEnrollArgs,
  resolveRemoteControlEnabled,
} from '../../src/workstation/consent/index.js';

const DIGEST = 'a'.repeat(64);

describe('workstation/consent default-on flag resolver', () => {
  it('enables remote control when H2A_REMOTE_CONTROL is unset, empty, or 1', () => {
    expect(resolveRemoteControlEnabled({})).toBe(true);
    expect(resolveRemoteControlEnabled({ H2A_REMOTE_CONTROL: '' })).toBe(true);
    expect(resolveRemoteControlEnabled({ H2A_REMOTE_CONTROL: '   ' })).toBe(true);
    expect(resolveRemoteControlEnabled({ H2A_REMOTE_CONTROL: '1' })).toBe(true);
  });

  it('disables on explicit off values and unknown strings', () => {
    for (const val of ['0', 'false', 'FALSE', 'off', 'no', 'disabled', 'maybe', 'true']) {
      expect(resolveRemoteControlEnabled({ H2A_REMOTE_CONTROL: val })).toBe(false);
    }
    expect(() => assertRemoteControlEnabled({ H2A_REMOTE_CONTROL: '0' })).toThrow(/passkey approval/i);
  });

  it('always lets H2A_REMOTE_OFF and killFlagActive win', () => {
    expect(resolveRemoteControlEnabled({ H2A_REMOTE_CONTROL: '1', H2A_REMOTE_OFF: '1' })).toBe(false);
    expect(resolveRemoteControlEnabled({ H2A_REMOTE_CONTROL: '1', H2A_REMOTE_OFF: 'yes' })).toBe(false);
    expect(resolveRemoteControlEnabled({ H2A_REMOTE_CONTROL: '1', H2A_REMOTE_OFF: '0' })).toBe(true);
    expect(resolveRemoteControlEnabled({ H2A_REMOTE_CONTROL: '1', H2A_REMOTE_OFF: 'false' })).toBe(true);
    expect(resolveRemoteControlEnabled({ H2A_REMOTE_CONTROL: '1' }, true)).toBe(false);
  });
});

describe('workstation/consent canonical cluster enroll CLI parser', () => {
  it('parses pinned preprod and production enroll arguments', () => {
    const preprod = parseClusterEnrollArgs([
      '--preprod', 'preprod-1',
      '--profile', 'https://preprod.example.com/client-profile.json',
      '--sha256', DIGEST.toUpperCase(),
    ]);
    expect(preprod).toEqual({
      ok: true,
      options: {
        preprodClusterId: 'preprod-1',
        profileUrl: 'https://preprod.example.com/client-profile.json',
        expectedSha256Hex: DIGEST,
        help: false,
      },
    });
    expect(formatClusterEnrollCommand({
      preprodClusterId: 'preprod-1',
      profileUrl: 'https://preprod.example.com/client-profile.json',
      sha256Hex: DIGEST,
    })).toBe(`h2a cluster enroll --preprod preprod-1 --profile https://preprod.example.com/client-profile.json --sha256 ${DIGEST}`);
    expect(CLUSTER_ENROLL_MESSAGES.approvalPrompt).toMatch(/view and control/i);
  });

  it('rejects non-HTTPS profiles, bad digests, incomplete pins, and unknown flags', () => {
    expect(parseClusterEnrollArgs(['--profile', 'http://x.test/p', '--sha256', DIGEST]).ok).toBe(false);
    expect(parseClusterEnrollArgs(['--profile', 'https://x.test/p', '--sha256', 'bad']).ok).toBe(false);
    expect(parseClusterEnrollArgs(['--profile', 'https://x.test/p']).ok).toBe(false);
    expect(parseClusterEnrollArgs(['--qr']).ok).toBe(false);
    expect(parseClusterEnrollArgs(['--help'])).toEqual({ ok: true, options: { help: true } });
  });
});
