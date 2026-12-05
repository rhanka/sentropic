import { InvalidNhiArgumentError } from './errors.js';

export interface CommandResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

export interface CommandRunnerPort {
  run(command: 'h2a', args: readonly string[]): Promise<CommandResult>;
}

export interface NhiLifecyclePort {
  attest(input: { instance: string; privateKey: string; root?: string; role?: string; scope?: string }): Promise<CommandResult>;
  offboard(input: { instance: string; root?: string }): Promise<CommandResult>;
  exportBundle(input: {
    instance: string;
    trustDomain: string;
    root?: string;
  }): Promise<CommandResult>;
}

function withRoot(args: string[], root?: string): readonly string[] {
  return root ? [...args, '--root', root] : args;
}

function requireArgument(argument: 'instance' | 'role' | 'scope', value: string) {
  if (typeof value !== 'string' || !value.trim() || value.trimStart().startsWith('-')) {
    throw new InvalidNhiArgumentError(argument);
  }
}

/** Exact local mapping to the shipped h2a NHI lifecycle; h2a remains the authority. */
export function createH2aNhiLifecycle(runner: CommandRunnerPort): NhiLifecyclePort {
  return {
    async attest(input) {
      requireArgument('instance', input.instance);
      if (input.role !== undefined) requireArgument('role', input.role);
      if (input.scope !== undefined) requireArgument('scope', input.scope);
      return runner.run('h2a', withRoot([
        'nhi', 'attest', '--instance', input.instance, '--private-key', input.privateKey,
        ...(input.role !== undefined ? ['--role', input.role] : []),
        ...(input.scope !== undefined ? ['--scope', input.scope] : []),
      ], input.root));
    },
    async offboard(input) {
      requireArgument('instance', input.instance);
      return runner.run('h2a', withRoot([
        'nhi', 'offboard', '--instance', input.instance,
      ], input.root));
    },
    async exportBundle(input) {
      requireArgument('instance', input.instance);
      return runner.run('h2a', withRoot([
        'nhi', 'export', '--instance', input.instance, '--trust-domain', input.trustDomain,
      ], input.root));
    },
  };
}

/** h2a `H2A_NHI_EXPORT_KEY_USE`: the key signs h2a envelopes, it is not an SVID. */
export const H2A_NHI_EXPORT_KEY_USE = 'h2a-envelope-signing';

/** One key of an `h2a nhi export` trust bundle (h2a `H2ANhiTrustBundleKey`). */
export interface H2ANhiTrustBundleKeyV1 {
  readonly kid: string;
  readonly kty: 'OKP';
  readonly h2a_public_key_pem: string;
  readonly h2a_use: typeof H2A_NHI_EXPORT_KEY_USE;
}

/** The SPIFFE-bundle-shaped export of one h2a instance, net of revoked keys (h2a `H2ANhiTrustBundle`). */
export interface H2ANhiTrustBundleV1 {
  readonly spiffe_id: string;
  readonly trust_domain: string;
  readonly keys: readonly H2ANhiTrustBundleKeyV1[];
  readonly spiffe_sequence?: number;
  readonly spiffe_refresh_hint?: number;
}

export class InvalidNhiTrustBundleError extends Error {
  readonly code = 'invalid_nhi_trust_bundle';

  constructor(reason: string) {
    super(`NHI trust bundle refused: ${reason}`);
    this.name = 'InvalidNhiTrustBundleError';
  }
}

const TRUST_DOMAIN = /^[a-z0-9._-]+$/;
const SPIFFE_PATH = /^[a-zA-Z0-9._-]+$/;

/** h2a `nhiSpiffeId`: `spiffe://<trust-domain>/<instance>` with `:` -> `.` and `~` -> `--`. */
export function h2aNhiSpiffeId(trustDomain: string, instance: string): string {
  const path = instance.split(':').join('.').split('~').join('--');
  if (!TRUST_DOMAIN.test(trustDomain)) throw new InvalidNhiTrustBundleError('invalid trust domain');
  if (!SPIFFE_PATH.test(path)) throw new InvalidNhiTrustBundleError('instance does not map to a SPIFFE path segment');
  return `spiffe://${trustDomain}/${path}`;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const isBundleKey = (value: unknown): value is H2ANhiTrustBundleKeyV1 =>
  isRecord(value) && typeof value.kid === 'string' && value.kid.length > 0 && value.kty === 'OKP' &&
  typeof value.h2a_public_key_pem === 'string' && value.h2a_public_key_pem.startsWith('-----BEGIN PUBLIC KEY-----') &&
  value.h2a_use === H2A_NHI_EXPORT_KEY_USE;

/** Validate one trust bundle, given as parsed JSON or as the stdout of `h2a nhi export`. */
export function parseH2aNhiTrustBundle(input: unknown): H2ANhiTrustBundleV1 {
  let value = input;
  if (typeof input === 'string') {
    try {
      value = JSON.parse(input);
    } catch {
      throw new InvalidNhiTrustBundleError('not JSON');
    }
  }
  if (!isRecord(value) || typeof value.trust_domain !== 'string' || !TRUST_DOMAIN.test(value.trust_domain)) {
    throw new InvalidNhiTrustBundleError('invalid trust domain');
  }
  if (typeof value.spiffe_id !== 'string' || !value.spiffe_id.startsWith(`spiffe://${value.trust_domain}/`) ||
    !SPIFFE_PATH.test(value.spiffe_id.slice(`spiffe://${value.trust_domain}/`.length))) {
    throw new InvalidNhiTrustBundleError('spiffe_id is not in its trust domain');
  }
  if (!Array.isArray(value.keys) || !value.keys.every(isBundleKey)) throw new InvalidNhiTrustBundleError('invalid keys');
  return value as unknown as H2ANhiTrustBundleV1;
}
