import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  CLAUDE_QUALIFICATION_MANIFEST,
  MUSE_QUALIFICATION_MANIFEST,
  awaitLiveRun,
  extractPinnedSessionId,
  parseLinuxCmdline,
  parseLinuxPidNamespace,
  parseLinuxProcStatStartTime,
  parseMacOsBootSessionUuid,
  parseMacOsPsStartEpochSec,
  proveLiveRun,
  readOsProcessEvidence,
  resolveLiveRun,
  verifyLiveSessionDrift,
  type RunSources,
  type RunTuple,
} from '../../src/workstation/run-proof/index.js';
import { nativeCatalogueSid } from '../../src/workstation/shared/wire-ids.js';

const KEY = randomBytes(32);
const BOOT = '11111111-2222-3333-4444-555555555555';
const SESSION_UUID = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';

function makeSources(override: Partial<{ pid: number; startTime: number; providerSession: string; status: 'running' | 'exited' }> = {}): RunSources {
  const pid = override.pid ?? 4242;
  const startTime = override.startTime ?? 987654;
  const providerSession = override.providerSession ?? SESSION_UUID;
  const status = override.status ?? 'running';
  return {
    readNativeInventory: async () => ({
      complete: true,
      sessions: [
        {
          id: 'native-1',
          generation: 'gen-1',
          incarnation: 'inc-1',
          status,
          socketPath: '/tmp/native-1.sock',
        },
      ],
    }),
    readProviderRuns: async () => ({
      complete: true,
      runs: [
        {
          nativeId: 'native-1',
          providerSession,
          providerThread: 'thread-1',
          evidence: {
            launchId: 'launch-1',
            agentProcessIdentity: {
              bootId: BOOT,
              pidNamespace: '4026531836',
              pid,
              startTime,
            },
          },
        },
      ],
    }),
  };
}

const PINNED: RunTuple = {
  launchId: 'launch-1',
  bootId: BOOT,
  pidNamespace: '4026531836',
  pid: 4242,
  startTime: 987654,
  sid: nativeCatalogueSid('native-1'),
  generation: 'gen-1',
  incarnation: 'inc-1',
  providerSession: SESSION_UUID,
  providerThread: 'thread-1',
};

describe('workstation/run-proof tuple verifier', () => {
  it('proves, resolves, and re-verifies an unchanged live run', async () => {
    const sources = makeSources();
    const proof = await proveLiveRun(KEY, PINNED, sources);
    expect(proof.ok).toBe(true);
    if (!proof.ok) return;
    expect(proof.runId).toMatch(/^run_[A-Za-z0-9_-]{43}$/);

    const resolved = await resolveLiveRun(KEY, proof.runId, sources);
    expect(resolved.ok).toBe(true);

    const waited = await awaitLiveRun(KEY, proof, async () => 'done', sources);
    expect(waited).toEqual({ ok: true, runId: proof.runId, value: 'done' });
  });

  it('refuses run-changed when provider session drifts after wait', async () => {
    const proof = await proveLiveRun(KEY, PINNED, makeSources());
    expect(proof.ok).toBe(true);
    if (!proof.ok) return;
    const waited = await awaitLiveRun(
      KEY,
      proof,
      async () => 'done',
      makeSources({ providerSession: '99999999-9999-9999-9999-999999999999' }),
    );
    expect(waited).toEqual({ ok: false, reason: 'run-changed' });
  });
});

describe('workstation/run-proof OS evidence readers (Linux + macOS)', () => {
  it('parses Linux /proc stat (with spaces/parens in comm), pid namespace, and cmdline', () => {
    const stat = '4242 (claude (helper)) S 1 4242 4242 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 987654 12345 100';
    expect(parseLinuxProcStatStartTime(stat)).toBe(987654);
    expect(parseLinuxPidNamespace('pid:[4026531836]')).toBe('4026531836');
    expect(parseLinuxCmdline(Buffer.from('claude\0--session-id\0abc\0'))).toEqual(['claude', '--session-id', 'abc']);
    expect(parseLinuxCmdline(Buffer.from('unterminated'))).toBeNull();

    const result = readOsProcessEvidence(4242, {
      platform: 'linux',
      readText: (p) => (p.endsWith('boot_id') ? `${BOOT}\n` : stat),
      readBytes: () => Buffer.from('claude\0--session-id\0abc\0'),
      readLink: () => 'pid:[4026531836]',
      execFile: () => {
        throw new Error('unused');
      },
    });
    expect(result).toEqual({
      ok: true,
      evidence: {
        bootId: BOOT,
        pidNamespace: '4026531836',
        pid: 4242,
        startTime: 987654,
        argv: ['claude', '--session-id', 'abc'],
      },
    });
  });

  it('parses macOS sysctl bootsessionuuid and ps lstart epoch', () => {
    expect(parseMacOsBootSessionUuid(` ${BOOT.toUpperCase()} \n`)).toBe(BOOT);
    expect(parseMacOsPsStartEpochSec('Sun Dec 20 12:00:00 2026')).toBeGreaterThan(0);
    const result = readOsProcessEvidence(5150, {
      platform: 'darwin',
      readText: () => '',
      readBytes: () => Buffer.alloc(0),
      readLink: () => '',
      execFile: (cmd, args) => {
        if (cmd === 'sysctl') return `${BOOT}\n`;
        if (args.includes('lstart=')) return 'Sun Dec 20 12:00:00 2026\n';
        return 'claude --session-id abc\n';
      },
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.evidence.bootId).toBe(BOOT);
      expect(result.evidence.pidNamespace).toBe('darwin-root');
    }
  });
});

describe('workstation/run-proof CLI qualification (Claude V11, Muse V12, generic)', () => {
  it('accepts exact Claude and Muse session pins and rejects banned overrides', () => {
    expect(CLAUDE_QUALIFICATION_MANIFEST.qualified).toBe(true);
    expect(MUSE_QUALIFICATION_MANIFEST.qualified).toBe(true);
    expect(extractPinnedSessionId('claude', ['--session-id', SESSION_UUID])).toBe(SESSION_UUID);
    expect(extractPinnedSessionId('claude', ['--session-id', SESSION_UUID, '--resume'])).toBeUndefined();
    expect(extractPinnedSessionId('claude', ['--session-id', SESSION_UUID, '--', '--resume'])).toBe(SESSION_UUID);
    expect(extractPinnedSessionId('muse', ['resume', SESSION_UUID])).toBe(SESSION_UUID);
    expect(extractPinnedSessionId('muse', ['resume', SESSION_UUID, '--last'])).toBeUndefined();
  });

  it('requires re-consent on drift or unqualified CLI events', () => {
    expect(
      verifyLiveSessionDrift({
        cliId: 'claude',
        consentedSessionId: SESSION_UUID,
        consentedThreadId: 't1',
        observedSessionId: SESSION_UUID,
        observedThreadId: 't1',
        event: 'resume',
      }),
    ).toEqual({ ok: true, action: 'continue' });

    expect(
      verifyLiveSessionDrift({
        cliId: 'claude',
        consentedSessionId: SESSION_UUID,
        consentedThreadId: 't1',
        observedSessionId: '99999999-9999-9999-9999-999999999999',
        observedThreadId: 't1',
        event: 'clear',
      }),
    ).toEqual({ ok: false, action: 'reconsent', reason: 'drift-clear' });

    expect(
      verifyLiveSessionDrift({
        cliId: 'gemini',
        consentedSessionId: SESSION_UUID,
        consentedThreadId: 't1',
        observedSessionId: SESSION_UUID,
        observedThreadId: 't1',
        event: 'resume',
      }),
    ).toEqual({ ok: false, action: 'reconsent', reason: 'unqualified-resume' });
  });
});
