import { createCipheriv, createDecipheriv, createHash, createSecretKey, randomBytes, timingSafeEqual } from 'node:crypto';
import { createRemoteJWKSet, jwtVerify, type JWTPayload } from 'jose';
import { normalizeEmail } from '../../core/src/email.ts';
import {
  ARTIFACT_READ_SCOPE, ARTIFACT_WRITE_SCOPE, LOGOUT_DONE_PATH, OAUTH_CALLBACK_PATH,
  type ArtifactActor, type OidcSessionPort, type SiteSession,
} from '../ports.ts';

const CLIENT_ID = 'pages';
const PREAUTH_COOKIE = '__Host-pages_preauth';
const RETURN_COOKIE = '__Host-pages_return';
const SESSION_COOKIE = '__Host-pages_session';
const PREAUTH_SECONDS = 600;
// The return cookie holds only the SHA-256 of each state and a checked local
// path, never a nonce or verifier, so it may outlive the 10-minute preauth.
const RETURN_SECONDS = 2 * 60 * 60;
const RETURN_ENTRIES = 3;
const RETURN_MAX_LENGTH = 512;
const SESSION_SECONDS = 168 * 60 * 60;
const IV_LENGTH = 12;
const TAG_LENGTH = 16;

type Preauth = {
  state: string;
  nonce: string;
  code_verifier: string;
  return_to: string;
  exp: number;
};

type ReturnEntry = { state: string; return_to: string; exp: number };
type ReturnCookie = { pages: ReturnEntry[]; exp: number };

type SessionAudience = 'v1' | 'v1-readonly';

type OidcOptions = {
  siteOrigin: string;
  issuer?: string;
  sessionEncryptionKey: Uint8Array;
  /** During rotation, open cookies sealed by the previous key until they expire. */
  previousSessionEncryptionKey?: Uint8Array;
  adminEmails?: string;
  recordSignIn?: (session: SiteSession) => Promise<void>;
  sessionAudience?: SessionAudience;
  revokeSession?: (id: string) => Promise<void>;
  sessions?: {
    issue(id: string, session: SiteSession): Promise<void>;
    active(id: string, session: SiteSession): Promise<boolean>;
  };
  now?: () => number;
};

const sessionId = (sealed: string) => createHash('sha256').update(sealed).digest('hex');

/** The site router can translate this error from session() into a 400 response. */
export class DuplicateCookieError extends Error {
  readonly status = 400;
  readonly code = 'duplicate_cookie';

  constructor() {
    super('duplicate_cookie');
  }
}

/** Null when a cookie of Pages is given twice. The cookies of other sites of the domain do not matter here. */
function readCookies(request: Request) {
  const cookies = new Map<string, string>();
  for (const pair of (request.headers.get('cookie') ?? '').split(';')) {
    const equals = pair.indexOf('=');
    if (equals < 0) continue;
    const name = pair.slice(0, equals).trim();
    if (name !== PREAUTH_COOKIE && name !== RETURN_COOKIE && name !== SESSION_COOKIE) continue;
    if (cookies.has(name)) return null;
    cookies.set(name, pair.slice(equals + 1).trim());
  }
  return cookies;
}

function cookie(name: string, value = '', maxAge = 0) {
  return `${name}=${value}; Secure; HttpOnly; Path=/; SameSite=Lax; Max-Age=${maxAge}`;
}

function reject(headers: Headers, status: number, code: string) {
  return Response.json({ code }, { status, headers });
}

function redirect(headers: Headers, location: string) {
  headers.set('Location', location);
  return new Response(null, { status: 302, headers });
}

function authRoute(
  method: 'GET' | 'POST',
  handle: (request: Request, cookies: Map<string, string>, headers: Headers) => Response | Promise<Response>,
  clearCookie?: string,
) {
  return async (request: Request) => {
    const headers = new Headers({ 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' });
    if (request.method !== method) {
      headers.set('Allow', method);
      return reject(headers, 405, 'method_not_allowed');
    }
    if (clearCookie) headers.append('Set-Cookie', cookie(clearCookie));
    const cookies = readCookies(request);
    if (!cookies) return reject(headers, 400, 'duplicate_cookie');
    return handle(request, cookies, headers);
  };
}

function isRelativePath(path: string) {
  return path.startsWith('/') && !path.startsWith('//') && !/[\\\u0000-\u001f\u007f-\u009f]/u.test(path);
}

function safeReturnTo(value: string | null, origin: string) {
  if (!value || value.length > RETURN_MAX_LENGTH || !isRelativePath(value)) return '/';
  try {
    const target = new URL(value, origin);
    // Dot segment normalization can turn a same-origin pathname into a network-path reference.
    if (target.origin === origin && isRelativePath(target.pathname) && isRelativePath(decodeURIComponent(target.pathname))) {
      const candidate = target.pathname + target.search + target.hash;
      return candidate.length > RETURN_MAX_LENGTH ? '/' : candidate;
    }
  } catch {
    return '/';
  }
  return '/';
}

function oidcUrl(value: unknown) {
  if (typeof value !== 'string') throw new Error('Missing OIDC endpoint');
  const url = new URL(value);
  const loopback = url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if ((!loopback && url.protocol !== 'https:') || url.username || url.password || url.hash) {
    throw new Error('Invalid OIDC URL');
  }
  return url;
}

export function validateIssuer(issuer: string) {
  try {
    const url = oidcUrl(issuer);
    if (!url.search) return url;
  } catch {
    // URL errors include the input.
  }
  throw new Error('OIDC_ISSUER');
}

export function createOidcSession(options: OidcOptions): OidcSessionPort & {
  artifactsActor(request: Request): Promise<ArtifactActor | null>;
} {
  const site = new URL(options.siteOrigin);
  if (site.protocol !== 'https:' || site.href !== `${site.origin}/`) throw new Error('Expected an HTTPS site origin');
  const siteOrigin = site.origin;
  const issuer = (options.issuer ?? 'https://auth.sent-tech.ca').replace(/\/$/, '');
  const issuerUrl = validateIssuer(issuer);
  if (options.sessionEncryptionKey.byteLength !== 32) throw new Error('SESSION_ENCRYPTION_KEY must be 32 bytes');
  const key = createSecretKey(options.sessionEncryptionKey);
  const decryptionKeys = [key];
  if (options.previousSessionEncryptionKey) {
    if (options.previousSessionEncryptionKey.byteLength !== 32) {
      throw new Error('Previous session encryption key must be 32 bytes');
    }
    decryptionKeys.push(createSecretKey(options.previousSessionEncryptionKey));
  }
  const adminEmails = new Set((options.adminEmails ?? '').split(',').map(normalizeEmail).filter((email) => email !== undefined));
  const now = options.now ?? Date.now;
  const nowSeconds = () => Math.floor(now() / 1000);
  const stateDigest = (state: string) => createHash('sha256').update(state).digest('base64url');
  function liveEntries(stored: ReturnCookie | null) {
    return (Array.isArray(stored?.pages) ? stored.pages : []).filter((entry) =>
      entry && typeof entry.state === 'string' && typeof entry.return_to === 'string' &&
      Number.isSafeInteger(entry.exp) && entry.exp > nowSeconds());
  }
  const callbackUri = siteOrigin + OAUTH_CALLBACK_PATH;
  const logoutDoneUri = siteOrigin + LOGOUT_DONE_PATH;

  function aad(name: string, audience = options.sessionAudience) {
    return Buffer.from(`${name}:${siteOrigin}${name === SESSION_COOKIE && audience ? ':' + audience : ''}`);
  }

  function seal(name: string, data: Preauth | SiteSession | ReturnCookie) {
    const iv = randomBytes(IV_LENGTH);
    const cipher = createCipheriv('aes-256-gcm', key, iv, { authTagLength: TAG_LENGTH });
    cipher.setAAD(aad(name));
    const ciphertext = Buffer.concat([cipher.update(JSON.stringify(data), 'utf8'), cipher.final()]);
    return Buffer.concat([iv, ciphertext, cipher.getAuthTag()]).toString('base64url');
  }

  function open<T extends { exp: number }>(name: string, value: string | undefined, audience = options.sessionAudience): T | null {
    if (!value) return null;
    const bytes = Buffer.from(value, 'base64url');
    if (bytes.length <= IV_LENGTH + TAG_LENGTH || bytes.toString('base64url') !== value) return null;
    for (const decryptionKey of decryptionKeys) {
      try {
        const decipher = createDecipheriv('aes-256-gcm', decryptionKey, bytes.subarray(0, IV_LENGTH), { authTagLength: TAG_LENGTH });
        decipher.setAAD(aad(name, audience));
        decipher.setAuthTag(bytes.subarray(-TAG_LENGTH));
        const plaintext = Buffer.concat([decipher.update(bytes.subarray(IV_LENGTH, -TAG_LENGTH)), decipher.final()]);
        const data: T = JSON.parse(plaintext.toString('utf8'));
        return Number.isSafeInteger(data?.exp) && data.exp > nowSeconds() ? data : null;
      } catch {
        continue;
      }
    }
    return null;
  }

  function endpoint(value: unknown) {
    const url = oidcUrl(value);
    if (url.protocol !== 'https:' && url.origin !== issuerUrl.origin) throw new Error('Invalid OIDC endpoint');
    return url;
  }

  async function discover() {
    const response = await fetch(`${issuer}/.well-known/openid-configuration`, {
      redirect: 'error', signal: AbortSignal.timeout(8000),
    });
    if (!response.ok) throw new Error('OIDC discovery failed');
    const metadata = await response.json();
    if (metadata.issuer !== issuer) throw new Error('OIDC discovery issuer mismatch');
    return {
      authorize: endpoint(metadata.authorization_endpoint),
      token: endpoint(metadata.token_endpoint),
      jwks: createRemoteJWKSet(endpoint(metadata.jwks_uri)),
      endSession: endpoint(metadata.end_session_endpoint),
      claims: new Set<unknown>(Array.isArray(metadata.claims_supported) ? metadata.claims_supported : []),
    };
  }

  let discovery: ReturnType<typeof discover> | undefined;
  function provider() {
    return discovery ??= discover().catch((error: unknown) => {
      discovery = undefined;
      throw error;
    });
  }

  function approved(payload: JWTPayload, claims?: Set<unknown>) {
    return (!(claims?.has('approved') || 'approved' in payload) || payload.approved === true) &&
      (!(claims?.has('account_status') || 'account_status' in payload) ||
        payload.account_status === 'approved' || payload.account_status === 'active');
  }

  function identity(payload: JWTPayload & { sub: string }, exp: number): SiteSession {
    return {
      iss: issuer, sub: payload.sub, exp,
      email: typeof payload.email === 'string' ? payload.email : '',
      emailVerified: payload.email_verified === true,
      name: typeof payload.name === 'string' ? payload.name : '',
    };
  }

  function actor(session: SiteSession) {
    const email = normalizeEmail(session.email);
    return { ...session, admin: session.emailVerified && email !== undefined && adminEmails.has(email) };
  }

  async function session(request: Request) {
    const cookies = readCookies(request);
    if (!cookies) throw new DuplicateCookieError();
    const sealed = cookies.get(SESSION_COOKIE);
    const current = open<SiteSession>(SESSION_COOKIE, sealed);
    if (!sealed || current?.iss !== issuer) return null;
    const principal = actor(current);
    if (!options.sessions) return principal;
    const id = sessionId(sealed);
    return await options.sessions.active(id, current) ? { ...principal, sessionId: id } : null;
  }

  async function exchange(code: string, pending: Preauth): Promise<SiteSession | null> {
    const { token, jwks, claims } = await provider();
    const response = await fetch(token, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      body: new URLSearchParams({
        grant_type: 'authorization_code', code, redirect_uri: callbackUri,
        code_verifier: pending.code_verifier, client_id: CLIENT_ID,
      }),
      redirect: 'error',
      signal: AbortSignal.timeout(8000),
    });
    if (!response.ok) throw new Error('OIDC token exchange failed');
    const { id_token: idToken } = await response.json();
    if (typeof idToken !== 'string') throw new Error('Missing ID token');
    const { payload } = await jwtVerify(idToken, jwks, {
      algorithms: ['EdDSA'], issuer, audience: CLIENT_ID, requiredClaims: ['exp', 'sub', 'nonce'], currentDate: new Date(now()),
    });
    if (payload.nonce !== pending.nonce || typeof payload.sub !== 'string' || !payload.sub) {
      throw new Error('Invalid ID token identity');
    }
    return approved(payload, claims) ? identity({ ...payload, sub: payload.sub }, nowSeconds() + SESSION_SECONDS) : null;
  }

  return {
    login: authRoute('GET', async (request, cookies, headers) => {
      let url: URL;
      try {
        url = new URL((await provider()).authorize);
      } catch {
        return reject(headers, 502, 'oidc_unavailable');
      }
      const pending: Preauth = {
        state: randomBytes(32).toString('base64url'),
        nonce: randomBytes(32).toString('base64url'),
        code_verifier: randomBytes(48).toString('base64url'),
        return_to: safeReturnTo(new URL(request.url).searchParams.get('return_to'), siteOrigin),
        exp: nowSeconds() + PREAUTH_SECONDS,
      };
      for (const [name, value] of Object.entries({
        response_type: 'code', client_id: CLIENT_ID, redirect_uri: callbackUri, scope: 'openid profile email',
        state: pending.state, nonce: pending.nonce,
        code_challenge: createHash('sha256').update(pending.code_verifier).digest('base64url'),
        code_challenge_method: 'S256',
      })) url.searchParams.set(name, value);
      if (new URL(request.url).searchParams.get('prompt') === 'select_account') url.searchParams.set('prompt', 'select_account');
      else url.searchParams.delete('prompt');
      headers.append('Set-Cookie', cookie(PREAUTH_COOKIE, seal(PREAUTH_COOKIE, pending), PREAUTH_SECONDS));
      const entry: ReturnEntry = {
        state: stateDigest(pending.state), return_to: pending.return_to, exp: nowSeconds() + RETURN_SECONDS,
      };
      const stored = open<ReturnCookie>(RETURN_COOKIE, cookies.get(RETURN_COOKIE));
      const pages = [...liveEntries(stored), entry].slice(-RETURN_ENTRIES);
      headers.append('Set-Cookie', cookie(RETURN_COOKIE,
        seal(RETURN_COOKIE, { pages, exp: nowSeconds() + RETURN_SECONDS }), RETURN_SECONDS));
      return redirect(headers, url.href);
    }),

    callback: authRoute('GET', async (request, cookies, headers) => {
      const pending = open<Preauth>(PREAUTH_COOKIE, cookies.get(PREAUTH_COOKIE));
      const query = new URL(request.url).searchParams;
      const state = Buffer.from(query.get('state') ?? '');
      const expectedState = Buffer.from(pending?.state ?? '');
      const responseIssuer = query.get('iss');
      if (query.getAll('iss').length > 1 || (responseIssuer !== null && responseIssuer !== issuer)) {
        return reject(headers, 400, 'invalid_callback');
      }
      if (!pending || query.getAll('state').length !== 1 || state.length !== expectedState.length ||
          !timingSafeEqual(state, expectedState)) {
        // Browser landing after a slow sign-up: go back to the page sealed for
        // this state at login and mint no session; a fresh login is required.
        // Other callers keep the 400, and the entry stays for the other tabs.
        const dest = request.headers.get('sec-fetch-dest');
        if (dest === null ? !request.headers.get('accept')?.includes('text/html') : dest !== 'document') {
          return reject(headers, 400, 'invalid_callback');
        }
        const stored = open<ReturnCookie>(RETURN_COOKIE, cookies.get(RETURN_COOKIE));
        const queryState = query.getAll('state').length === 1 ? query.get('state') ?? '' : '';
        const entry = queryState ? liveEntries(stored).find((candidate) => candidate.state === stateDigest(queryState)) : undefined;
        const target = query.has('error') ? '/' : entry ? safeReturnTo(entry.return_to, siteOrigin) : '/';
        return redirect(headers, target.split(/[?#]/, 1)[0] === OAUTH_CALLBACK_PATH ? '/' : target);
      }
      if (query.has('error')) return redirect(headers, '/');
      const code = query.get('code');
      if (!code || query.getAll('code').length !== 1) return reject(headers, 400, 'invalid_callback');
      let session: SiteSession | null;
      try {
        session = await exchange(code, pending);
      } catch {
        return reject(headers, 400, 'invalid_callback');
      }
      if (!session) return reject(headers, 403, 'account_not_approved');
      const sealed = seal(SESSION_COOKIE, session);
      try {
        await options.recordSignIn?.(session);
        await options.sessions?.issue(sessionId(sealed), session);
      } catch {
        return reject(headers, 503, 'storage_unavailable');
      }
      headers.append('Set-Cookie', cookie(SESSION_COOKIE, sealed, SESSION_SECONDS));
      return redirect(headers, pending.return_to);
    }, PREAUTH_COOKIE),

    logout: authRoute('POST', async (request, cookies, headers) => {
      if (request.headers.get('origin') !== siteOrigin || request.headers.get('sec-fetch-site') !== 'same-origin') {
        return reject(headers, 403, 'origin_forbidden');
      }
      const sealed = cookies.get(SESSION_COOKIE);
      if (sealed && (['v1', 'v1-readonly'] as const).some((audience) =>
        open<SiteSession>(SESSION_COOKIE, sealed, audience)?.iss === issuer)) {
        const revoke = options.revokeSession;
        if (!revoke) return reject(headers, 503, 'storage_unavailable');
        try {
          await revoke(sessionId(sealed));
        } catch {
          return reject(headers, 503, 'storage_unavailable');
        }
      }
      headers.append('Set-Cookie', cookie(SESSION_COOKIE));
      headers.append('Set-Cookie', cookie(RETURN_COOKIE));
      try {
        const url = new URL((await provider()).endSession);
        url.searchParams.set('client_id', CLIENT_ID);
        url.searchParams.set('post_logout_redirect_uri', logoutDoneUri);
        return Response.json({ url: url.href }, { headers });
      } catch {
        return reject(headers, 502, 'oidc_unavailable');
      }
    }),

    logoutDone: authRoute('GET', (_request, _cookies, headers) => redirect(headers, '/')),

    session,

    async artifactsActor(request) {
      const authorization = request.headers.get('authorization');
      if (authorization === null) {
        const current = await session(request);
        return current?.emailVerified ? { ...current, scopes: [ARTIFACT_READ_SCOPE, ARTIFACT_WRITE_SCOPE] } : null;
      }
      const token = /^Bearer ([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)$/i.exec(authorization)?.[1];
      if (!token) return null;
      try {
        const { jwks } = await provider();
        const { payload } = await jwtVerify(token, jwks, {
          algorithms: ['EdDSA'], issuer, audience: CLIENT_ID, requiredClaims: ['exp', 'sub', 'scope'],
          currentDate: new Date(now()),
        });
        if (!payload.sub || payload.exp === undefined || typeof payload.scope !== 'string' ||
            'nonce' in payload || !approved(payload)) return null;
        return { ...actor(identity({ ...payload, sub: payload.sub }, payload.exp)), scopes: payload.scope.split(/\s+/) };
      } catch {
        return null;
      }
    },
  };
}
