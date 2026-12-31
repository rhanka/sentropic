import { createHash } from 'node:crypto';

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
