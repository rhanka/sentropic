// SPDX-License-Identifier: Apache-2.0
import { fileURLToPath } from 'node:url';

type Host = {
  readonly command: string;
  readonly args?: readonly string[];
  readonly resume?: (id: string | true) => string[];
  readonly gatewayEnv?: true;
  readonly mcpRun?: true;
};

const continueWith = (flag: string, explicit: string) => (id: string | true) =>
  id === true ? [flag] : [explicit, id];

export const HOST_PROFILES = Object.freeze({
  shell: { command: '/bin/bash', args: [] },
  codex: { command: 'codex', args: [], mcpRun: true, resume: (id: string | true) => ['resume', id === true ? '--last' : id] },
  opencode: { command: 'opencode', args: [] },
  claude: { command: 'claude', args: [], mcpRun: true, gatewayEnv: true, resume: continueWith('--continue', '--resume') },
  agy: { command: 'agy', args: [], mcpRun: true, resume: continueWith('--continue', '--resume') },
  gemini: { command: 'gemini', args: [] },
  mistral: { command: 'mistral', args: [] },
  vibe: { command: 'vibe', args: [], mcpRun: true, resume: continueWith('-c', '--resume') },
  muse: { command: 'muse', args: [], mcpRun: true },
  stp: { command: process.execPath, args: [fileURLToPath(new URL('../agent-terminal/cli.js', import.meta.url))],
    resume: continueWith('-c', '-r') },
} as const satisfies Record<string, Host>);

export type CliProfile = keyof typeof HOST_PROFILES;
export type ProfileConfig = { readonly profile: CliProfile; readonly command: string; readonly args: readonly string[] };
export type H2aRunProfile = { [K in CliProfile]: (typeof HOST_PROFILES)[K] extends { mcpRun: true } ? K : never }[CliProfile];

export const CLI_PROFILES: readonly CliProfile[] = Object.freeze(Object.keys(HOST_PROFILES) as CliProfile[]);
export const H2A_RUN_PROFILES = Object.freeze(['claude', 'codex', 'agy', 'muse', 'vibe'] as const satisfies readonly H2aRunProfile[]);

const aliases: Readonly<Record<string, CliProfile>> = {
  'claude-code': 'claude',
  antigravity: 'agy',
  'gemini-cli': 'gemini',
  mistralcli: 'mistral',
  'mistral-vibe': 'vibe',
  mistralvibe: 'vibe',
  'muse-code': 'muse',
};

export function isCliProfile(value: string): value is CliProfile {
  return Object.hasOwn(HOST_PROFILES, value);
}

export function coerceCliProfileName(value: string): CliProfile | undefined {
  if (isCliProfile(value)) return value;
  return Object.hasOwn(aliases, value) ? aliases[value] : undefined;
}

export function resolveProfile(name: string): ProfileConfig {
  if (!isCliProfile(name)) throw new Error(`Unknown profile "${name}". Known: ${CLI_PROFILES.join(', ')}`);
  const host: Host = HOST_PROFILES[name];
  return { profile: name, command: host.command, args: [...host.args ?? []] };
}

export function resumeArgsFor(config: ProfileConfig, sessionId: string | true): string[] {
  const host: Host = HOST_PROFILES[config.profile];
  return host.resume?.(sessionId) ?? [];
}

export function withResume(config: ProfileConfig, sessionId?: string | true): ProfileConfig {
  if (sessionId === undefined) return config;
  const args = resumeArgsFor(config, sessionId);
  if (args.length === 0) return config;
  return { ...config, args: config.profile === 'codex' ? [...args, ...config.args] : [...config.args, ...args] };
}

export function profileUsesLlmMeshGateway(profile: string): boolean {
  const name = coerceCliProfileName(profile);
  return name !== undefined && (HOST_PROFILES[name] as Host).gatewayEnv === true;
}

export function gatewayModeForProfile<T extends 'auto' | 'gateway' | 'direct'>(
  profile: string, requested: T,
): T | 'direct' {
  return profileUsesLlmMeshGateway(profile) ? requested : 'direct';
}
