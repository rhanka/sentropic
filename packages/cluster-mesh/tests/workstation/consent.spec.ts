import { describe, expect, it } from 'vitest';
import {
  CLUSTER_ENROLL_MESSAGES,
  assertRemoteControlEnabled,
  buildTokenFreeSessionUrl,
  createHumanRcLineRecognizer,
  evaluateConsentReply,
  formatClusterEnrollCommand,
  formatRemoteSessionBanner,
  parseClusterEnrollArgs,
  resolveRemoteControlEnabled,
  resolveSessionWorkspaceLink,
  runConsentPrompt,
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
    })).toBe(`cluster-mesh cluster enroll --preprod preprod-1 --profile https://preprod.example.com/client-profile.json --sha256 ${DIGEST}`);
    expect(CLUSTER_ENROLL_MESSAGES.approvalPrompt).toMatch(/view and control/i);
  });

  it('rejects non-HTTPS profiles, bad digests, incomplete pins, and unknown flags', () => {
    expect(parseClusterEnrollArgs(['--profile', 'http://x.test/p', '--sha256', DIGEST]).ok).toBe(false);
    expect(parseClusterEnrollArgs(['--profile', 'https://x.test/p', '--sha256', 'bad']).ok).toBe(false);
    expect(parseClusterEnrollArgs(['--profile', 'https://x.test/p']).ok).toBe(false);
    expect(parseClusterEnrollArgs(['--qr']).ok).toBe(false);
    expect(parseClusterEnrollArgs(['--help'])).toEqual({ ok: true, options: { help: true } });
  });

  it('refuses a repeated --profile, --sha256, --preprod or --site', () => {
    const repeated: [string, string, string?][] = [
      ['--profile', 'https://x.test/p', '--profile'],
      ['--sha256', DIGEST, '--sha256'],
      ['--preprod', 'preprod-1', '--preprod'],
      ['--site', 'https://x.test', '--site'],
    ];
    for (const [flag, value, again] of repeated) {
      const argv = [flag, value, again ?? flag, again === '--profile' ? 'https://y.test/p'
        : again === '--sha256' ? 'b'.repeat(64)
        : again === '--preprod' ? 'preprod-2' : 'https://y.test'];
      const result = parseClusterEnrollArgs(argv);
      expect(result.ok, argv.join(' ')).toBe(false);
      if (!result.ok) expect(result.reason).toBe('repeated-option');
    }
  });
});

describe('workstation/consent D5-hardened TTY prompt, V14 /h2a:rc, V15 URL/banner, workspace-link', () => {
  it('flushes type-ahead, rejects Enter/y/mismatch, and approves only exact displayed code', async () => {
    const order: string[] = [];
    const makeTty = (reply: string | null) => ({
      flushTypeAhead: () => { order.push('flush'); },
      write: () => { order.push('write'); },
      readLine: async () => { order.push('read'); return reply; },
    });

    const enterOutcome = await runConsentPrompt(makeTty(''), {
      sessionLabel: 'dev',
      source: 'mcp-rc-request',
      confirmationCode: 'K7M9P2',
    });
    expect(enterOutcome).toEqual({ approved: false, reason: 'empty-or-enter', confirmationCode: 'K7M9P2' });
    expect(order.slice(0, 3)).toEqual(['flush', 'write', 'read']);

    const strayY = await runConsentPrompt(makeTty('y'), {
      sessionLabel: 'dev',
      source: 'mcp-rc-request',
      confirmationCode: 'K7M9P2',
    });
    expect(strayY).toEqual({ approved: false, reason: 'code-mismatch', confirmationCode: 'K7M9P2' });

    const eof = evaluateConsentReply('K7M9P2', null);
    expect(eof).toEqual({ approved: false, reason: 'eof', confirmationCode: 'K7M9P2' });

    const approved = await runConsentPrompt(makeTty('k7m9p2\n'), {
      sessionLabel: 'dev',
      source: 'mcp-rc-request',
      confirmationCode: 'K7M9P2',
    });
    expect(approved).toEqual({ approved: true, scope: 'view-and-control', confirmationCode: 'K7M9P2' });
  });

  it('recognizes /h2a:rc only from physical-human stdin and rejects agent output or ANSI', () => {
    const rec = createHumanRcLineRecognizer();
    expect(rec.push({ source: 'agent-output', data: '/h2a:rc\n' })).toBe(false);
    expect(rec.push({ source: 'pty-echo', data: '/h2a:rc\n' })).toBe(false);
    expect(rec.push({ source: 'physical-human-stdin', data: '\x1b[A/h2a:rc\n' })).toBe(false);
    expect(rec.push({ source: 'physical-human-stdin', data: '/h2a:rc\r' })).toBe(true);
  });

  it('builds token-free HTTPS session URL and banner without QR codes', () => {
    const sid = `n-${'a'.repeat(32)}`;
    const url = buildTokenFreeSessionUrl('https://preprod.example.com/ignored?token=secret#frag', sid);
    expect(url).toBe(`https://preprod.example.com/sessions/${sid}`);
    const banner = formatRemoteSessionBanner({
      publicOrigin: 'https://preprod.example.com',
      sid,
      sessionLabel: 'dev',
      workspaceLabel: 'main',
    });
    expect(banner).toContain(url);
    expect(banner.toLowerCase()).not.toContain('qr');
  });

  it('resolves Sentropic workspaceId while keeping node workspaceScope personal', () => {
    const result = resolveSessionWorkspaceLink({
      nodeWorkspaceScope: 'personal',
      clusterId: 'preprod-1',
      sessionWorkspaceRoot: '/home/dev/repo/',
      bindings: [
        { workspaceId: 'ws_sentropic_1', clusterId: 'preprod-1', localWorkspaceRoot: '/home/dev/repo', label: 'Repo' },
      ],
    });
    expect(result).toEqual({
      ok: true,
      nodeWorkspaceScope: 'personal',
      workspaceId: 'ws_sentropic_1',
      workspaceLabel: 'Repo',
    });
    expect(resolveSessionWorkspaceLink({
      nodeWorkspaceScope: 'org',
      clusterId: 'preprod-1',
      bindings: [],
    })).toEqual({ ok: false, reason: 'invalid-node-scope' });
  });
});
