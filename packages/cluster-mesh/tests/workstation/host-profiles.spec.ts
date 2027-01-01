// SPDX-License-Identifier: Apache-2.0
import { expect, it } from 'vitest';
import {
  CLI_PROFILES, HOST_PROFILES, H2A_RUN_PROFILES, coerceCliProfileName, gatewayModeForProfile,
  isCliProfile, profileUsesLlmMeshGateway, resolveProfile, resumeArgsFor, withResume,
} from '../../src/workstation/host-profiles/index.js';
import { readArguments } from '../../src/workstation/agent-terminal/terminal/arguments.js';

it('starts the packaged stp entry with Node and accepts conductor on either side of resume', () => {
  expect(CLI_PROFILES).toContain('stp');
  const stp = resolveProfile('stp');
  expect(stp.command).toBe(process.execPath);
  expect(stp.args).toEqual([expect.stringMatching(/\/workstation\/agent-terminal\/cli\.js$/)]);
  const resume = withResume(stp, 'journal-id').args.slice(1);
  const continued = withResume(stp, true).args.slice(1);
  expect(resume).toEqual(['-r', 'journal-id']);
  expect(continued).toEqual(['-c']);
  for (const argv of [['--conductor', ...resume], [...resume, '--conductor'], ['-r', '--conductor', 'journal-id']]) {
    expect(readArguments(argv)).toEqual({ do: 'talk', session: { id: 'journal-id' }, conductor: true });
  }
  expect(readArguments([...continued, '--conductor'])).toEqual({ do: 'talk', session: 'last', conductor: true });
  expect(readArguments(['-r', '--conductor'])).toMatchObject({ do: 'wrong' });
  expect(readArguments(['--conductor', 'models'])).toMatchObject({ do: 'wrong' });
  expect(readArguments(['--conductor', '--conductor'])).toMatchObject({ do: 'wrong' });
  expect(readArguments(['-p', '--conductor'])).toEqual({ do: 'answer', text: '--conductor' });
  expect(gatewayModeForProfile('stp', 'gateway')).toBe('direct');
  expect(H2A_RUN_PROFILES).toEqual(['claude', 'codex', 'agy', 'muse', 'vibe']);
});

it('preserves h2a command, argument and resume fields for every shared profile', () => {
  expect(CLI_PROFILES).toEqual(['shell', 'codex', 'opencode', 'claude', 'agy', 'gemini', 'mistral', 'vibe', 'muse', 'stp']);
  const resume = {
    codex: [['resume', 'id'], ['resume', '--last']],
    claude: [['--resume', 'id'], ['--continue']],
    agy: [['--resume', 'id'], ['--continue']],
    vibe: [['--resume', 'id'], ['-c']],
  } as Record<string, string[][]>;
  for (const profile of CLI_PROFILES.filter((name) => name !== 'stp')) {
    const command = profile === 'shell' ? '/bin/bash' : profile;
    expect(HOST_PROFILES[profile]).toMatchObject({ command, args: [] });
    const config = resolveProfile(profile);
    expect(config).toEqual({ profile, command, args: [] });
    expect(isCliProfile(profile)).toBe(true);
    expect(resumeArgsFor(config, 'id')).toEqual(resume[profile]?.[0] ?? []);
    expect(resumeArgsFor(config, true)).toEqual(resume[profile]?.[1] ?? []);
    expect(profileUsesLlmMeshGateway(profile)).toBe(profile === 'claude');
  }
  expect(withResume({ ...resolveProfile('codex'), args: ['--quiet'] }, true).args).toEqual(['resume', '--last', '--quiet']);
  expect(withResume({ ...resolveProfile('claude'), args: ['--quiet'] }, 'id').args).toEqual(['--quiet', '--resume', 'id']);
});

it('uses the aliases and case rules from h2a plus muse-code', () => {
  for (const [alias, profile] of Object.entries({
    'claude-code': 'claude', antigravity: 'agy', 'gemini-cli': 'gemini', mistralcli: 'mistral',
    'mistral-vibe': 'vibe', mistralvibe: 'vibe', 'muse-code': 'muse',
  })) expect(coerceCliProfileName(alias)).toBe(profile);
  for (const invalid of ['Claude', 'STP', ' claude ', '__proto__', 'toString']) {
    expect(isCliProfile(invalid)).toBe(false);
    expect(coerceCliProfileName(invalid)).toBeUndefined();
    expect(() => resolveProfile(invalid)).toThrow(/Unknown profile/);
  }
  expect(profileUsesLlmMeshGateway('claude-code')).toBe(true);
  expect(profileUsesLlmMeshGateway('Claude')).toBe(false);
  expect(gatewayModeForProfile('claude-code', 'gateway')).toBe('gateway');
});
