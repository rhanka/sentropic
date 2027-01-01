import { createHash, createPublicKey, timingSafeEqual, verify } from 'node:crypto';

export type RemoteClientProfileKind = 'production' | 'enterprise' | 'qualification';

export interface RemoteClientProfile {
  readonly version: 1;
  readonly profile: RemoteClientProfileKind;
  readonly clusterId: string;
  readonly meshId: string;
  readonly tenantId: string;
  readonly publicOrigin: string;
  readonly issuer: string;
  readonly trunkUrl: string;
  readonly subjectClaim: string;
  readonly oauthClientId: string;
  readonly audience: string;
  readonly scopes: readonly string[];
  readonly revision: number;
  readonly expiresAt: string;
}

export type RemoteProfileTrust =
  | { readonly kind: 'pinned'; readonly sha256: string }
  | { readonly kind: 'signed'; readonly publicKey: string; readonly signature: string };

export const REMOTE_PROFILE_MAX_BYTES = 16 * 1024;
export const PREPROD_PROFILE_MARKER = /(?:^|[._-])preprod(?:[._-]|$)/iu;

const PROFILE_KEYS = [
  'version', 'profile', 'clusterId', 'meshId', 'tenantId', 'publicOrigin', 'issuer',
  'trunkUrl', 'subjectClaim', 'oauthClientId', 'audience', 'scopes', 'revision', 'expiresAt',
] as const;

const IMMUTABLE_BINDING_KEYS = [
  'profile', 'clusterId', 'meshId', 'tenantId', 'publicOrigin',
  'issuer', 'trunkUrl', 'subjectClaim', 'oauthClientId', 'audience',
] as const;

const VALID_PROFILES = new Set<string>(['production', 'enterprise', 'qualification']);

export class RemoteProfileError extends Error {
  constructor(public readonly reason: string, message: string) {
    super(`Remote profile refused: ${message}.`);
    this.name = 'RemoteProfileError';
  }
}

const isId = (value: unknown): boolean =>
  typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(value);

export function parseBareHttpsUrl(value: unknown): URL | undefined {
  if (typeof value !== 'string' || !value.startsWith('https://') || /[\\?#\s]/u.test(value)) {
    return undefined;
  }
  try {
    const url = new URL(value);
    if (url.username || url.password) return undefined;
    return url.href === value || url.href === `${value}/` ? url : undefined;
  } catch {
    return undefined;
  }
}

function isTrustedBytes(data: Uint8Array, trust: RemoteProfileTrust): boolean {
  if (trust?.kind === 'pinned') {
    if (!/^[0-9a-f]{64}$/iu.test(trust.sha256)) return false;
    const expected = Buffer.from(trust.sha256, 'hex');
    const actual = createHash('sha256').update(data).digest();
    return expected.length === 32 && timingSafeEqual(actual, expected);
  }
  if (trust?.kind === 'signed') {
    try {
      const raw = Buffer.from(trust.publicKey, 'base64');
      if (raw.length !== 32) return false;
      const key = createPublicKey({
        key: { kty: 'OKP', crv: 'Ed25519', x: raw.toString('base64url') },
        format: 'jwk',
      });
      return verify(null, data, key, Buffer.from(trust.signature, 'base64'));
    } catch {
      return false;
    }
  }
  throw new RemoteProfileError('unsupported-trust', 'unsupported trust kind');
}

interface ProfileValidation {
  readonly now: number;
  readonly previous?: RemoteClientProfile;
  readonly expectedOrigin?: string;
}

function boundedProfileBytes(bytes: Uint8Array, now: number): Uint8Array {
  if (!(bytes instanceof Uint8Array)) throw new RemoteProfileError('bad-input', 'original bytes are required');
  if (bytes.byteLength > REMOTE_PROFILE_MAX_BYTES) {
    throw new RemoteProfileError('too-large', `profile exceeds ${REMOTE_PROFILE_MAX_BYTES} bytes`);
  }
  if (!Number.isFinite(now)) throw new RemoteProfileError('bad-clock', 'invalid clock');
  return new Uint8Array(bytes);
}

/** Verifies the exact bytes before parsing or comparing the profile. */
export function verifyRemoteProfile(bytes: Uint8Array, trust: RemoteProfileTrust, opts: ProfileValidation): RemoteClientProfile {
  const own = boundedProfileBytes(bytes, opts.now);
  if (!isTrustedBytes(own, trust)) {
    throw new RemoteProfileError('untrusted', 'bytes do not match pinned digest or trusted signature');
  }
  return parseProfile(own, opts);
}

/** For discovery bytes fetched directly from the selected HTTPS origin. */
export function parseDiscoveredRemoteProfile(
  bytes: Uint8Array, opts: ProfileValidation & { readonly expectedOrigin: string },
): RemoteClientProfile {
  return parseProfile(boundedProfileBytes(bytes, opts.now), opts);
}

function parseProfile(own: Uint8Array, opts: ProfileValidation): RemoteClientProfile {
  let data: Record<string, unknown>;
  try {
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(own);
    const parsed: unknown = JSON.parse(text);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('not object');
    }
    data = parsed as Record<string, unknown>;
  } catch {
    throw new RemoteProfileError('invalid-json', 'profile bytes are not valid UTF-8 JSON object');
  }
  if (Object.keys(data).length !== PROFILE_KEYS.length || !PROFILE_KEYS.every((k) => Object.hasOwn(data, k))) {
    throw new RemoteProfileError('unexpected-fields', 'profile must carry exact closed schema fields');
  }
  const origin = parseBareHttpsUrl(data.publicOrigin);
  const issuer = parseBareHttpsUrl(data.issuer);
  const expires = typeof data.expiresAt === 'string' ? Date.parse(data.expiresAt) : Number.NaN;
  if (
    data.version !== 1 || !VALID_PROFILES.has(String(data.profile)) ||
    !isId(data.clusterId) || !isId(data.meshId) || !isId(data.tenantId) ||
    typeof data.oauthClientId !== 'string' || !/^[\x21-\x7e]{1,256}$/u.test(data.oauthClientId) ||
    !Number.isSafeInteger(data.revision) || (data.revision as number) < 0 ||
    typeof data.subjectClaim !== 'string' || !/^[A-Za-z0-9_.:-]{1,64}$/u.test(data.subjectClaim) ||
    !origin || !issuer || !parseBareHttpsUrl(data.audience) ||
    !Array.isArray(data.scopes) || data.scopes.length === 0 ||
    !data.scopes.every((s) => typeof s === 'string' && /^[\x21\x23-\x5b\x5d-\x7e]{1,128}$/u.test(s)) ||
    !Number.isFinite(expires) || new Date(expires).toISOString() !== data.expiresAt
  ) {
    throw new RemoteProfileError('malformed-field', 'one or more profile fields are invalid');
  }
  if (origin.origin !== data.publicOrigin) {
    throw new RemoteProfileError('bad-origin', 'publicOrigin must be a bare HTTPS origin');
  }
  if (opts.expectedOrigin && origin.origin !== opts.expectedOrigin) {
    throw new RemoteProfileError('origin-mismatch', 'profile publicOrigin does not match fetch origin');
  }
  if (data.trunkUrl !== `wss://${origin.host}/trunk/v1`) {
    throw new RemoteProfileError('bad-trunk-url', 'trunkUrl drifts from publicOrigin');
  }
  if (
    [data.meshId as string, origin.hostname, issuer.hostname].some((v) => PREPROD_PROFILE_MARKER.test(v)) &&
    data.profile !== 'qualification'
  ) {
    throw new RemoteProfileError('preprod-profile', 'preprod marker requires qualification profile');
  }
  if (expires <= opts.now) {
    throw new RemoteProfileError('expired', 'profile has expired');
  }
  const profile = data as unknown as RemoteClientProfile;
  if (opts.previous) {
    if (IMMUTABLE_BINDING_KEYS.some((k) => profile[k] !== opts.previous![k])) {
      throw new RemoteProfileError('immutable-binding', 'binding fields differ from accepted profile');
    }
    const prev = opts.previous;
    const sameContent = PROFILE_KEYS.every((k) => JSON.stringify(profile[k]) === JSON.stringify(prev[k]));
    if (profile.revision < prev.revision || (profile.revision === prev.revision && !sameContent)) {
      throw new RemoteProfileError('revision-rollback', 'revision is older or mutates an existing revision');
    }
  }
  return profile;
}
