import { createHash } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { get as httpsGet } from 'node:https';
import { isIP } from 'node:net';

/**
 * Allowlisted client metadata documents (pilot, Pages only).
 *
 * The deployer's allowlist (`OAUTH_CLIENT_DOCUMENTS_ALLOWLIST_JSON`, empty by
 * default) is the local policy: it names the exact document URL (which is also
 * the `client_id`), the local display label, the exact redirect URIs approved
 * for the tier, the exact Pages resource, the Pages scopes and whether renewal
 * (`offline_access` + the `refresh_token` grant) is approved. A fetched document
 * supplies only its own identity, grant types, token auth methods and redirect
 * URIs; it never sets the label, resource, scopes or renewal. Provisioned rows
 * are ordinary `oauth_clients` rows, so authorize, consent, token and refresh
 * keep reading the trusted local store.
 */
export const OAUTH_CLIENT_DOCUMENTS_ALLOWLIST_ENV = 'OAUTH_CLIENT_DOCUMENTS_ALLOWLIST_JSON';

/** The only resource scopes this pilot grants; renewal is the separate `refresh` flag. */
export const PAGES_CLIENT_DOCUMENT_SCOPES: readonly string[] = ['pages:artifacts:read', 'pages:artifacts:write'];

export interface OAuthClientDocumentAllowlistEntry {
  allowedUserIds: string[];
  clientId: string;
  documentUrl: string;
  label: string;
  redirectUris: string[];
  refresh: boolean;
  requireTenant: boolean;
  resource: string;
  scopes: string[];
}

const ENTRY_KEYS: ReadonlySet<string> = new Set([
  'allowedUserIds', 'clientId', 'documentUrl', 'label', 'redirectUris', 'refresh', 'requireTenant', 'resource', 'scopes',
]);

const fail: (message: string) => never = (message) => {
  throw new Error(`Invalid ${OAUTH_CLIENT_DOCUMENTS_ALLOWLIST_ENV}: ${message}`);
};

const stringArray = (value: unknown, field: string): string[] => {
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string' || item.trim() === '')) {
    fail(`${field} must be an array of non-empty strings`);
  }
  return (value as string[]).map((item) => item.trim());
};

const httpsUrl = (value: string, field: string): URL => {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    fail(`${field} is not an absolute URL: ${value}`);
  }
  if (url.protocol !== 'https:' || !url.hostname || url.username || url.password || url.hash) {
    fail(`${field} must be an absolute https URL without credentials or fragment: ${value}`);
  }
  // WHATWG URL drops an explicit default port, so any surviving port is a non-443 port.
  if (url.port) fail(`${field} must use the default https port 443: ${value}`);
  // Registration values are comma-separated; a comma-bearing URI would split there.
  if (value.includes(',')) fail(`${field} must not contain a comma: ${value}`);
  return url;
};

/** Empty (or unset) allowlist = pilot off: nothing is advertised and nothing is provisioned. */
export const parseOAuthClientDocumentsAllowlist = (
  raw: string | null | undefined,
): OAuthClientDocumentAllowlistEntry[] => {
  if (raw === null || raw === undefined || raw.trim() === '') return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    fail('value is not valid JSON');
  }
  if (!Array.isArray(parsed)) fail('value must be a JSON array of entries');
  const seen = new Set<string>();
  return parsed.map((entry, index) => {
    const at = `entry ${index}`;
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) fail(`${at} must be an object`);
    const record = entry as Record<string, unknown>;
    const unknownKey = Object.keys(record).find((key) => !ENTRY_KEYS.has(key));
    if (unknownKey !== undefined) fail(`${at} has unknown key '${unknownKey}'`);
    const clientId = typeof record.clientId === 'string' ? record.clientId.trim() : '';
    if (!clientId) fail(`${at} requires a string clientId`);
    const documentUrlRaw = record.documentUrl === undefined ? clientId : String(record.documentUrl).trim();
    const documentUrl = httpsUrl(documentUrlRaw, `${at} documentUrl`).href;
    if (documentUrl !== clientId) fail(`${at} documentUrl must equal clientId (the document identifies itself)`);
    if (seen.has(clientId)) fail(`duplicate clientId ${clientId}`);
    seen.add(clientId);
    const label = typeof record.label === 'string' ? record.label.trim() : '';
    if (!label || label.length > 80 || /[\u0000-\u001f\u007f]/u.test(label)) fail(`${at} requires a label of 1-80 printable characters`);
    const redirectUrisRaw = [...new Set(stringArray(record.redirectUris, `${at} redirectUris`))];
    if (redirectUrisRaw.length === 0) fail(`${at} redirectUris must not be empty`);
    const redirectUris: string[] = [];
    for (const uri of redirectUrisRaw) {
      const normalized = httpsUrl(uri, `${at} redirectUris`).href;
      if (/[*{}]/u.test(uri)) fail(`${at} redirectUris must be exact URIs, no patterns: ${uri}`);
      if (!redirectUris.includes(normalized)) redirectUris.push(normalized);
    }
    const resourceUrl = httpsUrl(typeof record.resource === 'string' ? record.resource.trim() : '', `${at} resource`);
    if (resourceUrl.search) fail(`${at} resource must not carry a query`);
    const pathname = resourceUrl.pathname.replace(/\/+$/u, '');
    if (pathname !== '/api/v1/mcp/apps/pages') {
      fail(`${at} resource must be the Pages resource path /api/v1/mcp/apps/pages`);
    }
    const resource = resourceUrl.href.replace(/\/+$/u, '');
    const requestedScopes = stringArray(record.scopes, `${at} scopes`);
    const scopes = PAGES_CLIENT_DOCUMENT_SCOPES.filter((scope) => requestedScopes.includes(scope));
    if (scopes.length === 0 || requestedScopes.some((scope) => !PAGES_CLIENT_DOCUMENT_SCOPES.includes(scope))) {
      fail(`${at} scopes must be a non-empty subset of ${PAGES_CLIENT_DOCUMENT_SCOPES.join(', ')}`);
    }
    if (record.refresh !== undefined && typeof record.refresh !== 'boolean') fail(`${at} refresh must be a boolean`);
    if (record.requireTenant !== undefined && typeof record.requireTenant !== 'boolean') fail(`${at} requireTenant must be a boolean`);
    return {
      allowedUserIds: record.allowedUserIds === undefined ? [] : stringArray(record.allowedUserIds, `${at} allowedUserIds`),
      clientId,
      documentUrl,
      label,
      redirectUris,
      refresh: record.refresh ?? false,
      requireTenant: record.requireTenant ?? false,
      resource,
      scopes,
    };
  });
};

export interface ValidatedOAuthClientDocument {
  clientId: string;
  digest: string;
  grantTypes: string[];
  redirectUris: string[];
  tokenEndpointAuthMethod: 'none';
}

/**
 * One document list field, strictly typed: a plural field must be an array of
 * non-empty strings, a singular field one non-empty string. Returns null when
 * the field is absent; anything malformed (scalar in a plural field, mixed
 * item types, blank entries) is refused rather than coerced or filtered.
 */
const documentFieldList = (
  record: Record<string, unknown>,
  field: string,
  singular: boolean,
): string[] | null => {
  const value = record[field];
  if (value === undefined) return null;
  if (singular) {
    if (typeof value !== 'string' || value.trim() === '') {
      throw new Error(`Client metadata document field ${field} must be a non-empty string.`);
    }
    return [value.trim()];
  }
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string' || item.trim() === '')) {
    throw new Error(`Client metadata document field ${field} must be an array of non-empty strings.`);
  }
  return [...new Set((value as string[]).map((item) => item.trim()))].sort();
};

/**
 * Validate one fetched document against its allowlist entry. Only `client_id`,
 * grant types, token auth methods and redirect URIs are read; every other field
 * (names, logos, auxiliary URLs, advertised scopes) is ignored. The digest covers
 * the security-relevant values as returned, so any later change is detected.
 */
export const validateOAuthClientDocument = (
  body: unknown,
  entry: OAuthClientDocumentAllowlistEntry,
): ValidatedOAuthClientDocument => {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw new Error('Client metadata document must be a JSON object.');
  }
  const record = body as Record<string, unknown>;
  if (record.client_id !== entry.clientId) {
    throw new Error(`Client metadata document client_id does not match the approved identifier ${entry.clientId}.`);
  }
  if ('client_secret' in record) {
    throw new Error('Client metadata document must not carry a client_secret.');
  }
  // RFC 7591 names the client fields `grant_types` / `token_endpoint_auth_method`;
  // the `*_supported` spellings are authorization-server metadata. Every present
  // spelling is validated strictly and digested, so no change hides behind another.
  const grantTypesField = documentFieldList(record, 'grant_types', false);
  const grantTypesSupportedField = documentFieldList(record, 'grant_types_supported', false);
  const grantTypeField = documentFieldList(record, 'grant_type', true);
  const grantTypes = [...new Set([
    ...(grantTypesField ?? []), ...(grantTypesSupportedField ?? []), ...(grantTypeField ?? []),
  ])].sort();
  if (!grantTypes.includes('authorization_code')) {
    throw new Error('Client metadata document does not support the authorization_code grant.');
  }
  if (entry.refresh && !grantTypes.includes('refresh_token')) {
    throw new Error('Client metadata document does not support the refresh_token grant required by its allowlist entry.');
  }
  const authMethodsField = documentFieldList(record, 'token_endpoint_auth_methods_supported', false);
  const authMethodField = documentFieldList(record, 'token_endpoint_auth_method', true);
  const authMethods = [...new Set([...(authMethodsField ?? []), ...(authMethodField ?? [])])].sort();
  // A declared shared-secret method is refused even when the supported list also names `none`.
  // `private_key_jwt` next to a supported `none` stays accepted: ChatGPT publishes that pair.
  if (!authMethods.includes('none') || authMethodField?.[0]?.startsWith('client_secret')) {
    throw new Error('Client metadata document does not support public token authentication (none).');
  }
  const redirectUrisField = documentFieldList(record, 'redirect_uris', false);
  const redirectUriField = documentFieldList(record, 'redirect_uri', true);
  const documentRedirectUris = [
    ...(redirectUrisField ?? []), ...(redirectUriField ?? []),
  ];
  if (documentRedirectUris.length === 0) {
    throw new Error('Client metadata document carries no redirect_uris.');
  }
  const redirectUris = entry.redirectUris.filter((uri) => documentRedirectUris.includes(uri));
  if (redirectUris.length === 0) {
    throw new Error('Client metadata document carries none of the approved redirect URIs.');
  }
  const digestInput: Record<string, unknown> = { client_id: entry.clientId };
  if (grantTypesField) digestInput.grant_types = grantTypesField;
  if (grantTypesSupportedField) digestInput.grant_types_supported = grantTypesSupportedField;
  if (grantTypeField) digestInput.grant_type = grantTypeField;
  if (redirectUrisField) digestInput.redirect_uris = redirectUrisField;
  if (redirectUriField) digestInput.redirect_uri = redirectUriField;
  if (authMethodsField) digestInput.token_endpoint_auth_methods_supported = authMethodsField;
  if (authMethodField) digestInput.token_endpoint_auth_method = authMethodField;
  const digest = createHash('sha256').update(JSON.stringify(digestInput)).digest('hex');
  return { clientId: entry.clientId, digest, grantTypes, redirectUris, tokenEndpointAuthMethod: 'none' };
};

export interface OAuthClientDocumentFetchResponse {
  body?: { getReader(): { cancel(): Promise<unknown>; read(): Promise<{ done: boolean; value?: Uint8Array }> } } | null;
  headers: { get(name: string): string | null };
  redirected?: boolean;
  status: number;
  text(): Promise<string>;
}

export type FetchOAuthClientDocument = (
  url: string,
  init: { redirect: 'manual'; signal: AbortSignal },
) => Promise<OAuthClientDocumentFetchResponse>;

export type ResolveOAuthClientDocumentHost = (hostname: string) => Promise<string[]>;

const resolveHostAddresses: ResolveOAuthClientDocumentHost = async (hostname) =>
  (await lookup(hostname, { all: true, verbatim: true })).map((entry) => entry.address);

/** Strict dotted quad: four decimal octets, each 0-255, no leading zeros. */
const parseIpv4Octets = (value: string): number[] | null => {
  const parts = value.split('.');
  if (parts.length !== 4) return null;
  const octets: number[] = [];
  for (const part of parts) {
    if (!/^(0|[1-9]\d{0,2})$/u.test(part)) return null;
    const octet = Number(part);
    if (octet > 255) return null;
    octets.push(octet);
  }
  return octets;
};

/** Expand an IPv6 literal (embedded dotted IPv4 allowed) to its eight hextets. */
const parseIpv6Hextets = (value: string): number[] | null => {
  if (!value.includes(':') || value.includes('%')) return null;
  let address = value;
  if (address.includes('.')) {
    const separator = address.lastIndexOf(':');
    const tail = separator >= 0 ? parseIpv4Octets(address.slice(separator + 1)) : null;
    if (!tail) return null;
    const hi = ((tail[0] ?? 0) << 8) | (tail[1] ?? 0);
    const lo = ((tail[2] ?? 0) << 8) | (tail[3] ?? 0);
    address = `${address.slice(0, separator + 1)}${hi.toString(16)}:${lo.toString(16)}`;
  }
  const halves = address.split('::');
  if (halves.length > 2) return null;
  const parseGroup = (group: string): number[] | null => {
    if (group === '') return [];
    const hextets: number[] = [];
    for (const part of group.split(':')) {
      if (!/^[0-9a-f]{1,4}$/iu.test(part)) return null;
      hextets.push(Number.parseInt(part, 16));
    }
    return hextets;
  };
  const head = parseGroup(halves[0] ?? '');
  if (!head) return null;
  if (halves.length === 1) return head.length === 8 ? head : null;
  const tail = parseGroup(halves[1] ?? '');
  if (!tail || head.length + tail.length > 7) return null;
  return [...head, ...new Array<number>(8 - head.length - tail.length).fill(0), ...tail];
};

/**
 * True only for a globally routable unicast address (the fetch target check).
 * IPv4: every octet bounded, all special ranges denied. IPv6: default-deny
 * outside `2000::/3`, with the special ranges inside it (6to4, `2001::/23`,
 * documentation) denied too — transition forms (NAT64, Teredo, 6to4) never
 * reach an embedded address because their prefix itself is denied.
 */
export const isPublicOAuthClientDocumentAddress = (raw: string): boolean => {
  const address = raw.trim().toLowerCase().replace(/^\[|\]$/gu, '');
  const ipv4 = parseIpv4Octets(address);
  if (ipv4) {
    const [a, b, c] = ipv4 as [number, number, number, number];
    return !(a === 0 || a === 10 || a === 127 || a >= 224 ||
      (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) || (a === 192 && (b === 0 || b === 168 || b === 88)) ||
      (a === 198 && (b === 18 || b === 19 || b === 51)) || (a === 203 && b === 0 && c === 113));
  }
  const hextets = parseIpv6Hextets(address);
  if (!hextets) return false;
  const [first, second] = hextets as [number, number, ...number[]];
  if (first < 0x2000 || first > 0x3fff) return false;
  if (first === 0x2002) return false;
  if (first === 0x2001 && (second < 0x0200 || second === 0x0db8)) return false;
  if (first === 0x3fff) return false;
  return true;
};

const readBoundedText = async (response: OAuthClientDocumentFetchResponse, maxBytes: number): Promise<string> => {
  const reader = response.body?.getReader();
  if (!reader) {
    const text = await response.text();
    if (Buffer.byteLength(text) > maxBytes) throw new Error('Client metadata document exceeds the size limit.');
    return text;
  }
  const chunks: Buffer[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) {
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new Error('Client metadata document exceeds the size limit.');
      }
      chunks.push(Buffer.from(value));
    }
  }
  return Buffer.concat(chunks).toString('utf8');
};

/**
 * The production transport: connect to one validated address directly
 * (no second DNS lookup), with TLS verified against the document hostname.
 * Same refusals and bounds as the injected-fetch path.
 */
const fetchPinnedDocumentText = async (
  url: URL,
  hostname: string,
  address: string,
  signal: AbortSignal,
  maxBytes: number,
): Promise<string> => new Promise<string>((resolvePromise, rejectPromise) => {
  const request = httpsGet({
    family: address.includes(':') ? 6 : 4,
    headers: { accept: 'application/json', host: url.host },
    hostname: address,
    path: `${url.pathname}${url.search}`,
    port: 443,
    servername: hostname,
    signal,
  }, (response) => {
    const status = response.statusCode ?? 0;
    if (status >= 300 && status < 400) {
      response.destroy();
      rejectPromise(new Error('Client metadata document redirects are refused.'));
      return;
    }
    if (status !== 200) {
      response.destroy();
      rejectPromise(new Error(`Client metadata document fetch failed with status ${status}.`));
      return;
    }
    const contentType = String(response.headers['content-type'] ?? '');
    if (!/^application\/json\b/iu.test(contentType.trim())) {
      response.destroy();
      rejectPromise(new Error('Client metadata document must be served as application/json.'));
      return;
    }
    const chunks: Buffer[] = [];
    let total = 0;
    response.on('data', (chunk: Buffer) => {
      total += chunk.byteLength;
      if (total > maxBytes) {
        request.destroy(new Error('Client metadata document exceeds the size limit.'));
        return;
      }
      chunks.push(chunk);
    });
    response.on('end', () => resolvePromise(Buffer.concat(chunks).toString('utf8')));
    response.on('error', rejectPromise);
  });
  request.on('error', rejectPromise);
});

/**
 * Fetch one approved document URL under fixed bounds: https on port 443 only,
 * the host must resolve only to public addresses, and the connection uses a
 * validated address directly. Redirects are refused, and the read is time-
 * and size-bounded with a JSON content type required. The caller passes
 * allowlist URLs only; nothing here follows a document-supplied URL.
 */
export const fetchOAuthClientDocument = async (
  urlValue: string,
  options: {
    fetchImpl?: FetchOAuthClientDocument;
    maxBytes?: number;
    resolveHost?: ResolveOAuthClientDocumentHost;
    timeoutMs?: number;
  } = {},
): Promise<unknown> => {
  let url: URL;
  try {
    url = new URL(urlValue);
  } catch {
    throw new Error('Client metadata document URL is invalid.');
  }
  if (url.protocol !== 'https:' || !url.hostname || url.username || url.password || url.hash) {
    throw new Error('Client metadata document URL must be absolute https without credentials or fragment.');
  }
  if (url.port) {
    throw new Error('Client metadata document URL must use the default https port 443.');
  }
  const hostname = url.hostname.replace(/^\[|\]$/gu, '');
  const addresses = isIP(hostname) ? [hostname] : await (options.resolveHost ?? resolveHostAddresses)(hostname);
  if (addresses.length === 0 || addresses.some((address) => !isPublicOAuthClientDocumentAddress(address))) {
    throw new Error(`Refusing to fetch ${urlValue}: its host does not resolve only to public addresses.`);
  }
  const maxBytes = options.maxBytes ?? 16384;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? 5000);
  timer.unref?.();
  try {
    let text: string;
    if (options.fetchImpl) {
      const response = await options.fetchImpl(urlValue, { redirect: 'manual', signal: controller.signal });
      if (response.redirected) throw new Error('Client metadata document fetch was redirected.');
      if (response.status >= 300 && response.status < 400) throw new Error('Client metadata document redirects are refused.');
      if (response.status !== 200) throw new Error(`Client metadata document fetch failed with status ${response.status}.`);
      const contentType = response.headers.get('content-type') ?? '';
      if (!/^application\/json\b/iu.test(contentType.trim())) {
        throw new Error('Client metadata document must be served as application/json.');
      }
      text = await readBoundedText(response, maxBytes);
    } else {
      // Try each validated address in turn: a dual-stack answer whose first
      // address is unreachable must not fail the whole fetch.
      let lastError: unknown = null;
      text = '';
      for (const address of addresses) {
        try {
          text = await fetchPinnedDocumentText(url, hostname, address, controller.signal, maxBytes);
          lastError = null;
          break;
        } catch (error) {
          lastError = error;
        }
      }
      if (lastError) throw lastError;
    }
    try {
      return JSON.parse(text) as unknown;
    } catch {
      throw new Error('Client metadata document is not valid JSON.');
    }
  } finally {
    clearTimeout(timer);
  }
};

/**
 * The registration env for one validated entry: every value but the redirect
 * intersection comes from local policy (label, resource, scopes, renewal).
 * Feed it to `buildOAuthClientRegistration` from `oauth-register-client.ts`.
 */
export const buildOAuthClientDocumentRegistrationEnv = (
  entry: OAuthClientDocumentAllowlistEntry,
  validated: ValidatedOAuthClientDocument,
): NodeJS.ProcessEnv => ({
  OAUTH_CLIENT_ALLOWED_USER_IDS: entry.allowedUserIds.join(','),
  OAUTH_CLIENT_GRANT_TYPES: entry.refresh ? 'authorization_code,refresh_token' : 'authorization_code',
  OAUTH_CLIENT_ID: entry.clientId,
  OAUTH_CLIENT_MAGIC_LINK_SIGN_IN: 'false',
  OAUTH_CLIENT_NAME: entry.label,
  OAUTH_CLIENT_REDIRECT_URIS: validated.redirectUris.join(','),
  OAUTH_CLIENT_REQUIRE_TENANT: entry.requireTenant ? 'true' : 'false',
  OAUTH_CLIENT_RESOURCE_INDICATORS: entry.resource,
  OAUTH_CLIENT_SCOPES: [...entry.scopes, ...(entry.refresh ? ['offline_access'] : [])].join(','),
  OAUTH_CLIENT_TOKEN_AUTH: 'none',
});

export interface StoredOAuthClientDocumentState {
  digest: string | null;
  documentUrl: string | null;
}

export type OAuthClientDocumentReconcileDecision =
  | 'create' | 'promote' | 'refuse_unmanaged' | 'revalidate' | 'review_required';

/**
 * Decide what provisioning may do with one validated document. A changed digest
 * under the same document URL needs the newly computed digest presented back
 * (`promoteDigest`). A pre-existing hand-registered row (no document URL) is
 * always refused: this pilot never adopts a static client row.
 */
export const decideOAuthClientDocumentReconcile = (input: {
  entry: OAuthClientDocumentAllowlistEntry;
  promoteDigest?: string | null;
  stored: StoredOAuthClientDocumentState | null;
  validated: ValidatedOAuthClientDocument;
}): OAuthClientDocumentReconcileDecision => {
  const { entry, promoteDigest, stored, validated } = input;
  if (!stored) return 'create';
  if (stored.documentUrl !== entry.documentUrl) return 'refuse_unmanaged';
  if (stored.digest === validated.digest) return 'revalidate';
  return promoteDigest === validated.digest ? 'promote' : 'review_required';
};

/** Registration env that narrows a withdrawn managed row off, as in the switch-off runbook. */
export const buildDisabledOAuthClientDocumentEnv = (stored: {
  clientId: string;
  name: string;
  redirectUris: readonly string[];
  resourceIndicators: readonly string[];
}): NodeJS.ProcessEnv => {
  const originOf = (value: string | undefined): string | null => {
    try {
      return value ? new URL(value).origin : null;
    } catch {
      return null;
    }
  };
  const origin = originOf(stored.resourceIndicators[0]) ?? originOf(stored.redirectUris[0]) ?? 'https://pages.invalid';
  return {
    OAUTH_CLIENT_GRANT_TYPES: 'authorization_code',
    OAUTH_CLIENT_ID: stored.clientId,
    OAUTH_CLIENT_MAGIC_LINK_SIGN_IN: 'false',
    OAUTH_CLIENT_NAME: stored.name,
    OAUTH_CLIENT_REDIRECT_URIS: `${origin}/mcp-disabled`,
    OAUTH_CLIENT_REQUIRE_TENANT: 'false',
    OAUTH_CLIENT_SCOPES: 'disabled',
    OAUTH_CLIENT_TOKEN_AUTH: 'none',
  };
};
