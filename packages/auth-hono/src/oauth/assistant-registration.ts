import { bodyLimit } from 'hono/body-limit';
import type { Context, Hono } from 'hono';
import { CompactSign, compactVerify } from 'jose';
import { oauthJsonError } from './http-utils.js';

export const DYNAMIC_CLIENT_PREFIX = 'dcr.';
const MAX_CLIENT_ID = 1500;
const encode = new TextEncoder();
const decode = new TextDecoder();
const codeGrant = 'authorization_code';
const refreshGrant = 'refresh_token';
const callbackMarker = '{callback-id}';
const callbackPlaceholder = 'A'.repeat(22);

export interface AssistantRegistration {
  client_name: string;
  redirect_uris: string[];
  grant_types: string[];
}

export const parseAssistantCallback = (value: unknown): URL | null => {
  if (typeof value !== 'string' || /[\p{White_Space}\p{Cc}\p{Cf}\\#*{}]/u.test(value)) return null;
  const authority = /^https?:\/\/([^/?#]+)/u.exec(value)?.[1];
  if (!authority || authority.includes('@')) return null;
  try {
    const url = new URL(value);
    if (url.protocol === 'https:' && !/^[\d.]+$|^\[/u.test(url.hostname)) return url;
    if (url.protocol === 'http:' && /^(?:localhost|127\.0\.0\.1)(?::\d+)?$/u.test(authority)) return url;
  } catch {
    return null;
  }
  return null;
};

const normalizeRegistration = (body: Record<string, unknown>): AssistantRegistration | null => {
  const callbacks = body.redirect_uris;
  if (!Array.isArray(callbacks) || callbacks.length < 1 || callbacks.length > 10) return null;
  const redirectUris = [...new Set(callbacks.filter((value): value is string =>
    parseAssistantCallback(value) !== null))].sort();
  if (!redirectUris.length) return null;
  const sanitizedName = typeof body.client_name === 'string'
    ? body.client_name.replace(/[\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}]/gu, '').trim()
    : '';
  const name = [...(sanitizedName || new URL(redirectUris[0]).hostname)].slice(0, 60).join('');
  const refresh = Array.isArray(body.grant_types) && body.grant_types.includes(refreshGrant);
  return {
    client_name: name,
    redirect_uris: redirectUris,
    grant_types: refresh ? [codeGrant, refreshGrant] : [codeGrant],
  };
};

const canonicalCallback = (uri: string): string => {
  const portless = uri.replace(/^(http:\/\/(?:127\.0\.0\.1|localhost)):\d+/u, '$1');
  return portless.replace(/^(http:\/\/127\.0\.0\.1\/(?:[A-Za-z0-9_-]+\/)+)[A-Za-z0-9_-]{22}$/u,
    '$1' + callbackMarker);
};

const canonicalRegistration = (metadata: AssistantRegistration): AssistantRegistration => ({
  ...metadata, redirect_uris: [...new Set(metadata.redirect_uris.map(canonicalCallback))].sort(),
});

const deriveRegistrationKey = async (secret: string): Promise<Uint8Array> => {
  const key = await crypto.subtle.importKey('raw', encode.encode(secret), 'HKDF', false, ['deriveBits']);
  return new Uint8Array(await crypto.subtle.deriveBits({
    name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(32),
    info: encode.encode('sentropic/oauth/assistant-registration/v1'),
  }, key, 256));
};

export const createAssistantRegistrationCodec = (secret: string) => {
  let key: Promise<Uint8Array> | undefined;
  const signingKey = () => key ??= deriveRegistrationKey(secret);
  return {
    async seal(metadata: AssistantRegistration) {
      const token = await new CompactSign(encode.encode(JSON.stringify(canonicalRegistration(metadata))))
        .setProtectedHeader({ alg: 'HS256' }).sign(await signingKey());
      return DYNAMIC_CLIENT_PREFIX + token;
    },
    async unseal(clientId: string): Promise<AssistantRegistration | null> {
      if (!clientId.startsWith(DYNAMIC_CLIENT_PREFIX) || clientId.length > MAX_CLIENT_ID ||
          !/^dcr\.(?:[A-Za-z0-9_-]+\.){2}[A-Za-z0-9_-]{43}$/u.test(clientId)) return null;
      try {
        const { payload } = await compactVerify(clientId.slice(DYNAMIC_CLIENT_PREFIX.length), await signingKey(), {
          algorithms: ['HS256'],
        });
        const parsed = JSON.parse(decode.decode(payload)) as Record<string, unknown>;
        if (!Array.isArray(parsed.redirect_uris)) return null;
        const metadata = normalizeRegistration({ ...parsed, redirect_uris: parsed.redirect_uris.map(uri =>
          typeof uri === 'string' && uri.startsWith('http://127.0.0.1/') && uri.endsWith('/' + callbackMarker)
            ? uri.replace(callbackMarker, callbackPlaceholder) : uri) });
        if (metadata && await this.seal(metadata) === clientId) return canonicalRegistration(metadata);
      } catch {
        return null;
      }
      return null;
    },
  };
};

export const rateLimited = (c: Context, retryAfter: number): Response => {
  c.header('Retry-After', String(retryAfter));
  c.header('Cache-Control', 'no-store');
  return c.json({ error: 'slow_down' }, 429);
};

export const mountAssistantRegistration = (
  router: Hono,
  path: string,
  options: {
    codec: ReturnType<typeof createAssistantRegistrationCodec>;
    log(clientId: string | null, host: string | null, status: number): void;
    now(): number;
  },
) => {
  // The registration window is independent of sign-in and belongs to this running instance.
  let start = 0;
  let count = 0;
  router.post(path, async (c, next) => {
    const now = options.now();
    if (count === 0 || now >= start + 60_000) {
      start = now;
      count = 0;
    }
    if (count++ >= 300) c.res = rateLimited(c, Math.ceil((start + 60_000 - now) / 1000));
    else await next();
    if (c.res.status !== 201) options.log(null, null, c.res.status);
  }, bodyLimit({ maxSize: 8192, onError: (c) =>
    c.json({ error: 'invalid_client_metadata' }, 413) }), async (c) => {
    if (c.req.header('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json') {
      return oauthJsonError(c, 400, 'invalid_client_metadata', 'A JSON registration is required.');
    }
    const body = await c.req.json<Record<string, unknown>>().catch(() => null);
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return oauthJsonError(c, 400, 'invalid_client_metadata', 'A JSON object is required.');
    }
    const metadata = normalizeRegistration(body);
    if (!metadata) {
      return oauthJsonError(c, 400, 'invalid_redirect_uri', 'A permitted callback is required.');
    }
    const clientId = await options.codec.seal(metadata);
    if (clientId.length > MAX_CLIENT_ID) {
      return oauthJsonError(c, 400, 'invalid_client_metadata', 'Registration metadata is too long.');
    }
    options.log(clientId, new URL(metadata.redirect_uris[0]).hostname, 201);
    c.header('Cache-Control', 'no-store');
    return c.json({ ...metadata, client_id: clientId, response_types: ['code'], token_endpoint_auth_method: 'none' }, 201);
  });
};
