import type { OauthClientRecord } from './state-store-types.js';

export const DYNAMIC_CLIENT_PREFIX = 'dcr.';

export const isDynamicAssistant = (clientId: string): boolean =>
  clientId.startsWith(DYNAMIC_CLIENT_PREFIX);

export const parseAssistantCallback = (value: unknown): URL | null => {
  if (typeof value !== 'string' || /[\p{White_Space}\p{Cc}\p{Cf}\\#*{}]/u.test(value)) return null;
  const authority = /^https?:\/\/([^/?#]+)/iu.exec(value)?.[1];
  if (!authority || authority.includes('@')) return null;
  try {
    const url = new URL(value);
    if (url.protocol === 'https:' && !/^[\d.]+$|^\[/u.test(url.hostname)) return url;
    if (url.protocol === 'http:' && /^(?:localhost|127\.0\.0\.1)(?::\d+)?$/iu.test(authority)) return url;
  } catch {
    return null;
  }
  return null;
};

/** RFC 8252 §7.3 loopback IP literals (`localhost` is §8.3 NOT RECOMMENDED and stays exact-match). */
const LOOPBACK_IP_AUTHORITIES: ReadonlySet<string> = new Set(['127.0.0.1', '[::1]']);

/**
 * True for a native-app loopback redirect REGISTERED WITHOUT A PORT (`http://127.0.0.1/callback`,
 * `http://[::1]/callback`). The raw authority is checked so `:80` never counts as port-less.
 */
export const isPortlessLoopbackRedirectUri = (uri: string): boolean => {
  const authority = /^http:\/\/([^/?#]*)/u.exec(uri)?.[1];
  return authority !== undefined && LOOPBACK_IP_AUTHORITIES.has(authority);
};

/**
 * Last path segment of a REGISTERED redirect that stands for one callback id: some native agents add
 * a new random segment at each sign-in. Braces are not legal in a URI, so no real address collides.
 */
export const CALLBACK_ID_MARKER = '{callback-id}';
const CALLBACK_ID_ENTRY = /^http:\/\/127\.0\.0\.1\/(?:[A-Za-z0-9_-]+\/)+\{callback-id\}$/u;
const CALLBACK_ID = /^[A-Za-z0-9_-]{22}$/u;

/** True for a port-less `http://127.0.0.1/<fixed path>/{callback-id}` entry, the only place of the marker. */
export const isCallbackIdRedirectUri = (uri: string): boolean => CALLBACK_ID_ENTRY.test(uri);

/**
 * Registered redirect match: exact string match, or RFC 8252 §7.3 — for a registered port-less
 * loopback IP URI, any port is accepted at request time. Scheme, host, path and query stay exact
 * (the request must equal the registered URI with only `:<port>` inserted). For a public client, a
 * callback-id entry also takes exactly 22 base64url characters in place of its marker. The raw text
 * is compared: nothing is decoded or normalized, and a request carrying the marker is refused.
 */
export const matchesRegisteredRedirectUri = (
  registered: readonly string[],
  requested: string,
  publicClient = false,
): boolean => {
  if (requested.includes(CALLBACK_ID_MARKER)) return false;
  if (registered.includes(requested)) return true;
  let port: string;
  try {
    port = new URL(requested).port;
  } catch {
    return false;
  }
  if (!port) return false;
  return registered.some((entry) => {
    if (!isPortlessLoopbackRedirectUri(entry)) return false;
    const expected = entry.replace(/^(http:\/\/(?:127\.0\.0\.1|\[::1\]))/u, `$1:${port}`);
    if (expected === requested) return true;
    if (!publicClient || !isCallbackIdRedirectUri(entry)) return false;
    const prefix = expected.slice(0, -CALLBACK_ID_MARKER.length);
    return requested.startsWith(prefix) && CALLBACK_ID.test(requested.slice(prefix.length));
  });
};

/**
 * Validate a redirect-style URI against a client's REGISTERED redirect URIs using the OAuth
 * authorize guards: registered match (exact, any port for a port-less loopback IP entry, or one
 * callback id for a public client whose entry carries the marker),
 * absolute URI, no fragment, no credentials, https (or http for loopback callbacks).
 * Returns an error message string on failure, or `null` when the URI is valid.
 *
 * Shared by the `authorize` handler (callback `redirect_uri`) and the `end_session` handler
 * (RP-Initiated Logout `post_logout_redirect_uri`, C1). Reusing `redirectUris` keeps C1's
 * "REGISTERED redirect URIs" requirement additive-minimal (no schema migration).
 */
export const validateRedirectUri = (client: OauthClientRecord, redirectUri: string): string | null => {
  const matches = isDynamicAssistant(client.clientId)
    ? matchesAssistantCallback(client.redirectUris, redirectUri)
    : matchesRegisteredRedirectUri(client.redirectUris, redirectUri, client.tokenEndpointAuthMethod === 'none');
  if (!matches) {
    return 'redirect_uri is not registered for this client.';
  }

  let parsed: URL;
  try {
    parsed = new URL(redirectUri);
  } catch {
    return 'redirect_uri must be an absolute URI.';
  }

  if (parsed.hash) return 'redirect_uri must not contain a fragment.';
  if (parsed.username || parsed.password) return 'redirect_uri must not contain credentials.';
  if (parsed.protocol === 'https:') return null;
  if (parsed.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname)) return null;
  return 'redirect_uri must use https except for loopback callbacks.';
};

export const normalizeAssistantCallback = (uri: string): string => uri
  .replace(/^https?(?=:\/\/)/iu, scheme => scheme.toLowerCase())
  .replace(/^http:\/\/(localhost|127\.0\.0\.1)(?::\d+)?(?=[/?]|$)/iu,
    (_, host: string) => 'http://' + host.toLowerCase());

const matchesAssistantCallback = (registered: readonly string[], requested: string): boolean => {
  const target = parseAssistantCallback(requested);
  if (!target) return false;
  const normalized = normalizeAssistantCallback(requested);
  return registered.some(uri => {
    const entry = normalizeAssistantCallback(uri);
    if (normalized === entry) return true;
    if (target.protocol !== 'http:' || target.hostname !== '127.0.0.1') return false;
    const prefix = isCallbackIdRedirectUri(entry) ? entry.slice(0, -CALLBACK_ID_MARKER.length) : null;
    return Boolean(prefix && normalized.startsWith(prefix) && CALLBACK_ID.test(normalized.slice(prefix.length)));
  });
};
