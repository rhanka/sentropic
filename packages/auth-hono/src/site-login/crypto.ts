import { constantTimeEqual } from '../oauth/confidential-client.js';
import { base64urlEncode, sha256Base64url } from '../oauth/crypto-utils.js';

const IV_BYTES = 12;
const TAG_BYTES = 16;
const PREFIX = 'v1';

/**
 * The sealed-payload kinds. Every sealed cookie is bound to its kind through
 * the AES-GCM `additionalData`, so a cookie sealed for one kind can never be
 * opened as another (a pending-ceremony cookie is not a session cookie).
 */
export type SealedCookieType = 'session' | 'preauth' | 'stepup';

const aadFor = (typ: SealedCookieType) =>
  new TextEncoder().encode(`@sentropic/auth-hono/site-login:${typ}`);

export class SealedCookieError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SealedCookieError';
  }
}

const randomBytes = (length: number) => crypto.getRandomValues(new Uint8Array(length));

const toBase64url = (bytes: Uint8Array): string => base64urlEncode(bytes);

export const fromBase64url = (value: string) => {
  const normalized = value.replaceAll('-', '+').replaceAll('_', '/');
  const padded = normalized.padEnd(normalized.length + ((4 - (normalized.length % 4)) % 4), '=');
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes;
};

const importKey = (key: Uint8Array): Promise<CryptoKey> =>
  // Keep the existing key view and let Web Crypto validate its backing buffer.
  crypto.subtle.importKey('raw', key as BufferSource, { length: 256, name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);

/**
 * Browser cookie value of a `__Host-` cookie, sealed with AES-256-GCM. The
 * `typ` discriminator is bound as `additionalData`, so the ciphertext only
 * opens when the reader expects the same type.
 */
export const sealCookie = async (payload: unknown, key: Uint8Array, typ: SealedCookieType): Promise<string> => {
  const iv = randomBytes(IV_BYTES);
  const ciphertext = new Uint8Array(
    await crypto.subtle.encrypt(
      { additionalData: aadFor(typ), iv, name: 'AES-GCM', tagLength: TAG_BYTES * 8 },
      await importKey(key),
      new TextEncoder().encode(JSON.stringify(payload)),
    ),
  );
  return [PREFIX, toBase64url(iv), toBase64url(ciphertext)].join('.');
};

export interface OpenCookieOptions {
  readonly key: Uint8Array;
  readonly previousKey?: Uint8Array | undefined;
  /** The payload kind the caller expects; any other type fails to open. */
  readonly typ: SealedCookieType;
}

/**
 * Opens a sealed cookie of the expected `typ`, tolerating one key-rotation
 * window through `previousKey`. A cookie sealed for another type fails the
 * GCM authentication and is refused.
 */
export const openCookie = async <T>(value: string, options: OpenCookieOptions): Promise<T> => {
  const parts = value.split('.');
  if (parts.length !== 3 || parts[0] !== PREFIX) throw new SealedCookieError('Malformed sealed cookie.');
  const [, encodedIv, encodedPayload] = parts as [string, string, string];
  const iv = fromBase64url(encodedIv);
  const payload = fromBase64url(encodedPayload);
  if (iv.length !== IV_BYTES || payload.length < TAG_BYTES) {
    throw new SealedCookieError('Malformed sealed cookie.');
  }

  const aad = aadFor(options.typ);
  const keys = options.previousKey ? [options.key, options.previousKey] : [options.key];
  for (const key of keys) {
    try {
      const plaintext = await crypto.subtle.decrypt(
        { additionalData: aad, iv, name: 'AES-GCM', tagLength: TAG_BYTES * 8 },
        await importKey(key),
        payload,
      );
      return JSON.parse(new TextDecoder().decode(plaintext)) as T;
    } catch {
      // Try the rotation key before refusing.
    }
  }

  throw new SealedCookieError('Sealed cookie authentication failed.');
};

/** Stable, non-reversible site session identifier derived from a login `jti`. */
export const deriveSiteSessionId = async (jti: string): Promise<string> =>
  sha256Base64url(`site-session:${jti}`);

/** Constant-time string comparison for CSRF `state` values. */
export const timingSafeEqualStrings = (left: string, right: string): boolean => constantTimeEqual(left, right);

export class DuplicateCookieError extends Error {
  readonly cookieName: string;

  constructor(cookieName: string) {
    super(`Duplicate ${cookieName} cookie.`);
    this.cookieName = cookieName;
    this.name = 'DuplicateCookieError';
  }
}

/**
 * Parses a request `Cookie` header and returns the single value of `name`.
 * Duplicate occurrences of the requested cookie fail closed instead of
 * resolving to the first or last one (cookie-tossing resistance).
 */
export const readSingleCookie = (request: Request, name: string): string | null => {
  const header = request.headers.get('cookie');
  if (!header) return null;

  const matches: string[] = [];
  for (const part of header.split(';')) {
    const trimmed = part.trim();
    if (!trimmed.startsWith(`${name}=`)) continue;
    matches.push(trimmed.slice(name.length + 1));
  }

  if (matches.length > 1) throw new DuplicateCookieError(name);
  return matches[0] ?? null;
};

export const randomToken = (bytes = 32): string => base64urlEncode(randomBytes(bytes));

/** RFC 7636 S256 challenge for a PKCE verifier. */
export const pkceChallenge = (verifier: string): Promise<string> => sha256Base64url(verifier);

/** Opens a sealed cookie value, resolving `null` instead of throwing. */
export const tryOpenCookie = async <T>(value: string | null, options: OpenCookieOptions): Promise<T | null> => {
  if (!value) return null;
  try {
    return await openCookie<T>(value, options);
  } catch {
    return null;
  }
};

/** Builds the RFC 7617 Basic credential header value without relying on Node globals. */
export const basicAuthorization = (user: string, password: string): string =>
  `Basic ${btoa(`${user}:${password}`)}`;
