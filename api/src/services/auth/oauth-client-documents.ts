import { createHash } from 'node:crypto';
import { lookup } from 'node:dns/promises';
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

const fail = (message: string): never => {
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
    const documentUrl = record.documentUrl === undefined ? clientId : String(record.documentUrl).trim();
    httpsUrl(documentUrl, `${at} documentUrl`);
    if (documentUrl !== clientId) fail(`${at} documentUrl must equal clientId (the document identifies itself)`);
    if (seen.has(clientId)) fail(`duplicate clientId ${clientId}`);
    seen.add(clientId);
    const label = typeof record.label === 'string' ? record.label.trim() : '';
    if (!label || label.length > 80 || /[\u0000-\u001f\u007f]/u.test(label)) fail(`${at} requires a label of 1-80 printable characters`);
    const redirectUris = [...new Set(stringArray(record.redirectUris, `${at} redirectUris`))];
    if (redirectUris.length === 0) fail(`${at} redirectUris must not be empty`);
    for (const uri of redirectUris) {
      httpsUrl(uri, `${at} redirectUris`);
      if (/[*{}]/u.test(uri)) fail(`${at} redirectUris must be exact URIs, no patterns: ${uri}`);
    }
    const resourceUrl = httpsUrl(typeof record.resource === 'string' ? record.resource.trim() : '', `${at} resource`);
    if (resourceUrl.search) fail(`${at} resource must not carry a query`);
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

/** Discovery opt-in for this tier: true only for a parseable, non-empty allowlist. */
export const resolveClientIdMetadataDocumentSupported = (
  source: NodeJS.ProcessEnv = process.env,
): boolean => {
  try {
    return parseOAuthClientDocumentsAllowlist(source[OAUTH_CLIENT_DOCUMENTS_ALLOWLIST_ENV]).length > 0;
  } catch {
    return false;
  }
};

export interface ValidatedOAuthClientDocument {
  clientId: string;
  digest: string;
  grantTypes: string[];
  redirectUris: string[];
  tokenEndpointAuthMethod: 'none';
}

const documentStringList = (record: Record<string, unknown>, plural: string, singular: string): string[] => {
  const value = record[plural] !== undefined ? record[plural] : record[singular];
  if (typeof value === 'string') return [value];
  if (Array.isArray(value)) return value.filter((item): item is string => typeof item === 'string');
  return [];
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
  const grantTypes = [...new Set(documentStringList(record, 'grant_types_supported', 'grant_type'))].sort();
  if (!grantTypes.includes('authorization_code')) {
    throw new Error('Client metadata document does not support the authorization_code grant.');
  }
  const authMethods = [...new Set(documentStringList(record, 'token_endpoint_auth_methods_supported', 'token_endpoint_auth_method'))].sort();
  if (!authMethods.includes('none')) {
    throw new Error('Client metadata document does not support public token authentication (none).');
  }
  const documentRedirectUris = documentStringList(record, 'redirect_uris', 'redirect_uri');
  if (documentRedirectUris.length === 0 || documentRedirectUris.some((uri) => uri.trim() === '')) {
    throw new Error('Client metadata document carries no redirect_uris.');
  }
  const redirectUris = entry.redirectUris.filter((uri) => documentRedirectUris.includes(uri));
  if (redirectUris.length === 0) {
    throw new Error('Client metadata document carries none of the approved redirect URIs.');
  }
  const digest = createHash('sha256').update(JSON.stringify({
    client_id: entry.clientId,
    grant_types_supported: grantTypes,
    redirect_uris: [...new Set(documentRedirectUris)].sort(),
    token_endpoint_auth_methods_supported: authMethods,
  })).digest('hex');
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

/** True only for a globally routable unicast address (the fetch target check). */
export const isPublicOAuthClientDocumentAddress = (raw: string): boolean => {
  const address = raw.trim().toLowerCase();
  if (/^\d{1,3}(\.\d{1,3}){3}$/u.test(address)) {
    const [a, b, c] = address.split('.').map(Number) as [number, number, number, number];
    if ([a, b, c].some((octet) => octet > 255)) return false;
    return !(a === 0 || a === 10 || a === 127 || a >= 224 ||
      (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) || (a === 192 && (b === 0 || b === 168)) ||
      (a === 198 && (b === 18 || b === 19 || b === 51)) || (a === 203 && b === 0 && c === 113));
  }
  if (!address.includes(':')) return false;
  const embedded = address.split(':').pop() ?? '';
  if (/^\d{1,3}(\.\d{1,3}){3}$/u.test(embedded)) return isPublicOAuthClientDocumentAddress(embedded);
  const first = Number.parseInt(address.split(':')[0] || '0', 16);
  return !(first === 0 || (first >= 0xfe80 && first <= 0xfebf) ||
    (first >= 0xfc00 && first <= 0xfdff) || first >= 0xff00 ||
    address.startsWith('2001:db8:') || address.startsWith('2001:0db8:'));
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
 * Fetch one approved document URL under fixed bounds: https only, the host must
 * resolve only to public addresses, redirects are refused, and the read is
 * time- and size-bounded with a JSON content type required. The caller passes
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
  const hostname = url.hostname.replace(/^\[|\]$/gu, '');
  const addresses = isIP(hostname) ? [hostname] : await (options.resolveHost ?? resolveHostAddresses)(hostname);
  if (addresses.length === 0 || addresses.some((address) => !isPublicOAuthClientDocumentAddress(address))) {
    throw new Error(`Refusing to fetch ${urlValue}: its host does not resolve only to public addresses.`);
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? 5000);
  timer.unref?.();
  try {
    const response = await (options.fetchImpl ?? (fetch as unknown as FetchOAuthClientDocument))(urlValue, {
      redirect: 'manual',
      signal: controller.signal,
    });
    if (response.redirected) throw new Error('Client metadata document fetch was redirected.');
    if (response.status >= 300 && response.status < 400) throw new Error('Client metadata document redirects are refused.');
    if (response.status !== 200) throw new Error(`Client metadata document fetch failed with status ${response.status}.`);
    const contentType = response.headers.get('content-type') ?? '';
    if (!/^application\/json\b/iu.test(contentType.trim())) {
      throw new Error('Client metadata document must be served as application/json.');
    }
    const text = await readBoundedText(response, options.maxBytes ?? 16384);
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
  | 'adopt' | 'create' | 'promote' | 'refuse_unmanaged' | 'revalidate' | 'review_required';

/**
 * Decide what provisioning may do with one validated document. A changed digest
 * under the same document URL needs the newly computed digest presented back
 * (`promoteDigest`); a pre-existing hand-registered row needs both that and the
 * client named in `adoptClientId`. Anything else leaves the stored row alone.
 */
export const decideOAuthClientDocumentReconcile = (input: {
  adoptClientId?: string | null;
  entry: OAuthClientDocumentAllowlistEntry;
  promoteDigest?: string | null;
  stored: StoredOAuthClientDocumentState | null;
  validated: ValidatedOAuthClientDocument;
}): OAuthClientDocumentReconcileDecision => {
  const { adoptClientId, entry, promoteDigest, stored, validated } = input;
  if (!stored) return 'create';
  if (stored.documentUrl !== entry.documentUrl) {
    return adoptClientId === entry.clientId && promoteDigest === validated.digest ? 'adopt' : 'refuse_unmanaged';
  }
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
    OAUTH_CLIENT_NAME: stored.name,
    OAUTH_CLIENT_REDIRECT_URIS: `${origin}/mcp-disabled`,
    OAUTH_CLIENT_REQUIRE_TENANT: 'false',
    OAUTH_CLIENT_SCOPES: 'disabled',
    OAUTH_CLIENT_TOKEN_AUTH: 'none',
  };
};
