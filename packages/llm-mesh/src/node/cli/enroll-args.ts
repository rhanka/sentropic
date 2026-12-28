// @sentropic/llm-mesh/node/cli/enroll-args.ts
//
// Shared argument parsing, exit codes, and keyring opening for the
// llm-mesh-enroll CLI. Secrets never enter error messages: only the env
// var NAME is quoted, never its value.

import { stderr, stdout, type ProcessReadStream } from 'node:process';
import { CloudCodeEnrollmentProvider } from '../../enrollment/cloud-code.js';
import { CodexEnrollmentProvider } from '../../enrollment/codex.js';
import type { EnrollmentProvider } from '../../enrollment/contracts.js';
import { MuseCodeEnrollmentProvider } from '../../enrollment/muse-code.js';
import {
  deriveKeyringMasterKey,
  EncryptedFileKeyring,
} from '../keyring/encrypted-file-keyring.js';
import { LocalAccountTransportService } from '../../service/local-account-transport-service.js';

export const EXIT_CODES = {
  ok: 0,
  usage: 2,
  enrollmentFailed: 3,
  accountNotFound: 4,
  keyringKey: 5,
  probeFailed: 6,
  billingNotConfigured: 7,
} as const;

export interface CliWriters {
  out: (line: string) => void;
  err: (line: string) => void;
}

export interface EnrollCliDeps {
  fetchFn?: typeof fetch;
  writers?: CliWriters;
  env?: Record<string, string | undefined>;
  stdin?: ProcessReadStream;
  secretToolPath?: string;
  secretToolTimeoutMs?: number;
  oauthPasteTimeoutMs?: number;
  hostname?: string;
  readAgyToken?: () => Promise<string>;
}

export interface ParsedArgs {
  command: 'enroll' | 'probe' | 'list' | 'help';
  provider: string;
  keyringDir?: string;
  keyringKeyEnv?: string;
  ownerScope?: string;
  workspaceId?: string;
  acceptWorkspaceBilling?: boolean;
  label?: string;
  account?: string;
  model?: string;
  effort?: string;
  maxAttempts?: number;
  fromAgy?: boolean;
  credentialStdin?: boolean;
  oauthPaste?: boolean;
  createAccount?: boolean;
  missingValueFlags?: readonly string[];
}

const VALUE_FLAGS = [
  'provider',
  'keyring-dir',
  'keyring-key-env',
  'owner-scope',
  'workspace-id',
  'label',
  'account',
  'model',
  'effort',
  'max-attempts',
] as const;

const BOOLEAN_FLAGS = new Set([
  'from-agy',
  'accept-workspace-billing',
  'credential-stdin',
  'oauth-paste',
  'create-account',
  'help',
]);

const KNOWN_FLAGS = new Set<string>([...VALUE_FLAGS, ...BOOLEAN_FLAGS]);

const flagValue = (argv: string[], name: string): string | undefined => {
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === `--${name}`) {
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) return undefined;
      return next.trim().length > 0 ? next : undefined;
    }
    if (arg.startsWith(`--${name}=`)) {
      const value = arg.slice(name.length + 3);
      return value.trim().length > 0 ? value : undefined;
    }
  }
  return undefined;
};

const hasFlag = (argv: string[], name: string): boolean =>
  argv.includes(`--${name}`) || argv.some((arg) => arg.startsWith(`--${name}=`));

const rejectUnknownFlags = (argv: string[]): void => {
  for (const arg of argv) {
    if (!arg.startsWith('--')) continue;
    const eq = arg.indexOf('=');
    const name = eq === -1 ? arg.slice(2) : arg.slice(2, eq);
    if (!KNOWN_FLAGS.has(name)) throw new Error(`unknown flag '--${name}'`);
    if (eq !== -1 && BOOLEAN_FLAGS.has(name)) throw new Error(`flag '--${name}' does not take a value`);
  }
};

export const parseArgs = (argv: string[]): ParsedArgs => {
  const [command, ...rest] = argv;
  if (!command || command === 'help' || argv.includes('--help')) {
    return { command: 'help', provider: 'muse-code' };
  }
  if (command !== 'enroll' && command !== 'probe' && command !== 'list') {
    throw new Error(`unknown command '${command}'; expected 'enroll', 'probe', or 'list'`);
  }
  rejectUnknownFlags(rest);
  const missingValueFlags = VALUE_FLAGS.filter((name) => hasFlag(rest, name) && flagValue(rest, name) === undefined);
  const maxAttemptsRaw = flagValue(rest, 'max-attempts');
  const provider = flagValue(rest, 'provider') ?? 'muse-code';
  if (provider !== 'claude-console' && (hasFlag(rest, 'workspace-id') || hasFlag(rest, 'accept-workspace-billing'))) {
    throw new Error('workspace billing options require --provider claude-console');
  }
  if (provider === 'claude-console') {
    const allowed = new Set(['provider', 'keyring-dir', 'keyring-key-env', 'owner-scope', 'workspace-id']);
    if (command !== 'list') allowed.add('accept-workspace-billing');
    if (command === 'probe') { allowed.add('account'); allowed.add('model'); allowed.add('effort'); }
    for (let i = 0; i < rest.length; i++) {
      const arg = rest[i];
      const name = arg.slice(2).split('=')[0];
      if (!arg.startsWith('--') || !allowed.delete(name)) {
        throw new Error('invalid or repeated Claude Console option');
      }
      if (!BOOLEAN_FLAGS.has(name) && !arg.includes('=')) i++;
    }
  }
  const defaultModel = provider === 'cloud-code' ? 'gemini-4-hydrogen'
    : provider === 'claude-console' ? 'claude-sonnet-5' : 'muse-wonder-1.0';
  return {
    command,
    provider,
    keyringDir: flagValue(rest, 'keyring-dir'),
    keyringKeyEnv: flagValue(rest, 'keyring-key-env'),
    ownerScope: flagValue(rest, 'owner-scope'),
    ...(provider === 'claude-console' ? {
      workspaceId: flagValue(rest, 'workspace-id'),
      acceptWorkspaceBilling: hasFlag(rest, 'accept-workspace-billing'),
    } : {}),
    label: flagValue(rest, 'label'),
    account: flagValue(rest, 'account'),
    model: flagValue(rest, 'model') ?? defaultModel,
    effort: flagValue(rest, 'effort') ?? 'low',
    ...(hasFlag(rest, 'from-agy') ? { fromAgy: true } : {}),
    ...(hasFlag(rest, 'credential-stdin') ? { credentialStdin: true } : {}),
    ...(hasFlag(rest, 'oauth-paste') ? { oauthPaste: true } : {}),
    ...(hasFlag(rest, 'create-account') ? { createAccount: true } : {}),
    ...(missingValueFlags.length ? { missingValueFlags } : {}),
    ...(maxAttemptsRaw !== undefined ? { maxAttempts: Number(maxAttemptsRaw) } : {}),
  };
};

export const usageText = (): string =>
  [
    'llm-mesh-enroll enroll --provider muse-code --keyring-dir <dir>',
    '  --owner-scope <ref> [--label <label>] --keyring-key-env <NAME>',
    '  [--max-attempts <n>]',
    'llm-mesh-enroll enroll --provider cloud-code (--from-agy | --credential-stdin | --oauth-paste)',
    '  --keyring-dir <dir> (--account <id> | --create-account --owner-scope <ref>)',
    '  [--owner-scope <ref>] [--label <label>] [--keyring-key-env <NAME>]',
    'llm-mesh-enroll enroll --provider claude-console --workspace-id <wrkspc_...>',
    '  --owner-scope <ref> --keyring-dir <dir> --keyring-key-env <NAME> --accept-workspace-billing',
    '  Browser login via ant. Console API usage is billed separately from Claude.ai subscriptions.',
    'llm-mesh-enroll list --provider claude-console --owner-scope <ref> [--workspace-id <id>]',
    '  --keyring-dir <dir> --keyring-key-env <NAME>',
    'llm-mesh-enroll list --keyring-dir <dir> [--keyring-key-env <NAME>]',
    'llm-mesh-enroll probe --provider muse-code --keyring-dir <dir>',
    '  --account <id> --model muse-wonder-1.0 --effort low --keyring-key-env <NAME>',
    'llm-mesh-enroll probe --provider cloud-code --keyring-dir <dir>',
    '  --account <id> [--model gemini-4-hydrogen] [--effort low] [--keyring-key-env <NAME>]',
    'llm-mesh-enroll probe --provider claude-console --workspace-id <wrkspc_...>',
    '  --owner-scope <ref> --keyring-dir <dir> --keyring-key-env <NAME> --accept-workspace-billing',
    '  --account <id> [--model claude-sonnet-5] [--effort low]',
  ].join('\n');

export const defaultWriters = (): CliWriters => ({
  out: (line) => stdout.write(`${line}\n`),
  err: (line) => stderr.write(`${line}\n`),
});

export const fail = (writers: CliWriters, code: number, message: string): number => {
  writers.err(JSON.stringify({ status: 'error', code, message }));
  return code;
};

export const resolveMasterKey = (
  keyringKeyEnv: string | undefined,
  env: Record<string, string | undefined>,
): { key?: Buffer; error?: string } => {
  if (!keyringKeyEnv) return { error: 'missing --keyring-key-env <NAME>' };
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(keyringKeyEnv)) {
    return { error: `invalid --keyring-key-env name '${keyringKeyEnv}'` };
  }
  const raw = env[keyringKeyEnv];
  if (typeof raw !== 'string' || raw.length === 0) {
    return { error: `keyring key env var '${keyringKeyEnv}' is missing or empty` };
  }
  try {
    return { key: deriveKeyringMasterKey(raw) };
  } catch {
    return { error: `keyring key env var '${keyringKeyEnv}' must hold 32 bytes as 64 hex chars or 44/43-char base64` };
  }
};

export const openKeyringForCli = (
  provider: string,
  keyringDir: string,
  keyringKeyEnv: string | undefined,
  env: Record<string, string | undefined>,
): { keyring?: EncryptedFileKeyring; error?: string } => {
  if (keyringKeyEnv !== undefined) {
    const resolved = resolveMasterKey(keyringKeyEnv, env);
    if (!resolved.key) return { error: resolved.error ?? 'key error' };
    return { keyring: new EncryptedFileKeyring(keyringDir, resolved.key) };
  }
  if (provider === 'cloud-code') {
    return { keyring: new EncryptedFileKeyring(keyringDir) };
  }
  return { error: 'missing --keyring-key-env <NAME>' };
};

const buildProviders = (fetchFn: typeof fetch): Map<string, EnrollmentProvider> =>
  new Map<string, EnrollmentProvider>([
    ['cloud-code', new CloudCodeEnrollmentProvider({ fetchFn })],
    ['muse-code', new MuseCodeEnrollmentProvider({ fetchFn })],
    ['codex', new CodexEnrollmentProvider({ fetchFn })],
  ]);

export const openService = (
  keyringDir: string,
  masterKey: Buffer,
  fetchFn: typeof fetch,
): LocalAccountTransportService =>
  new LocalAccountTransportService(
    new EncryptedFileKeyring(keyringDir, masterKey),
    buildProviders(fetchFn),
    { resolveConfig: async () => ({}) },
  );
